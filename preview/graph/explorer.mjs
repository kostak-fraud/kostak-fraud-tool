import { centrality, communities, graphSubset, neighbors, shortestPath, traverse } from "./algorithms.mjs";
import { edgeStrength, entityId, entityTypes, relationshipTypes, timestamp } from "./model.mjs";
import { GraphRiskEngine } from "./risk.mjs";

const NODE_LIMIT = 110;
const EDGE_LIMIT = 470;
const ANALYSIS_LIMIT = 170;
const EVIDENCE_LIMIT = 30;
const statuses = ["CONFIRMED_FRAUD", "SUSPICIOUS", "NORMAL", "FRAUD", "NOT_FRAUD", "ON_HOLD", "WAITING_FOR_REVIEW", "IN_REVIEW", "UNREVIEWED", "NOT_APPLICABLE"];
const iso = time => new Date(time).toISOString();
const unique = values => [...new Set(values)];
const readable = value => value?.replaceAll("_", " ");

export class GraphRequestError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

function dateQuery(params, key) {
  const value = params.get(key);
  if (!value) return undefined;
  const adjusted = key === "to" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T23:59:59.999Z` : value;
  const time = timestamp(adjusted);
  if (!Number.isFinite(time)) throw new GraphRequestError(`Invalid ${key} timestamp`);
  return time;
}

function integerQuery(params, key, minimum, maximum, fallback) {
  const value = params.get(key);
  if (value === null || value === "") return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum || number > maximum) throw new GraphRequestError(`Invalid ${key}. Enter ${minimum}–${maximum}.`);
  return number;
}

function optionQuery(params, key, values, fallback) {
  const value = params.get(key);
  if (!value) return fallback;
  if (!values.includes(value)) throw new GraphRequestError(`Invalid ${key}`);
  return value;
}

function listQuery(params, key, choices) {
  const values = params.getAll(key).flatMap(value => choices ? value.split(",") : [value]).filter(Boolean);
  if (values.length > 16 || choices && values.some(value => !choices.includes(value))) throw new GraphRequestError(`Invalid ${key}`);
  return new Set(values);
}

function clusterSummary(graph, analysis, members, kind, id) {
  const edges = [...analysis.graph.edges.values()].filter(edge => members.has(edge.source) && members.has(edge.target));
  const ids = [...members];
  const nodes = ids.map(key => graph.nodes.get(key));
  const transactionIds = unique([...nodes.filter(node => node.type === "TRANSACTION").map(node => node.identifier), ...edges.flatMap(edge => [...edge.transactions.keys()])]);
  const counts = {};
  const amounts = {};
  for (const node of nodes) counts[node.type] = (counts[node.type] || 0) + 1;
  for (const key of transactionIds) {
    const tx = graph.transactions.get(key);
    if (tx?.currency && tx.amount !== null) amounts[tx.currency] = (amounts[tx.currency] || 0) + tx.amount;
  }
  const flagged = nodes.filter(node => analysis.scores.get(node.id).score >= analysis.suspicionThreshold && node.decision?.status !== "FRAUD");
  const highRisk = [...flagged].sort((a, b) => analysis.scores.get(b.id).score - analysis.scores.get(a.id).score || a.id.localeCompare(b.id)).slice(0, 8);
  return {
    kind, id, entityCount: nodes.length, relationshipCount: edges.length, typeCounts: counts,
    confirmedFraudCount: nodes.filter(node => node.decision?.status === "FRAUD").length,
    suspiciousCount: flagged.length,
    sharedInstrumentCount: nodes.filter(node => ["CARD", "BANK_ACCOUNT"].includes(node.type) && new Set([...neighbors(analysis.graph, node.id)].map(item => item.id).filter(key => graph.nodes.get(key).type === "CUSTOMER" && members.has(key))).size >= 2).length,
    transactionCount: transactionIds.length, amounts: roundedAmounts(Object.entries(amounts)),
    highRisk: highRisk.map(node => nodeView(node, analysis)), truncated: analysis.truncated
  };
}

function roundedAmounts(entries) {
  return Object.fromEntries([...entries].map(([currency, amount]) => [currency, Math.round(amount * 100) / 100]));
}

function nodeView(node, analysis, depth = null) {
  const score = analysis?.scores.get(node.id)?.score ?? null;
  const investigationStatus = node.liveStatus || node.decision?.status || (node.type === "TRANSACTION" ? "UNREVIEWED" : "NOT_APPLICABLE");
  const state = node.decision?.status === "FRAUD" ? "CONFIRMED_FRAUD" : score >= analysis?.suspicionThreshold ? "SUSPICIOUS" : "NORMAL";
  return {
    id: node.id, type: node.type, identifier: node.identifier, displayName: node.displayName, metadata: node.metadata,
    firstSeen: iso(node.firstSeen), lastSeen: iso(node.lastSeen), investigationStatus, state, score, depth,
    communityId: analysis?.membership.get(node.id) ?? null, confirmedDecision: node.decision ? { ...node.decision, at: iso(node.decision.at) } : null,
    transactionCount: node.transactions.size, channels: [...node.channels].sort()
  };
}

function edgeView(edge, analysis, includeEvidence = false) {
  const via = includeEvidence ? [...edge.transactions.values()].sort((a, b) => b.at - a.at || a.id.localeCompare(b.id)).slice(0, EVIDENCE_LIMIT) : [];
  return {
    id: edge.id, type: edge.type, source: edge.source, target: edge.target, direction: "SOURCE_TO_TARGET",
    firstSeen: iso(edge.firstSeen), lastSeen: iso(edge.lastSeen), frequency: edge.frequency, weight: edgeStrength(edge),
    transactionCount: edge.transactions.size, amounts: roundedAmounts(edge.amounts), riskContribution: analysis?.edgeRisk.get(edge.id) || 0,
    recordedTransferCount: edge.type === "TRANSFERS_TO" ? edge.recordedTransferCount : null,
    transactions: via.map(transactionView)
  };
}

function transactionView(tx) {
  return { id: tx.id, channel: tx.channel, amount: tx.amount, currency: tx.currency, occurredAt: iso(tx.at), knownAt: iso(tx.knownAt) };
}

function timeCycle(cycle) {
  return { ...cycle, startedAt: iso(cycle.startedAt), endedAt: iso(cycle.endedAt) };
}

function riskEvidence(graph, risk) {
  const transactionIds = unique([...risk.signals.flatMap(signal => signal.transactionIds), ...risk.patterns.flatMap(item => item.transactionIds)]);
  // Prioritize transactions that directly carry an analyst's decision.
  const ids = unique([...risk.relatedFraud.map(path => path.transactionId), ...transactionIds]);
  return {
    ...risk,
    relatedFraud: risk.relatedFraud.map(path => ({ ...path, decisionAt: iso(path.decisionAt), source: graph.nodes.get(path.sourceId).displayName })),
    evidence: ids.slice(0, EVIDENCE_LIMIT).map(id => graph.transactions.get(id)).filter(Boolean).map(transactionView),
    evidenceCount: ids.length
  };
}

export class NetworkExplorer {
  constructor(index, configuration) {
    this.index = index;
    this.riskEngine = new GraphRiskEngine(configuration);
    this.analysisCache = new WeakMap();
  }

  analysis(graph, root, { metrics = true } = {}) {
    if (!this.analysisCache.has(graph)) this.analysisCache.set(graph, new Map());
    const cache = this.analysisCache.get(graph);
    const cached = [...cache.values()].find(item => item.root === root || !item.truncated && item.graph.nodes.has(root));
    if (cached) {
      if (metrics && !cached.metrics) cached.metrics = centrality(cached.graph);
      return cached;
    }
    const bounded = traverse(graph, root, { depth: Infinity, maxNodes: ANALYSIS_LIMIT, maxEdges: 4200 });
    const local = graphSubset(graph, bounded);
    const membership = communities(local);
    const evaluated = this.riskEngine.evaluate(local, graph, membership);
    const analysis = { root, graph: local, membership, metrics: metrics ? centrality(local) : null, ...evaluated, truncated: bounded.truncated || evaluated.truncated, suspicionThreshold: 25 };
    cache.set(root, analysis);
    if (cache.size > 8) cache.delete(cache.keys().next().value);
    return analysis;
  }

  read(path, params) {
    if (path === "options") return { entityTypes, relationshipTypes, statuses };
    const from = dateQuery(params, "from");
    const to = dateQuery(params, "to");
    const asOf = dateQuery(params, "asOf");
    const cutoff = asOf !== undefined && to !== undefined ? Math.min(asOf, to) : asOf ?? to;
    if (from !== undefined && from > (cutoff ?? Date.now())) throw new GraphRequestError("The start date must precede the evaluation time.");
    const graph = this.index.snapshot({ asOf: cutoff === undefined ? undefined : Math.min(cutoff, Date.now()), from });
    const nodeTypes = listQuery(params, "type", entityTypes);
    if (path === "search") return this.search(graph, params, nodeTypes);
    const edgeTypes = listQuery(params, "relationship", relationshipTypes);
    const direction = optionQuery(params, "direction", ["both", "in", "out"], "both");
    const filters = { nodeTypes, edgeTypes, direction };
    const original = this.resolveRoot(graph, params);
    if (path === "path") return this.path(graph, original, params, filters);
    if (path === "network") return this.network(graph, original, params, filters);
    if (path === "entity") return this.entity(graph, original, params);
    if (path === "edge") return this.edge(graph, params);
    throw new GraphRequestError("Graph endpoint not found", 404);
  }

  resolveRoot(graph, params) {
    const root = params.get("id") || (params.get("transaction") && entityId("TRANSACTION", params.get("transaction")));
    if (!root) throw new GraphRequestError("Select an entity to open its network.");
    if (!graph.nodes.has(root)) throw new GraphRequestError("Entity is unavailable at the selected time.", 404);
    return root;
  }

  search(graph, params, nodeTypes) {
    const query = (params.get("q") || "").trim().toLowerCase();
    const limit = integerQuery(params, "limit", 1, 30, 12);
    const matches = [];
    for (const item of graph.nodes.values()) {
      if (nodeTypes.size && !nodeTypes.has(item.type)) continue;
      const name = item.displayName.toLowerCase();
      const key = item.identifier.toLowerCase();
      if (query && !name.includes(query) && !key.includes(query) && !item.id.toLowerCase().includes(query)) continue;
      const exact = key === query || name === query || item.id.toLowerCase() === query;
      const sample = !query && item.type === "CUSTOMER" && key === "cus-network-001";
      const sort = [sample || exact ? 0 : item.type === "CUSTOMER" ? 1 : item.type === "MERCHANT" ? 2 : 3, -item.lastSeen, item.id];
      matches.push({ node: item, sort });
    }
    matches.sort((a, b) => a.sort[0] - b.sort[0] || a.sort[1] - b.sort[1] || a.sort[2].localeCompare(b.sort[2]));
    return { entities: matches.slice(0, limit).map(item => nodeView(item.node)), total: matches.length, asOf: iso(graph.asOf) };
  }

  network(graph, root, params, filters) {
    const depth = integerQuery(params, "depth", 1, 5, 1);
    const minRisk = integerQuery(params, "minRisk", 0, 100, 0);
    const status = optionQuery(params, "status", statuses);
    const strategy = optionQuery(params, "strategy", ["bfs", "dfs"], "bfs");
    const view = optionQuery(params, "view", ["neighborhood", "component", "community"], "neighborhood");
    const expanded = listQuery(params, "expand");
    const collapsed = listQuery(params, "collapse");
    const focus = root;
    const analysis = this.analysis(graph, focus);
    const membership = analysis.membership.get(focus);
    const componentIds = new Set(analysis.graph.nodes.keys());
    const communityIds = new Set([...analysis.membership].filter(([, label]) => label === membership).map(([id]) => id));
    const visibleDepth = depth + Number(expanded.has(focus) && !collapsed.has(focus));
    const selection = traverse(graph, focus, { ...filters, depth: view === "neighborhood" ? visibleDepth : Infinity, strategy, maxNodes: NODE_LIMIT });
    let limited = selection.truncated;
    if (view === "community") {
      let hidden = false;
      for (const id of communityIds) {
        if (selection.nodes.has(id)) continue;
        if (selection.nodes.size >= NODE_LIMIT) { hidden = true; break; }
        const raw = graph.nodes.get(id);
        if (filters.nodeTypes.size && !filters.nodeTypes.has(raw.type)) continue;
        selection.nodes.set(id, { depth: 2, parent: null });
      }
      for (const edge of analysis.graph.edges.values()) {
        if (communityIds.has(edge.source) && communityIds.has(edge.target) && (!filters.edgeTypes.size || filters.edgeTypes.has(edge.type))) selection.edges.set(edge.id, edge);
      }
      limited ||= hidden;
    } else if (view === "neighborhood") {
      for (const id of expanded) {
        if (id === focus || !selection.nodes.has(id) || collapsed.has(id)) continue;
        const extra = traverse(graph, id, { ...filters, depth: 1, maxNodes: NODE_LIMIT });
        limited ||= extra.truncated;
        for (const [next, item] of extra.nodes) {
          if (selection.nodes.has(next)) continue;
          if (selection.nodes.size >= NODE_LIMIT) { limited = true; break; }
          selection.nodes.set(next, { ...item, depth: selection.nodes.get(id).depth + 1 });
        }
        for (const [key, edge] of extra.edges) selection.edges.set(key, edge);
      }
    }
    const nodes = [];
    for (const [id, entry] of selection.nodes) {
      if (view === "community" && !communityIds.has(id) || view === "component" && !componentIds.has(id)) continue;
      if (id !== focus) {
        let ancestor = entry.parent;
        let hidden = false;
        while (ancestor !== null && selection.nodes.has(ancestor)) {
          if (collapsed.has(ancestor)) { hidden = true; break; }
          ancestor = selection.nodes.get(ancestor).parent;
        }
        if (hidden) continue;
      }
      const entity = nodeView(graph.nodes.get(id), analysis.graph.nodes.has(id) ? analysis : this.analysis(graph, id), entry.depth);
      if (id === focus || ((entity.score ?? 0) >= minRisk && (!status || [entity.state, entity.investigationStatus].includes(status)))) nodes.push(entity);
    }
    const visible = new Set(nodes.map(entity => entity.id));
    const edges = [...selection.edges.values()].filter(edge => visible.has(edge.source) && visible.has(edge.target));
    const shownEdges = edges.slice(0, EDGE_LIMIT).map(edge => edgeView(edge, analysis));
    const shownIds = new Set(shownEdges.map(edge => edge.id));
    return {
      root: focus, asOf: iso(graph.asOf), nodes, edges: shownEdges, view, strategy, configurationVersion: this.riskEngine.configuration.version,
      cycles: analysis.cycles.filter(cycle => cycle.edgeIds.every(id => shownIds.has(id))).map(timeCycle),
      availableCycleCount: analysis.cycles.length,
      component: view === "component" ? clusterSummary(graph, analysis, componentIds, "component", focus) : null,
      community: view === "community" ? clusterSummary(graph, analysis, communityIds, "community", membership) : null,
      limited: limited || edges.length > EDGE_LIMIT, analysisLimited: analysis.truncated,
      limits: { renderedNodes: NODE_LIMIT, renderedEdges: EDGE_LIMIT, analyticalNodes: ANALYSIS_LIMIT }
    };
  }

  path(graph, source, params, filters) {
    const target = params.get("target");
    if (!target || !graph.nodes.has(target)) throw new GraphRequestError("Select a second entity available at the evaluation time.", 404);
    const weighted = optionQuery(params, "weighted", ["true", "false"], "false") === "true";
    const result = shortestPath(graph, source, target, { ...filters, weighted, maxNodes: 360 });
    return {
      ...result, weighted, asOf: iso(graph.asOf), costDefinition: weighted ? "Each edge costs 1 divided by its relationship strength" : "Each edge costs one hop",
      nodes: result.nodeIds?.map((id, depth) => nodeView(graph.nodes.get(id), this.analysis(graph, id), depth)) || [],
      edges: result.edgeIds?.map(id => edgeView(graph.edges.get(id), this.analysis(graph, source))) || []
    };
  }

  entity(graph, id, params) {
    const context = params.get("root");
    const contextual = context && graph.nodes.has(context) ? this.analysis(graph, context) : null;
    const analysis = contextual?.graph.nodes.has(id) ? contextual : this.analysis(graph, id);
    const raw = graph.nodes.get(id);
    const direct = [...new Set([...neighbors(graph, id)].map(item => item.id))];
    const scoped = traverse(analysis.graph, id, { depth: 3 });
    const indirect = [...scoped.nodes].filter(([, entry]) => entry.depth > 1);
    const connections = [...scoped.nodes].slice(1, 49).map(([key, info]) => nodeView(graph.nodes.get(key), analysis, info.depth));
    const txs = [...raw.transactions].map(key => graph.transactions.get(key)).filter(Boolean).sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
    const relatedRisk = riskEvidence(graph, analysis.scores.get(id));
    return {
      entity: nodeView(raw, analysis), centrality: analysis.metrics.get(id), risk: relatedRisk,
      directCount: direct.length, indirectCount: indirect.length, connections, connectionLimit: 48, transactionLimit: EVIDENCE_LIMIT,
      transactions: txs.slice(0, EVIDENCE_LIMIT).map(transactionView),
      cycles: analysis.cycles.filter(cycle => cycle.nodeIds.includes(id)).map(timeCycle),
      analysisLimited: analysis.truncated || scoped.truncated,
      labels: { community: "Weighted label propagation on a weak graph", betweenness: "Weak graph Brandes betweenness", pageRank: "Directed PageRank" }
    };
  }

  edge(graph, params) {
    const edge = graph.edges.get(params.get("edge"));
    if (!edge) throw new GraphRequestError("Relationship is unavailable at the selected time.", 404);
    const root = params.get("root");
    const analysis = this.analysis(graph, root && graph.nodes.has(root) ? root : edge.source);
    return { relationship: edgeView(edge, analysis, true), source: nodeView(graph.nodes.get(edge.source), analysis), target: nodeView(graph.nodes.get(edge.target), analysis), label: readable(edge.type), analysisLimited: analysis.truncated };
  }
}
