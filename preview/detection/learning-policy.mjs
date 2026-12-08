import { stableHash, numeric } from "./feedback.mjs";

const day = 86400000;
const hashFraction = key => parseInt(stableHash(key).slice(0, 8), 16) / 2 ** 32;
const entropy = p => p > 0 && p < 1 ? -(p * Math.log2(p) + (1 - p) * Math.log2(1 - p)) : 0;
export const learningDefaults = {
  automatic: false, newLabels: 40, newFraud: 8, intervalHours: 168, cooldownMinutes: 30,
  minimumLabels: 100, minimumClass: 5, minConfidence: 0, datasetSize: 10000, fraudRate: .03,
  uncertaintyShare: .50, diversityShare: .30, driftThreshold: .25, minimumDriftRows: 100,
  maturityHours: 24, degradationDrop: .10, shadowVersion: null, shadowRate: .20
};

export function learningConfig(input, prior = learningDefaults) {
  const config = { ...prior };
  const ranges = {
    newLabels: [1, 50000, true], newFraud: [1, 50000, true], intervalHours: [1, 8760], cooldownMinutes: [1, 1440],
    minimumLabels: [20, 50000, true], minimumClass: [2, 1000, true], minConfidence: [0, 1], datasetSize: [600, 50000, true],
    fraudRate: [.005, .35], uncertaintyShare: [0, 1], diversityShare: [0, 1], driftThreshold: [.10, 5], minimumDriftRows: [20, 50000, true],
    maturityHours: [0, 8760], degradationDrop: [.01, 1], shadowRate: [0, 1]
  };
  for (const [key, value] of Object.entries(input || {})) {
    if (key === "automatic") { if (typeof value !== "boolean") throw new Error("Invalid automatic setting."); }
    else if (key === "shadowVersion") { if (value !== null && !/^model-[a-z0-9-]{16,64}$/.test(value)) throw new Error("Invalid shadow version."); }
    else {
      const policy = ranges[key];
      if (!policy || !Number.isFinite(value) || value < policy[0] || value > policy[1] || policy[2] && !Number.isInteger(value)) throw new Error(`Invalid setting ${key}.`);
    }
    config[key] = value;
  }
  if (config.uncertaintyShare + config.diversityShare > 1) throw new Error("Uncertainty and diversity shares must sum to at most 1.");
  return config;
}

export function calibratedUncertainty(ml) {
  const p = numeric(ml?.calibratedProbability);
  return p === null ? null : entropy(p);
}

