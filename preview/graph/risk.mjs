import { createHash } from "node:crypto";
import { neighbors, transferCycles } from "./algorithms.mjs";
import { edgeStrength } from "./model.mjs";

const DAY = 86400000;
const defaultWeights = {
  SHARED_DEVICE: 16, SHARED_CARD: 19, SHARED_IP: 4, SHARED_BANK_ACCOUNT: 17,
  DIRECT_CONFIRMED_FRAUD: 38, INDIRECT_CONFIRMED_FRAUD: 26, FUND_TRANSFER_NETWORK: 15,
  CIRCULAR_FUND_TRANSFER: 28, DENSE_CUSTOMER_CLUSTER: 9, SHARED_INSTRUMENT_USAGE: 10,
  CROSS_CHANNEL: 0, MERCHANT_CONCENTRATION: 5, FINANCIAL_INTERMEDIARY: 16,
  RISKY_COMMUNITY: 8, RISKY_NEIGHBORHOOD: 7, RECENT_RELATIONSHIPS: 5
};
const defaultStrengths = {
  OWNS_WALLET: .7, OWNS_CARD: .72, USES_CARD: .87, USES_DEVICE: .62, USES_IP: .16,
  TRANSFERS_TO: .89, ATTEMPTED_TRANSFER_TO: .42, PAYS_MERCHANT: .53, LINKED_TO_BANK_ACCOUNT: .83,
  IDENTIFIES_ACCOUNT: .52, PARTICIPATES_IN_TRANSACTION: .92, PROCESSED_ON_TERMINAL: .25
};
const entityFactors = { TRANSACTION: 1, CUSTOMER: 1, WALLET: .88, MERCHANT: .66, CARD: .9, DEVICE: .62, IP_ADDRESS: .24, IBAN: .66, BANK_ACCOUNT: .93 };
const unit = value => Math.max(0, Math.min(1, value));
const unique = values => [...new Set(values)];

function weightedSettings(defaults, overrides, maximum) {
  const output = { ...defaults };
  for (const [key, value] of Object.entries(overrides || {})) {
    if (!Object.hasOwn(output, key) || !Number.isFinite(value) || value < 0 || value > maximum) throw new Error(`Invalid graph risk setting: ${key}`);
    output[key] = value;
  }
  return output;
}

export function riskConfiguration({ weights, relationshipStrengths, propagationHops = 3, halfLifeDays = 30 } = {}) {
  if (!Number.isInteger(propagationHops) || propagationHops < 1 || propagationHops > 4) throw new Error("Graph risk propagationHops must be an integer from 1 to 4");
  if (!Number.isFinite(halfLifeDays) || halfLifeDays < 1 || halfLifeDays > 365) throw new Error("Graph risk halfLifeDays must be between 1 and 365");
  const settings = {
    weights: weightedSettings(defaultWeights, weights, 100),
    relationshipStrengths: weightedSettings(defaultStrengths, relationshipStrengths, 1),
    propagationHops, halfLifeDays
  };
  const hash = createHash("sha256").update(JSON.stringify(settings)).digest("hex").slice(0, 12);
  return { ...settings, version: `1-${hash}` };
}

function evidenceIds(edges) {
  return unique(edges.flatMap(edge => [...edge.transactions.keys()]));
}

function pattern(type, entityIds, edges, severity, explanation, asOf, transactionIds = evidenceIds(edges)) {
  const entities = unique(entityIds);
  const edgeIds = unique(edges.map(edge => edge.id));
  const key = JSON.stringify([type, [...entities].sort(), [...edgeIds].sort()]);
  return {
    id: createHash("sha256").update(key).digest("hex").slice(0, 20), type,
    entityIds: entities, edgeIds, transactionIds: unique(transactionIds),
    detectedAt: new Date(asOf).toISOString(), severity: unit(severity), explanation
  };
}

function distinctCustomers(graph, id, types) {
  const customers = new Map();
  for (const { id: other, edge } of neighbors(graph, id, { edgeTypes: new Set(types) })) {
    if (graph.nodes.get(other).type !== "CUSTOMER") continue;
    if (!customers.has(other)) customers.set(other, []);
    customers.get(other).push(edge);
  }
  return customers;
}

function transferRecords(edge) {
  return [...edge.transactions.values()].filter(tx => tx.transferRecorded && tx.amount > 0);
}

