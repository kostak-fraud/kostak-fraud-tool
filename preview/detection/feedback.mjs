import { createHash } from "node:crypto";
import { featureSchema, modelFeatures, networkFeatures } from "./features.mjs";

export const graphSchema = "detection-features-2-graph";
export const partitions = ["train", "calibration", "stack", "validation", "test"];
export const stableHash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const numeric = value => Number.isFinite(value) ? value : null;
export const namedValues = (names, from) => Object.fromEntries(names.map(name => [name, numeric(from?.[name])]));
const timestamp = value => Date.parse(value);

export function originalSnapshot(tx) {
  const detection = tx.detection;
  if (detection?.learningSnapshot) return detection.learningSnapshot;
  if (detection?.kind !== "LIVE" || !detection.features || !Number.isFinite(timestamp(detection.featureAsOf))) return null;
  const signals = detection.signals || {};
  return {
    schema: featureSchema, asOf: detection.featureAsOf, capturedAt: detection.evaluatedAt,
    features: namedValues(modelFeatures, detection.features), graph: namedValues(networkFeatures, signals.graph?.features),
    signalStatus: { graph: signals.graph?.status || "NOT_RECORDED", behavior: signals.behavior?.status || "NOT_RECORDED" },
    rule: numeric(signals.rule?.score), hardBlock: Boolean(signals.rule?.hardBlock), graphScore: numeric(signals.graph?.score),
    behavior: numeric(signals.behavior?.score), sufficiency: numeric(signals.behavior?.confidence)
  };
}

export function feedbackEntry(previous, tx, audit, { source = "VERIFIED_ANALYST", confidence } = {}) {
  if (!["DECISION", "BULK_DECISION"].includes(audit.action) || !["FRAUD", "NOT_FRAUD", "ON_HOLD"].includes(audit.detail) || !audit.actor || /^system$/i.test(audit.actor) || !Number.isFinite(timestamp(audit.createdAt))) return previous;
  if (previous?.revisions.some(item => item.auditId === audit.id)) return previous;
  const snapshot = previous?.originalFeatureSnapshot ?? originalSnapshot(tx);
  const labelConfidence = Number.isFinite(confidence) && confidence >= 0 && confidence <= 1 ? confidence : null;
  const revision = { auditId: audit.id, analyst: audit.actor, decisionAt: audit.createdAt, decision: audit.detail,
    label: audit.detail === "ON_HOLD" ? null : Number(audit.detail === "FRAUD"), source, confidence: labelConfidence };
  const revisions = [...(previous?.revisions || []), revision].sort((a, b) => a.decisionAt.localeCompare(b.decisionAt));
  const current = revisions.at(-1);
  const conflict = revisions.some(item => item.decisionAt === current.decisionAt && item.analyst !== current.analyst && item.label !== current.label);
  const validSnapshot = snapshot && [featureSchema, graphSchema].includes(snapshot.schema) && Number.isFinite(timestamp(snapshot.asOf)) && timestamp(snapshot.asOf) < timestamp(current.decisionAt) && timestamp(snapshot.capturedAt) <= timestamp(current.decisionAt);
  const { configuration, modelVersion, evaluatedAt, signals, fusion } = tx.detection || {};
  return {
    transactionId: tx.id, transactionAt: tx.occurredAt || tx.transactionDate, detectedAt: previous?.detectedAt ?? evaluatedAt ?? null,
    group: tx.graphIdentity?.customerNumber || tx.senderAccountNumber || tx.receiverAccountNumber || tx.merchantId || tx.id,
    channel: tx.channel, originalFeatureSnapshot: snapshot, originalModelVersion: previous?.originalModelVersion ?? modelVersion ?? null,
    originalDetectionConfiguration: previous?.originalDetectionConfiguration ?? configuration ?? null,
    originalPrediction: previous?.originalPrediction ?? { ml: signals?.ml?.calibratedProbability ?? null, score: fusion?.score ?? null },
    current, revisions, eligible: Boolean(validSnapshot && current.label !== null && !conflict),
    eligibility: conflict ? "CONFLICTING_REVISION" : current.label === null ? "PENDING_INVESTIGATION" : validSnapshot ? "VERIFIED" : "NO_POINT_IN_TIME_SNAPSHOT"
  };
}

