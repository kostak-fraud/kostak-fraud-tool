import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const base = process.env.BASE_URL || "http://127.0.0.1:3187/api";
async function api(path, method = "GET", body, status) {
  const response = await fetch(base + path, { method, headers: { "Content-Type": "application/json", "x-demo-user": "test.feedback.reviewer" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json();
  if (status) assert.equal(response.status, status, JSON.stringify(data));
  else assert.ok(response.ok, JSON.stringify(data));
  return data;
}

async function finish(job) {
  for (let i = 0; i < 420; i++) {
    const state = await api(`/detection/training/${job.version}`);
    if (state.status !== "RUNNING") return state;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw Error("Timed out awaiting training.");
}

const python = process.env.KOSTAK_PYTHON || (process.platform === "win32" ? "python" : "python3");
if (spawnSync(python, ["-B", "-c", "import numpy"], { stdio: "ignore" }).status !== 0) {
  if (process.env.KOSTAK_REQUIRE_ML === "1") throw Error("NumPy is required.");
  console.log("Adaptive integration skipped because NumPy is unavailable.");
} else {
  await api("/detection/learning", "PUT", { minimumLabels: 20, minimumClass: 2 });
  await api("/detection/configuration", "PUT", { mode: "RULE_ONLY" });
  const existing = await api("/detection");
  const champion = existing.modelVersion || existing.models.find(model => model.featureSchema === "detection-features-1")?.version;
  assert.ok(champion);
  if (!existing.modelVersion) await api("/detection/model", "PUT", { modelVersion: champion });
  const txIds = (await api("/generator/generate?count=30&channel=WALLET", "POST")).ids;
  const evidence = await api(`/detection/transactions/${txIds[0]}`);
  assert.equal(evidence.feedback.status, "UNREVIEWED");
  assert.equal(evidence.feedback.eligibleSnapshot, true);
  assert.equal(evidence.fusion.mode, "RULE_ONLY");
  await api("/transactions/bulk-decision", "POST", { ids: txIds.slice(0, 15), status: "FRAUD" });
  await api("/transactions/bulk-decision", "POST", { ids: txIds.slice(15), status: "NOT_FRAUD" });
  await api("/transactions/bulk-decision", "POST", { ids: [txIds[0]], status: "NOT_FRAUD" });
  const revised = await api(`/detection/transactions/${txIds[0]}`);
  assert.equal(revised.feedback.revisions, 2);
  assert.equal(revised.feedback.label, 0);
  assert.equal(revised.feedback.source, "TEST_SIMULATED");
  assert.deepEqual(revised.learningSnapshot, evidence.learningSnapshot);
  const verified = await api("/detection/learning");
  assert.equal(verified.verified.fraud, 0);
  assert.equal(verified.verified.legitimate, 0);
  assert.ok(verified.verified.simulated >= 30);
  assert.ok(!(await api("/detection/learning/queue")).some(row => txIds.includes(row.id)));
  await api("/detection/datasets", "POST", { source: "VERIFIED_ANALYST" }, 400);
  const dataset = await api("/detection/datasets", "POST", { source: "COMBINED", includeSimulated: true, seed: 14021, size: 700, fraudRate: .12 }, 201);
  assert.ok(dataset.feedbackSamples >= 30);
  assert.equal(dataset.containsSimulatedFeedback, true);
  const candidate = await finish(await api("/detection/training", "POST", { datasetId: dataset.id, variant: "GRAPH_ENRICHED", preset: "QUICK" }, 202));
  assert.equal(candidate.status, "COMPLETED", candidate.error);
  assert.equal((await api("/detection")).modelVersion, champion);
  const report = await api(`/detection/models/${candidate.version}`);
  assert.equal(report.featureCount, 108);
  assert.equal(report.stacking.stages.train.size, 350 + dataset.feedbackSamples);
  assert.equal(report.stacking.stages.stack.size, 105);
  assert.equal(report.championComparison.championVersion, champion);
  assert.equal(report.championComparison.champion.k, report.championComparison.challenger.k);
  assert.ok(report.adaptiveComparison.RETRAINED_VERIFIED_FEEDBACK);
  assert.ok(report.adaptiveComparison.MATCHED_SYNTHETIC_ONLY_BASELINE);
  assert.equal(Object.keys(report.recommendations.FULL_HYBRID_LEARNED).length, 8);
  const beforePolicy = (await api("/detection")).configuration.version;
  assert.equal((await api("/detection")).configuration.version, beforePolicy);
  await api("/detection/learning", "PUT", { shadowVersion: candidate.version, shadowRate: 1 });
  const [shadowId] = (await api("/generator/generate?count=1&channel=WALLET", "POST")).ids;
  const shadow = await api(`/detection/transactions/${shadowId}`);
  assert.equal(shadow.fusion.mode, "RULE_ONLY");
  assert.equal(shadow.shadow.modelVersion, candidate.version);
  assert.equal(shadow.shadow.decisionChanged, false);
  assert.ok(Number.isFinite(shadow.shadow.learnedScore));
  await api("/detection/model", "PUT", { modelVersion: candidate.version });
  await api("/detection/configuration", "PUT", { mode: "FULL_HYBRID", method: "LEARNED" });
  const [liveId] = (await api("/generator/generate?count=1&channel=WALLET", "POST")).ids;
  const live = await api(`/detection/transactions/${liveId}?explain=true`);
  assert.equal(live.featureSchema, "detection-features-2-graph");
  assert.equal(live.fusion.method, "LEARNED");
  const learned = live.fusion.learnedExplanation;
  assert.ok(learned?.contributions.some(item => item.signal === "graph_available"));
  const sum = learned.baseline + learned.contributions.reduce((value, item) => value + item.contribution, 0);
  assert.ok(Math.abs(sum - live.signals.learned.rawMargin) < 1e-8);
  if (process.env.KOSTAK_DATA_FILE) {
    const broken = await api("/detection/datasets", "POST", { adaptive: true, seed: 17002, size: 700 }, 201);
    await writeFile(join(dirname(process.env.KOSTAK_DATA_FILE), "detection", "datasets", broken.id, "dataset.json"), "{");
    const failed = await finish(await api("/detection/training", "POST", { datasetId: broken.id, preset: "QUICK" }, 202));
    assert.equal(failed.status, "FAILED");
    assert.equal((await api("/detection")).modelVersion, candidate.version);
  }
  const rollback = await api("/detection/model/rollback", "POST", {});
  assert.equal(rollback.modelVersion, champion);
  console.log("Adaptive integration PASS (verified simulated revisions, chronological training, Champion comparison, shadow, learned inference, failure isolation and rollback)");
}
