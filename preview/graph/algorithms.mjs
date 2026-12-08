import { edgeStrength } from "./model.mjs";

export function* neighbors(graph, id, { direction = "both", edgeTypes, nodeTypes, endpoints } = {}) {
  for (const [index, key] of [[graph.outgoing, "target"], [graph.incoming, "source"]]) {
    if (direction === "out" && key === "source" || direction === "in" && key === "target") continue;
    for (const edge of index.get(id) || []) {
      const next = edge[key];
      if (edgeTypes?.size && !edgeTypes.has(edge.type)) continue;
      if (nodeTypes?.size && !nodeTypes.has(graph.nodes.get(next).type) && !endpoints?.has(next)) continue;
      yield { id: next, edge };
    }
  }
}

export function traverse(graph, start, { strategy = "bfs", depth = 2, maxNodes = 140, maxEdges = 1800, ...filters } = {}) {
  const nodes = new Map();
  const edges = new Map();
  let truncated = false;
  if (!graph.nodes.has(start)) return { nodes, edges, truncated };
  nodes.set(start, { depth: 0, parent: null, edgeId: null });
  const queue = [start];
  const stack = [{ id: start, iterator: neighbors(graph, start, filters) }];
  let cursor = 0;
  let visitedEdges = 0;
  const add = (id, parent, edge, level) => {
    const previous = nodes.get(id);
    if (previous && previous.depth <= level) return false;
    if (!previous && nodes.size >= maxNodes) {
      truncated = true;
      return false;
    }
    nodes.set(id, { depth: level, parent, edgeId: edge.id });
    return true;
  };
  if (strategy === "dfs") {
    while (stack.length) {
      const current = stack.at(-1);
      const next = current.iterator.next();
      if (next.done || nodes.get(current.id).depth >= depth) {
        stack.pop();
        continue;
      }
      if (++visitedEdges > maxEdges) { truncated = true; break; }
      const { id, edge } = next.value;
      if (add(id, current.id, edge, nodes.get(current.id).depth + 1)) stack.push({ id, iterator: neighbors(graph, id, filters) });
    }
  } else {
    while (cursor < queue.length && visitedEdges <= maxEdges) {
      const current = queue[cursor++];
      const level = nodes.get(current).depth;
      if (level >= depth) continue;
      for (const { id, edge } of neighbors(graph, current, filters)) {
        if (++visitedEdges > maxEdges) { truncated = true; break; }
        if (add(id, current, edge, level + 1)) queue.push(id);
      }
    }
  }
  let inspectedEdges = 0;
  for (const id of nodes.keys()) {
    for (const { id: other, edge } of neighbors(graph, id, { ...filters, direction: "out", endpoints: nodes })) {
      if (++inspectedEdges > maxEdges) return { nodes, edges, truncated: true };
      if (nodes.has(other)) edges.set(edge.id, edge);
    }
  }
  for (const entry of nodes.values()) {
    if (entry.edgeId) edges.set(entry.edgeId, graph.edges.get(entry.edgeId));
  }
  return { nodes, edges, truncated };
}

export function graphSubset(graph, selection) {
  const nodes = new Map();
  const incoming = new Map();
  const outgoing = new Map();
  for (const id of selection.nodes.keys()) nodes.set(id, graph.nodes.get(id));
  for (const edge of selection.edges.values()) {
    if (!outgoing.has(edge.source)) outgoing.set(edge.source, []);
    if (!incoming.has(edge.target)) incoming.set(edge.target, []);
    outgoing.get(edge.source).push(edge);
    incoming.get(edge.target).push(edge);
  }
  return { ...graph, nodes, incoming, outgoing, edges: selection.edges };
}

export function shortestPath(graph, source, target, { weighted = false, maxNodes = 600, maxEdges = 6000, ...filters } = {}) {
  const truncated = { found: false, truncated: true };
  if (!graph.nodes.has(source) || !graph.nodes.has(target)) return { found: false, truncated: false };
  const pending = new Map([[source, 0]]);
  const settled = new Set();
  const previous = new Map();
  const endpoints = new Set([source, target]);
  let examined = 0;
  while (pending.size) {
    let [current, cost] = pending.entries().next().value;
    if (weighted) {
      for (const [id, distance] of pending) if (distance < cost) [current, cost] = [id, distance];
    }
    if (current === target) {
      const nodeIds = [target];
      const edgeIds = [];
      while (current !== source) {
        const item = previous.get(current);
        edgeIds.unshift(item.edgeId);
        current = item.id;
        nodeIds.unshift(current);
      }
      return { found: true, nodeIds, edgeIds, hops: edgeIds.length, cost, truncated: false };
    }
    pending.delete(current);
    settled.add(current);
    if (settled.size >= maxNodes) return truncated;
    for (const { id, edge } of neighbors(graph, current, { ...filters, endpoints })) {
      if (++examined > maxEdges) return truncated;
      if (settled.has(id)) continue;
      // Repeated observations strengthen an edge and reduce its weighted distance cost.
      const distance = cost + (weighted ? 1 / edgeStrength(edge) : 1);
      if (distance >= (pending.get(id) ?? Infinity)) continue;
      pending.set(id, distance);
      previous.set(id, { id: current, edgeId: edge.id });
    }
  }
  return { found: false, truncated: false };
}

export function components(graph) {
  const unvisited = new Set(graph.nodes.keys());
  const groups = [];
  while (unvisited.size) {
    const first = unvisited.values().next().value;
    const component = traverse(graph, first, { depth: Infinity, maxNodes: Infinity, maxEdges: Infinity });
    for (const id of component.nodes.keys()) unvisited.delete(id);
    groups.push(component);
  }
  return groups;
}

