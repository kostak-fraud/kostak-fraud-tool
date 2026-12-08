window.kostakLearning = (() => {
  const byId = id => document.getElementById(id);
  const form = byId("learning-config");
  const threshold = byId("learning-threshold");
  const message = byId("learning-message");
  let modelList = [];
  let selected = null;
  const label = value => String(value ?? "Unavailable").replaceAll("_", " ").toLowerCase().replace(/\b[a-z]/g, char => char.toUpperCase());
  const fmt = value => Number.isFinite(value) ? Number(value.toFixed(4)).toLocaleString() : "Unavailable";
  const pct = value => Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : "Unavailable";
  const date = s => s ? new Date(s).toLocaleString() : "Unavailable";
  const api = (path, method = "GET", body) => request(`/detection${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const exposed = () => !["viewer", "rule.author"].includes(state.user);
  const table = (fields, rows) => rows.length ? `<div class="detect-table"><table><thead><tr>${fields.map(field => `<th>${esc(field)}</th>`).join("")}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(cell => `<td>${esc(cell ?? "Unavailable")}</td>`).join("")}</tr>`).join("")}</tbody></table></div>` : '<p class="detect-muted">No records available.</p>';
  function choices(field, rows) {
    const current = field.value;
    field.replaceChildren(...rows.map(row => new Option(row[1], row[0])));
    if (rows.some(row => row[0] === current)) field.value = current;
  }

  async function refresh(models = modelList) {
    modelList = models;
    try {
      const [data, queue] = await Promise.all([api("/learning"), api("/learning/queue")]);
      const { verified, status, drift } = data;
      const blocked = !exposed();
      const delay = status.pending ? "Retraining is running" : status.sufficient ? "Minimum label requirements met" : "More verified labels required";
      byId("learning-summary").textContent = `${delay} · Next eligible ${date(status.nextEligibleAt)} · Automatic retraining ${data.configuration.automatic ? "on" : "off"}`;
      byId("learning-statistics").innerHTML = `<p>${verified.fraud} verified fraud · ${verified.legitimate} verified legitimate · ${verified.excluded} excluded · ${verified.simulated} simulated test reviews</p><p class="detect-muted">${status.newer.total} new verified labels (${status.newer.fraud} fraud) · Last training ${esc(date(status.lastTrainingAt))}${status.triggers.length ? ` · ${esc(status.triggers.map(label).join(", "))}` : ""}</p>${data.schedulerError ? `<p class="detect-muted">${esc(data.schedulerError)}</p>` : ""}`;
      choices(byId("learning-shadow"), [["", "Disabled"], ...modelList.filter(model => model.version !== data.champion).map(model => [model.version, `${model.version} · ${label(model.variant)}`])]);
      for (const [key, value] of Object.entries(data.configuration)) if (form.elements[key]) form.elements[key].value = value ?? "";
      form.querySelector("button").disabled = blocked;
      byId("detect-simulated-label").hidden = !verified.simulated;
      byId("learning-history").innerHTML = table(["Transaction", "Label", "Source", "Status", "Review time"], data.recentFeedback.map(row => [row.id, label(row.decision), label(row.source), label(row.eligibility), date(row.decisionAt)]))
        + table(["Job", "Status", "Trigger", "Feedback rows", "Started", "Result"], data.jobs.map(row => [row.version, label(row.status), row.trigger?.map(label).join(", "), row.feedbackSamples, date(row.startedAt), row.error?.split(/\r?\n/).at(-1) || row.stage]));
      const queueNode = byId("learning-queue");
      queueNode.replaceChildren();
      if (!queue.length) queueNode.textContent = "No transactions await a verified label.";
      for (const row of queue) {
        const item = document.createElement("p");
        const action = document.createElement("button");
        action.type = "button"; action.className = "btn ghost";
        action.textContent = `Review ${row.id.slice(0, 10)} · ${label(row.method)}`;
        action.onclick = () => openDetail(row.id);
        item.append(action, ` ${label(row.channel)} · ${row.reasons.join("; ")}`);
        queueNode.append(item);
      }
      byId("learning-drift").innerHTML = `<p class="detect-muted">${esc(label(drift.status))} · ${drift.sampleSize} transactions · ${drift.windowDays} day window · ${esc(drift.referenceDataset || "Reference unavailable")} · Measured ${esc(date(drift.measuredAt))}</p><p>${esc(drift.recommendedAction)}</p>`
        + (drift.performance ? `<p>Reviewed outcomes: ${esc(label(drift.performance.status))} · ${drift.performance.samples} mature labels · F1 ${fmt(drift.performance.f1)} · ${esc(drift.conceptDrift || "")}</p>` : "")
        + table(["Feature", "Profile", "PSI", "Missing", "Missing change", "Severity"], (drift.features || []).map(row => [row.feature, label(row.kind), fmt(row.psi), pct(row.missingRate), pct(row.missingChange), label(row.severity)]));
    } catch (error) { message.textContent = error.message; }
  }

  function row(key, item) {
    return [label(key), item.samples, item.fraud, fmt(item.threshold), pct(item.precision), pct(item.recall), fmt(item.f1), fmt(item.prAuc), fmt(item.rocAuc), pct(item.precisionAtK), pct(item.recallAtK), item.alerts, item.confusion.fp, item.confusion.fn, fmt(item.brier), fmt(item.latencyMs)];
  }
  function report(record) {
    selected = record;
    byId("learning-compare").hidden = !record?.adaptiveComparison;
    if (!record?.adaptiveComparison) return;
    const comparison = record.championComparison;
    const provenance = record.dataset.containsSimulatedFeedback ? "Includes simulated test reviews" : record.dataset.source;
    byId("learning-compare-meta").textContent = `${record.version} · ${record.variant} · ${provenance} · ${pct(record.experiment.alertBudget)} alert budget${record.testPreviouslyReported ? " · Previously reported test population" : ""}`;
    const heads = ["Arm", "Sample", "Fraud", "Review cutoff", "Precision", "Recall", "F1", "PR-AUC", "ROC-AUC", "P@K", "R@K", "Alerts", "FP", "FN", "Brier", "Batch ms/row"];
    const pair = comparison?.challenger ? `<p>${esc(label(comparison.policy))} · ${comparison.fraud} fraud in ${comparison.sampleSize} test transactions · ${comparison.enoughForPromotionEvidence ? "Meets minimum comparison sample" : "Small comparison sample"}</p>${table(heads, [row("Champion", comparison.champion), row("Challenger", comparison.challenger)])}` : `<p class="detect-muted">${esc(comparison?.status ? label(comparison.status) : "Activate a Champion, then train a candidate on fresh test data for a paired comparison.")}</p>`;
    const breakdown = Object.entries(record.adaptiveComparison).map(([key, item]) => {
      const group = data => Object.entries(data).map(([name, stat]) => [name, stat.samples, stat.fraud, fmt(stat.f1), pct(stat.precision), pct(stat.recall)]);
      return `<details><summary>${esc(label(key))} channel and scenario detail</summary>${table(["Channel", "Sample", "Fraud", "F1", "Precision", "Recall"], group(item.byChannel))}${table(["Scenario", "Sample", "Fraud", "F1", "Precision", "Recall"], group(item.byScenario))}</details>`;
    });
    byId("learning-results").innerHTML = pair + table(heads, Object.entries(record.adaptiveComparison).map(([key, item]) => row(key, item))) + breakdown.join("");
    const uri = `/api/detection/models/${encodeURIComponent(record.version)}/comparison`;
    byId("learning-exports").innerHTML = `<a class="btn ghost" href="${uri}?format=csv&kind=adaptive" download>Adaptive CSV</a><a class="btn ghost" href="${uri}" download="adaptive-comparison.json">Adaptive JSON</a>`;
    choices(byId("learning-threshold-mode"), Object.keys(record.recommendations).map(key => [key, label(key)]));
    renderRecommendations();
  }

  function renderRecommendations() {
    const mode = threshold.elements.mode.value;
    const options = selected?.recommendations?.[mode];
    if (!options) return;
    const select = threshold.elements.objective;
    choices(select, Object.keys(options).filter(key => key !== "BLOCK").map(key => [key, label(key)]));
    const rec = options[select.value];
    const block = options.BLOCK;
    const val = selected.dataset.splits.validation;
    byId("learning-recommendation").innerHTML = `<p>${esc(selected.dataset.id)} · ${val.size} validation transactions (${val.fraud} fraud)</p>`
      + table(["Policy", "Threshold", "Precision", "Recall", "Alerts"], [["Review", fmt(rec.threshold), pct(rec.precision), pct(rec.recall), rec.alerts], ["Score block", fmt(block.threshold), pct(block.precision), pct(block.recall), block.alerts]]);
    threshold.querySelector("button").disabled = !exposed() || mode === "RULE_ONLY" || !Number.isFinite(rec.threshold);
  }

  byId("learning-refresh").onclick = () => refresh();
  threshold.elements.mode.onchange = renderRecommendations;
  threshold.elements.objective.onchange = renderRecommendations;
  form.onsubmit = async event => {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(form));
    const config = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, key === "automatic" ? value === "true" : key === "shadowVersion" ? value || null : Number(value)]));
    try { await api("/learning", "PUT", config); message.textContent = "Learning settings saved."; await refresh(); }
    catch (error) { message.textContent = error.message; }
  };
  threshold.onsubmit = async event => {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(threshold));
    try { await api("/learning/threshold", "POST", { ...values, modelVersion: selected.version, includeBlock: values.includeBlock === "true" }); message.textContent = "Threshold policy applied for subsequent transactions."; }
    catch (error) { message.textContent = error.message; }
  };
  return { refresh, report };
})();
