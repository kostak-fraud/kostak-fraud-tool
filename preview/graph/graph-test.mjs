import assert from "node:assert/strict";
import test from "node:test";
import { centrality, communities, components, shortestPath, transferCycles, traverse } from "./algorithms.mjs";
import { applyObservation, emptyGraph, entityId, GraphIndex } from "./model.mjs";
import { NetworkExplorer } from "./explorer.mjs";
import { detectPatterns, GraphRiskEngine, propagateRisk, riskConfiguration } from "./risk.mjs";

const clock = Date.parse("2024-01-01T12:00:00Z");
const iso = n => new Date(clock + n * 60000).toISOString();
const minute = 60000;
const customer = id => entityId("CUSTOMER", id);
const transaction = id => entityId("TRANSACTION", id);
const cohortIban = "TR901234567890123456789012";

function fixture(links, isolated = []) {
  const graph = emptyGraph(clock + 20 * minute);
  for (const [id, type = "CUSTOMER"] of isolated) {
    applyObservation(graph, { at: clock, knownAt: clock, nodes: new Map([[id, { id, type, identifier: id, displayName: id, metadata: {} }]]), edges: new Map() });
  }
  for (const [source, target, type = "USES_DEVICE", count = 1, transferTime, currency = "TRY", recorded = true] of links) {
    const nodes = new Map();
    for (const id of [source, target]) nodes.set(id, { id, type: id.includes(":") ? id.split(":")[0] : "CUSTOMER", identifier: id.includes(":") ? id.split(":")[1] : id, displayName: id, metadata: {} });
    const edge = { id: `${source}>${target}:${type}`, source, target, type };
    const edges = new Map([[edge.id, edge]]);
    for (let i = 0; i < count; i++) {
      const at = clock + (transferTime || 0) * minute;
      const record = transferTime === undefined ? null : { id: `${edge.id}/${i}/${transferTime}`, channel: "WALLET", at, knownAt: at, currency, transferRecorded: recorded, amount: 230 };
      applyObservation(graph, { at, knownAt: at, nodes, edges, transaction: record });
    }
  }
  return graph;
}

function transfer(id, sender, receiver, date, additions = {}) {
  return {
    id, channel: "WALLET", transactionType: "WALLET_TRANSFER", transactionDate: iso(date), graphRecordedAt: iso(date + 1),
    senderAccountNumber: sender, receiverAccountNumber: receiver, amount: 300, currency: "TRY", graphTransferRecorded: true, ...additions
  };
}

test("projection resolves verified identities and deduplicates directed observations", () => {
  const records = [
    transfer("a", "A", "B", 1, { senderIban: cohortIban }),
    transfer("b", "A", "B", 2, { senderIban: cohortIban }),
    transfer("c", "N/A", null, 3, { senderIsCustomer: false, receiverIsCustomer: false }),
    { id: "d", channel: "POS", occurredAt: iso(4), customerRef: "A", ccNo: "1111 11** **** 0000", cardRef: "LOCAL-1", merchantId: "R1", merchantName: "North" },
    { id: "e", channel: "PHYSICAL_POS", occurredAt: iso(5), customerRef: "A", ccNo: "1111 11** **** 0000", cardRef: "LOCAL-1", merchantId: "R1", merchantName: "South" }
  ];
  const graph = new GraphIndex(() => ({ transactions: records, audits: [], personalCustomers: [] })).snapshot({ asOf: clock + 6 * minute });
  assert.deepEqual([...graph.nodes.values()].filter(node => node.type === "CUSTOMER").map(node => node.id), [customer("A"), customer("B")]);
  const [edge] = [...graph.edges.values()].filter(edge => edge.type === "TRANSFERS_TO");
  assert.equal(edge.source, customer("A"));
  assert.equal(edge.target, customer("B"));
  assert.equal(edge.frequency, 2);
  assert.deepEqual([...edge.amounts], [["TRY", 600]]);
  assert.deepEqual([...edge.transactions.keys()], ["a", "b"]);
  assert.equal(edge.firstSeen, Date.parse(iso(2)));
  assert.equal(edge.lastSeen, Date.parse(iso(3)));
  assert.equal([...graph.nodes.values()].filter(node => node.type === "CARD").length, 0);
  assert.equal([...graph.nodes.values()].filter(node => node.type === "MERCHANT").length, 2);
  assert.ok(graph.nodes.has(entityId("IBAN", cohortIban)));
});