export function selectReviewQueue(transactions, feedback, config, { limit = 18, date = new Date().toISOString().slice(0, 10) } = {}) {
  const candidates = transactions.slice(-2500).filter(tx => {
    const review = feedback[tx.id]?.current;
    if (review) return review.label === null;
    return tx.reviewStatus !== "FRAUD" && (tx.reviewStatus !== "NOT_FRAUD" || tx.decisionBy === "System");
  });
  const frequencies = new Map();
  const decorated = candidates.map(tx => {
    const record = tx.detection;
    const snapshot = record?.learningSnapshot;
    const scores = record?.signals || {};
    const amount = snapshot?.features.amount ?? tx.amount ?? 0;
    const cluster = `${tx.channel}|${Math.floor(Math.log10(Math.max(1, amount)))}|${snapshot?.features.new_device ?? "?"}|${snapshot?.features.new_merchant ?? "?"}`;
    frequencies.set(cluster, (frequencies.get(cluster) || 0) + 1);
    const uncertainty = calibratedUncertainty(scores.ml);
    const observed = [snapshot?.rule, snapshot?.behavior, snapshot?.graphScore, scores.ml?.score, scores.anomaly?.score].filter(Number.isFinite);
    const disagreement = observed.length >= 2 ? (Math.max(...observed) - Math.min(...observed)) / 100 : 0;
    const anomalyConflict = (scores.anomaly?.score ?? 0) >= 80 && uncertainty !== null && uncertainty >= .65;
    const graphConflict = (snapshot?.graphScore ?? 0) >= 65 && Number.isFinite(scores.ml?.score) && scores.ml.score <= 35;
    const unusual = Math.min(1, Math.abs(snapshot?.features.amount_robust_z || 0) / 6);
    const score = record?.fusion.score ?? tx.riskScore ?? 0;
    const reasons = [];
    if (uncertainty !== null && uncertainty > .5) reasons.push("Calibrated classifier uncertainty");
    if (disagreement > .3) reasons.push("Detector disagreement");
    if (anomalyConflict) reasons.push("High anomaly score and uncertain classifier");
    if (graphConflict) reasons.push("Graph risk conflicts with classifier");
    if (unusual > .5) reasons.push("Unusual amount relative to the customer profile");
    return { id: tx.id, cluster, channel: tx.channel, score, uncertainty, reasons, priority: .75 * (uncertainty ?? 0) + .25 * disagreement + .15 * anomalyConflict + .15 * graphConflict, unusual, audit: hashFraction([date, tx.id]) };
  });
  const n = Math.min(limit, decorated.length);
  const quota = [Math.floor(n * config.uncertaintyShare), Math.floor(n * config.diversityShare)];
  const auditCount = n - quota[0] - quota[1];
  const result = [];
  const used = new Set();
  const selectedClusters = new Set();
  function take(source, count, method, reason, uniqueCluster = false) {
    let added = 0;
    for (const row of source) {
      if (added >= count) break;
      if (used.has(row.id) || uniqueCluster && selectedClusters.has(row.cluster)) continue;
      used.add(row.id); selectedClusters.add(row.cluster); added++;
      result.push({ id: row.id, channel: row.channel, score: row.score, uncertainty: row.uncertainty, method, reasons: [...row.reasons, reason] });
    }
  }
  take(decorated.filter(row => row.score < 40).sort((a, b) => a.audit - b.audit), auditCount, "RANDOM_AUDIT", "Deterministic daily sample from unverified low-risk transactions");
  const diversity = [...decorated].sort((a, b) => (1 / frequencies.get(b.cluster) + b.unusual * .25) - (1 / frequencies.get(a.cluster) + a.unusual * .25) || a.audit - b.audit);
  take(diversity, quota[1], "DIVERSITY", "Infrequent channel, amount band and novelty profile", true);
  const targeted = decorated.filter(row => row.priority > 0).sort((a, b) => b.priority - a.priority || a.audit - b.audit);
  take(targeted, quota[0], "UNCERTAINTY", "Prioritized by calibrated uncertainty or conflicting evidence");
  take(diversity, n - result.length, "DIVERSITY", "Additional coverage of represented behavior profiles");
  return result;
}

export function populationStability(values, reference) {
  const counts = Array(reference.edges.length + 2).fill(0);
  for (const value of values) {
    const index = Number.isFinite(value) ? reference.edges.findIndex(edge => value < edge) : counts.length - 1;
    counts[index === -1 ? counts.length - 2 : index]++;
  }
  const n = values.length + counts.length * .5;
  const prior = reference.counts.reduce((sum, value) => sum + value, 0) + counts.length * .5;
  return counts.reduce((psi, count, index) => {
    const current = (count + .5) / n;
    const baseline = (reference.counts[index] + .5) / prior;
    return psi + (current - baseline) * Math.log(current / baseline);
  }, 0);
}

