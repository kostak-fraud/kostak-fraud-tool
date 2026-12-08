import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

const base = process.env.BASE_URL || "http://127.0.0.1:3000/api";
const api = async (location, method = "GET", data, codes = []) => {
  const response = await fetch(`${base}${location}`, { method, headers: { "Content-Type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
  if (codes.length) assert.ok(codes.includes(response.status), `Unexpected status ${response.status} from ${location}`);
  const payload = await response.json();
  assert.ok(response.ok || codes.includes(response.status), `${location}: ${response.status} ${payload.message}`);
  return payload;
};

async function train(datasetId) {
  const job = await api("/detection/training", "POST", { datasetId, preset: "QUICK", alertBudget: .12 }, [202]);
  for (let attempt = 0; attempt < 360; attempt++) {
    const updated = await api(`/detection/training/${job.version}`);
    if (updated.status === "FAILED") throw Error(updated.error);
    if (updated.status === "COMPLETED") return api(`/detection/models/${job.version}`);
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw Error("Training job timed out.");
}

const management = await api("/detection");
assert.equal(management.configuration.mode, "RULE_ONLY");
const prior = await api("/generator/generate?count=1&channel=WALLET", "POST");
const original = await api(`/detection/transactions/${prior.ids[0]}`);
assert.equal(original.fusion.mode, "RULE_ONLY");
assert.equal(original.signals.ml.status, "DISABLED");

const untrained = await api(`/detection/transactions/${prior.ids[0]}/replay`, "POST", { mode: "ML_ONLY" });
assert.equal(untrained.kind, "RETROSPECTIVE");
assert.equal(untrained.signals.ml.score, null);
assert.equal(untrained.fusion.fallbackUsed, "RULE_ONLY");
assert.deepEqual(await api(`/detection/transactions/${prior.ids[0]}`), original);
await api(`/detection/transactions/${prior.ids[0]}/replay`, "POST", { mode: "FULL_HYBRID", asOf: "2023-01-01T00:00:00Z" }, [422]);
const executable = process.env.KOSTAK_PYTHON || (process.platform === "win32" ? "python" : "python3");
const dependency = spawnSync(executable, ["-B", "-c", "import numpy; assert int(numpy.__version__.split('.')[0]) >= 2"], { stdio: "ignore" });
if (dependency.status !== 0) {
  if (process.env.KOSTAK_REQUIRE_ML === "1") throw Error("NumPy is required for the ML integration suite.");
  console.log("Detection fallback PASS. Model integration skipped because Python/NumPy is unavailable.");
} else {
  const dataset = await api("/detection/datasets", "POST", { size: 600, seed: 8, fraudRate: .12 }, [201]);
  const first = await train(dataset.id);
  assert.equal(first.dataset.id, dataset.id);
  assert.equal(first.supervised.samples, 120);
  assert.equal(first.anomaly.samples, 120);
  for (const m of [first.supervised, first.anomaly]) {
    assert.equal(Object.values(m.confusion).reduce((sum, value) => sum + value, 0), m.samples);
    assert.ok(m.prAuc > 0 && m.prAuc <= 1);
    assert.ok(m.roc.length > 1 && m.precisionRecall.length > 1);
  }
  assert.equal(first.comparison.length, 6);
  assert.ok(first.comparison.every(row => row.k === Math.ceil(.12 * row.samples)));
  assert.ok(first.benchmark.modelTrainingMs > 0 && first.benchmark.anomalyMedianInferenceMs > 0);
  const csv = await fetch(`${base}/detection/models/${first.version}/comparison?format=csv`);
  assert.match(await csv.text(), /FULL_HYBRID/);
  await api("/detection/model", "PUT", { modelVersion: first.version });
  const second = await train(dataset.id);
  assert.notEqual(second.version, first.version);
  await api("/detection/model", "PUT", { modelVersion: second.version });
  assert.equal((await api("/detection/model/rollback", "POST", {})).modelVersion, first.version);
  await api("/detection/configuration", "PUT", { mode: "FULL_HYBRID", review: 35, block: 94 });
  const added = await api("/generator/generate?count=2&channel=WALLET", "POST");
  const detected = await api(`/detection/transactions/${added.ids[0]}?explain=true`);
  assert.equal(detected.kind, "LIVE");
  assert.equal(detected.fusion.mode, "FULL_HYBRID");
  assert.equal(detected.modelVersion, first.version);
  assert.equal(detected.signals.ml.status, "AVAILABLE");
  assert.equal(detected.signals.anomaly.status, "AVAILABLE");
  assert.equal(detected.signals.anomaly.explanation.additive, false);
  const ml = detected.signals.ml;
  const reconstructed = ml.explanation.baseline + ml.explanation.contributions.reduce((sum, item) => sum + item.contribution, 0);
  assert.ok(Math.abs(reconstructed - ml.rawMargin) < 1e-7);
  const dashboard = await api("/transactions?channel=WALLET&size=100");
  const displayed = dashboard.content.find(tx => tx.id === added.ids[0]);
  assert.equal(displayed?.riskScore, detected.fusion.score);
  assert.equal(displayed?.paymentBlocked, detected.fusion.paymentBlocked);
  await api("/detection/configuration", "PUT", { mode: "RULE_ONLY" });
  const saved = await api(`/detection/transactions/${added.ids[0]}`);
  assert.equal(saved.fusion.mode, "FULL_HYBRID");
  assert.deepEqual(saved.fusion, detected.fusion);
  const post = await api("/generator/generate?count=1&channel=WALLET", "POST");
  const legacyMode = await api(`/detection/transactions/${post.ids[0]}`);
  assert.equal(legacyMode.signals.ml.status, "DISABLED");
  assert.equal(legacyMode.fusion.score, legacyMode.signals.rule.score);
  assert.equal((await api("/detection")).configuration.mode, "RULE_ONLY");
  const page = await fetch(`${base.replace(/\/api$/, "")}/Detection`);
  assert.match(await page.text(), /Detection Management/);
  console.log("Hybrid detection integration PASS (training, serialization, explanations, rollback, live decisions and replay)");
}
