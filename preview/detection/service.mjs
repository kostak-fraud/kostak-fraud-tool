import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { datasetConfiguration, generateDataset } from "./dataset.mjs";
import { FeatureHistory, behavior, featureSchema, graphSignal, modelFeatures, networkFeatures } from "./features.mjs";
import { configuration, fuse, mechanisms, modes } from "./fusion.mjs";
import { InferenceClient } from "./python.mjs";
import { scoreRules } from "./rules.mjs";
import { AdaptiveLearning, fusionInput, thresholdOptions, versionFeatures } from "./adaptive-service.mjs";
import { graphSchema, namedValues } from "./feedback.mjs";

const now = () => new Date().toISOString();
const modelPattern = /^model-[a-z0-9-]{16,64}$/;
const datasetPattern = /^dataset-[a-f0-9]{20}$/;
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
const unavailable = (reason, status = "UNAVAILABLE") => ({ status, score: null, reason });
const time = tx => Math.max(Date.parse(tx.graphRecordedAt || tx.createdAt || tx.occurredAt), Date.parse(tx.transactionDate || tx.occurredAt));

export class DetectionError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

async function readJson(path, optional = false) {
  try { return JSON.parse(await readFile(path, "utf8")); } catch (error) {
    if (optional && error.code === "ENOENT") return null;
    throw error;
  }
}

async function writeJson(path, data) {
  const temporary = `${path}.${randomUUID()}.pending`;
  await writeFile(temporary, JSON.stringify(data));
  await rename(temporary, path);
}

function checked(callback) {
  try { return callback(); } catch (error) { throw new DetectionError(error.message); }
}

function unavailableMechanisms(signals, needed) {
  for (const key of mechanisms) if (!signals[key]) signals[key] = unavailable(needed.includes(key) ? "Signal did not produce a result." : "Signal is disabled in this mode.", needed.includes(key) ? "UNAVAILABLE" : "DISABLED");
}

export class DetectionService {
  constructor({ state, root, explorer, graphSettings, save }) {
    this.state = state;
    this.root = root;
    this.explorer = explorer;
    this.graphSettings = graphSettings;
    this.save = save;
    this.history = new FeatureHistory(state);
    this.client = new InferenceClient(join(root, "models"));
    this.failedModels = new Map();
    state.detection ||= { configuration: configuration(), modelVersion: null, history: [] };
    this.learning = new AdaptiveLearning(this);
    this.jobs = new Map(this.learning.data.jobs.map(job => [job.version, job]));
    for (const job of this.jobs.values()) if (job.status === "RUNNING") Object.assign(job, { status: "FAILED", stage: "Training interrupted by restart", error: "Server restarted before training completed.", completedAt: now() });
    this.datasetVersions = new Map();
    this.versions = new Map();
    this.catalogReady = this.loadCatalog().catch(error => { console.warn(`Detection catalog unavailable: ${error.message}`); });
  }

  async loadCatalog() {
    const datasetDirectory = join(this.root, "datasets");
    const modelDirectory = join(this.root, "models");
    const entries = async path => {
      try { return await readdir(path); } catch (error) { if (error.code === "ENOENT") return []; throw error; }
    };
    const [datasets, models] = await Promise.all([entries(datasetDirectory), entries(modelDirectory)]);
    await Promise.all([
      ...datasets.filter(name => datasetPattern.test(name)).map(async name => {
        const record = await readJson(join(datasetDirectory, name, "dataset.json"), true).catch(error => { console.warn(`Dataset ${name} was skipped: ${error.message}`); return null; });
        if (record?.metadata.id === name) this.datasetVersions.set(name, record.metadata);
      }),
      ...models.filter(name => modelPattern.test(name)).map(async name => {
        const record = await readJson(join(modelDirectory, name, "record.json"), true).catch(error => { console.warn(`Model ${name} was skipped: ${error.message}`); return null; });
        if (record?.version === name) this.versions.set(name, record);
      })
    ]);
  }

  active() { return this.state.detection; }