export function communities(graph, iterations = 16) {
  const ids = [...graph.nodes.keys()].sort();
  const membership = new Map(ids.map(id => [id, id]));
  for (let iteration = 0; iteration < iterations; iteration++) {
    let changed = false;
    for (const id of ids) {
      const weights = new Map();
      for (const { id: other, edge } of neighbors(graph, id)) {
        const label = membership.get(other);
        weights.set(label, (weights.get(label) || 0) + edgeStrength(edge));
      }
      const current = membership.get(id);
      let preferred = current;
      for (const label of [...weights.keys()].sort()) {
        if (weights.get(label) > (weights.get(preferred) || 0)) preferred = label;
      }
      if (preferred !== current) { membership.set(id, preferred); changed = true; }
    }
    if (!changed) break;
  }
  return membership;
}

export function centrality(graph, iterations = 30) {
  const ids = [...graph.nodes.keys()];
  const count = ids.length;
  if (!count) return new Map();
  const adjacent = new Map();
  const outgoing = new Map();
  const metrics = new Map();
  for (const id of ids) {
    const sources = new Set((graph.incoming.get(id) || []).map(edge => edge.source));
    const targets = new Set((graph.outgoing.get(id) || []).map(edge => edge.target));
    const links = [...new Set([...sources, ...targets])];
    outgoing.set(id, targets);
    adjacent.set(id, links);
    metrics.set(id, { degree: links.length, degreeCentrality: links.length / Math.max(1, count - 1), inDegree: sources.size, outDegree: targets.size, pageRank: 1 / count, betweenness: 0 });
  }
  const damping = 0.85;
  for (let step = 0; step < iterations; step++) {
    let dangling = 0;
    for (const id of ids) if (!outgoing.get(id).size) dangling += metrics.get(id).pageRank;
    const baseline = (1 - damping + dangling * damping) / count;
    const next = new Map(ids.map(id => [id, baseline]));
    for (const [id, targets] of outgoing) {
      const share = damping * metrics.get(id).pageRank / targets.size;
      for (const target of targets) next.set(target, next.get(target) + share);
    }
    for (const id of ids) metrics.get(id).pageRank = next.get(id);
  }
  // Brandes on the weak projection measures brokerage even through ownership edges in either direction.
  for (const root of ids) {
    const queue = [root];
    const parents = new Map();
    const distance = new Map([[root, 0]]);
    const paths = new Map([[root, 1]]);
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const current = queue[cursor];
      const nextDistance = distance.get(current) + 1;
      for (const id of adjacent.get(current)) {
        if (!distance.has(id)) { distance.set(id, nextDistance); queue.push(id); }
        if (distance.get(id) !== nextDistance) continue;
        if (!parents.has(id)) parents.set(id, []);
        parents.get(id).push(current);
        paths.set(id, (paths.get(id) || 0) + paths.get(current));
      }
    }
    const dependency = new Map();
    for (const id of queue.reverse()) {
      const score = dependency.get(id) || 0;
      for (const parent of parents.get(id) || []) {
        const share = paths.get(parent) / paths.get(id) * (1 + score);
        dependency.set(parent, (dependency.get(parent) || 0) + share);
      }
      if (id !== root) metrics.get(id).betweenness += score / Math.max(1, (count - 1) * (count - 2));
    }
  }
  return metrics;
}

export function transferCycles(graph, { maximumLength = 5, maximumSpan = 24 * 3600000, maxChecks = 16000, maxCycles = 35 } = {}) {
  const transfers = new Map();
  for (const [id, edges] of graph.outgoing) {
    const items = edges.filter(edge => edge.type === "TRANSFERS_TO").flatMap(edge => [...edge.transactions.values()]
      .filter(tx => tx.transferRecorded && tx.currency && tx.amount > 0)
      .map(tx => ({ edge, tx })));
    if (items.length) transfers.set(id, items.sort((a, b) => a.tx.at - b.tx.at || a.tx.id.localeCompare(b.tx.id)));
  }
  const cycles = new Map();
  let checks = 0;
  let truncated = false;
  function visit(start, current, chain, visited) {
    if (chain.length === maximumLength || truncated) return;
    for (const step of transfers.get(current) || []) {
      if (++checks > maxChecks || cycles.size >= maxCycles) { truncated = true; return; }
      const first = chain[0]?.tx;
      const previous = chain.at(-1)?.tx;
      if (first && (step.tx.currency !== first.currency || step.tx.at <= previous.at || step.tx.at - first.at > maximumSpan)) continue;
      if (step.edge.target === start && chain.length) {
        const path = [...chain, step];
        const key = JSON.stringify(path.map(item => item.edge.id));
        if (!cycles.has(key)) cycles.set(key, {
          nodeIds: [...path.map(item => item.edge.source), start],
          edgeIds: path.map(item => item.edge.id),
          transactionIds: path.map(item => item.tx.id),
          currency: step.tx.currency,
          startedAt: path[0].tx.at,
          endedAt: step.tx.at
        });
      } else if (!visited.has(step.edge.target)) {
        visited.add(step.edge.target);
        visit(start, step.edge.target, [...chain, step], visited);
        visited.delete(step.edge.target);
      }
    }
  }
  for (const start of [...transfers.keys()].sort()) visit(start, start, [], new Set([start]));
  return { cycles: [...cycles.values()], truncated };
}