test("bounded BFS and DFS respect depth, directions and relationship filters", () => {
  const graph = fixture([["A", "B"], ["A", "C"], ["B", "D"], ["D", "E"], ["C", "E", "USES_IP"], ["E", "A"]]);
  const options = { depth: 2, direction: "out", edgeTypes: new Set(["USES_DEVICE"]) };
  assert.deepEqual([...traverse(graph, "A", options).nodes.keys()], ["A", "B", "C", "D"]);
  assert.deepEqual([...traverse(graph, "A", { ...options, strategy: "dfs" }).nodes.keys()], ["A", "B", "D", "C"]);
  assert.deepEqual([...traverse(graph, "A", { depth: 1, direction: "in" }).nodes.keys()], ["A", "E"]);
  assert.equal(traverse(graph, "A", { ...options, maxNodes: 2 }).truncated, true);
});

test("shortest paths distinguish hop count, edge strength and traversal direction", () => {
  const graph = fixture([["A", "C"], ["A", "B", "USES_DEVICE", 12], ["B", "C", "USES_DEVICE", 12]], [["E"]]);
  assert.deepEqual(shortestPath(graph, "A", "C").nodeIds, ["A", "C"]);
  const weighted = shortestPath(graph, "A", "C", { weighted: true });
  assert.deepEqual(weighted.nodeIds, ["A", "B", "C"]);
  assert.equal(weighted.edgeIds.length, 2);
  assert.ok(weighted.cost < 1);
  assert.equal(shortestPath(graph, "C", "A", { direction: "out" }).found, false);
  assert.equal(shortestPath(graph, "A", "E").found, false);
  assert.equal(shortestPath(graph, "A", "C", { maxNodes: 1 }).truncated, true);
});

test("weak components, weighted communities and centralities follow known small networks", () => {
  const graph = fixture([["A", "B"], ["B", "C"]], [["D"]]);
  assert.deepEqual(components(graph).map(group => [...group.nodes.keys()]), [["D"], ["A", "B", "C"]]);
  const metrics = centrality(fixture([["A", "B"], ["B", "C"]]));
  assert.equal(metrics.get("B").betweenness, 1);
  assert.equal(metrics.get("A").betweenness, 0);
  assert.equal(metrics.get("B").degreeCentrality, 1);
  assert.equal(metrics.get("A").inDegree, 0);
  assert.equal(metrics.get("C").outDegree, 0);
  assert.ok(metrics.get("C").pageRank > metrics.get("B").pageRank);
  assert.ok(Math.abs([...metrics.values()].reduce((sum, value) => sum + value.pageRank, 0) - 1) < 1e-9);
  const communitiesGraph = fixture([["A", "B", "USES_DEVICE", 10], ["B", "C", "USES_DEVICE", 10], ["A", "C", "USES_DEVICE", 10], ["C", "D"], ["D", "E", "USES_DEVICE", 10], ["E", "F", "USES_DEVICE", 10], ["D", "F", "USES_DEVICE", 10]]);
  const groups = communities(communitiesGraph);
  assert.equal(groups.get("A"), groups.get("C"));
  assert.equal(groups.get("D"), groups.get("F"));
  assert.notEqual(groups.get("A"), groups.get("D"));
});

test("directed transfer cycles require ordered records, matching currencies and transfer evidence", () => {
  const graph = fixture([
    ["A", "B", "TRANSFERS_TO", 1, 1], ["B", "C", "TRANSFERS_TO", 1, 2], ["C", "A", "TRANSFERS_TO", 1, 3],
    ["C", "A", "USES_DEVICE"], ["A", "D", "TRANSFERS_TO", 1, 4, "USD"], ["D", "A", "TRANSFERS_TO", 1, 5],
    ["A", "E", "TRANSFERS_TO", 1, 6, "TRY", false], ["E", "A", "TRANSFERS_TO", 1, 7]
  ]);
  const cycles = transferCycles(graph);
  assert.equal(cycles.cycles.length, 1);
  assert.deepEqual(cycles.cycles[0].nodeIds, ["A", "B", "C", "A"]);
  assert.deepEqual(cycles.cycles[0].transactionIds.map(id => id.split("/").at(-1)), ["1", "2", "3"]);
  assert.equal(transferCycles(graph, { maxChecks: 1 }).truncated, true);
  const outOfOrder = fixture([["A", "B", "TRANSFERS_TO", 1, 1], ["B", "C", "TRANSFERS_TO", 1, 3], ["C", "A", "TRANSFERS_TO", 1, 2]]);
  assert.equal(transferCycles(outOfOrder).cycles.length, 0);
});

