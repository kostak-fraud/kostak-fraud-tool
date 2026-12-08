import { isIP } from "node:net";

export const entityTypes = ["CUSTOMER", "WALLET", "MERCHANT", "CARD", "DEVICE", "IP_ADDRESS", "IBAN", "BANK_ACCOUNT", "TRANSACTION"];
export const relationshipTypes = ["OWNS_WALLET", "OWNS_CARD", "USES_CARD", "USES_DEVICE", "USES_IP", "TRANSFERS_TO", "ATTEMPTED_TRANSFER_TO", "PAYS_MERCHANT", "LINKED_TO_BANK_ACCOUNT", "IDENTIFIES_ACCOUNT", "PARTICIPATES_IN_TRANSACTION", "PROCESSED_ON_TERMINAL"];
const manualStatuses = new Set(["FRAUD", "NOT_FRAUD", "ON_HOLD"]);

export function timestamp(value) {
  return value == null || value === "" ? NaN : new Date(value).getTime();
}

function identifier(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const normalized = String(value).trim();
  return normalized && !/^(?:n\/?a|null|unknown|undefined|-+)$/i.test(normalized) ? normalized : null;
}

export function entityId(type, key) {
  return `${type}:${key}`;
}

function node(type, key, displayName, metadata = {}) {
  const value = identifier(key);
  return value && { id: entityId(type, value), type, identifier: value, displayName: identifier(displayName) || value, metadata };
}

function ipNode(value) {
  const ip = identifier(value);
  if (!ip || !isIP(ip)) return null;
  const canonical = isIP(ip) === 6 ? new URL(`http://[${ip}]/`).hostname.slice(1, -1) : ip;
  return node("IP_ADDRESS", canonical);
}