  async snapshot() {
    await this.catalogReady;
    const active = this.active();
    return {
      configuration: active.configuration, modelVersion: active.modelVersion, history: active.history.slice(-40).reverse(),
      enabled: modes[active.configuration.mode].filter(key => active.configuration.mode === "RULE_ONLY" || active.configuration.weights[key] > 0),
      availableModes: Object.keys(modes), models: [...this.versions.values()].map(record => ({ version: record.version, evaluatedAt: record.evaluatedAt, dataset: record.dataset.id, architecture: record.architecture, featureSchema: record.featureSchema, variant: record.variant || "TABULAR", role: record.version === active.modelVersion ? "CHAMPION" : "CHALLENGER" })).sort((a, b) => b.evaluatedAt.localeCompare(a.evaluatedAt)),
      datasets: [...this.datasetVersions.values()], jobs: [...this.jobs.values()].slice(-6).reverse(), featureSchema, featureCount: modelFeatures.length, graphFeatureCount: networkFeatures.length,
      worker: this.client.process ? "RUNNING" : this.client.diagnostic ? "UNAVAILABLE" : "ON_DEMAND"
    };
  }

  async updateSettings(input, actor) {
    const active = this.active();
    const next = checked(() => configuration({ ...active.configuration, ...input, weights: { ...active.configuration.weights, ...input.weights } }));
    if (next.version === active.configuration.version) return active.configuration;
    const previous = active.configuration;
    active.configuration = next;
    active.history.push({ event: "CONFIGURATION_CHANGED", at: now(), actor, previous, configuration: next });
    await this.save();
    return next;
  }

  async createDataset(input) {
    await this.catalogReady;
    if (input.adaptive || input.source && input.source !== "SYNTHETIC") {
      try { return await this.learning.dataset(input); } catch (error) { throw new DetectionError(error.message); }
    }
    return this.persistDataset(generateDataset(checked(() => datasetConfiguration(input))));
  }

  async persistDataset(dataset) {
    const id = dataset.metadata.id;
    if (this.datasetVersions.has(id)) return this.datasetVersions.get(id);
    const directory = join(this.root, "datasets", id);
    await mkdir(directory, { recursive: true });
    await writeJson(join(directory, "dataset.json"), dataset);
    this.datasetVersions.set(id, dataset.metadata);
    return dataset.metadata;
  }

