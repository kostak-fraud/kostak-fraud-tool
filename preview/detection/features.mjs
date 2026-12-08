import { entityId } from "../graph/model.mjs";

const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const windows = { m05: 5 * MINUTE, m15: 15 * MINUTE, h01: HOUR, h24: DAY, d07: 7 * DAY, d30: 30 * DAY };
const windowMetrics = ["count", "success", "failed", "sum", "mean", "max", "counterparties", "merchants", "cards", "devices"];
const transactionFeatures = ["amount", "hour_sin", "hour_cos", "weekday_sin", "weekday_cos", "channel_wallet", "channel_pos", "channel_physical", "type_transfer", "type_cash_in", "type_purchase", "currency_try", "three_ds", "new_device", "new_merchant", "new_counterparty"];
const customerFeatures = ["history_mean", "history_std", "history_median", "history_mad", "amount_percentile", "amount_robust_z", "account_age_days", "hour_likelihood", "channel_likelihood", "merchant_likelihood", "customer_daily_frequency", "customer_known_devices", "customer_known_counterparties", "customer_confirmed_fraud_count"];
const merchantFeatures = ["merchant_count", "merchant_volume", "merchant_failed_ratio", "merchant_distinct_customers", "merchant_confirmed_fraud_ratio", "merchant_amount_robust_z", "merchant_recent_rate_ratio"];
export const modelFeatures = [...transactionFeatures, ...customerFeatures, ...merchantFeatures, ...Object.keys(windows).flatMap(window => windowMetrics.map(metric => `${window}_${metric}`))];
export const networkFeatures = ["graph_score", "graph_direct_fraud", "graph_indirect_fraud", "graph_shared_device", "graph_shared_card", "graph_shared_ip", "graph_risky_neighbor_ratio", "graph_component_size", "graph_community_size", "graph_cycle_count", "graph_fraud_distance"];
export const featureSchema = "detection-features-1";

const unique = values => [...new Set(values.filter(value => value != null))];
const isValid = value => typeof value === "string" && Boolean(value.trim()) && !/^(n\/?a|unknown|null|-)$/i.test(value.trim());
const key = value => isValid(value) ? value.trim() : null;
const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
const finite = value => typeof value === "number" && Number.isFinite(value) ? value : null;
const cap = value => Math.max(0, Math.min(1, value));
const times = tx => {
  const event = Date.parse(tx.transactionDate || tx.occurredAt);
  const recorded = Date.parse(tx.graphRecordedAt || tx.createdAt || tx.occurredAt);
  return { event, known: Math.max(event, recorded) };
};

function merchantKey(tx) {
  return key(tx.graphIdentity?.merchantId) || (key(tx.merchantId) && `${tx.channel}:${tx.merchantId}:${key(tx.merchantName)?.toLowerCase() || ""}`);
}

function roles(tx) {
  const sender = tx.channel === "WALLET" && tx.senderIsCustomer !== false ? key(tx.senderAccountNumber) : null;
  const receiver = tx.channel === "WALLET" && tx.receiverIsCustomer !== false ? key(tx.receiverAccountNumber) : null;
  const primary = sender || receiver || key(tx.graphIdentity?.customerNumber);
  const payerRole = sender ? "sender" : receiver ? "receiver" : null;
  const other = payerRole === "sender" ? receiver || key(tx.receiverIban) : payerRole === "receiver" ? sender || key(tx.senderIban) : null;
  const accounts = unique([sender, receiver, primary]);
  return { customer: primary, accounts, merchant: merchantKey(tx), counterparty: other,
    card: key(tx.graphIdentity?.cardId) || (key(tx.cardToken) && `${tx.channel}:${tx.cardToken}`), device: key(tx.graphIdentity?.deviceId),
    accountCreated: Date.parse((payerRole ? tx[`${payerRole}AccountCreatedDate`] : null) || tx.graphIdentity?.accountCreatedAt) };
}

function historicOutcome(tx) {
  if (tx.observedOutcome === "NOT_ATTEMPTED") return null;
  if (["SUCCESS", "FAILED"].includes(tx.observedOutcome)) return tx.observedOutcome;
  if (tx.channel !== "WALLET" && /^\d{2}$/.test(tx.bankErrorCode || "")) return tx.bankErrorCode === "00" ? "SUCCESS" : "FAILED";
  return null;
}