export function feedbackRows(entries, options = {}) {
  return Object.values(entries).filter(entry => entry.eligible && (entry.current.source === "VERIFIED_ANALYST" || options.includeSimulated && entry.current.source === "TEST_SIMULATED")
    && (options.minConfidence == null || entry.current.confidence == null || entry.current.confidence >= options.minConfidence)).map(entry => ({
    id: entry.transactionId, observed: entry.originalFeatureSnapshot.asOf, labelAt: entry.current.decisionAt, label: entry.current.label, group: entry.group,
    channel: entry.channel, scenario: "Analyst feedback", source: entry.current.source, confidence: entry.current.confidence,
    snapshot: entry.originalFeatureSnapshot, auditId: entry.current.auditId
  }));
}

export function sanitizeHistorical(inputs) {
  if (!Array.isArray(inputs) || inputs.length > 50000) throw new Error("Provide an array of at most 50,000 verified historical rows.");
  const clean = inputs.map(row => {
    const s = row?.snapshot;
    if (row?.verified !== true || ![0, 1].includes(row.label) || typeof row.id !== "string" || !row.id.trim() || typeof row.group !== "string" || !row.group.trim()
      || ![featureSchema, graphSchema].includes(s?.schema) || !Object.hasOwn(s?.features || {}, "amount") || !row.provenance
      || !Number.isFinite(timestamp(row.observed)) || !Number.isFinite(timestamp(row.labelAt)) || timestamp(row.observed) < timestamp(s.asOf)
      || !Number.isFinite(timestamp(s.asOf)) || !Number.isFinite(timestamp(s.capturedAt)) || timestamp(s.asOf) >= timestamp(row.labelAt) || timestamp(s.capturedAt) > timestamp(row.labelAt)) throw new Error("Every historical row requires a verified label, provenance, entity ID and original feature snapshot predating the label.");
    const graph = s.signalStatus?.graph === "AVAILABLE";
    return { id: row.id, group: row.group, label: row.label, source: "HISTORICAL_VERIFIED", provenance: String(row.provenance),
      observed: new Date(row.observed).toISOString(), labelAt: new Date(row.labelAt).toISOString(), channel: row.channel, scenario: row.scenario,
      snapshot: { schema: s.schema, asOf: new Date(s.asOf).toISOString(), capturedAt: new Date(s.capturedAt).toISOString(),
        features: namedValues(modelFeatures, s.features), graph: namedValues(networkFeatures, graph ? s.graph : null),
        signalStatus: { graph: graph ? "AVAILABLE" : "UNAVAILABLE", behavior: s.signalStatus?.behavior || "UNAVAILABLE" },
        rule: numeric(s.rule), hardBlock: s.hardBlock === true, behavior: numeric(s.behavior), sufficiency: numeric(s.sufficiency), graphScore: graph ? numeric(s.graphScore) : null }
    };
  });
  return deduplicate(clean);
}

export function deduplicate(rows) {
  const unique = new Map();
  for (const row of rows) {
    if (unique.has(row.id) && stableHash(unique.get(row.id)) !== stableHash(row)) throw new Error(`Conflicting training records for ${row.id}.`);
    unique.set(row.id, row);
  }
  return [...unique.values()].sort((a, b) => a.observed.localeCompare(b.observed) || a.id.localeCompare(b.id));
}

export function temporalFeedbackSplit(rows) {
  const sorted = deduplicate(rows);
  const bounds = [.50, .65, .80, .90].map(fraction => sorted[Math.floor(sorted.length * fraction)]?.observed || "");
  const seen = new Map();
  const tagged = [];
  let excluded = 0;
  for (const row of sorted) {
    const partition = bounds.findIndex(bound => row.observed < bound);
    const index = partition === -1 ? 4 : partition;
    if (seen.has(row.group) && seen.get(row.group) !== index || index < 4 && row.labelAt >= bounds[index]) { excluded++; continue; }
    seen.set(row.group, index);
    tagged.push({ ...row, split: partitions[index] });
  }
  return { tagged, excluded };
}

export function splitCounts(rows) {
  const result = Object.fromEntries(partitions.map(name => [name, { size: 0, fraud: 0, legitimate: 0 }]));
  for (const row of rows) {
    const split = result[row.split];
    split.size++;
    split[row.label ? "fraud" : "legitimate"]++;
  }
  return result;
}

export function validateTraining(classes, minimum = 2) {
  for (const stage of partitions) {
    const split = classes[stage];
    if (!split || split.fraud < minimum || split.legitimate < minimum) throw new Error(`${stage} requires at least ${minimum} verified examples per class after time and entity grouping.`);
  }
}