export function detectPatterns(graph, fullGraph = graph) {
  const patterns = [];
  const add = (type, ids, edges, severity, text, txs) => patterns.push(pattern(type, ids, edges, severity, text, graph.asOf, txs));
  const instruments = {
    DEVICE: ["SHARED_DEVICE", ["USES_DEVICE"], 2], CARD: ["SHARED_CARD", ["USES_CARD", "OWNS_CARD"], 2],
    IP_ADDRESS: ["SHARED_IP", ["USES_IP"], 2], BANK_ACCOUNT: ["SHARED_BANK_ACCOUNT", ["LINKED_TO_BANK_ACCOUNT"], 2]
  };
  const customerPairs = new Map();
  for (const [id, entity] of graph.nodes) {
    const instrument = instruments[entity.type];
    if (instrument) {
      const [type, relations, minimum] = instrument;
      const customers = distinctCustomers(graph, id, relations);
      if (customers.size >= minimum) {
        const edges = [...customers.values()].flat();
        const corroborated = [...customers.values()].filter(connections => connections.some(edge => edge.transactions.size >= 2)).length;
        const degree = distinctCustomers(fullGraph, id, relations).size;
        const crowd = Math.max(1, Math.sqrt(degree / 5));
        let severity = unit((customers.size - 1) / 3) / crowd;
        if (type === "SHARED_IP" || type === "SHARED_DEVICE") severity *= corroborated < 2 ? 0 : .8;
        add(type, [id, ...customers.keys()], edges, severity, `${customers.size} customers used the same ${entity.type.toLowerCase().replaceAll("_", " ")}. ${corroborated} have repeated transaction evidence. Shared access can have legitimate explanations.`);
        if (type === "SHARED_CARD" && entity.channels.size >= 2 && evidenceIds(edges).length >= 3) {
          add("SHARED_INSTRUMENT_USAGE", [id, ...customers.keys()], edges, severity, `The same verified card was used by multiple customers across ${entity.channels.size} channels.`);
        }
        if (severity > 0 && type !== "SHARED_IP") {
          for (const owner of customers.keys()) {
            if (!customerPairs.has(owner)) customerPairs.set(owner, new Map());
            for (const other of customers.keys()) {
              if (owner === other) continue;
              const pair = customerPairs.get(owner);
              if (!pair.has(other)) pair.set(other, []);
              pair.get(other).push(...customers.get(owner), ...customers.get(other));
            }
          }
        }
      }
    }
    if (["CUSTOMER", "CARD", "MERCHANT"].includes(entity.type) && entity.channels.size >= 2) {
      const transactions = [...entity.transactions].map(tx => graph.transactions.get(tx)).filter(Boolean);
      const edges = [...neighbors(graph, id)].map(item => item.edge).filter(edge => edge.type === "PARTICIPATES_IN_TRANSACTION");
      add("CROSS_CHANNEL", [id], edges, 0, `The same verified entity appears in ${[...entity.channels].sort().join(", ")}.`, transactions.map(tx => tx.id));
    }
    if (entity.type === "MERCHANT") {
      const customers = distinctCustomers(graph, id, ["PAYS_MERCHANT"]);
      if (customers.size >= 4) {
        const edges = [...customers.values()].flat();
        const distinctPayments = evidenceIds(edges).length;
        const repeated = [...customers.values()].filter(connections => evidenceIds(connections).length >= 3).length;
        const degree = distinctCustomers(fullGraph, id, ["PAYS_MERCHANT"]).size;
        const severity = repeated >= 3 && degree <= 12 ? unit(repeated / degree) * .6 : 0;
        add("MERCHANT_CONCENTRATION", [id, ...customers.keys()], edges, severity, `${distinctPayments} customer payments connect ${customers.size} verified customers to this merchant. ${repeated} customers made at least three payments.`);
      }
    }
    if (entity.type !== "CUSTOMER" && entity.type !== "BANK_ACCOUNT") continue;
    const incoming = (graph.incoming.get(id) || []).filter(edge => edge.type === "TRANSFERS_TO" && transferRecords(edge).length);
    const outgoing = (graph.outgoing.get(id) || []).filter(edge => edge.type === "TRANSFERS_TO" && transferRecords(edge).length);
    if (incoming.length >= 3 || outgoing.length >= 3) {
      const edges = incoming.length >= outgoing.length ? incoming : outgoing;
      const direction = edges === incoming ? "received funds from" : "sent funds to";
      const count = edges.reduce((total, edge) => total + transferRecords(edge).length, 0);
      const all = edges.flatMap(transferRecords);
      const age = Math.max(...all.map(tx => tx.at)) - Math.min(...all.map(tx => tx.at));
      const severity = unit((edges.length - 2) / 6) * (age <= DAY ? 1 : .4);
      add("FUND_TRANSFER_NETWORK", [id, ...edges.map(edge => edges === incoming ? edge.source : edge.target)], edges, severity, `This entity ${direction} ${edges.length} counterparties across ${count} recorded wallet transfers.`, all.map(tx => tx.id));
    }
    if (incoming.length >= 2 && outgoing.length >= 2) {
      const recordedIn = incoming.flatMap(transferRecords).sort((a, b) => a.at - b.at);
      const recordedOut = outgoing.flatMap(transferRecords).sort((a, b) => a.at - b.at);
      const recentOut = recordedOut.filter(tx => recordedIn.some(receipt => receipt.currency === tx.currency && tx.at > receipt.at && tx.at - receipt.at <= 3600000));
      if (recentOut.length >= 2) {
        add("FINANCIAL_INTERMEDIARY", [id], [...incoming, ...outgoing], unit(recentOut.length / 5), `${recentOut.length} outgoing transfers followed an incoming transfer of the same currency within one hour.`, [...recordedIn, ...recentOut].map(tx => tx.id));
      }
    }
  }
  for (const [id, peers] of customerPairs) {
    if (peers.size < 2) continue;
    const connections = [...peers.values()].flat();
    const instruments = new Set(connections.map(edge => edge.target));
    if (instruments.size < 2) continue;
    add("DENSE_CUSTOMER_CLUSTER", [id], connections, unit(peers.size / 5), `This customer is connected to ${peers.size} other customers through ${instruments.size} shared instruments or devices within the network.`);
  }
  const { cycles, truncated } = transferCycles(graph);
  for (const cycle of cycles) {
    add("CIRCULAR_FUND_TRANSFER", cycle.nodeIds, cycle.edgeIds.map(id => graph.edges.get(id)), 1, `${cycle.transactionIds.length} chronological ${cycle.currency} wallet transfers form a closed directed path within 24 hours.`, cycle.transactionIds);
  }
  return { patterns, cycles, truncated };
}

