window.kostakNetwork = (() => {
  const select = id => document.getElementById(id);
  const network = { root: null, data: null, selected: null, expanded: new Set(), collapsed: new Set(), path: null, highlight: [], loading: 0, inspecting: 0 };
  const filters = select("network-filters");
  const inspector = select("network-inspector");
  const messages = select("network-message");
  const canvas = new KostakNetworkCanvas(select("network-canvas"), inspect);
  const read = (endpoint, params = new URLSearchParams()) => request(`/graph/${endpoint}${params.size ? `?${params}` : ""}`);
  const human = value => String(value ?? "Unavailable").toLowerCase().replaceAll("_", " ").replace(/\b[a-z]/g, letter => letter.toUpperCase());
  const date = value => value ? new Date(value).toLocaleString() : "Unavailable";
  const metric = value => value == null ? "Unavailable" : Number(value).toFixed(4);
  const totals = amounts => Object.entries(amounts || {}).map(([currency, amount]) => `${amount.toLocaleString()} ${currency}`).join(" · ") || "Unavailable";
  const digits = value => value == null ? "Unavailable" : value.toLocaleString();
  const line = (name, value) => `<div><dt>${esc(name)}</dt><dd>${esc(value ?? "Unavailable")}</dd></div>`;
  const button = (action, id, title) => `<button class="btn ghost" type="button" data-network-action="${action}" data-network-id="${esc(id)}">${esc(title)}</button>`;
  let optionsPromise;

  function populate(selectBox, entries, placeholder) {
    selectBox.replaceChildren();
    selectBox.add(new Option(placeholder, ""));
    for (const [value, label] of entries) selectBox.add(new Option(label, value));
  }

  function setupOptions() {
    if (!optionsPromise) {
      optionsPromise = read("options").then(options => {
        populate(select("network-entity-types"), options.entityTypes.map(type => [type, human(type)]), "All types");
        populate(select("network-relationship-types"), options.relationshipTypes.map(type => [type, human(type)]), "All relationships");
        populate(select("network-status-types"), options.statuses.map(status => [status, human(status)]), "All statuses");
        select("network-legend").innerHTML = [
          ...options.entityTypes.map(type => `<span><b style="color:${networkPalette[type][0]}">${esc(networkPalette[type][1])}</b> ${esc(human(type))}</span>`),
          '<span class="network-key-fraud">Confirmed fraud</span>', '<span class="network-key-suspicious">Suspicious</span>',
          '<span class="network-key-cycle">Transfer cycle</span>', '<span class="network-key-path">Selected path</span>'
        ].join("");
      }).catch(error => { optionsPromise = null; throw error; });
    }
    return optionsPromise;
  }

  function query({ windowOnly = false } = {}) {
    const values = new URLSearchParams();
    for (const [key, value] of new FormData(filters)) {
      if (!value || windowOnly && !["from", "to", "asOf"].includes(key)) continue;
      values.set(key, key === "asOf" ? new Date(value).toISOString() : value);
    }
    return values;
  }

  function showError(error) { messages.textContent = error.message; }

  async function search(target = false) {
    const searchField = select(target ? "network-target-query" : "network-query");
    const destination = select(target ? "network-target" : "network-results");
    const params = query({ windowOnly: true });
    params.set("q", searchField.value);
    const type = select("network-entity-types").value;
    if (type) params.set("type", type);
    const data = await read("search", params);
    populate(destination, data.entities.map(node => [node.id, `${node.displayName} · ${node.identifier} · ${human(node.type)}`]), data.total ? `${data.entities.length} of ${data.total} matching entities` : "No entities found");
    if (target && data.entities.length === 1) destination.value = data.entities[0].id;
    return data.entities;
  }

  async function show() {
    select("network-demo").hidden = ["viewer", "rule.author"].includes(state.user);
    try {
      await setupOptions();
      const route = new URLSearchParams(location.search).get("entity");
      if (route && route !== network.root) { await open(route, { push: false }); return; }
      if (network.data) { canvas.measure(); return; }
      const entries = await search();
      if (entries.length) await open(entries[0].id, { push: false });
      else messages.textContent = "No graph entities are available for this time window.";
    } catch (error) { showError(error); }
  }

  async function open(id, { push = true, resetFilters = false, asOf } = {}) {
    if (!id) return;
    switchSection("network", { route: false });
    select("detail-overlay").classList.add("hidden");
    if (network.root !== id || resetFilters) {
      network.expanded.clear();
      network.collapsed.clear();
      network.selected = { kind: "node", id };
      clearHighlight(false);
      if (resetFilters) filters.reset();
      if (push) history.pushState({ entity: id }, "", `/Network?${new URLSearchParams({ entity: id })}`);
    }
    if (asOf) {
      const date = new Date(asOf);
      filters.elements.asOf.value = new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 23);
    }
    network.root = id;
    try { await setupOptions(); await refresh({ fit: true }); } catch (error) { showError(error); }
  }

  async function refresh({ fit = false } = {}) {
    if (!network.root) return;
    const sequence = ++network.loading;
    const params = query();
    params.set("id", network.root);
    for (const id of network.expanded) params.append("expand", id);
    for (const id of network.collapsed) params.append("collapse", id);
    messages.textContent = "Loading network…";
    let data;
    try { data = await read("network", params); } catch (error) {
      if (sequence !== network.loading) return;
      network.data = null;
      network.inspecting++;
      draw(true);
      inspector.innerHTML = "<p>Choose an entity available in this time window.</p>";
      select("network-cluster").hidden = true;
      throw error;
    }
    if (sequence !== network.loading) return;
    network.data = data;
    const nodes = visibleNodes();
    const notes = [`${data.nodes.length} entities · ${data.edges.length} relationships`, `As of ${date(data.asOf)}`];
    if (data.limited || data.analysisLimited) notes.push("Analysis or display reached a graph limit. Narrow the time window or use a closer entity.");
    if (data.availableCycleCount) notes.push(`${data.availableCycleCount} transfer cycle${data.availableCycleCount === 1 ? "" : "s"} in the analysis scope`);
    messages.textContent = notes.join(" · ");
    draw(fit);
    renderCluster(data.community || data.component);
    const desired = network.selected;
    const selected = desired?.kind === "node" && nodes.some(node => node.id === desired.id) || desired?.kind === "edge" && data.edges.some(edge => edge.id === desired.id);
    await inspect(selected ? desired.kind : "node", selected ? desired.id : network.root);
  }

  function visibleNodes() {
    const base = new Map((network.data?.nodes || []).map(node => [node.id, node]));
    const overlay = new Map((network.path?.nodes || []).map(node => [node.id, base.get(node.id) || node]));
    for (const [id, node] of base) if (!overlay.has(id)) overlay.set(id, node);
    return [...overlay.values()].slice(0, network.data?.limits.renderedNodes || 110);
  }

  function draw(fit = false) {
    const edges = new Map((network.path?.edges || []).map(edge => [edge.id, edge]));
    for (const edge of network.data?.edges || []) if (!edges.has(edge.id)) edges.set(edge.id, edge);
    const nodes = visibleNodes();
    const names = new Map(nodes.map(node => [node.id, node.displayName]));
    const shownEdges = [...edges.values()].filter(edge => names.has(edge.source) && names.has(edge.target)).slice(0, network.data?.limits.renderedEdges || 470);
    populate(select("network-visible-entity"), nodes.map(node => [node.id, `${node.displayName} · ${human(node.type)}`]), "Visible entities");
    populate(select("network-visible-edge"), shownEdges.map(edge => [edge.id, `${names.get(edge.source)} → ${names.get(edge.target)} · ${human(edge.type)}`]), "Visible relationships");
    if (network.selected?.kind === "node") select("network-visible-entity").value = network.selected.id;
    if (network.selected?.kind === "edge") select("network-visible-edge").value = network.selected.id;
    canvas.setGraph(nodes, shownEdges, network.root, {
      highlight: network.highlight, cycles: network.data?.cycles.flatMap(cycle => cycle.edgeIds) || [], fit, communities: network.data?.view === "community"
    });
    canvas.select(network.selected);
  }

  async function inspect(kind, id) {
    if (!id || !network.data) return;
    const sequence = ++network.inspecting;
    network.selected = { kind, id };
    canvas.select(network.selected);
    select("network-visible-entity").value = kind === "node" ? id : "";
    select("network-visible-edge").value = kind === "edge" ? id : "";
    const canExpand = kind === "node" && network.data.view === "neighborhood" && network.data.nodes.some(node => node.id === id);
    select("network-expand").disabled = !canExpand || network.expanded.size >= 16 && !network.expanded.has(id);
    select("network-collapse").disabled = !canExpand || network.collapsed.size >= 16 && !network.collapsed.has(id);
    const params = query({ windowOnly: true });
    // All panels use the same snapshot as the canvas that opened them.
    params.set("asOf", network.data.asOf);
    params.set("id", kind === "node" ? id : network.root);
    params.set("root", network.root);
    if (kind === "edge") params.set("edge", id);
    inspector.innerHTML = "<p>Loading details…</p>";
    try {
      const result = await read(kind === "edge" ? "edge" : "entity", params);
      if (sequence === network.inspecting) kind === "edge" ? renderEdge(result) : renderEntity(result);
    } catch (error) {
      if (sequence === network.inspecting) inspector.textContent = error.message;
    }
  }

  function transactionList(records, total = records.length) {
    if (!records.length) return "<p>No supporting transactions available.</p>";
    return `<ul class="network-list">${records.map(tx => `<li>${button("transaction", tx.id, `${human(tx.channel)} · ${tx.id}`)}<small>${esc(date(tx.occurredAt))} · ${esc(tx.amount == null ? "Amount unavailable" : `${tx.amount.toLocaleString()} ${tx.currency || ""}`)}</small></li>`).join("")}</ul>${total > records.length ? `<p>Showing ${records.length} of ${total} transactions.</p>` : ""}`;
  }

  function props(rows) { return `<dl class="network-properties">${rows.map(([name, value]) => line(name, value)).join("")}</dl>`; }

  function disclosure(label, contents, open = false) { return `<details ${open ? "open" : ""}><summary>${esc(label)}</summary>${contents}</details>`; }

  function renderEntity(result) {
    const { entity, risk, centrality, connections, cycles } = result;
    const confirmed = entity.state === "CONFIRMED_FRAUD";
    const treatments = [button("focus", entity.id, "Focus network"), button("destination", entity.id, "Set as path destination")];
    if (entity.type === "CUSTOMER" && entity.metadata.customerProfile) treatments.push(button("customer", entity.identifier, "Open Customer Profile"));
    if (entity.type === "TRANSACTION") treatments.push(button("transaction", entity.identifier, "Open Transaction Detail"));
    const signals = risk.signals.length ? `<ul class="network-list">${risk.signals.map(signal => `<li><strong>+${signal.contribution} · ${esc(human(signal.type))}</strong><small>${esc(signal.explanation)}</small>${signal.edgeIds.length ? button("highlight", JSON.stringify(signal.edgeIds), "Highlight evidence") : ""}</li>`).join("")}</ul>` : "<p>No scored network signals in this time window.</p>";
    const related = risk.relatedFraud.length ? `<ul class="network-list">${risk.relatedFraud.map(path => `<li><strong>${esc(path.source)} · ${path.hops} hop${path.hops === 1 ? "" : "s"}</strong><small>Decision ${esc(date(path.decisionAt))}</small>${button("connection", path.sourceId, "Show connection")}${button("transaction", path.transactionId, "Open evidence")}</li>`).join("")}</ul>` : "<p>No audited fraud transactions reached within the propagation limit.</p>";
    const patterns = risk.patterns.length ? `<ul class="network-list">${risk.patterns.map(item => `<li><strong>${esc(human(item.type))} · ${item.riskContribution} points</strong><small>${esc(item.explanation)}</small>${item.edgeIds.length ? button("highlight", JSON.stringify(item.edgeIds), "Highlight relationships") : ""}</li>`).join("")}</ul>` : "<p>No network patterns detected in this scope.</p>";
    const flow = cycles.length ? `<ul class="network-list">${cycles.map(cycle => `<li><strong>${cycle.transactionIds.length} ${esc(cycle.currency)} transfers</strong><small>${esc(date(cycle.startedAt))} to ${esc(date(cycle.endedAt))}</small>${button("highlight", JSON.stringify(cycle.edgeIds), "Highlight transfer cycle")}${cycle.transactionIds.map(id => button("transaction", id, `Open ${id.slice(-8)}`)).join("")}</li>`).join("")}</ul>` : "<p>No chronological transfer cycles involve this entity.</p>";
    const connectionsList = connections.length ? `<ul class="network-list">${connections.map(node => `<li>${button("inspect", node.id, node.displayName)}<small>${esc(human(node.type))} · ${node.depth} hop${node.depth === 1 ? "" : "s"}</small></li>`).join("")}</ul>` : "<p>No connections in this window.</p>";
    inspector.innerHTML = `
      <div class="network-detail-heading"><div><p>${esc(human(entity.type))}</p><h3>${esc(entity.displayName)}</h3></div><b class="network-risk">${risk.score}<small>/100</small></b></div>
      <div class="network-inline">${treatments.join("")}</div>
      ${props([["Identifier", entity.identifier], ["Investigation", human(entity.investigationStatus)], ["Network state", human(entity.state)], ["First seen", date(entity.firstSeen)], ["Last seen", date(entity.lastSeen)], ["Channels", entity.channels.map(human).join(", ") || "Unavailable"], ["Community", entity.communityId], ["Direct connections", result.directCount], ["Indirect connections", result.indirectCount]])}
      ${confirmed ? `<p class="network-key-fraud">Confirmed by ${esc(entity.confirmedDecision.actor)} · ${esc(date(entity.confirmedDecision.at))}</p>` : ""}
      ${result.analysisLimited ? "<p>Some metrics cover a bounded portion of this component.</p>" : ""}
      ${disclosure("Risk score explanation", `${signals}<p>Configuration ${esc(risk.configurationVersion)}</p>`, true)}
      ${disclosure(`Related confirmed fraud (${risk.relatedFraud.length})`, related, Boolean(risk.relatedFraud.length))}
      ${disclosure(`Detected patterns (${risk.patterns.length})`, patterns)}
      ${disclosure(`Transfer cycles (${cycles.length})`, flow)}
      ${disclosure(`Risk evidence (${risk.evidenceCount})`, transactionList(risk.evidence, risk.evidenceCount))}
      ${disclosure(`Connected entities (${result.directCount + result.indirectCount})`, connectionsList)}
      ${disclosure(`Related transactions (${entity.transactionCount})`, transactionList(result.transactions, entity.transactionCount))}
      ${disclosure("Centrality", props([["Degree", centrality.degree], ["In-degree", centrality.inDegree], ["Out-degree", centrality.outDegree], ["Degree centrality", metric(centrality.degreeCentrality)], ["PageRank", metric(centrality.pageRank)], ["Betweenness", metric(centrality.betweenness)]]))}`;
  }

  function renderEdge({ relationship, source, target, label }) {
    inspector.innerHTML = `<div class="network-detail-heading"><div><p>Relationship</p><h3>${esc(label)}</h3></div></div>
      <div class="network-inline">${button("inspect", source.id, source.displayName)} <span aria-label="to">→</span> ${button("inspect", target.id, target.displayName)}</div>
      ${props([["First seen", date(relationship.firstSeen)], ["Last seen", date(relationship.lastSeen)], ["Observations", relationship.frequency], ["Strength", metric(relationship.weight)], ["Transactions", relationship.transactionCount], ...(relationship.recordedTransferCount === null ? [] : [["Recorded without blocking", relationship.recordedTransferCount]]), ["Amount", totals(relationship.amounts)], ["Highest supported risk signal", relationship.riskContribution]])}
      ${disclosure("Supporting transactions", transactionList(relationship.transactions, relationship.transactionCount), true)}`;
  }

  function renderCluster(cluster) {
    const container = select("network-cluster");
    container.hidden = !cluster;
    if (!cluster) return;
    container.innerHTML = `<h3>${cluster.kind === "community" ? "Community" : "Connected component"}</h3>
      ${props([["Entities", cluster.entityCount], ["Customers", cluster.typeCounts.CUSTOMER || 0], ["Merchants", cluster.typeCounts.MERCHANT || 0], ["Relationships", cluster.relationshipCount], ["Confirmed fraud", cluster.confirmedFraudCount], ["Suspicious entities", cluster.suspiciousCount], ["Shared instruments", cluster.sharedInstrumentCount], ["Transactions", cluster.transactionCount], ["Volume by currency", totals(cluster.amounts)]])}
      ${cluster.highRisk.length ? `<div class="network-inline">${cluster.highRisk.map(node => button("inspect", node.id, `${node.displayName} · ${node.score}`)).join("")}</div>` : ""}`;
  }

  function clearHighlight(redraw = true) {
    network.highlight = [];
    network.path = null;
    select("network-path-result").textContent = "";
    select("network-clear-path").hidden = true;
    if (redraw) draw();
  }

  async function findPath(target, source = network.selected?.kind === "node" ? network.selected.id : network.root) {
    const label = select("network-path-result");
    if (!target || !source || target === source) { label.textContent = "Select two different entities to compare."; return; }
    const params = query();
    if (network.data?.asOf) params.set("asOf", network.data.asOf);
    params.set("id", source);
    params.set("target", target);
    const weighted = select("network-path-mode").value;
    params.set("weighted", weighted);
    try {
      const result = await read("path", params);
      clearHighlight(false);
      if (!result.found) {
        label.textContent = result.truncated ? "The search reached its graph limit." : "No connection found with the active filters.";
        draw();
        return;
      }
      network.path = result;
      network.highlight = result.edgeIds;
      const steps = result.edges.map((edge, index) => `${result.nodes[index].displayName} ${result.nodes[index].id === edge.source ? "→" : "←"} ${result.nodes[index + 1].displayName} (${human(edge.type)})`);
      label.textContent = `${result.hops} hop${result.hops === 1 ? "" : "s"} · ${steps.join(" · ")}${result.weighted ? ` · Weighted cost ${result.cost.toFixed(3)}` : ""}`;
      if (result.nodes.length > network.data?.limits.renderedNodes) label.textContent += ` · The canvas shows the first ${network.data.limits.renderedNodes} entities.`;
      label.title = result.costDefinition;
      select("network-clear-path").hidden = false;
      draw(true);
    } catch (error) { label.textContent = error.message; }
  }

  async function highlightEvidence(edgeIds) {
    if (!network.data) return;
    const current = new Set(network.data.edges.map(edge => edge.id));
    const params = query({ windowOnly: true });
    params.set("asOf", network.data.asOf);
    params.set("id", network.root);
    params.set("root", network.root);
    const supplemental = await Promise.all(edgeIds.filter(id => !current.has(id)).slice(0, 24).map(id => {
      const edgeParams = new URLSearchParams(params);
      edgeParams.set("edge", id);
      return read("edge", edgeParams);
    }));
    network.path = { nodes: supplemental.flatMap(item => [item.source, item.target]), edges: supplemental.map(item => item.relationship) };
    network.highlight = edgeIds;
    select("network-clear-path").hidden = false;
    select("network-path-result").textContent = supplemental.length + edgeIds.filter(id => current.has(id)).length < edgeIds.length ? "Showing the first 24 supporting relationships outside the visible graph." : "Supporting relationships highlighted.";
    draw(true);
  }

  async function previewCustomer(account) {
    const score = select("personal-network-score");
    const related = select("personal-network-related");
    score.textContent = "Loading…";
    related.textContent = "Loading…";
    try {
      const data = await read("entity", new URLSearchParams({ id: `CUSTOMER:${account}` }));
      if (state.personalAccount !== account) return;
      score.textContent = `${data.risk.score}/100`;
      related.textContent = `${data.risk.relatedFraud.length}`;
    } catch {
      if (state.personalAccount === account) score.textContent = related.textContent = "Unavailable";
    }
  }

  select("network-search").onsubmit = event => { event.preventDefault(); search().catch(showError); };
  select("network-results").onchange = event => { if (event.target.value) open(event.target.value, { push: false }).then(() => history.replaceState({ entity: network.root }, "", `/Network?${new URLSearchParams({ entity: network.root })}`)); };
  select("network-visible-entity").onchange = event => inspect("node", event.target.value);
  select("network-visible-edge").onchange = event => inspect("edge", event.target.value);
  select("network-path").onsubmit = event => { event.preventDefault(); search(true).catch(showError); };
  select("network-find-path").onclick = () => findPath(select("network-target").value);
  select("network-clear-path").onclick = () => clearHighlight();
  select("network-expand").onclick = () => { network.collapsed.delete(network.selected.id); network.expanded.add(network.selected.id); refresh({ fit: true }).catch(showError); };
  select("network-collapse").onclick = () => { network.expanded.delete(network.selected.id); network.collapsed.add(network.selected.id); refresh({ fit: true }).catch(showError); };
  filters.onsubmit = event => { event.preventDefault(); clearHighlight(false); network.collapsed.clear(); network.expanded.clear(); refresh({ fit: true }).catch(showError); };
  select("network-demo").onclick = async () => {
    try {
      const result = await request("/graph/demo", { method: "POST" });
      filters.reset();
      clearHighlight(false);
      await open(result.root);
      await search();
    } catch (error) { showError(error); }
  };
  select("network-section").addEventListener("click", event => {
    const zoom = event.target.closest("[data-network-zoom]")?.dataset.networkZoom;
    if (zoom) { if (zoom === "fit") canvas.fit(); else canvas.zoom(zoom === "in" ? 1.22 : 1 / 1.22); return; }
    const target = event.target.closest("[data-network-action]");
    if (!target) return;
    const { networkAction: action, networkId: id } = target.dataset;
    if (action === "inspect") inspect("node", id);
    if (action === "focus") open(id);
    if (action === "customer") openPersonal(id);
    if (action === "transaction") openDetail(id).catch(showError);
    if (action === "connection") findPath(id);
    if (action === "highlight") highlightEvidence(JSON.parse(id)).catch(showError);
    if (action === "destination") {
      const targetSelect = select("network-target");
      if (![...targetSelect.options].some(option => option.value === id)) targetSelect.add(new Option(id, id));
      targetSelect.value = id;
      select("network-path-result").textContent = "Destination selected. Choose a source node and find connections.";
    }
  });
  select("transaction-view-network").onclick = () => state.detail && open(`TRANSACTION:${state.detail.transaction.id}`, { resetFilters: true });
  select("personal-view-network").onclick = () => state.personalAccount && open(`CUSTOMER:${state.personalAccount}`, { resetFilters: true });
  select("user").addEventListener("change", () => { select("network-demo").hidden = ["viewer", "rule.author"].includes(state.user); });
  if (/^\/Network$/i.test(location.pathname)) { switchSection("network", { route: false }); show(); }

  return { show, open, previewCustomer };
})();
