import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { generateDataset } from "./dataset.mjs";
import { featureSchema, modelFeatures, networkFeatures } from "./features.mjs";
import { deduplicate, feedbackEntry, feedbackRows, graphSchema, originalSnapshot, partitions, sanitizeHistorical, splitCounts, stableHash, temporalFeedbackSplit, validateTraining } from "./feedback.mjs";
import { calibratedUncertainty, learningConfig, learningDefaults, monitorModel, retrainingStatus, selectReviewQueue, shadowSample } from "./learning-policy.mjs";

export const objectives = { objective: "MAX_F1", beta: 2, minPrecision: .75, maxFpr: .03, falsePositiveCost: 1, falseNegativeCost: 8 };
export function thresholdOptions(input = {}) {
  const result = { ...objectives, ...input };
  if (!["MAX_F1", "MAX_F_BETA", "MAX_RECALL", "MIN_PRECISION", "MAX_FPR", "FIXED_BUDGET", "COST_SENSITIVE"].includes(result.objective)) throw new Error("Unknown threshold objective.");
  for (const [key, lo, hi] of [["beta", .1, 20], ["minPrecision", .01, 1], ["maxFpr", 0, 1], ["falsePositiveCost", .01, 10000], ["falseNegativeCost", .01, 10000]]) {
    if (!Number.isFinite(result[key]) || result[key] < lo || result[key] > hi) throw new Error(`Invalid ${key}.`);
  }
  return result;
}

export function versionFeatures(record) {
  return record?.featureSchema === graphSchema ? [...modelFeatures, ...networkFeatures] : modelFeatures;
}

function profileCounts(dataset, feedback) {
  const counts = splitCounts(feedback);
  for (const name of partitions) {
    const synthetic = dataset?.metadata.splits[name];
    if (synthetic) for (const field of ["size", "fraud", "legitimate"]) counts[name][field] += synthetic[field];
    const times = feedback.filter(row => row.split === name).map(row => row.observed);
    if (synthetic?.from) times.push(synthetic.from, synthetic.to);
    times.sort();
    counts[name].from = times[0]; counts[name].to = times.at(-1);
  }
  return counts;
}

export function adaptiveDataset(input, cfg, verified = []) {
  const source = input.source || "SYNTHETIC";
  if (!["SYNTHETIC", "VERIFIED_ANALYST", "COMBINED", "HISTORICAL_VERIFIED"].includes(source)) throw new Error("Unknown training dataset source.");
  let feedback = [];
  let excluded = 0;
  if (source === "HISTORICAL_VERIFIED") feedback = sanitizeHistorical(input.rows);
  if (["VERIFIED_ANALYST", "COMBINED"].includes(source)) feedback = deduplicate(verified);
  if (source !== "SYNTHETIC") {
    if (feedback.length < cfg.minimumLabels || feedback.filter(row => row.label).length < cfg.minimumClass || feedback.filter(row => !row.label).length < cfg.minimumClass) {
      throw new Error(`At least ${cfg.minimumLabels} eligible records and ${cfg.minimumClass} examples per class are required.`);
    }
  }
  let synthetic = null;
  if (source === "COMBINED") {
    const referenceRows = feedback.map(row => Date.parse(row.labelAt));
    const start = new Date(Math.max(...referenceRows) + 86400000).toISOString();
    synthetic = generateDataset({ ...input, adaptive: true, start });
    feedback = feedback.map(row => ({ ...row, split: "train" }));
  } else if (source === "SYNTHETIC") synthetic = generateDataset({ ...input, adaptive: true });
  else ({ tagged: feedback, excluded } = temporalFeedbackSplit(feedback));
  const splits = profileCounts(synthetic, feedback);
  validateTraining(splits, cfg.minimumClass);
  const config = { ...(synthetic?.metadata.config || { seed: 0, version: "feedback-1" }), source, featureSchema: graphSchema };
  const hash = stableHash([source, synthetic?.metadata.id, feedback]);
  const id = synthetic && source === "SYNTHETIC" ? synthetic.metadata.id : `dataset-${hash.slice(0, 20)}`;
  const size = Object.values(splits).reduce((sum, row) => sum + row.size, 0);
  const fraud = Object.values(splits).reduce((sum, row) => sum + row.fraud, 0);
  const distribution = { ...synthetic?.metadata.distribution };
  for (const row of feedback) distribution[row.source] = (distribution[row.source] || 0) + 1;
  return { metadata: { id, config, distribution, splits, size, fraud, source, adaptive: true, minimumClass: cfg.minimumClass, featureSchema: graphSchema,
    feedbackSamples: feedback.length, feedbackExcluded: excluded, containsSimulatedFeedback: feedback.some(row => row.source === "TEST_SIMULATED"),
    syntheticTest: !!synthetic, selectionBias: feedback.length ? "Reviewed transactions are a selected population. Unreviewed transactions are excluded." : null },
  transactions: synthetic?.transactions || [], annotations: synthetic?.annotations || [], audits: synthetic?.audits || [], personalCustomers: [], feedback };
}

export class AdaptiveLearning {
  constructor(service) {
    this.service = service;
    this.state = service.state.detection;
    this.state.learning ||= { config: { ...learningDefaults }, feedback: {}, jobs: [] };
    this.data = this.state.learning;
    this.feedbackSource = process.env.KOSTAK_SIMULATED_FEEDBACK === "1" ? "TEST_SIMULATED" : "VERIFIED_ANALYST";
    const transactions = new Map(service.state.transactions.map(tx => [tx.id, tx]));
    for (const audit of service.state.audits) {
      const tx = transactions.get(audit.transactionId);
      if (tx) this.record(tx, audit);
    }
    this.canRun = false;
    this.timer = setInterval(() => this.tick().catch(error => { this.lastSchedulingError = error.message; }), 30000);
    this.timer.unref();
  }

