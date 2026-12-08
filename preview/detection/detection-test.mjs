import test from "node:test";
import assert from "node:assert/strict";
import { GraphIndex } from "../graph/model.mjs";
import { NetworkExplorer } from "../graph/explorer.mjs";
import { generateDataset } from "./dataset.mjs";
import { FeatureHistory, behavior, graphSignal, modelFeatures, networkFeatures } from "./features.mjs";
import { configuration, fuse } from "./fusion.mjs";
import { averagePrecision, compareConfigurations } from "./experiments.mjs";

const time = offset => new Date(Date.UTC(2024, 0, 1) + offset * 60000).toISOString();
const transaction = (id, occurred, observed, fields = {}) => ({ id, channel: "WALLET", transactionType: "WALLET_TRANSFER", transactionDate: time(occurred), graphRecordedAt: time(observed), senderAccountNumber: "A", receiverAccountNumber: "B", currency: "TRY", amount: 500, ...fields });
const decision = (transactionId, created, detail = "FRAUD") => ({ id: `${transactionId}-${created}`, transactionId, createdAt: time(created), detail, action: "DECISION", actor: "analyst.one" });
const state = (transactions, audits = []) => ({ transactions, audits, personalCustomers: [] });

test("temporal windows exclude the subject, future events, late observations and later analyst decisions", () => {
  const current = transaction("subject", 90, 100, { groundTruthFraud: true, riskScore: 100, reviewStatus: "FRAUD", graphIdentity: { deviceId: "NEW" } });
  const past = transaction("past", 85, 86, { observedOutcome: "FAILED", amount: 90, graphIdentity: { deviceId: "KNOWN" } });
  const stored = state([past, current, transaction("outside-window", 80, 81, { observedOutcome: "SUCCESS", amount: 120 }),
    transaction("late", 89, 101, { amount: 10000 }), transaction("future-event", 92, 93, { amount: 10000 })], [decision("past", 120), decision("subject", 101)]);
  const history = new FeatureHistory(stored);
  const before = history.extract(current);
  assert.deepEqual(Object.keys(before.features).sort(), [...modelFeatures].sort());
  assert.equal(before.features.m05_count, 1);
  assert.equal(before.features.m05_failed, 1);
  assert.equal(before.features.m15_sum, 210);
  assert.equal(before.features.new_device, 1);
  assert.equal(before.features.customer_confirmed_fraud_count, 0);
  assert.deepEqual(history.extract({ ...current, groundTruthFraud: false, scenario: "fund_flow", decisionBy: "System", paymentBlocked: false }, { asOf: Date.parse(time(130)) }).features, before.features);
  assert.equal(history.extract(current, { asOf: Date.parse(time(99)) }).status, "UNAVAILABLE");
  stored.audits.push(decision("past", 95));
  assert.equal(history.extract(current).features.customer_confirmed_fraud_count, 1);
});

test("cold-start is explicit and a robust behavioral profile compares like currencies", () => {
  const current = transaction("subject", 700, 700, { amount: 2200 });
  const cold = new FeatureHistory(state([])).extract(current);
  assert.equal(cold.features.amount_robust_z, null);
  assert.equal(behavior(cold).status, "INSUFFICIENT_HISTORY");
  const history = Array.from({ length: 12 }, (_, index) => transaction(`p${index}`, index * 30, index * 30, { amount: 100 + index * 2 }));
  history.push(transaction("different-currency", 420, 421, { currency: "USD", amount: 30000 }));
  const extracted = new FeatureHistory(state(history)).extract(current);
  assert.equal(extracted.features.history_median, 111);
  const signals = behavior(extracted);
  assert.equal(signals.status, "AVAILABLE");
  assert.equal(signals.signals.find(item => item.name === "amount").severity, 100);
  assert.equal(signals.samples.customer, 13);
});

