import { randomUUID } from "node:crypto";

function compare(actual, operator, expected) {
  if (typeof actual === "number") {
    const right = Number(expected); if (Number.isNaN(right)) return false;
    return operator === "EQ" ? actual === right : operator === "NE" ? actual !== right : operator === "GT" ? actual > right : operator === "GTE" ? actual >= right : operator === "LT" ? actual < right : actual <= right;
  }
  const left = String(actual).toLowerCase(), right = String(expected).toLowerCase();
  if (operator === "CONTAINS") return left.includes(right);
  if (operator === "NOT_CONTAINS") return !left.includes(right);
  if (operator === "STARTS_WITH") return left.startsWith(right);
  if (operator === "ENDS_WITH") return left.endsWith(right);
  const cmp = left.localeCompare(right);
  return operator === "EQ" ? cmp === 0 : operator === "NE" ? cmp !== 0 : operator === "GT" ? cmp > 0 : operator === "GTE" ? cmp >= 0 : operator === "LT" ? cmp < 0 : cmp <= 0;
}

function compareRuleValue(actual, operator, expected) {
  if (["GT", "GTE", "LT", "LTE"].includes(operator) || typeof actual === "number") {
    const left = Number(actual), right = Number(expected);
    if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
    return operator === "EQ" ? left === right : operator === "NE" ? left !== right : operator === "GT" ? left > right : operator === "GTE" ? left >= right : operator === "LT" ? left < right : left <= right;
  }
  const left = String(actual ?? "").toLocaleLowerCase("tr-TR"), right = String(expected ?? "").toLocaleLowerCase("tr-TR");
  if (operator === "EQ") return left === right;
  if (operator === "NE") return left !== right;
  if (operator === "CONTAINS") return left.includes(right);
  if (operator === "NOT_CONTAINS") return !left.includes(right);
  if (operator === "STARTS_WITH") return left.startsWith(right);
  if (operator === "ENDS_WITH") return left.endsWith(right);
  return false;
}

function combineRuleResults(items, predicate) {
  if (!items.length) return true;
  let result = predicate(items[0]);
  for (let index = 1; index < items.length; index++) result = items[index].connector === "OR" ? result || predicate(items[index]) : result && predicate(items[index]);
  return result;
}

function windowMilliseconds(window) {
  const multiplier = window.unit === "DAY" ? 86400000 : window.unit === "HOUR" ? 3600000 : 60000;
  return Number(window.value) * multiplier;
}

function aggregateRuleValue(items, condition) {
  if (condition.metric === "COUNT") return items.length;
  if (condition.metric === "DISTINCT") return new Set(items.map(item => item[condition.field]).filter(value => value !== null && value !== undefined && value !== "")).size;
  const values = items.map(item => Number(item[condition.field])).filter(Number.isFinite);
  if (!values.length) return 0;
  if (condition.metric === "SUM") return values.reduce((sum, value) => sum + value, 0);
  if (condition.metric === "AVG") return values.reduce((sum, value) => sum + value, 0) / values.length;
  if (condition.metric === "MIN") return Math.min(...values);
  return Math.max(...values);
}

function usableRuleIdentity(value) {
  const normalized = String(value ?? "").trim();
  return Boolean(normalized) && normalized.toLocaleUpperCase("tr-TR") !== "N/A";
}

function calculateMetric(tx, subject, definition, metric, pool, anchor) {
  const start = anchor - windowMilliseconds(metric.window);
  const filters = definition.filters || [];
  const candidates = pool.filter(item => {
    if (item.channel !== tx.channel) return false;
    const candidateTime = Date.parse(item.transactionDate || item.occurredAt);
    if (!Number.isFinite(candidateTime) || candidateTime < start || candidateTime > anchor) return false;
    if (metric.groupBy) {
      const identity = item[metric.groupBy];
      if (!usableRuleIdentity(identity) || identity !== subject) return false;
    }
    return !filters.length || combineRuleResults(filters, filter => compareRuleValue(item[filter.field], filter.operator, filter.value));
  });
  return { value: Math.round(aggregateRuleValue(candidates, metric) * 100) / 100, sampleSize: candidates.length };
}

function evaluateMetricFormula(values, expression) {
  const operands = [Number(values[expression.startMetric])], operators = [];
  for (const operation of expression.operations || []) {
    operands.push(Number(values[operation.metricId]));
    operators.push(operation.operator);
  }
  if (operands.some(value => !Number.isFinite(value))) return { matched: false, result: null };
  for (let index = 0; index < operators.length;) {
    if (operators[index] !== "MULTIPLY" && operators[index] !== "DIVIDE") { index++; continue; }
    if (operators[index] === "DIVIDE" && operands[index + 1] === 0) return { matched: false, result: null };
    operands.splice(index, 2, operators[index] === "MULTIPLY" ? operands[index] * operands[index + 1] : operands[index] / operands[index + 1]);
    operators.splice(index, 1);
  }
  let result = operands[0];
  for (let index = 0; index < operators.length; index++) result = operators[index] === "ADD" ? result + operands[index + 1] : result - operands[index + 1];
  result = typeof result === "number" ? Math.round(result * 100) / 100 : result;
  return { matched: compareRuleValue(result, expression.comparator, expression.value), result };
}