function bankNodes(value) {
  const iban = identifier(value)?.replaceAll(/\s/g, "").toUpperCase();
  if (!iban || !/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return [];
  return [node("BANK_ACCOUNT", iban, `Bank account • ${iban.slice(-6)}`), node("IBAN", iban)];
}

function observation(at, knownAt, transaction = null) {
  const nodes = new Map();
  const edges = new Map();
  return {
    at, knownAt, transaction, nodes, edges,
    add(entity) {
      if (entity) {
        const previous = nodes.get(entity.id);
        nodes.set(entity.id, previous ? {
          ...entity,
          displayName: entity.displayName !== entity.identifier ? entity.displayName : previous.displayName,
          metadata: { ...previous.metadata, ...entity.metadata }
        } : entity);
      }
      return entity;
    },
    link(type, source, target, metadata = {}) {
      if (!source || !target || source.id === target.id) return;
      this.add(source);
      this.add(target);
      const id = JSON.stringify([type, source.id, target.id]);
      edges.set(id, { id, type, source: source.id, target: target.id, ...metadata });
    }
  };
}

function addBankAccount(event, value, owner) {
  const [account, iban] = bankNodes(value);
  event.link("IDENTIFIES_ACCOUNT", iban, account);
  event.link("LINKED_TO_BANK_ACCOUNT", owner, account);
  return account;
}

export function projectTransaction(tx) {
  const at = timestamp(tx.transactionDate || tx.occurredAt);
  const knownAt = Math.max(at, timestamp(tx.graphRecordedAt || tx.createdAt || tx.occurredAt));
  if (!Number.isFinite(knownAt) || !identifier(tx.id)) return null;
  const record = { id: tx.id, channel: tx.channel, at, knownAt, amount: Number.isFinite(Number(tx.amount)) ? Number(tx.amount) : null, currency: identifier(tx.currency), transferRecorded: tx.graphTransferRecorded === true };
  const event = observation(at, knownAt, record);
  const reference = tx.id.length > 20 ? tx.id.slice(0, 8) : tx.id;
  const transaction = event.add(node("TRANSACTION", tx.id, `${tx.channel.replaceAll("_", " ")} • ${reference}`, { channel: tx.channel, transactionType: tx.transactionType }));
  const parties = [];
  if (tx.channel === "WALLET") {
    const endpoints = {};
    for (const role of ["sender", "receiver"]) {
      const customer = event.add(tx[`${role}IsCustomer`] !== false && node("CUSTOMER", tx[`${role}AccountNumber`], tx[`${role}AccountHolderName`], { customerProfile: true }));
      const bankAccount = addBankAccount(event, tx[`${role}Iban`], customer);
      endpoints[role] = customer || bankAccount;
      if (endpoints[role]) parties.push(endpoints[role]);
      event.link("PARTICIPATES_IN_TRANSACTION", customer || bankAccount, transaction);
    }
    if (tx.transactionType === "WALLET_TRANSFER") {
      const relation = tx.graphTransferRecorded === false ? "ATTEMPTED_TRANSFER_TO" : "TRANSFERS_TO";
      event.link(relation, endpoints.sender, endpoints.receiver);
    }
  } else if (tx.channel === "POS" || tx.channel === "PHYSICAL_POS") {
    // Legacy customerRef and cardRef are randomly assigned on each purchase. Only explicit identity can cross channels.
    const customer = event.add(node("CUSTOMER", tx.graphIdentity?.customerNumber, tx.graphIdentity?.customerName, { customerProfile: true }));
    const cardId = identifier(tx.graphIdentity?.cardId) || (identifier(tx.cardToken) && `processor:${tx.channel}:${tx.cardToken}`);
    const card = event.add(node("CARD", cardId, tx.ccNo));
    const merchantId = identifier(tx.merchantId);
    const merchantName = identifier(tx.merchantName);
    const merchantKey = identifier(tx.graphIdentity?.merchantId) || (merchantId && `${tx.channel}:${merchantId}:${merchantName?.toLowerCase() || ""}`);
    const merchant = event.add(node("MERCHANT", merchantKey, merchantName, { merchantId }));
    const terminal = event.add(node("DEVICE", identifier(tx.terminalUid) && `terminal:${tx.terminalUid}`, tx.terminalUid, { deviceType: "TERMINAL" }));
    event.link("USES_CARD", customer, card);
    event.link("PAYS_MERCHANT", customer || card, merchant);
    event.link("PROCESSED_ON_TERMINAL", merchant || transaction, terminal);
    event.link("USES_IP", terminal || merchant, ipNode(tx.terminalIpAddress || tx.merchantIp));
    for (const party of [customer, card, merchant, terminal]) {
      event.link("PARTICIPATES_IN_TRANSACTION", party, transaction);
      if (party) parties.push(party);
    }
  }
  const observationCustomer = parties.find(party => party.type === "CUSTOMER");
  event.link("USES_DEVICE", observationCustomer, node("DEVICE", tx.graphIdentity?.deviceId));
  event.link("USES_IP", observationCustomer, ipNode(tx.graphIdentity?.ipAddress));
  return event;
}

function projectProfile(profile, anchor) {
  const customer = node("CUSTOMER", profile.accountNumber, profile.fullName, { customerProfile: true });
  const events = new Map();
  const wallets = new Map();
  function atDate(value) {
    const at = timestamp(value);
    if (events.has(at)) return events.get(at);
    const event = observation(at, Math.max(at, anchor));
    if (Number.isFinite(event.knownAt)) events.set(at, event);
    return event;
  }
  atDate(profile.accountCreatedAt).add(customer);
  for (const data of profile.wallets || []) {
    const wallet = node("WALLET", data.walletNumber, data.walletNumber, { currency: data.currency });
    if (!wallet) continue;
    wallets.set(data.walletNumber, { wallet, createdAt: timestamp(data.createdAt) });
    const event = atDate(data.createdAt);
    event.link("OWNS_WALLET", customer, wallet);
    addBankAccount(event, data.fastIban, wallet);
  }
  for (const data of profile.cards || []) {
    const event = atDate(data.createdAt);
    const card = node("CARD", data.id, data.maskedCardNumber, { cardType: data.cardType });
    event.link("OWNS_CARD", customer, card);
    const linked = wallets.get(data.walletNumber);
    if (linked && linked.createdAt <= event.at) event.link("OWNS_CARD", linked.wallet, card);
  }
  for (const data of profile.devices || []) {
    const device = node("DEVICE", data.deviceId, [data.brand, data.model].filter(Boolean).join(" "), { platform: data.platform, deviceType: "CUSTOMER_DEVICE" });
    atDate(data.createdAt).link("USES_DEVICE", customer, device);
    // The profile holds the latest IP. Use timestamped activity for older observations.
    atDate(data.updatedAt).link("USES_IP", customer, ipNode(data.ipAddress));
  }
  for (const activity of profile.activities || []) {
    const event = atDate(activity.createdAt);
    event.link("USES_DEVICE", customer, node("DEVICE", activity.deviceId));
    event.link("USES_IP", customer, ipNode(activity.ipAddress));
  }
  return [...events.values()];
}

export function emptyGraph(asOf = Date.now(), from = -Infinity) {
  return { nodes: new Map(), edges: new Map(), incoming: new Map(), outgoing: new Map(), transactions: new Map(), asOf, from };
}

function connect(index, key, edge) {
  if (!index.has(key)) index.set(key, []);
  index.get(key).push(edge);
}

export function applyObservation(graph, event) {
  if (!event || event.knownAt > graph.asOf || event.at < graph.from) return;
  const tx = event.transaction;
  if (tx) graph.transactions.set(tx.id, tx);
  for (const data of event.nodes.values()) {
    let current = graph.nodes.get(data.id);
    if (!current) {
      current = { ...data, firstSeen: event.knownAt, lastSeen: event.knownAt, metadataAt: event.knownAt, transactions: new Set(), channels: new Set(), decision: null };
      graph.nodes.set(data.id, current);
    } else {
      current.firstSeen = Math.min(current.firstSeen, event.knownAt);
      current.lastSeen = Math.max(current.lastSeen, event.knownAt);
      if (event.knownAt >= current.metadataAt) {
        if (data.displayName !== data.identifier) current.displayName = data.displayName;
        current.metadata = { ...current.metadata, ...data.metadata };
        current.metadataAt = event.knownAt;
      }
    }
    if (tx) {
      current.transactions.add(tx.id);
      current.channels.add(tx.channel);
    }
  }
  for (const data of event.edges.values()) {
    let edge = graph.edges.get(data.id);
    if (!edge) {
      edge = { ...data, firstSeen: event.knownAt, lastSeen: event.knownAt, frequency: 0, recordedTransferCount: 0, transactions: new Map(), amounts: new Map() };
      graph.edges.set(edge.id, edge);
      connect(graph.outgoing, edge.source, edge);
      connect(graph.incoming, edge.target, edge);
    }
    edge.firstSeen = Math.min(edge.firstSeen, event.knownAt);
    edge.lastSeen = Math.max(edge.lastSeen, event.knownAt);
    edge.frequency++;
    if (!tx || edge.transactions.has(tx.id)) continue;
    edge.transactions.set(tx.id, tx);
    if (edge.type === "TRANSFERS_TO" && tx.transferRecorded) edge.recordedTransferCount++;
    if (tx.currency && tx.amount !== null) edge.amounts.set(tx.currency, (edge.amounts.get(tx.currency) || 0) + tx.amount);
  }
}

export function edgeStrength(edge) {
  return 1 + Math.log2(Math.max(1, edge.frequency));
}

// Projection appends new records and processes audit events once. Snapshot caching is bounded by query windows.
export class GraphIndex {
  constructor(readState) {
    this.readState = readState;
    this.reset();
  }

  reset() {
    this.events = [];
    this.profileAnchors = new Map();
    this.profiles = new Map();
    this.profileEvents = new Map();
    this.decisions = new Map();
    this.liveTransactions = new Map();
    this.source = null;
    this.transactionCount = 0;
    this.auditCount = 0;
    this.profileCount = 0;
    this.cache = new Map();
  }

  sync() {
    const state = this.readState();
    if (state !== this.source || state.transactions.length < this.transactionCount || state.audits.length < this.auditCount || state.personalCustomers.length < this.profileCount) this.reset();
    this.source = state;
    if (this.transactionCount === state.transactions.length && this.auditCount === state.audits.length && this.profileCount === state.personalCustomers.length) return;
    this.cache.clear();
    for (const profile of state.personalCustomers.slice(this.profileCount)) {
      this.profiles.set(profile.accountNumber, profile);
      this.profileEvents.delete(profile.accountNumber);
    }
    for (const tx of state.transactions.slice(this.transactionCount)) {
      const event = projectTransaction(tx);
      if (!event) continue;
      this.liveTransactions.set(tx.id, tx);
      this.events.push(event);
      for (const participant of event.nodes.values()) {
        if (participant.type !== "CUSTOMER") continue;
        const previous = this.profileAnchors.get(participant.identifier) ?? Infinity;
        if (event.knownAt < previous) {
          this.profileAnchors.set(participant.identifier, event.knownAt);
          this.profileEvents.delete(participant.identifier);
        }
      }
    }
    for (const entry of state.audits.slice(this.auditCount)) {
      const at = timestamp(entry.createdAt);
      const actor = identifier(entry.actor);
      if (!["DECISION", "BULK_DECISION"].includes(entry.action) || !manualStatuses.has(entry.detail) || !actor || actor.toLowerCase() === "system" || !Number.isFinite(at)) continue;
      if (!this.decisions.has(entry.transactionId)) this.decisions.set(entry.transactionId, []);
      this.decisions.get(entry.transactionId).push({ id: entry.id, at, status: entry.detail, actor });
    }
    this.transactionCount = state.transactions.length;
    this.auditCount = state.audits.length;
    this.profileCount = state.personalCustomers.length;
  }

  snapshot({ asOf, from = -Infinity } = {}) {
    this.sync();
    const key = `${asOf ?? "current"}/${from}`;
    const clock = Date.now();
    const effectiveAsOf = asOf ?? clock;
    const cached = this.cache.get(key);
    if (cached && (asOf !== undefined || cached.asOf + 2000 > clock)) return cached;
    const graph = emptyGraph(effectiveAsOf, from);
    if (asOf === undefined) graph.liveTransactions = this.liveTransactions;
    for (const event of this.events) applyObservation(graph, event);
    for (const [id, profile] of this.profiles) {
      const anchor = this.profileAnchors.get(id);
      if (anchor == null || anchor > effectiveAsOf) continue;
      if (!this.profileEvents.has(id)) this.profileEvents.set(id, projectProfile(profile, anchor));
      for (const event of this.profileEvents.get(id)) applyObservation(graph, event);
    }
    for (const [id, history] of this.decisions) {
      const transaction = graph.transactions.get(id);
      if (!transaction) continue;
      let latest = null;
      for (const event of history) {
        if (event.at >= transaction.knownAt && event.at <= effectiveAsOf && (!latest || event.at >= latest.at)) latest = event;
      }
      graph.nodes.get(entityId("TRANSACTION", id)).decision = latest;
    }
    if (graph.liveTransactions) {
      for (const id of graph.transactions.keys()) {
        Object.defineProperty(graph.nodes.get(entityId("TRANSACTION", id)), "liveStatus", { get: () => graph.liveTransactions.get(id)?.reviewStatus });
      }
    }
    this.cache.delete(key);
    this.cache.set(key, graph);
    if (this.cache.size > 4) this.cache.delete(this.cache.keys().next().value);
    return graph;
  }
}