test("legitimate device and IP sharing are zero point observations without repeat evidence", () => {
  const graph = fixture([["A", "DEVICE:D"], ["B", "DEVICE:D"], ["A", "IP_ADDRESS:P", "USES_IP"], ["B", "IP_ADDRESS:P", "USES_IP"]]);
  const { patterns } = detectPatterns(graph);
  assert.deepEqual(patterns.map(item => [item.type, item.severity]), [["SHARED_DEVICE", 0], ["SHARED_IP", 0]]);
  assert.equal(new GraphRiskEngine().evaluate(graph, graph, communities(graph)).scores.get("A").score, 0);
});

test("propagation deduplicates source paths, decays per hop, and reports additive capped contributions", () => {
  const event = transaction("T");
  const graph = fixture([["A", event, "PARTICIPATES_IN_TRANSACTION"], ["B", "A", "TRANSFERS_TO"], ["C", "A", "USES_DEVICE"], ["B", "C", "TRANSFERS_TO"]]);
  graph.nodes.get(event).decision = { id: "d-1", at: graph.asOf, status: "FRAUD" };
  const config = riskConfiguration({ weights: { DIRECT_CONFIRMED_FRAUD: 100, RECENT_RELATIONSHIPS: 100, RISKY_NEIGHBORHOOD: 100 } });
  const candidates = propagateRisk(graph, config).affected;
  assert.equal(candidates.get("B").length, 1);
  assert.equal(candidates.get("A")[0].hops, 1);
  assert.equal(candidates.get("B")[0].hops, 2);
  assert.ok(candidates.get("B")[0].strength < candidates.get("A")[0].strength);
  const engine = new GraphRiskEngine(config);
  const inputs = [graph, graph, communities(graph)];
  const result = engine.evaluate(...inputs).scores.get("A");
  assert.equal(result.score, 100);
  assert.equal(result.score, result.signals.reduce((sum, item) => sum + item.contribution, 0));
  assert.ok(result.signals.some(signal => signal.transactionIds.includes("T")));
  assert.deepEqual(result, engine.evaluate(...inputs).scores.get("A"));
  assert.notEqual(result.configurationVersion, riskConfiguration().version);
});

test("as-of excludes future activity, future decisions, mutable status and ground-truth labels", () => {
  const early = transfer("early", "A", "B", 1, { groundTruthFraud: true, reviewStatus: "FRAUD", decisionBy: "System" });
  const state = { transactions: [early], audits: [], personalCustomers: [] };
  const explorer = new NetworkExplorer(new GraphIndex(() => state));
  const inspect = at => explorer.read("entity", new URLSearchParams({ id: customer("A"), asOf: iso(at) }));
  const before = inspect(3);
  assert.equal(before.risk.score, 0);
  state.transactions.push(transfer("late", "A", "C", 2, { graphRecordedAt: iso(8), senderIban: cohortIban }));
  state.audits.push({ id: "future-decision", transactionId: "early", actor: "analyst.one", action: "DECISION", detail: "FRAUD", createdAt: iso(6) });
  assert.deepEqual(inspect(3), before);
  assert.equal(inspect(7).risk.relatedFraud[0].transactionId, "early");
  assert.equal(inspect(7).entity.lastSeen, iso(2));
  assert.equal(inspect(9).entity.lastSeen, iso(8));
  assert.ok(inspect(9).connections.some(node => node.id === customer("C")));
  state.audits.push({ id: "reversal", transactionId: "early", actor: "analyst.one", action: "BULK_DECISION", detail: "NOT_FRAUD", createdAt: iso(10) });
  assert.equal(inspect(11).risk.relatedFraud.length, 0);
  assert.equal(inspect(7).risk.relatedFraud[0].decisionId, "future-decision");
});

test("new purchases link trusted cross-channel entities without merging lookalikes", () => {
  const state = { transactions: [transfer("w", "A", "B", 1)], audits: [], personalCustomers: [] };
  const index = new GraphIndex(() => state);
  const asOf = Date.parse(iso(10));
  const first = index.snapshot({ asOf });
  const purchase = { channel: "POS", id: "p", occurredAt: iso(3), ccNo: "1234 **** **** 9876", graphIdentity: { customerNumber: "A", cardId: "card-a", merchantId: "merchant-a" } };
  state.transactions.push(purchase, { ...purchase, channel: "PHYSICAL_POS", id: "f", occurredAt: iso(4) });
  const snapshot = index.snapshot({ asOf });
  assert.deepEqual([...snapshot.nodes.get(customer("A")).channels], ["WALLET", "POS", "PHYSICAL_POS"]);
  assert.deepEqual([...snapshot.nodes.get("CARD:card-a").transactions], ["p", "f"]);
  assert.equal([...snapshot.nodes.values()].filter(node => node.type === "MERCHANT").length, 1);
  assert.equal(first.nodes.has("CARD:card-a"), false);
  assert.equal(index.snapshot({ asOf }), snapshot);
});