  async startTraining({ datasetId, alertBudget = .10, preset = "STANDARD", variant = "GRAPH_ENRICHED", objectives, trigger = ["MANUAL"] }) {
    await this.catalogReady;
    if (!this.datasetVersions.has(datasetId)) throw new DetectionError("Select a saved dataset.", 404);
    if (!Number.isFinite(alertBudget) || alertBudget < .01 || alertBudget > .50) throw new DetectionError("Alert budget must be between 1% and 50%.");
    if (!["STANDARD", "QUICK"].includes(preset)) throw new DetectionError("Unknown training preset.");
    if (!["TABULAR", "GRAPH_ENRICHED"].includes(variant)) throw new DetectionError("Unknown model variant.");
    if ([...this.jobs.values()].some(job => job.status === "RUNNING")) throw new DetectionError("A training job is already running.", 409);
    const version = `model-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    const dataset = this.datasetVersions.get(datasetId);
    const adaptive = Boolean(dataset.adaptive);
    const cfg = checked(() => thresholdOptions(objectives));
    const job = { version, datasetId, alertBudget, preset, adaptive, variant: adaptive ? variant : "TABULAR", trigger,
      feedbackSamples: dataset.feedbackSamples || 0, feedbackCutoff: now(), status: "RUNNING", stage: "Starting background training", startedAt: now() };
    const champion = this.versions.get(this.active().modelVersion);
    const reused = [...this.versions.values()].some(record => record.dataset.id === datasetId || dataset.syntheticTest && record.dataset.config.seed === dataset.config.seed && record.dataset.syntheticTest);
    this.jobs.set(version, job);
    this.learning.data.jobs.push(job);
    await this.save();
    const worker = new Worker(new URL("./training-job.mjs", import.meta.url), { workerData: {
      datasetFile: join(this.root, "datasets", datasetId, "dataset.json"), directory: join(this.root, "models", version),
      version, rules: this.state.rules, graphSettings: this.graphSettings, settings: this.active().configuration, budget: alertBudget, preset,
      adaptive, variant, objectives: cfg, reused, champion: champion ? { version: champion.version, path: join(this.root, "models", champion.version, "bundle.json"), testPopulation: champion.testPopulation, reuse: reused } : null
    } });
    const persist = () => this.save().catch(error => console.error(`Could not persist job ${version}: ${error.message}`));
    const fail = message => { if (job.status === "RUNNING") { Object.assign(job, { status: "FAILED", stage: "Training failed", error: message, completedAt: now() }); persist(); } };
    worker.on("message", message => {
      if (message.stage) job.stage = message.stage;
      if (message.failure) fail(message.failure);
      if (message.record) {
        this.versions.set(version, message.record);
        Object.assign(job, { status: "COMPLETED", stage: "Model and evaluation saved", completedAt: now() });
        persist();
      }
    });
    worker.on("error", error => fail(error.message));
    worker.on("exit", code => fail(`Training ended before saving a model (exit ${code}).`));
    return job;
  }

  job(version) {
    const job = this.jobs.get(version);
    if (!job) throw new DetectionError("Training job not found.", 404);
    return job;
  }

  async model(version) {
    await this.catalogReady;
    const record = this.versions.get(version);
    if (!record) throw new DetectionError("Model version not found.", 404);
    return record;
  }

  async activate(version, actor, rollback = false) {
    await this.catalogReady;
    const active = this.active();
    if (rollback) {
      const history = [...active.history].reverse();
      version = history.find(item => item.event.startsWith("MODEL_") && item.previousModel && item.previousModel !== active.modelVersion && this.versions.has(item.previousModel))?.previousModel;
      if (!version) throw new DetectionError("There is no prior active model to restore.", 409);
    }
    const model = await this.model(version);
    if (![featureSchema, graphSchema].includes(model.featureSchema)) throw new DetectionError("This model uses a different feature schema.", 409);
    if (active.modelVersion === version) return { modelVersion: version };
    try {
      await this.client.send({ operation: "predict", version, schema: model.featureSchema, vectors: [versionFeatures(model).map(() => null)], requested: ["ml", "anomaly"] });
    } catch (error) { throw new DetectionError(`Could not load the candidate model: ${error.message}`, 503); }
    this.failedModels.delete(version);
    const previousModel = active.modelVersion;
    active.modelVersion = version;
    active.history.push({ event: rollback ? "MODEL_ROLLED_BACK" : "MODEL_ACTIVATED", at: now(), actor, previousModel, modelVersion: version });
    await this.save();
    return { modelVersion: version };
  }

  async evaluate(tx, { mode, modelVersion, config, retrospective = false, explain = false, asOf } = {}) {
    const active = this.active();
    const settings = config || active.configuration;
    const selectedMode = mode || settings.mode;
    if (!Object.hasOwn(modes, selectedMode)) throw new DetectionError("Unknown detection mode.");
    if (asOf !== undefined && (!Number.isFinite(asOf) || asOf > Date.now())) throw new DetectionError("Provide an as-of timestamp no later than now.");
    const observedAt = time(tx);
    if (asOf !== undefined && observedAt > asOf) throw new DetectionError("The transaction was unavailable at the requested evaluation time.", 422);
    const cutoff = asOf ?? observedAt;
    const model = modelVersion === undefined ? active.modelVersion : modelVersion;
    if (retrospective && modelVersion !== undefined && modelVersion !== null) await this.model(modelVersion);
    const wantsLearned = selectedMode === "FULL_HYBRID" && settings.method === "LEARNED";
    const needed = modes[selectedMode].filter(key => selectedMode === "RULE_ONLY" || wantsLearned || settings.weights[key] > 0);
    const started = performance.now();
    const ruleAt = new Date(cutoff).toISOString();
    const rules = retrospective ? scoreRules(tx, this.state.rules, this.state.transactions.filter(item => item.id !== tx.id && time(item) < observedAt), ruleAt) : {
      status: "AVAILABLE", score: tx.riskScore, hardBlock: tx.paymentBlocked, hits: tx.ruleHits
    };
    const signals = { rule: { ...rules, policyOnly: !needed.includes("rule") } };
    const needsContext = !retrospective || needed.some(key => key !== "rule");
    const context = needsContext ? this.history.extract(tx, { asOf: cutoff }) : null;
    if (model && needed.some(key => key === "ml" || key === "anomaly")) await this.catalogReady;
    const modelRecord = this.versions.get(model);
    const behaviorScore = context ? behavior(context) : null;
    let graph = null;
    if (context && (!retrospective || needed.includes("graph") || modelRecord?.featureSchema === graphSchema)) {
      try { graph = graphSignal(this.explorer, context, { explain: needed.includes("graph") }); } catch (error) { graph = unavailable(error.message); }
    }
    if (needed.includes("behavior")) signals.behavior = behaviorScore;
    if (needed.includes("graph")) signals.graph = graph;
    const snapshot = context?.status === "AVAILABLE" ? { schema: graphSchema, asOf: new Date(observedAt).toISOString(), capturedAt: now(),
      features: namedValues(modelFeatures, context.features), graph: namedValues(networkFeatures, graph?.status === "AVAILABLE" ? graph.features : null),
      signalStatus: { graph: graph?.status || "UNAVAILABLE", behavior: behaviorScore?.status || "UNAVAILABLE" }, rule: rules.score, hardBlock: rules.hardBlock,
      behavior: behaviorScore?.score ?? null, sufficiency: behaviorScore?.confidence ?? null, graphScore: graph?.score ?? null } : null;
    const targets = needed.filter(key => key === "ml" || key === "anomaly");
    let inferenceMs = null;
    if (targets.length) {
      const start = performance.now();
      if (!model) for (const key of targets) signals[key] = unavailable("No model version is active.");
      else if (context?.status !== "AVAILABLE") for (const key of targets) signals[key] = unavailable(context?.reason || "Transaction features unavailable.");
      else {
        const failure = this.failedModels.get(model);
        if (failure?.retryAt > Date.now()) for (const key of targets) signals[key] = unavailable(failure.reason);
        else {
          try {
            const [predictions] = await this.client.send({ operation: "predict", version: model, schema: modelRecord?.featureSchema || featureSchema,
              vectors: [versionFeatures(modelRecord).map(name => snapshot.features[name] ?? snapshot.graph[name] ?? null)], requested: targets, explain,
              fusion: wantsLearned ? fusionInput(tx.channel, snapshot, settings.separateGraph) : undefined });
            Object.assign(signals, predictions);
            this.failedModels.delete(model);
          } catch (error) {
            const reason = error.message.split(/\r?\n/).at(-1);
            this.failedModels.set(model, { retryAt: Date.now() + 6500, reason });
            for (const key of targets) signals[key] = unavailable(reason);
          }
        }
      }
      inferenceMs = performance.now() - start;
    }
    unavailableMechanisms(signals, needed);
    const fusion = fuse(signals, settings, selectedMode);
    return {
      kind: retrospective ? "RETROSPECTIVE" : "LIVE", evaluatedAt: now(), featureAsOf: new Date(observedAt).toISOString(),
      modelVersion: targets.length ? model : null, featureSchema: modelRecord?.featureSchema || featureSchema, ruleConfigurationVersion: digest(this.state.rules), configuration: settings,
      signals, fusion, features: needed.some(key => key !== "rule") ? context?.features ?? null : null,
      learningSnapshot: retrospective ? undefined : snapshot, latencyMs: performance.now() - started, inferenceMs
    };
  }

  recorded(tx) {
    const activeMode = this.active().configuration.mode;
    if (tx.detection) return { ...tx.detection, activeMode, feedback: this.learning.info(tx), transactionDecision: { status: tx.reviewStatus, actor: tx.decisionBy, blocked: tx.paymentBlocked } };
    return {
      kind: "LEGACY", fusion: { mode: "RULE_ONLY", score: tx.riskScore, reviewStatus: tx.reviewStatus, paymentBlocked: tx.paymentBlocked },
      signals: { rule: { status: "AVAILABLE", score: tx.riskScore, hits: tx.ruleHits }, ...Object.fromEntries(["ml", "anomaly", "behavior", "graph"].map(key => [key, unavailable("No historical evaluation was recorded.", "NOT_RECORDED")])) },
      evaluatedAt: null, modelVersion: null, activeMode, feedback: this.learning.info(tx), transactionDecision: { status: tx.reviewStatus, actor: tx.decisionBy, blocked: tx.paymentBlocked }
    };
  }

  async explainRecorded(tx) {
    const record = this.recorded(tx);
    if (!record.features || !record.modelVersion) return record;
    const requested = ["ml", "anomaly"].filter(key => record.signals[key].status === "AVAILABLE");
    if (!requested.length) return record;
    try {
      const model = await this.model(record.modelVersion);
      const snap = record.learningSnapshot;
      const [explanation] = await this.client.send({ operation: "predict", version: record.modelVersion, schema: model.featureSchema,
        vectors: [versionFeatures(model).map(name => record.features[name] ?? snap?.graph[name] ?? null)], requested, explain: true,
        fusion: record.fusion.method === "LEARNED" && snap ? fusionInput(tx.channel, snap, record.configuration.separateGraph) : undefined });
      record.signals = { ...record.signals };
      for (const key of requested) record.signals[key] = { ...record.signals[key], explanation: explanation[key].explanation };
      if (explanation.learned?.explanation) record.fusion = { ...record.fusion, learnedExplanation: explanation.learned.explanation };
    } catch { record.explanationUnavailable = "The saved prediction remains available. Its model could not be loaded for explanation."; }
    return record;
  }
}
