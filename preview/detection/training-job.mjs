import { parentPort, workerData } from "node:worker_threads";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { GraphIndex } from "../graph/model.mjs";
import { NetworkExplorer } from "../graph/explorer.mjs";
import { FeatureHistory, behavior, featureSchema, graphSignal, modelFeatures, networkFeatures } from "./features.mjs";
import { compareConfigurations } from "./experiments.mjs";
import { scoreRules } from "./rules.mjs";
import { trainPython } from "./python.mjs";
import { trainAdaptiveJob } from "./adaptive-job.mjs";

const progress = stage => parentPort.postMessage({ stage });

async function train() {
  const jobStarted = performance.now();
  const { datasetFile, directory, version, rules, graphSettings, settings, budget, preset } = workerData;
  const dataset = JSON.parse(await readFile(datasetFile, "utf8"));
  const tags = new Map(dataset.annotations.map(item => [item.id, item]));
  const history = new FeatureHistory(dataset);
  const testTransactions = dataset.transactions.filter(tx => tags.get(tx.id).split === "test");
  const testIds = new Set(testTransactions.map(tx => tx.id));
  const heldOut = { transactions: testTransactions, audits: dataset.audits.filter(audit => testIds.has(audit.transactionId)), personalCustomers: [] };
  const explorer = new NetworkExplorer(new GraphIndex(() => heldOut), graphSettings);
  const experimentRows = [];
  const rows = [];
  progress("Extracting point-in-time features and held-out graph signals");
  const prepare = performance.now();
  const temporalRules = rules.some(rule => rule.active && rule.definition);
  for (const tx of dataset.transactions) {
    const tag = tags.get(tx.id);
    const started = performance.now();
    const features = history.extract(tx);
    const featuresMs = performance.now() - started;
    rows.push({ id: tx.id, label: tag.label, split: tag.split, x: modelFeatures.map(name => features.features[name]) });
    if (tag.split !== "test") continue;
    const ruleStarted = performance.now();
    const known = tx.graphRecordedAt;
    const pool = temporalRules ? testTransactions.filter(row => row.graphRecordedAt < known && row.id !== tx.id) : [];
    const rule = scoreRules(tx, rules, pool, known);
    const ruleMs = performance.now() - ruleStarted;
    const behaviorStarted = performance.now();
    const behavioral = behavior(features);
    const behaviorMs = performance.now() - behaviorStarted;
    const graphStarted = performance.now();
    const graph = graphSignal(explorer, features);
    const graphMs = performance.now() - graphStarted;
    experimentRows.push({ id: tx.id, label: tag.label, signals: { rule, behavior: behavioral, graph }, ms: { features: featuresMs, rule: ruleMs, behavior: behaviorMs, graph: graphMs } });
  }
  const featurePreparationMs = performance.now() - prepare;
  await mkdir(directory, { recursive: true });
  const input = join(directory, "features.json");
  await writeFile(input, JSON.stringify({ version, schema: featureSchema, features: modelFeatures, seed: dataset.metadata.config.seed, preset, rows }));
  await trainPython(input, directory, progress);
  const evaluationPath = join(directory, "evaluation.json");
  const { report, predictions } = JSON.parse(await readFile(evaluationPath, "utf8"));
  const byId = new Map(predictions.map(item => [item.id, item]));
  for (const row of experimentRows) {
    const predicted = byId.get(row.id);
    for (const key of ["ml", "anomaly"]) {
      row.signals[key] = { status: "AVAILABLE", score: predicted[key] };
      row.ms[key] = predicted[`${key}Ms`];
    }
  }
  progress("Comparing detection modes at the same alert budget");
  const evaluatedAt = new Date().toISOString();
  const ruleConfigurationVersion = createHash("sha256").update(JSON.stringify(rules)).digest("hex").slice(0, 16);
  const comparison = compareConfigurations(experimentRows, settings, budget);
  const record = {
    ...report, version, preset, dataset: dataset.metadata, featureSchema, featureCount: modelFeatures.length, graphFeatureCount: networkFeatures.length,
    evaluatedAt, featurePreparationMs, trainingJobMs: performance.now() - jobStarted, comparison,
    experiment: { datasetVersion: dataset.metadata.id, seed: dataset.metadata.config.seed, modelVersion: version,
      ruleConfigurationVersion, graphConfigurationVersion: graphSettings.version, fusionConfigurationVersion: settings.version, evaluatedAt, alertBudget: budget,
      fusionConfiguration: settings, ruleConfiguration: rules, graphConfiguration: graphSettings,
      description: "The six modes share one chronological test split. Precision at K uses the same review budget. Mode thresholds and hard blocks follow the captured configuration. Latency sums measured signal compute times and excludes IPC and channel persistence." }
  };
  await unlink(input);
  await unlink(evaluationPath);
  await writeFile(join(directory, "record.json"), JSON.stringify(record));
  parentPort.postMessage({ record });
}

try {
  if (workerData.adaptive) parentPort.postMessage({ record: await trainAdaptiveJob(workerData, progress) });
  else await train();
} catch (error) { parentPort.postMessage({ failure: error.message }); }
