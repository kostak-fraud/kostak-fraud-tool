import test from "node:test";
import assert from "node:assert/strict";
import { AdaptiveLearning, adaptiveDataset } from "./adaptive-service.mjs";
import { feedbackEntry, feedbackRows, graphSchema, sanitizeHistorical, temporalFeedbackSplit } from "./feedback.mjs";
import { configuration, fuse } from "./fusion.mjs";
import { learningDefaults, monitorModel, populationStability, retrainingStatus, selectReviewQueue } from "./learning-policy.mjs";

const date = (day, hour = 0) => new Date(Date.UTC(2025, 0, day, hour)).toISOString();
const snapshot = { schema: graphSchema, asOf: date(2), capturedAt: date(2), features: { amount: 234 }, graph: { graph_score: 40 }, signalStatus: { graph: "AVAILABLE" }, rule: 20 };
const transaction = { id: "tx-1", channel: "WALLET", occurredAt: date(2), reviewStatus: "NOT_FRAUD", decisionBy: "System", detection: { learningSnapshot: snapshot, modelVersion: "legacy", fusion: { score: 99 }, signals: { ml: { calibratedProbability: .98 } } } };
const review = (id, detail, day, actor = "test.analyst") => ({ id, action: "DECISION", actor, createdAt: date(day), detail });

test("feedback captures original evidence and revisions and excludes system labels and model self-training", () => {
  assert.equal(feedbackEntry(undefined, transaction, review("system", "NOT_FRAUD", 3, "System")), undefined);
  assert.deepEqual(feedbackRows({}), []);
  let feedback = feedbackEntry(undefined, transaction, review("human", "NOT_FRAUD", 3), { source: "TEST_SIMULATED" });
  assert.equal(feedback.current.label, 0);
  assert.equal(feedback.originalPrediction.ml, .98);
  assert.equal(feedback.originalFeatureSnapshot, snapshot);
  assert.equal(feedbackRows({ feedback }).length, 0);
  feedback = feedbackEntry(feedback, transaction, review("change", "FRAUD", 4), { source: "TEST_SIMULATED", confidence: .8 });
  assert.equal(feedbackRows({ feedback }, { includeSimulated: true })[0].label, 1);
  assert.equal(feedbackRows({ feedback }, { includeSimulated: true, minConfidence: .9 }).length, 0);
  assert.equal(feedback.revisions.length, 2);
  assert.equal(feedbackEntry(feedback, transaction, review("change", "FRAUD", 4)), feedback);
  feedback = feedbackEntry(feedback, transaction, review("hold", "ON_HOLD", 5));
  assert.equal(feedback.eligible, false);
  assert.equal(feedback.revisions.length, 3);
  const leak = feedbackEntry(null, { ...transaction, detection: { learningSnapshot: { ...snapshot, capturedAt: date(4) } } }, review("early", "FRAUD", 3));
  assert.equal(leak.eligibility, "NO_POINT_IN_TIME_SNAPSHOT");
});

test("historical verification validates cutoff, removes graph fields of partial analyses and rejects conflicts", () => {
  const common = { verified: true, provenance: "TEST_FIXTURE", id: "historical-test", label: 1, group: "customer-test", observed: date(2), labelAt: date(3), snapshot: { ...snapshot, signalStatus: { graph: "PARTIAL" } } };
  assert.equal(sanitizeHistorical([common, common]).length, 1);
  assert.equal(sanitizeHistorical([common])[0].snapshot.graph.graph_score, null);
  assert.throws(() => sanitizeHistorical([{ ...common, labelAt: date(1) }]), /predating/);
  assert.throws(() => sanitizeHistorical([common, { ...common, label: 0 }]), /Conflicting/);
});

test("temporal grouping purges customer and label leakage; adaptive versions and class bounds are reproducible", () => {
  const rows = Array.from({ length: 50 }, (_, i) => ({ id: `${i}`, group: `${i === 39 ? 4 : i}`, observed: date(i + 1), labelAt: date(i + 1, 1), label: i % 2 }));
  rows[2].labelAt = date(50);
  const { tagged, excluded } = temporalFeedbackSplit(rows);
  assert.equal(tagged.some(row => row.id === "39" || row.id === "2"), false);
  assert.equal(excluded, 2);
  const cfg = { ...learningDefaults, minimumClass: 2 };
  const first = adaptiveDataset({ size: 600, seed: 500, fraudRate: .1 }, cfg);
  assert.deepEqual(first.metadata, adaptiveDataset({ size: 600, seed: 500, fraudRate: .1 }, cfg).metadata);
  assert.notEqual(first.metadata.id, adaptiveDataset({ size: 600, seed: 501, fraudRate: .1 }, cfg).metadata.id);
  const names = ["train", "calibration", "stack", "validation", "test"];
  for (let i = 1; i < names.length; i++) assert.ok(first.metadata.splits[names[i - 1]].to < first.metadata.splits[names[i]].from);
  assert.throws(() => adaptiveDataset({ size: 600, seed: 500, fraudRate: .005 }, cfg), /requires at least/);
});