function evaluateMetricRule(tx, definition, pool, anchor) {
  const groupedMetrics = definition.metrics.filter(item => item.groupBy);
  const subjects = groupedMetrics.length ? [...new Set(groupedMetrics.map(item => tx[item.groupBy]).filter(usableRuleIdentity))] : [null];
  if (!subjects.length) return { matched: false, evidence: [], sampleSize: 0 };
  let fallback = null;
  for (const subject of subjects) {
    const values = {}, evidence = [];
    let sampleSize = 0;
    for (const metric of definition.metrics) {
      const calculated = calculateMetric(tx, subject, definition, metric, pool, anchor);
      values[metric.id] = calculated.value;
      sampleSize += calculated.sampleSize;
      evidence.push({ id: metric.id, metric: metric.metric, field: metric.field || null, groupBy: metric.groupBy || null, window: metric.window, subject, actual: calculated.value, sampleSize: calculated.sampleSize });
    }
    const formula = evaluateMetricFormula(values, definition.expression);
    const result = { matched: formula.matched, evidence, sampleSize, subject, formulaResult: formula.result };
    if (result.matched) return result;
    fallback ||= result;
  }
  return fallback || { matched: false, evidence: [], sampleSize: 0 };
}

function evaluateNoCodeRule(tx, ruleDefinition, transactions) {
  const anchor = Date.parse(tx.transactionDate || tx.occurredAt);
  if (!Number.isFinite(anchor)) return { matched: false, evidence: [] };
  const filters = ruleDefinition.filters || [];
  if (filters.length && !combineRuleResults(filters, item => compareRuleValue(tx[item.field], item.operator, item.value))) return { matched: false, evidence: [] };
  const pool = transactions.some(item => item.id === tx.id) ? transactions : [...transactions, tx];
  if (Array.isArray(ruleDefinition.metrics)) return evaluateMetricRule(tx, ruleDefinition, pool, anchor);
  const start = anchor - windowMilliseconds(ruleDefinition.window);
  const candidates = pool.filter(item => {
    if (item.channel !== tx.channel) return false;
    const candidateTime = Date.parse(item.transactionDate || item.occurredAt);
    if (!Number.isFinite(candidateTime) || candidateTime < start || candidateTime > anchor) return false;
    if (ruleDefinition.groupBy && (tx[ruleDefinition.groupBy] == null || item[ruleDefinition.groupBy] !== tx[ruleDefinition.groupBy])) return false;
    return !filters.length || combineRuleResults(filters, filter => compareRuleValue(item[filter.field], filter.operator, filter.value));
  });
  const evidence = ruleDefinition.aggregates.map(condition => ({
    metric: condition.metric,
    field: condition.field || null,
    actual: Math.round(aggregateRuleValue(candidates, condition) * 100) / 100,
    operator: condition.operator,
    expected: Number(condition.value)
  }));
  const matched = combineRuleResults(ruleDefinition.aggregates, condition => {
    const found = evidence.find(item => item.metric === condition.metric && item.field === (condition.field || null) && item.operator === condition.operator && item.expected === Number(condition.value));
    return compareRuleValue(found?.actual, condition.operator, condition.value);
  });
  return { matched, evidence, sampleSize: candidates.length };
}

export function scoreRules(tx, rules, transactions, matchedAt = new Date().toISOString()) {
  const hits = rules.filter(r => r.active && r.channel === tx.channel).map(ruleItem => {
    if (ruleItem.definition) {
      const result = evaluateNoCodeRule(tx, ruleItem.definition, transactions);
      return result.matched ? { id: randomUUID(), ruleId: ruleItem.id, ruleName: ruleItem.name, scoreContribution: ruleItem.scoreContribution, matchedAt, evidence: result.evidence, sampleSize: result.sampleSize, subject: result.subject ?? null, formulaResult: result.formulaResult ?? null } : null;
    }
    return tx[ruleItem.fieldName] != null && compare(tx[ruleItem.fieldName], ruleItem.operator, ruleItem.expectedValue) ?
      { id: randomUUID(), ruleId: ruleItem.id, ruleName: ruleItem.name, scoreContribution: ruleItem.scoreContribution, matchedAt } : null;
  }).filter(Boolean);
  const score = Math.min(100, hits.reduce((sum, hit) => sum + hit.scoreContribution, 0));
  return { status: "AVAILABLE", score, hardBlock: score === 100, hits };
}