function append(index, id, row) {
  if (!id) return;
  if (!index.has(id)) index.set(id, []);
  index.get(id).push(row);
}

export class FeatureHistory {
  constructor(source) {
    this.source = source;
    this.transactions = 0;
    this.auditCount = 0;
    this.customerRows = new Map();
    this.merchantRows = new Map();
    this.audits = new Map();
  }

  sync() {
    for (; this.transactions < this.source.transactions.length; this.transactions++) {
      const tx = this.source.transactions[this.transactions];
      const { event, known } = times(tx);
      if (!Number.isFinite(known)) continue;
      const identity = roles(tx);
      const row = { id: tx.id, event, known, channel: tx.channel, currency: tx.currency, amount: finite(tx.amount), outcome: historicOutcome(tx), ...identity };
      for (const customer of identity.accounts) append(this.customerRows, customer, row);
      append(this.merchantRows, identity.merchant, row);
    }
    for (; this.auditCount < this.source.audits.length; this.auditCount++) {
      const entry = this.source.audits[this.auditCount];
      const at = Date.parse(entry.createdAt);
      if (!Number.isFinite(at) || !["DECISION", "BULK_DECISION"].includes(entry.action) || !["FRAUD", "NOT_FRAUD", "ON_HOLD"].includes(entry.detail) || !entry.actor || entry.actor.toLowerCase() === "system") continue;
      append(this.audits, entry.transactionId, { at, status: entry.detail });
    }
  }

  confirmed(row, cutoff) {
    let latest = null;
    for (const audit of this.audits.get(row.id) || []) if (audit.at < cutoff && audit.at >= row.known && (!latest || audit.at >= latest.at)) latest = audit;
    return latest?.status === "FRAUD" ? 1 : 0;
  }