export function propagateRisk(graph, configuration, fullGraph = graph) {
  const affected = new Map();
  const confirmed = [...graph.nodes.values()].filter(node => node.decision?.status === "FRAUD").sort((a, b) => a.id.localeCompare(b.id));
  let truncated = false;
  for (const source of confirmed) {
    const recency = 2 ** (-Math.max(0, graph.asOf - source.decision.at) / (configuration.halfLifeDays * DAY));
    const levels = [[{ id: source.id, strength: recency, nodeIds: [source.id], edgeIds: [] }]];
    const best = new Map();
    let examined = 0;
    for (let depth = 1; depth <= configuration.propagationHops; depth++) {
      const wave = new Map();
      for (const path of levels.at(-1)) {
        for (const { id, edge } of neighbors(graph, path.id)) {
          if (++examined > 4000) { truncated = true; break; }
          if (path.nodeIds.includes(id)) continue;
          const relationshipRecency = 2 ** (-Math.max(0, graph.asOf - edge.lastSeen) / (configuration.halfLifeDays * DAY));
          const frequency = Math.min(1, .72 + .14 * (edgeStrength(edge) - 1));
          const degree = (fullGraph.incoming.get(id)?.length || 0) + (fullGraph.outgoing.get(id)?.length || 0);
          const destination = graph.nodes.get(id);
          const degreePenalty = Math.max(1, Math.sqrt(degree / (destination.type === "IP_ADDRESS" ? 4 : 20)));
          const strength = path.strength * configuration.relationshipStrengths[edge.type] * relationshipRecency * frequency * entityFactors[destination.type] * .85 / degreePenalty;
          if (strength <= (wave.get(id)?.strength || 0)) continue;
          wave.set(id, { id, strength, nodeIds: [...path.nodeIds, id], edgeIds: [...path.edgeIds, edge.id] });
        }
        if (examined > 4000) break;
      }
      if (!wave.size) break;
      for (const result of wave.values()) if (result.strength > (best.get(result.id)?.strength || 0)) best.set(result.id, result);
      if (examined > 4000) break;
      levels.push([...wave.values()]);
    }
    for (const result of best.values()) {
      if (!affected.has(result.id)) affected.set(result.id, []);
      affected.get(result.id).push({ ...result, sourceId: source.id, transactionId: source.identifier, decisionId: source.decision.id, decisionAt: source.decision.at, hops: result.edgeIds.length });
    }
  }
  for (const paths of affected.values()) paths.sort((a, b) => b.strength - a.strength || a.sourceId.localeCompare(b.sourceId));
  return { affected, truncated };
}

export class GraphRiskEngine {
  constructor(configuration = riskConfiguration()) {
    this.configuration = configuration;
  }

