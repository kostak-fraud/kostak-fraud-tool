import assert from "node:assert/strict";

const base = process.env.BASE_URL || "http://127.0.0.1:3000/api";
const customer = "CUSTOMER:CUS-NETWORK-001";

async function call(path, params = {}, init) {
  const suffix = new URLSearchParams(params).toString();
  const response = await fetch(`${base}${path}${suffix ? `?${suffix}` : ""}`, init);
  const data = await response.json();
  assert.ok(response.ok, `${path} returned ${response.status}: ${data.message}`);
  return data;
}

const prior = await call("/transactions", { size: 100 });
const baseline = new Map(prior.content.map(tx => [tx.id, [tx.riskScore, tx.reviewStatus, tx.paymentBlocked]]));
const attempts = await Promise.all([call("/graph/demo", {}, { method: "POST" }), call("/graph/demo", {}, { method: "POST" })]);
const [imported] = attempts.filter(attempt => attempt.generated);
assert.equal(attempts.filter(attempt => !attempt.generated).length, 1);
assert.equal(imported.root, customer);
assert.equal(imported.generated, 51);
assert.equal((await call("/graph/demo", {}, { method: "POST" })).generated, 0);

const { entities } = await call("/graph/search", { q: "CUS-NETWORK-001", type: "CUSTOMER" });
assert.equal(entities[0].id, customer);
const detail = await call("/graph/entity", { id: customer });
assert.ok(detail.centrality.pageRank > 0);
assert.ok(detail.risk.score > 25);
assert.deepEqual(detail.entity.channels, ["PHYSICAL_POS", "POS", "WALLET"]);
assert.equal(detail.risk.relatedFraud[0].transactionId, imported.confirmedTransactionId);
assert.ok(detail.risk.patterns.some(record => record.type === "SHARED_CARD"));
assert.ok(detail.risk.patterns.some(record => record.type === "SHARED_BANK_ACCOUNT"));
assert.ok(detail.risk.patterns.some(record => record.type === "CROSS_CHANNEL"));
assert.ok(detail.risk.patterns.some(record => record.type === "FINANCIAL_INTERMEDIARY"));
assert.ok(detail.cycles.some(cycle => cycle.transactionIds.length === 3));
assert.ok(detail.risk.evidence.some(item => item.id === imported.confirmedTransactionId));
assert.equal(detail.risk.score, detail.risk.signals.reduce((sum, signal) => sum + signal.contribution, 0));

const decision = detail.risk.relatedFraud[0];
const priorTime = new Date(Date.parse(decision.decisionAt) - 1).toISOString();
const historical = await call("/graph/entity", { id: customer, asOf: priorTime });
assert.equal(historical.risk.relatedFraud.length, 0);
assert.ok(historical.entity.lastSeen < detail.entity.lastSeen);
assert.deepEqual(historical.entity.channels, ["WALLET"]);

const start = await call("/graph/network", { id: customer, depth: 1 });
const expanded = await call("/graph/network", { id: customer, depth: 2 });
assert.ok(expanded.nodes.length > start.nodes.length);
assert.equal((await call("/graph/network", { id: customer, expand: customer })).nodes.length, expanded.nodes.length);
assert.ok(expanded.cycles.length > 0);
const collapsed = await call("/graph/network", { id: customer, depth: 2, collapse: customer });
assert.deepEqual(collapsed.nodes.map(item => item.id), [customer]);
const directed = await call("/graph/network", { id: customer, relationship: "TRANSFERS_TO", type: "CUSTOMER", direction: "out" });
assert.ok(directed.nodes.every(node => node.type === "CUSTOMER"));
assert.ok(directed.edges.every(edge => edge.type === "TRANSFERS_TO"));

const peer = "CUSTOMER:CUS-NETWORK-003";
const path = await call("/graph/path", { id: customer, target: peer, weighted: true });
assert.ok(path.found);
assert.equal(path.nodes[0].id, customer);
assert.equal(path.nodes.at(-1).id, peer);
const components = await call("/graph/network", { id: customer, view: "component" });
assert.ok(components.component.entityCount >= expanded.nodes.length);
assert.ok(components.component.transactionCount > 0);
assert.equal(components.component.confirmedFraudCount, 1);
const community = await call("/graph/network", { id: customer, view: "community" });
assert.ok(community.community.entityCount > 1);
const directTransfer = start.edges.find(edge => edge.type === "TRANSFERS_TO" && edge.source === customer);
const evidence = await call("/graph/edge", { id: customer, edge: directTransfer.id });
assert.ok(evidence.relationship.transactions.length > 0);
assert.ok(evidence.relationship.amounts.TRY > 0);
assert.equal((await call("/personal/CUS-NETWORK-001")).customer.accountNumber, "CUS-NETWORK-001");

const household = await call("/graph/entity", { id: "CUSTOMER:CUS-NETWORK-006" });
assert.equal(household.entity.state, "NORMAL");
assert.equal(household.risk.score, 0);
assert.equal(household.risk.patterns.find(item => item.type === "SHARED_DEVICE").riskContribution, 0);
const beforeGenerate = await call("/graph/search", { type: "TRANSACTION" });
await call("/generator/generate", { count: 3, channel: "WALLET" }, { method: "POST" });
assert.equal((await call("/graph/search", { type: "TRANSACTION" })).total, beforeGenerate.total + 3);

const baselineCheck = await call("/transactions", { size: 100 });
for (const tx of baselineCheck.content.filter(item => baseline.has(item.id))) assert.deepEqual([tx.riskScore, tx.reviewStatus, tx.paymentBlocked], baseline.get(tx.id));
await call("/transactions/bulk-decision", {}, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids: [imported.confirmedTransactionId], status: "NOT_FRAUD" }) });
assert.equal((await call("/graph/entity", { id: customer })).risk.relatedFraud.length, 0);
assert.equal((await call("/graph/entity", { id: customer, asOf: detail.risk.evaluatedAt })).risk.relatedFraud.length, 1);

const page = await fetch(`${base.replace(/\/api$/, "")}/Network`);
assert.equal(page.status, 200);
assert.match(await page.text(), /id="network-canvas"/);
console.log("Graph integration PASS (demo, date-correct evidence, graph API, and baseline decisions)");