test("graph signal uses the existing as-of risk engine and excludes future-confirmed evidence", () => {
  const current = transaction("subject", 70, 70);
  const past = transaction("past", 17, 17);
  const source = state([past, current], [decision("past", 64)]);
  const history = new FeatureHistory(source);
  const explorer = new NetworkExplorer(new GraphIndex(() => source));
  const result = graphSignal(explorer, history.extract(current));
  assert.equal(result.status, "AVAILABLE");
  assert.equal(result.features.graph_direct_fraud, 0);
  assert.equal(result.features.graph_fraud_distance, null);
  assert.equal(Object.keys(result.features).length, networkFeatures.length);
  source.audits.push(decision("past", 38));
  const withAudit = graphSignal(explorer, history.extract(current), { explain: true });
  assert.equal(withAudit.features.graph_direct_fraud, 1);
  assert.equal(withAudit.evidence.relatedFraud[0].transactionId, "past");
});

test("seeded synthetic datasets keep labels separate and customer cohorts chronological and disjoint", () => {
  const a = generateDataset({ size: 600, seed: 42 });
  const b = generateDataset({ size: 600, seed: 42 });
  assert.deepEqual(a, b);
  assert.notEqual(a.metadata.id, generateDataset({ size: 600, seed: 43 }).metadata.id);
  const types = Object.values(a.metadata.splits);
  assert.deepEqual(types.map(item => item.size), [360, 120, 120]);
  assert.ok(types.every(item => item.fraud > 0 && item.legitimate > 0));
  assert.ok(types[0].to < types[1].from && types[1].to < types[2].from);
  assert.equal(new Set(a.transactions.map(row => row.id)).size, a.transactions.length);
  const markers = new Map(a.annotations.map(row => [row.id, row]));
  const cohorts = new Map();
  for (const row of a.transactions) {
    assert.equal(Object.keys(row).some(key => /label|ground|scenario/i.test(key)), false);
    const identity = row.graphIdentity.customerNumber;
    const split = markers.get(row.id).split;
    assert.ok(!cohorts.has(identity) || cohorts.get(identity) === split);
    cohorts.set(identity, split);
  }
});

test("fusion accounts for missing signals, caps overlapping evidence and preserves hard blocks", () => {
  const signals = { rule: { status: "AVAILABLE", score: 100, hardBlock: true }, ml: { status: "AVAILABLE", score: 4 }, graph: { status: "PARTIAL", boundedScore: 99, score: null }, behavior: { status: "AVAILABLE", score: 44 }, anomaly: { status: "UNAVAILABLE", score: null } };
  const result = fuse(signals, configuration({ mode: "FULL_HYBRID" }));
  assert.deepEqual(result.missing, ["anomaly", "graph"]);
  assert.equal(result.decision, "BLOCK");
  assert.ok(result.score < 90);
  assert.ok(Math.abs(result.exactScore - Object.values(result.contributions).reduce((sum, item) => sum + item.contribution, 0)) < 1e-9);
  assert.ok(Object.values(result.contributions).every(item => item.weight >= 0 && item.weight <= 1));
  assert.equal(fuse(signals, configuration({ mode: "FULL_HYBRID", fallback: "RULE_ONLY" })).decisionMode, "RULE_ONLY");
  const missing = fuse({ rule: { status: "AVAILABLE", score: 19, hardBlock: false } }, configuration({ mode: "ML_ONLY" }));
  assert.equal(missing.decisionMode, "RULE_ONLY");
  assert.equal(missing.score, 19);
  assert.throws(() => configuration({ review: 70, block: 60 }), /Thresholds/);
});

test("ranking metrics group tied scores and evaluate each mode with one shared alert budget", () => {
  assert.equal(averagePrecision([{ score: 4, label: 1 }, { score: 4, label: 0 }]), .5);
  const rows = [100, 80, 15, 1].map((score, i) => ({ id: `tx-${i}`, label: i % 2 === 0 ? 1 : 0, signals: { rule: { status: "AVAILABLE", score, hardBlock: score === 100 } }, ms: { rule: 1, features: 3 } }));
  const report = compareConfigurations(rows, configuration(), .25);
  assert.equal(report.length, 6);
  assert.ok(report.every(item => item.k === 1 && item.precisionAtK === 1));
  assert.equal(report[0].alerts, 2);
  assert.equal(report[0].falsePositive, 1);
  assert.equal(report[0].falseNegative, 1);
});
