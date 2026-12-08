import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GraphIndex } from "../graph/model.mjs";
import { NetworkExplorer } from "../graph/explorer.mjs";
import { FeatureHistory, behavior, featureSchema, graphSignal, modelFeatures, networkFeatures } from "./features.mjs";
import { graphSchema, numeric, stableHash, splitCounts, validateTraining } from "./feedback.mjs";
import { scoreRules } from "./rules.mjs";
import { trainPython } from "./python.mjs";

function groupBy(values, makeKey) {
  const groups = new Map();
  for (const value of values) {
    const key = makeKey(value);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(value);
  }
  return groups;
}

function eventTime(tx) { return Date.parse(tx.transactionDate || tx.occurredAt); }
function sortedRange(items, bound, inclusive) {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const time = items[mid].time;
    if (time < bound || inclusive && time === bound) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function rulePool(transactions, rules) {
  const grouped = groupBy(transactions.map(tx => ({ tx, time: eventTime(tx) })), row => row.tx.channel);
  for (const rows of grouped.values()) rows.sort((a, b) => a.time - b.time);
  const limits = new Map();
  for (const rule of rules.filter(rule => rule.definition)) {
    const windows = rule.definition.metrics?.map(metric => metric.window) || [rule.definition.window];
    for (const window of windows.filter(Boolean)) {
      const duration = Number(window.value) * ({ HOUR: 3600000, DAY: 86400000 }[window.unit] || 60000);
      limits.set(rule.channel, Math.max(limits.get(rule.channel) || 0, duration));
    }
  }
  return tx => {
    const duration = limits.get(tx.channel);
    if (!duration) return [];
    const rows = grouped.get(tx.channel);
    const time = eventTime(tx);
    return rows.slice(sortedRange(rows, time - duration, false), sortedRange(rows, time, true)).map(row => row.tx).filter(row => row.graphRecordedAt < tx.graphRecordedAt);
  };
}

function format(row, tabular, graph, values) {
  return { id: row.id, label: row.label, split: row.split, source: row.source, channel: row.channel || "UNKNOWN", scenario: row.scenario || "Unknown",
    x: [...modelFeatures.map(name => numeric(tabular?.[name])), ...networkFeatures.map(name => numeric(graph?.[name]))],
    signals: [values.rule, values.behavior, values.graphScore, values.sufficiency, Number(values.graphAvailable)].map(numeric), hardBlock: values.hardBlock === true };
}

export async function trainAdaptiveJob(data, progress) {
  const started = performance.now();
  const { datasetFile, directory, version, rules, graphSettings, settings, budget, preset, variant, objectives, champion, reused } = data;
  const dataset = JSON.parse(await readFile(datasetFile, "utf8"));
  const tags = new Map(dataset.annotations.map(row => [row.id, row]));
  const history = new FeatureHistory(dataset);
  const cohorts = groupBy(dataset.transactions, tx => tx.syntheticCohort || "historical");
  const audits = groupBy(dataset.audits, row => row.transactionId);
  const pool = rulePool(dataset.transactions, rules);
  const rows = [];
  const availability = { computed: 0, partial: 0, unavailable: 0 };
  progress("Capturing point-in-time features, graph evidence and detector signals");
  for (const transactions of cohorts.values()) {
    const source = { transactions, audits: transactions.flatMap(tx => audits.get(tx.id) || []), personalCustomers: [] };
    const explorer = new NetworkExplorer(new GraphIndex(() => source), graphSettings);
    for (const tx of transactions) {
      const tag = tags.get(tx.id);
      const ctx = history.extract(tx);
      const behavioral = behavior(ctx);
      const graph = graphSignal(explorer, ctx);
      const rule = scoreRules(tx, rules, pool(tx), tx.graphRecordedAt);
      availability[graph.status === "AVAILABLE" ? "computed" : graph.status === "PARTIAL" ? "partial" : "unavailable"]++;
      rows.push(format({ ...tag, source: "SYNTHETIC", channel: tx.channel }, ctx.features, graph.features, {
        rule: rule.score, hardBlock: rule.hardBlock, behavior: behavioral.score, sufficiency: behavioral.confidence,
        graphScore: graph.score, graphAvailable: graph.status === "AVAILABLE"
      }));
      if (rows.length % 2500 === 0) progress(`Prepared ${rows.length.toLocaleString()} transactions`);
    }
  }
  for (const row of dataset.feedback || []) {
    const snapshot = row.snapshot;
    const available = snapshot.signalStatus?.graph === "AVAILABLE";
    availability[available ? "computed" : snapshot.signalStatus?.graph === "PARTIAL" ? "partial" : "unavailable"]++;
    rows.push(format(row, snapshot.features, available ? snapshot.graph : null, { ...snapshot, graphScore: available ? snapshot.graphScore : null, graphAvailable: available }));
  }
  validateTraining(splitCounts(rows), dataset.metadata.minimumClass);
  const featurePreparationMs = performance.now() - started;
  const schema = variant === "GRAPH_ENRICHED" ? graphSchema : featureSchema;
  const testPopulation = stableHash(rows.filter(row => row.split === "test").map(row => [row.id, row.label]).sort((a, b) => a[0].localeCompare(b[0])));
  const comparableChampion = champion && { ...champion, sameEvaluationPopulation: !champion.reuse && champion.testPopulation !== testPopulation };
  await mkdir(directory, { recursive: true });
  const input = join(directory, "adaptive-features.json");
  const output = join(directory, "adaptive-evaluation.json");
  await writeFile(input, JSON.stringify({ version, schema, seed: dataset.metadata.config.seed, preset, variant, features: [...modelFeatures, ...networkFeatures], tabularCount: modelFeatures.length, rows, champion: comparableChampion, settings, budget, objectives }));
  await trainPython(input, directory, progress, { adaptive: true });
  const evaluatedAt = new Date().toISOString();
  const report = JSON.parse(await readFile(output, "utf8"));
  report.benchmark.modelTrainingMs = report.benchmark.pythonMs;
  const record = {
    ...report, version, preset, variant, dataset: dataset.metadata, featureSchema: schema, featureCount: variant === "GRAPH_ENRICHED" ? 108 : 97,
    graphFeatureCount: networkFeatures.length, featureAvailability: availability, evaluatedAt, featurePreparationMs, trainingJobMs: performance.now() - started,
    testPopulation, testPreviouslyReported: reused, comparison: Object.entries(report.modeComparison).map(([mode, metric]) => ({ ...metric, mode, truePositive: metric.confusion.tp, falsePositive: metric.confusion.fp, falseNegative: metric.confusion.fn })),
    experiment: { datasetVersion: dataset.metadata.id, seed: dataset.metadata.config.seed, modelVersion: version, ruleConfigurationVersion: stableHash(rules).slice(0, 16),
      graphConfigurationVersion: graphSettings.version, fusionConfigurationVersion: settings.version, evaluatedAt, alertBudget: budget, fusionConfiguration: settings, ruleConfiguration: rules, graphConfiguration: graphSettings,
      description: "Five chronological, entity-separated stages. Threshold recommendations were selected on validation. Every experiment arm uses the same untouched test labels and alert budget. Synthetic graph analysis is scoped to each generated cohort." }
  };
  await unlink(input);
  await unlink(output);
  await writeFile(join(directory, "record.pending"), JSON.stringify(record));
  await rename(join(directory, "record.pending"), join(directory, "record.json"));
  return record;
}