  extract(tx, { asOf = times(tx).known } = {}) {
    this.sync();
    const { event, known } = times(tx);
    if (!Number.isFinite(event) || !Number.isFinite(known) || !Number.isFinite(asOf) || event > asOf || known > asOf) return { status: "UNAVAILABLE", reason: "Transaction is unavailable at this evaluation time." };
    // A replay uses the original information boundary even when requested afterward.
    const cutoff = known;
    const entity = roles(tx);
    const scope = rows => (rows || []).filter(row => row.id !== tx.id && row.event < event && row.event >= event - 30 * DAY && row.known < cutoff);
    const customer = scope(this.customerRows.get(entity.customer));
    const merchant = scope(this.merchantRows.get(entity.merchant));
    const customerAmounts = customer.filter(row => row.currency === tx.currency).map(row => row.amount).filter(value => value !== null);
    const merchantAmounts = merchant.filter(row => row.currency === tx.currency).map(row => row.amount).filter(value => value !== null);
    const context = { customerRows: customer, merchantRows: merchant, event, cutoff, ...entity };
    const amount = finite(tx.amount);
    const features = Object.fromEntries(modelFeatures.map(name => [name, null]));
    const hour = new Date(event).getUTCHours();
    const weekday = new Date(event).getUTCDay();
    const hourMatches = customer.filter(row => hourDistance(new Date(row.event).getUTCHours(), hour) <= 1).length;
    const counterparties = knownCounterparties(customer, entity.customer);
    const devices = unique(customer.filter(row => row.customer === entity.customer).map(row => row.device));
    const merchants = unique(customer.map(row => row.merchant));
    const customerStats = distribution(customerAmounts, amount);
    const merchantStats = distribution(merchantAmounts, amount);
    Object.assign(features, {
      amount, hour_sin: Math.sin(hour * Math.PI / 12), hour_cos: Math.cos(hour * Math.PI / 12),
      weekday_sin: Math.sin(weekday * 2 * Math.PI / 7), weekday_cos: Math.cos(weekday * 2 * Math.PI / 7),
      channel_wallet: Number(tx.channel === "WALLET"), channel_pos: Number(tx.channel === "POS"), channel_physical: Number(tx.channel === "PHYSICAL_POS"),
      type_transfer: Number(tx.transactionType === "WALLET_TRANSFER"), type_cash_in: Number(tx.transactionType === "CASH_IN"),
      type_purchase: Number(["ECOM_PURCHASE", "TERMINAL_PURCHASE"].includes(tx.transactionType)), currency_try: tx.currency ? Number(tx.currency === "TRY") : null,
      three_ds: tx.channel === "POS" && typeof tx.threeDs === "boolean" ? Number(tx.threeDs) : null,
      new_device: entity.device && devices.length ? Number(!devices.includes(entity.device)) : null,
      new_merchant: entity.merchant && merchants.length ? Number(!merchants.includes(entity.merchant)) : null,
      new_counterparty: entity.counterparty && counterparties.length ? Number(!counterparties.includes(entity.counterparty)) : null,
      history_mean: customerStats.mean, history_std: customerStats.std, history_median: customerStats.median, history_mad: customerStats.mad,
      amount_percentile: customerStats.percentile, amount_robust_z: customerStats.z,
      account_age_days: Number.isFinite(entity.accountCreated) && entity.accountCreated <= event ? (event - entity.accountCreated) / DAY : null,
      hour_likelihood: customer.length ? hourMatches / customer.length : null,
      channel_likelihood: customer.length ? customer.filter(row => row.channel === tx.channel).length / customer.length : null,
      merchant_likelihood: entity.merchant && merchants.length ? customer.filter(row => row.merchant === entity.merchant).length / customer.length : null,
      customer_daily_frequency: averageFrequency(customer, event, DAY), customer_known_devices: devices.length || null,
      customer_known_counterparties: counterparties.length || null,
      customer_confirmed_fraud_count: entity.customer ? customer.reduce((sum, row) => sum + this.confirmed(row, cutoff), 0) : null,
      merchant_count: entity.merchant ? merchant.length : null,
      merchant_volume: merchantAmounts.length ? merchantAmounts.reduce((sum, value) => sum + value, 0) : null,
      merchant_failed_ratio: ratio(merchant), merchant_distinct_customers: entity.merchant ? unique(merchant.map(row => row.customer)).length : null,
      merchant_confirmed_fraud_ratio: merchant.length ? merchant.reduce((sum, row) => sum + this.confirmed(row, cutoff), 0) / merchant.length : null,
      merchant_amount_robust_z: merchantStats.z,
      merchant_recent_rate_ratio: rateRatio(merchant, event)
    });
    for (const [name, duration] of Object.entries(windows)) {
      if (!entity.customer) continue;
      const rows = customer.filter(row => row.event >= event - duration);
      const amounts = rows.filter(row => row.currency === tx.currency).map(row => row.amount).filter(value => value !== null);
      const status = rows.filter(row => row.outcome);
      Object.assign(features, {
        [`${name}_count`]: rows.length, [`${name}_success`]: status.length ? status.filter(row => row.outcome === "SUCCESS").length : rows.length ? null : 0,
        [`${name}_failed`]: status.length ? status.filter(row => row.outcome === "FAILED").length : rows.length ? null : 0,
        [`${name}_sum`]: amounts.length ? amounts.reduce((sum, value) => sum + value, 0) : rows.length ? null : 0,
        [`${name}_mean`]: mean(amounts), [`${name}_max`]: amounts.length ? Math.max(...amounts) : null,
        [`${name}_counterparties`]: numberKnown(rows, knownCounterparties(rows, entity.customer)),
        [`${name}_merchants`]: numberKnown(rows, unique(rows.map(row => row.merchant))),
        [`${name}_cards`]: numberKnown(rows, unique(rows.filter(row => row.customer === entity.customer).map(row => row.card))),
        [`${name}_devices`]: numberKnown(rows, unique(rows.filter(row => row.customer === entity.customer).map(row => row.device)))
      });
    }
    return { status: "AVAILABLE", features, context, customerStats, merchantStats };
  }
}

function numberKnown(rows, distinct) { return distinct.length || (rows.length ? null : 0); }
function knownCounterparties(rows, customer) {
  return unique(rows.map(row => row.customer === customer ? row.counterparty : row.customer));
}
function hourDistance(a, b) { const delta = Math.abs(a - b); return Math.min(delta, 24 - delta); }

function quantile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = p * (sorted.length - 1);
  const first = Math.floor(index);
  return sorted[first] + (sorted[Math.ceil(index)] - sorted[first]) * (index - first);
}