  record(tx, audit, confidence) {
    const previous = Object.hasOwn(this.data.feedback, tx.id) ? this.data.feedback[tx.id] : undefined;
    const source = /^(synthetic|simulation)[.:-]/i.test(audit.actor || "") ? "TEST_SIMULATED" : this.feedbackSource;
    const next = feedbackEntry(previous, tx, audit, { source, confidence });
    if (next && next !== previous) this.data.feedback[tx.id] = next;
    return next;
  }

  rows(includeSimulated = false) {
    return feedbackRows(this.data.feedback, { includeSimulated, minConfidence: this.data.config.minConfidence });
  }

  info(tx) {
    const latest = this.data.feedback[tx.id];
    return { eligibleSnapshot: !!originalSnapshot(tx), status: latest?.eligibility || "UNREVIEWED", label: latest?.current.label ?? null,
      source: latest?.current.source ?? null, revisions: latest?.revisions.length ?? 0, decisionAt: latest?.current.decisionAt ?? null,
      uncertainty: calibratedUncertainty(tx.detection?.signals?.ml) };
  }

  async dataset(input) {
    const simulated = input.includeSimulated === true;
    if (simulated && this.feedbackSource !== "TEST_SIMULATED") throw new Error("Simulated reviews are allowed only in the isolated test data store.");
    return this.service.persistDataset(adaptiveDataset(input, this.data.config, this.rows(simulated)));
  }

  async saveConfig(input) {
    const config = learningConfig(input, this.data.config);
    if (config.shadowVersion) await this.service.model(config.shadowVersion);
    this.data.config = config;
    await this.service.save();
    return config;
  }

  status() {
    const active = this.service.versions.get(this.state.modelVersion);
    const drift = monitorModel(active, this.service.state.transactions, this.data.feedback, this.data.config);
    const all = Object.values(this.data.feedback);
    const status = retrainingStatus(this.rows(), this.data.jobs, this.data.config, drift);
    return { configuration: this.data.config, verified: { ...status.available, tracked: all.length, excluded: all.filter(row => !row.eligible).length, simulated: all.filter(row => row.current.source === "TEST_SIMULATED").length },
      status, drift, recentFeedback: all.slice(-15).reverse().map(row => ({ id: row.transactionId, eligibility: row.eligibility, ...row.current })), jobs: this.data.jobs.slice(-20).reverse(),
      champion: this.state.modelVersion, schedulerError: this.lastSchedulingError ?? null };
  }

  queue() { return selectReviewQueue(this.service.state.transactions, this.data.feedback, this.data.config); }

  async tick(clock = Date.now()) {
    if (this.canRun || !this.data.config.automatic) return null;
    this.canRun = true;
    try {
      const rows = this.rows();
      const active = this.service.versions.get(this.state.modelVersion);
      const drift = monitorModel(active, this.service.state.transactions, this.data.feedback, this.data.config, clock);
      const status = retrainingStatus(rows, this.data.jobs, this.data.config, drift, clock);
      if (!status.ready) { this.lastSchedulingError = null; return null; }
      const seed = parseInt(stableHash(rows.map(row => row.auditId)).slice(0, 8), 16);
      const dataset = await this.dataset({ source: "COMBINED", size: this.data.config.datasetSize, fraudRate: this.data.config.fraudRate, seed });
      const job = await this.service.startTraining({ datasetId: dataset.id, variant: "GRAPH_ENRICHED", trigger: status.triggers });
      this.lastSchedulingError = null;
      return job;
    } finally { this.canRun = false; }
  }

  async shadow(tx, result) {
    const { shadowVersion, shadowRate } = this.data.config;
    if (!shadowVersion || shadowVersion === result.modelVersion || !result.learningSnapshot || !shadowSample(tx.id, shadowRate)) return null;
    const model = this.service.versions.get(shadowVersion);
    if (!model) return null;
    const snapshot = result.learningSnapshot;
    try {
      const start = performance.now();
      const [prediction] = await this.service.client.send({ operation: "predict", version: shadowVersion, schema: model.featureSchema || featureSchema,
        vectors: [versionFeatures(model).map(name => snapshot.features[name] ?? snapshot.graph[name] ?? null)], requested: ["ml", "anomaly"],
        fusion: fusionInput(tx.channel, snapshot, this.state.configuration.separateGraph) });
      return { modelVersion: shadowVersion, mlScore: prediction.ml.score, anomalyScore: prediction.anomaly.score, learnedScore: prediction.learned?.score ?? null,
        elapsedMs: performance.now() - start, scoredAt: new Date().toISOString(), decisionChanged: false };
    } catch (error) { return { modelVersion: shadowVersion, status: "UNAVAILABLE", reason: error.message, decisionChanged: false }; }
  }

  async dataFile(id) { return JSON.parse(await readFile(join(this.service.root, "datasets", id, "dataset.json"), "utf8")); }
}

export function fusionInput(channel, snapshot, separateGraph) {
  return { includeSeparateGraph: separateGraph !== false, channels: [channel], signals: [[snapshot.rule, snapshot.behavior, snapshot.graphScore, snapshot.sufficiency, Number(snapshot.signalStatus.graph === "AVAILABLE")]] };
}