export function monitorModel(model, transactions, feedback, config, now = Date.now()) {
  const reference = model?.reference;
  const measuredAt = new Date(now).toISOString();
  const windowDays = 30;
  const windowStart = new Date(now - day * windowDays).toISOString();
  if (!reference) return { status: "NO_REFERENCE", measuredAt, sampleSize: 0, windowDays, recommendedAction: "Train a model with a saved feature reference." };
  const recent = transactions.filter(tx => {
    const at = Date.parse(tx.detection?.learningSnapshot?.asOf);
    return at >= now - day * windowDays && at <= now;
  });
  if (recent.length < config.minimumDriftRows) return { status: "INSUFFICIENT", measuredAt, sampleSize: recent.length, windowDays, referenceDataset: model.dataset.id, recommendedAction: "Collect more transactions before assessing drift." };
  const id = model.version;
  const prediction = tx => id && tx.detection.modelVersion === id ? tx.detection.signals?.ml?.score : id && tx.detection.shadow?.modelVersion === id ? tx.detection.shadow.mlScore : null;
  const mapping = { WALLET: 0, POS: 1, PHYSICAL_POS: 2 };
  const values = (tx, key) => key === "$score" ? prediction(tx) : key === "$channel" ? mapping[tx.channel] : tx.detection.learningSnapshot?.features[key] ?? tx.detection.learningSnapshot?.graph[key];
  const found = [];
  for (const [key, baseline] of Object.entries(reference)) {
    const column = recent.map(tx => values(tx, key));
    const known = column.filter(Number.isFinite).length;
    if (key === "$score" && known < config.minimumDriftRows) continue;
    const psi = populationStability(column, baseline);
    const refTotal = baseline.counts.reduce((sum, value) => sum + value, 0);
    const missingRate = 1 - known / recent.length;
    const missingChange = missingRate - baseline.counts.at(-1) / refTotal;
    if (psi >= .10 || Math.abs(missingChange) >= .10) found.push({ feature: key, kind: key === "$score" ? "PREDICTION" : key === "$channel" ? "POPULATION" : "FEATURE", psi, missingRate, missingChange, severity: psi >= config.driftThreshold ? "SIGNIFICANT" : "WATCH" });
  }
  found.sort((a, b) => b.psi - a.psi);
  const ready = recent.flatMap(tx => {
    const current = feedback[tx.id]?.current;
    const score = prediction(tx);
    return current?.source === "VERIFIED_ANALYST" && current.label !== null && Number.isFinite(score) && Date.parse(current.decisionAt) <= now - config.maturityHours * 3600000 ? [{ score, label: current.label }] : [];
  });
  const positives = ready.filter(row => row.label).length;
  let performance = { status: "INSUFFICIENT_MATURE_LABELS", samples: ready.length, positive: positives };
  if (ready.length >= config.minimumDriftRows && positives >= config.minimumClass && ready.length - positives >= config.minimumClass) {
    const threshold = model.supervised.threshold * 100;
    const tp = ready.filter(row => row.label && row.score >= threshold).length;
    const fp = ready.filter(row => !row.label && row.score >= threshold).length;
    const f1 = 2 * tp / Math.max(1, tp + fp + positives);
    performance = { status: model.supervised.f1 - f1 >= config.degradationDrop ? "DEGRADATION" : "STABLE", samples: ready.length, positive: positives, f1, referenceF1: model.supervised.f1 };
  }
  const significant = found.some(row => row.severity === "SIGNIFICANT");
  return { status: significant ? "SIGNIFICANT" : found.length ? "WATCH" : "STABLE", measuredAt, windowStart, windowDays, sampleSize: recent.length, referenceDataset: model.dataset.id, metric: "PSI", features: found, performance,
    conceptDrift: performance.status === "DEGRADATION" ? "Potential concept drift on reviewed transactions" : "Unconfirmed", recommendedAction: significant ? "Review the affected populations and collect verified outcomes." : "Continue monitoring." };
}

export function retrainingStatus(rows, jobs, cfg, drift, now = Date.now()) {
  const last = [...jobs].reverse().find(job => job.status === "COMPLETED" && job.adaptive);
  const latestAttempt = [...jobs].reverse().find(job => job.adaptive);
  const after = Date.parse(last?.feedbackCutoff || last?.startedAt) || 0;
  const newer = rows.filter(row => Date.parse(row.labelAt) > after);
  const fraud = rows.filter(row => row.label === 1).length;
  const legitimate = rows.length - fraud;
  const newFraud = newer.filter(row => row.label === 1).length;
  const triggers = [];
  if (newer.length >= cfg.newLabels) triggers.push("NEW_LABEL_COUNT");
  if (newFraud >= cfg.newFraud) triggers.push("NEW_FRAUD_COUNT");
  if (last && now >= Date.parse(last.startedAt) + cfg.intervalHours * 3600000) triggers.push("TIME_INTERVAL");
  if (drift.status === "SIGNIFICANT") triggers.push("DATA_DRIFT");
  if (drift.performance?.status === "DEGRADATION") triggers.push("PERFORMANCE_DEGRADATION");
  const next = Math.max(now, (Date.parse(latestAttempt?.startedAt) || 0) + cfg.cooldownMinutes * 60000);
  const sufficient = rows.length >= cfg.minimumLabels && fraud >= cfg.minimumClass && legitimate >= cfg.minimumClass;
  return { ready: cfg.automatic && sufficient && newer.length > 0 && triggers.length > 0 && next <= now && !jobs.some(job => job.status === "RUNNING"), sufficient, triggers,
    available: { fraud, legitimate }, newer: { total: newer.length, fraud: newFraud }, lastTrainingAt: last?.completedAt ?? null,
    nextEligibleAt: new Date(next).toISOString(), datasetChanges: newer.length, pending: jobs.some(job => job.status === "RUNNING") };
}

export function shadowSample(id, rate) { return hashFraction(["shadow", id]) < rate; }