  evaluate(graph, fullGraph, membership) {
    const configuration = this.configuration;
    const detected = detectPatterns(graph, fullGraph);
    const propagated = propagateRisk(graph, configuration, fullGraph);
    const patternsByEntity = new Map();
    for (const item of detected.patterns) {
      item.riskContribution = Math.round(item.severity * configuration.weights[item.type]);
      for (const id of item.entityIds) {
        if (!patternsByEntity.has(id)) patternsByEntity.set(id, []);
        patternsByEntity.get(id).push(item);
      }
    }
    const groupMembers = new Map();
    for (const [id, label] of membership) {
      if (!groupMembers.has(label)) groupMembers.set(label, []);
      groupMembers.get(label).push(id);
    }
    const scores = new Map();
    const edgeRisk = new Map();
    for (const [id, node] of graph.nodes) {
      const signals = {};
      const patterns = [...(patternsByEntity.get(id) || [])];
      const related = propagated.affected.get(id) || [];
      const record = (type, severity, explanation, edgeIds, transactionIds, paths = []) => {
        const points = Math.round(unit(severity) * configuration.weights[type]);
        if (!points || (signals[type]?.points || 0) >= points) return;
        signals[type] = { type, points, explanation, edgeIds: unique(edgeIds), transactionIds: unique(transactionIds), paths };
      };
      for (const item of patterns) record(item.type, item.severity, item.explanation, item.edgeIds, item.transactionIds);
      for (const [type, paths] of [["DIRECT_CONFIRMED_FRAUD", related.filter(path => path.hops === 1)], ["INDIRECT_CONFIRMED_FRAUD", related.filter(path => path.hops > 1)]]) {
        if (!paths.length) continue;
        const severity = 1 - paths.reduce((remaining, path) => remaining * (1 - path.strength), 1);
        const edges = unique(paths.flatMap(path => path.edgeIds));
        const transactions = unique([...paths.map(path => path.transactionId), ...evidenceIds(edges.map(edge => graph.edges.get(edge)))]);
        const description = `${paths.length} audited fraud transaction${paths.length === 1 ? "" : "s"} reached by ${type === "DIRECT_CONFIRMED_FRAUD" ? "direct" : "indirect"} graph connections.`;
        record(type, severity, description, edges, transactions, paths);
        const item = pattern(type, [id, ...paths.map(path => path.sourceId)], edges.map(edge => graph.edges.get(edge)), severity, description, graph.asOf, transactions);
        item.riskContribution = signals[type]?.points || 0;
        patterns.push(item);
      }
      const cohort = groupMembers.get(membership.get(id)) || [];
      const localPaths = related.filter(path => path.strength >= .08);
      const confirmedInGroup = localPaths.filter(path => membership.get(path.sourceId) === membership.get(id));
      if (cohort.length >= 3 && confirmedInGroup.length) {
        record("RISKY_COMMUNITY", unit(confirmedInGroup.length * 4 / cohort.length), `${confirmedInGroup.length} reachable audited fraud transactions share this community.`, confirmedInGroup.flatMap(path => path.edgeIds), confirmedInGroup.map(path => path.transactionId), confirmedInGroup);
      }
      const direct = localPaths.filter(path => path.hops === 1);
      const degree = new Set([...neighbors(graph, id)].map(item => item.id)).size;
      if (direct.length) {
        record("RISKY_NEIGHBORHOOD", direct.length / Math.max(1, degree), `${direct.length} of ${degree} directly connected entities are audited fraud transactions.`, direct.flatMap(path => path.edgeIds), direct.map(path => path.transactionId), direct);
      }
      const recent = patterns.filter(item => item.severity > 0 && item.edgeIds.some(key => graph.asOf - graph.edges.get(key).lastSeen <= DAY));
      if (recent.length) {
        record("RECENT_RELATIONSHIPS", Math.max(...recent.map(item => item.severity)), "A supporting relationship for an observed risk pattern appeared within the last 24 hours.", recent.flatMap(item => item.edgeIds), recent.flatMap(item => item.transactionIds));
      }
      let total = 0;
      const contributions = Object.values(signals).sort((a, b) => b.points - a.points || a.type.localeCompare(b.type)).map(signal => {
        const contribution = Math.min(100 - total, signal.points);
        total += contribution;
        for (const edge of signal.edgeIds) edgeRisk.set(edge, Math.max(edgeRisk.get(edge) || 0, contribution));
        return { ...signal, contribution };
      });
      scores.set(id, {
        entityId: id, entityType: node.type, score: total, signals: contributions, patterns, relatedFraud: related,
        evaluatedAt: new Date(graph.asOf).toISOString(), configurationVersion: configuration.version
      });
    }
    return { scores, edgeRisk, cycles: detected.cycles, truncated: detected.truncated || propagated.truncated };
  }
}