function distribution(values, amount) {
  const average = mean(values);
  const median = quantile(values, .5);
  const std = values.length > 1 ? Math.sqrt(mean(values.map(value => (value - average) ** 2))) : null;
  const mad = median === null ? null : quantile(values.map(value => Math.abs(value - median)), .5);
  const scale = values.length >= 4 ? Math.max(1.4826 * mad, (quantile(values, .75) - quantile(values, .25)) / 1.349, Math.abs(median) * .10, 1) : null;
  const lower = values.filter(value => value < amount).length;
  const equal = values.filter(value => value === amount).length;
  return { mean: average, median, mad, std, scale, z: scale && amount !== null ? (amount - median) / scale : null, percentile: values.length && amount !== null ? (lower + equal / 2) / values.length : null, sampleSize: values.length };
}

function ratio(rows) {
  const known = rows.filter(row => row.outcome);
  return known.length ? known.filter(row => row.outcome === "FAILED").length / known.length : null;
}

function averageFrequency(rows, event, duration) {
  if (rows.length < 2) return null;
  const span = Math.max(duration, event - Math.min(...rows.map(row => row.event)));
  return rows.length * duration / span;
}

function rateRatio(rows, event) {
  const baseline = rows.filter(row => row.event < event - HOUR);
  if (baseline.length < 8) return null;
  const expected = averageFrequency(baseline, event - HOUR, HOUR);
  return (rows.length - baseline.length + 1) / (expected + 1);
}

export function behavior(result) {
  if (result.status !== "AVAILABLE") return { status: "UNAVAILABLE", score: null, reason: result.reason };
  const { features, context, customerStats, merchantStats } = result;
  const customerCount = context.customerRows.length;
  const merchantCount = context.merchantRows.length;
  if (customerCount < 8 && merchantCount < 12) return { status: "INSUFFICIENT_HISTORY", score: null, reason: "Eight customer or twelve merchant observations are required.", samples: { customer: customerCount, merchant: merchantCount } };
  const signals = [];
  function add(name, size, expected, observed, sample, explanation) {
    if (size == null) return;
    signals.push({ name, severity: Math.round(cap(size) * 100), expected, observed, sample, explanation });
  }
  if (customerCount >= 8) {
    const z = customerStats.z;
    add("amount", z === null ? null : (Math.abs(z) - 1.5) / 5, customerStats.median, features.amount, customerStats.sampleSize, "Amount deviation in the transaction currency, scaled by the customer's median absolute deviation and interquartile range.");
    const recent = context.customerRows.filter(row => row.event >= context.event - HOUR).length;
    const expected = averageFrequency(context.customerRows.filter(row => row.event < context.event - HOUR), context.event - HOUR, HOUR);
    add("frequency", expected === null ? null : (Math.log2((recent + 2) / (expected + 1)) - .7) / 3, expected, recent + 1, customerCount, "Activity in the last hour, including this transaction, compared with the prior hourly rate.");
    add("hour", (1 - features.hour_likelihood / .13) * .45, `${(features.hour_likelihood * 100).toFixed(1)}% of history within one hour`, `${new Date(context.event).getUTCHours()}:00 UTC`, customerCount, "How often this customer transacts around the observed hour.");
    add("channel", (1 - features.channel_likelihood / .2) * .40, `${(features.channel_likelihood * 100).toFixed(1)}% of history in this channel`, features.channel_wallet ? "Wallet" : features.channel_pos ? "Virtual POS" : "Physical POS", customerCount, "Historical share of the observed channel.");
    add("device", features.new_device === null ? null : features.new_device * Math.min(.55, .15 + .035 * customerCount), features.customer_known_devices, features.new_device ? "New device" : "Known device", customerCount, "Device identity compared with the customer's recorded devices.");
    add("counterparty", features.new_counterparty === null ? null : features.new_counterparty * Math.min(.45, .10 + .02 * customerCount), features.customer_known_counterparties, features.new_counterparty ? "New counterparty" : "Known counterparty", customerCount, "Counterparty identity compared with the customer's observed counterparties.");
    add("merchant_preference", features.merchant_likelihood === null ? null : .3 * (1 - features.merchant_likelihood / .2), features.merchant_likelihood, features.new_merchant ? "New merchant" : "Known merchant", customerCount, "Observed merchant against the customer's merchant history.");
  }
  if (merchantCount >= 12) {
    const z = merchantStats.z;
    add("merchant_amount", z === null ? null : (Math.abs(z) - 2) / 8, merchantStats.median, features.amount, merchantStats.sampleSize, "Amount compared with the merchant's payments in the same currency.");
    add("merchant_activity", features.merchant_recent_rate_ratio === null ? null : (Math.log2(features.merchant_recent_rate_ratio) - .5) / 4, 1, features.merchant_recent_rate_ratio, merchantCount, "Merchant activity in the last hour relative to its earlier baseline.");
  }
  if (!signals.length) return { status: "INSUFFICIENT_HISTORY", score: null, reason: "No comparable behavior was available.", samples: { customer: customerCount, merchant: merchantCount } };
  const order = [...signals].sort((a, b) => b.severity - a.severity);
  const score = Math.round(.70 * order[0].severity + .20 * (order[1]?.severity || 0) + .10 * (order[2]?.severity || 0));
  return { status: "AVAILABLE", score, signals: order, samples: { customer: customerCount, merchant: merchantCount }, confidence: cap(Math.max(customerCount / 30, merchantCount / 45)), baseline: customerCount >= 8 ? "CUSTOMER" : "MERCHANT" };
}