test("learned fusion retains hard blocks, uses saved mode thresholds and preserves rules-only", () => {
  const settings = configuration({ mode: "FULL_HYBRID", method: "LEARNED", thresholds: { FULL_HYBRID_LEARNED: { review: 12, block: null } } });
  const before = { rule: { status: "AVAILABLE", score: 20, hardBlock: false }, learned: { status: "AVAILABLE", score: 90.12 } };
  const outcome = fuse(before, settings);
  assert.equal(outcome.method, "LEARNED");
  assert.equal(outcome.decision, "REVIEW");
  assert.equal(outcome.policy.block, null);
  assert.equal(fuse({ ...before, rule: { ...before.rule, hardBlock: true } }, settings).decision, "BLOCK");
  assert.equal(fuse(before, settings, "RULE_ONLY").score, 20);
  assert.equal(fuse({ ...before, learned: null }, settings).fallbackUsed, "MANUAL_FUSION");
});

test("active learning uses disagreements and low risk random audit without modifying decisions", () => {
  const cases = Array.from({ length: 30 }, (_, i) => ({ ...transaction, id: `test-${i}`, channel: i < 20 ? "WALLET" : "POS", riskScore: i * 2,
    detection: { ...transaction.detection, fusion: { score: i * 2 }, signals: { ml: { score: 50, calibratedProbability: .5 }, anomaly: { score: 91 } } } }));
  const result = selectReviewQueue(cases, { "test-8": { current: { label: 0 } } }, learningDefaults, { limit: 12, date: "2025-01-01" });
  assert.ok(result.some(row => row.method === "RANDOM_AUDIT" && row.score < 40));
  assert.ok(result.some(row => row.method === "UNCERTAINTY" && row.uncertainty === 1));
  assert.ok(!result.some(row => row.id === "test-8"));
  assert.equal(new Set(result.map(row => row.id)).size, result.length);
  assert.ok(cases.every(tx => tx.reviewStatus === "NOT_FRAUD"));
});

test("drift monitors observed populations and scheduler requires sufficient fresh eligible data", async () => {
  const reference = { edges: [.5], counts: [15, 15, 0] };
  assert.equal(populationStability([...Array(15).fill(0), ...Array(15).fill(1)], reference), 0);
  assert.ok(populationStability(Array(30).fill(null), reference) > .25);
  const now = Date.parse(date(19));
  const recent = Array.from({ length: 40 }, () => ({ ...transaction, detection: { ...transaction.detection, learningSnapshot: { ...snapshot, features: { amount: 3 } } } }));
  const data = monitorModel({ reference: { amount: reference }, dataset: { id: "reference-test" } }, recent, {}, { ...learningDefaults, minimumDriftRows: 20 }, now);
  assert.equal(data.status, "SIGNIFICANT");
  assert.equal(data.conceptDrift, "Unconfirmed");
  const rows = Array.from({ length: 22 }, (_, i) => ({ auditId: `${i}`, label: i % 2, labelAt: date(18) }));
  const cfg = { ...learningDefaults, automatic: true, minimumLabels: 20, newLabels: 20 };
  assert.equal(retrainingStatus(rows, [], cfg, data, now).ready, true);
  assert.equal(retrainingStatus(rows, [{ adaptive: true, status: "FAILED", startedAt: date(19) }], cfg, data, now).ready, false);
  const tested = {
    data: { config: cfg, jobs: [], feedback: {} }, state: { modelVersion: null }, rows: () => rows,
    service: { versions: new Map(), state: { transactions: [] }, startTraining: async input => input }, dataset: async input => ({ id: input.source })
  };
  const scheduled = await AdaptiveLearning.prototype.tick.call(tested, now);
  assert.equal(scheduled.datasetId, "COMBINED");
  assert.ok(scheduled.trigger.includes("NEW_LABEL_COUNT"));
});