export function graphSignal(explorer, result, { explain = false } = {}) {
  const features = Object.fromEntries(networkFeatures.map(name => [name, null]));
  if (!result.context) return { status: "UNAVAILABLE", score: null, features, reason: "No point-in-time transaction context." };
  const { context } = result;
  const cutoff = Math.floor(Math.min(context.event, context.cutoff) / (15 * MINUTE)) * 15 * MINUTE - 1;
  const graph = explorer.index.snapshot({ asOf: cutoff });
  const ids = [["CUSTOMER", context.customer], ["MERCHANT", context.merchant], ["DEVICE", context.device]].filter(([, id]) => id).map(([type, id]) => entityId(type, id)).filter(id => graph.nodes.has(id));
  if (!ids.length) return { status: "INSUFFICIENT_HISTORY", score: null, features, asOf: new Date(cutoff).toISOString(), reason: "No verified entity observed before the graph watermark." };
  const candidates = ids.map(id => {
    const analysis = explorer.analysis(graph, id, { metrics: false });
    return { id, analysis, risk: analysis.scores.get(id) };
  });
  candidates.sort((a, b) => Number(a.analysis.truncated) - Number(b.analysis.truncated) || b.risk.score - a.risk.score || a.id.localeCompare(b.id));
  const { id, risk, analysis } = candidates[0];
  const partial = analysis.truncated;
  const asOf = new Date(cutoff).toISOString();
  if (!partial) {
    const direct = risk.relatedFraud.filter(path => path.hops === 1).length;
    const degree = new Set([...(analysis.graph.incoming.get(id) || []).map(edge => edge.source), ...(analysis.graph.outgoing.get(id) || []).map(edge => edge.target)]).size;
    const group = analysis.membership.get(id);
    const shared = type => Math.max(0, ...risk.patterns.filter(item => item.type === type).map(item => item.entityIds.length - 1));
    Object.assign(features, {
      graph_score: risk.score, graph_direct_fraud: direct, graph_indirect_fraud: risk.relatedFraud.length - direct,
      graph_shared_device: shared("SHARED_DEVICE"), graph_shared_card: shared("SHARED_CARD"), graph_shared_ip: shared("SHARED_IP"),
      graph_risky_neighbor_ratio: degree ? direct / degree : 0, graph_component_size: analysis.graph.nodes.size,
      graph_community_size: [...analysis.membership.values()].filter(label => label === group).length,
      graph_cycle_count: analysis.cycles.filter(cycle => cycle.nodeIds.includes(id)).length,
      graph_fraud_distance: risk.relatedFraud.length ? Math.min(...risk.relatedFraud.map(path => path.hops)) : null
    });
  }
  return { status: partial ? "PARTIAL" : "AVAILABLE", score: partial ? null : risk.score, boundedScore: risk.score, features, asOf, root: id,
    reason: partial ? "Traversal was truncated. The bounded score is excluded from fusion." : null, configurationVersion: risk.configurationVersion,
    evidence: explain ? { signals: risk.signals.slice(0, 10), relatedFraud: risk.relatedFraud.slice(0, 10) } : undefined };
}
