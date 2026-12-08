window.kostakDetection = (() => {
  const element = id => document.getElementById(id);
  const configForm = element("detect-config");
  const editActions = [configForm, element("detect-dataset"), element("detect-train")];
  const laneNames = { rule: "Rule score", ml: "ML risk", anomaly: "Anomaly", behavior: "Behavioral risk", graph: "Network risk" };
  const modeNames = {
    RULE_ONLY: "Rule-Based Only", ML_ONLY: "Machine Learning Only", GRAPH_ONLY: "Graph-Based Only", RULE_ML: "Rule + Machine Learning",
    RULE_ML_BEHAVIOR: "Rule + Machine Learning + Behavioral Analysis", FULL_HYBRID: "Full Hybrid Detection"
  };
  let management = null;
  let report = null;
  let currentTransaction = null;
  let detailVersion = 0;
  let detailRoot = null;
  let graphEvidence = null;
  let polling = null;
  let trackedJob = null;
  const readable = value => String(value ?? "Unavailable").toLowerCase().replaceAll("_", " ").replace(/\b[a-z]/g, letter => letter.toUpperCase());
  const number = (value, places = 2) => Number.isFinite(value) ? Number(value.toFixed(places)).toLocaleString() : value == null ? "Unavailable" : String(value);
  const percent = value => Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : "Unavailable";
  const date = value => value ? new Date(value).toLocaleString() : "Unavailable";
  const modeLabel = value => modeNames[value] || readable(value);
  const access = () => !["viewer", "rule.author"].includes(state.user);
  const api = (path = "", method = "GET", payload) => request(`/detection${path}`, payload === undefined ? { method } : { method, body: JSON.stringify(payload) });

  function formsError(error) { element("detect-message").textContent = error.message; }

  function options(select, entries, placeholder, chosen) {
    const prior = chosen === undefined ? select.value : chosen;
    select.replaceChildren(new Option(placeholder, ""), ...entries.map(([value, label]) => new Option(label, value)));
    if (entries.some(([value]) => value === prior)) select.value = prior;
  }

  function table(head, rows) {
    if (!rows.length) return "<p class=\"detect-muted\">No records available.</p>";
    return `<div class="detect-table"><table><thead><tr>${head.map(label => `<th scope="col">${esc(label)}</th>`).join("")}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(value => `<td>${esc(value ?? "Unavailable")}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
  }

  function cards(values) {
    return `<div class="detect-cards">${values.map(([name, value]) => `<div class="detect-card"><span>${esc(name)}</span><strong>${esc(value)}</strong></div>`).join("")}</div>`;
  }

  function controls() {
    for (const form of editActions) form.querySelector('button[type="submit"]').disabled = !access() || (form.id === "detect-train" && Boolean(trackedJob));
    element("detect-activate").disabled = !access() || !element("detect-models").value || element("detect-models").value === management?.modelVersion;
    element("detect-rollback").disabled = !access() || !management?.history.some(item => item.previousModel && item.previousModel !== management.modelVersion);
  }

  async function show({ selectVersion, selectDataset } = {}) {
    try {
      const data = await api();
      management = data;
      const cfg = data.configuration;
      const modeSelect = element("detect-modes");
      options(modeSelect, data.availableModes.map(mode => [mode, modeLabel(mode)]), "Choose a detection mode", cfg.mode);
      for (const name of ["review", "block", "fallback"]) configForm.elements[name].value = cfg[name];
      configForm.elements.method.value = cfg.method || "MANUAL";
      configForm.elements.separateGraph.value = String(cfg.separateGraph !== false);
      for (const [key, value] of Object.entries(cfg.weights)) configForm.elements[key].value = value;
      element("detect-active").textContent = `${modeLabel(cfg.mode)} · ${cfg.version}`;
      element("detect-worker").textContent = `Active model ${data.modelVersion || "unselected"} · Inference ${readable(data.worker)}`;
      element("detect-enabled").textContent = data.enabled.map(key => laneNames[key]).join(" · ");
      element("detect-history").innerHTML = table(["Time", "Action", "Analyst", "Version"], data.history.map(item => [date(item.at), readable(item.event), item.actor, item.modelVersion || item.configuration?.version]));
      options(element("detect-datasets"), data.datasets.map(dataset => [dataset.id, `${dataset.size.toLocaleString()} transactions · ${dataset.fraud} fraud · seed ${dataset.config.seed} · ${dataset.id.slice(-7)}`]), "Choose a dataset", selectDataset);
      if (!element("detect-datasets").value && data.datasets.length) element("detect-datasets").value = data.datasets.at(-1).id;
      options(element("detect-models"), data.models.map(model => [model.version, `${model.version}${model.version === data.modelVersion ? " · Active" : ""}`]), "Choose a trained version", selectVersion);
      if (!element("detect-models").value && data.models.length) element("detect-models").value = data.modelVersion || data.models[0].version;
      const job = data.jobs.find(item => item.status === "RUNNING");
      if (job && job.version !== trackedJob) follow(job);
      controls();
      await loadReport();
      window.kostakLearning?.refresh(data.models);
    } catch (error) { formsError(error); }
  }

  async function loadReport() {
    const version = element("detect-models").value;
    controls();
    try {
      const received = version ? await api(`/models/${encodeURIComponent(version)}`) : null;
      if (version !== element("detect-models").value) return;
      report = received;
      renderReport();
    } catch (error) { formsError(error); }
  }

  function drawCurve(canvas, points, axisX, axisY, isRoc = false) {
    const bounds = canvas.getBoundingClientRect();
    if (!bounds.width || !bounds.height || !points?.length) return;
    const dpr = window.devicePixelRatio || 1;
    const width = bounds.width, height = bounds.height;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const padding = { left: 39, top: 21, bottom: 34, right: 13 };
    const x = value => padding.left + value * (width - padding.left - padding.right);
    const y = value => height - padding.bottom - value * (height - padding.top - padding.bottom);
    ctx.lineWidth = 1;
    ctx.font = "10px system-ui, sans-serif";
    for (const tick of [0, .25, .5, .75, 1]) {
      ctx.strokeStyle = "#26354a";
      ctx.beginPath(); ctx.moveTo(x(0), y(tick)); ctx.lineTo(x(1), y(tick)); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(x(tick), y(0)); ctx.lineTo(x(tick), y(1)); ctx.stroke();
      ctx.fillStyle = "#9fb6cd";
      ctx.fillText(tick.toFixed(2), x(0) - 31, y(tick) + 3);
      ctx.fillText(tick.toFixed(2), x(tick) - 10, y(0) + 14);
    }
    ctx.fillText(axisY, x(0), 12);
    ctx.fillText(axisX, x(.45), height - 3);
    if (isRoc) {
      ctx.setLineDash([4, 4]); ctx.strokeStyle = "#657a92";
      ctx.beginPath(); ctx.moveTo(x(0), y(0)); ctx.lineTo(x(1), y(1)); ctx.stroke(); ctx.setLineDash([]);
    }
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#68d3c0";
    ctx.beginPath();
    points.forEach(([horizontal, vertical], index) => index ? ctx.lineTo(x(horizontal), y(vertical)) : ctx.moveTo(x(horizontal), y(vertical)));
    ctx.stroke();
  }

  function renderCurves() {
    const metric = report?.[element("detect-performance-model").value];
    if (!metric) return;
    drawCurve(element("detect-pr"), metric.precisionRecall, "Recall", "Precision");
    drawCurve(element("detect-roc"), metric.roc, "False positive rate", "True positive rate", true);
  }

  function renderReport() {
    window.kostakLearning?.report(report);
    const meta = element("detect-report-meta");
    const comparisonMeta = element("detect-comparison-meta");
    for (const name of ["detect-performance-picker", "detect-curves", "detect-downloads"]) element(name).hidden = !report;
    if (!report) {
      meta.textContent = "Train a model to view its held-out results.";
      comparisonMeta.textContent = "Results appear when training and evaluation finish.";
      for (const name of ["detect-performance", "detect-model-extra", "detect-comparison"]) element(name).replaceChildren();
      return;
    }
    const modelType = element("detect-performance-model").value;
    const m = report[modelType];
    const architecture = report.architecture[modelType];
    meta.textContent = `${architecture.name} · ${architecture.trees} trees · Synthetic test split · ${date(report.evaluatedAt)}`;
    element("detect-performance").innerHTML = cards([
      ["Precision", percent(m.precision)], ["Recall", percent(m.recall)], ["F1", number(m.f1, 4)], ["PR-AUC", number(m.prAuc, 4)],
      ["ROC-AUC", number(m.rocAuc, 4)], ["False positive rate", percent(m.falsePositiveRate)], ["False negative rate", percent(m.falseNegativeRate)],
      ["Threshold", number(m.threshold, 4)], ["Test transactions", `${m.samples} (${m.fraud} fraud)`], ["Model training", `${number(report.benchmark.modelTrainingMs)} ms`]
    ]) + table(["Confusion matrix", "Predicted fraud", "Predicted legitimate"], [["Actual fraud", m.confusion.tp, m.confusion.fn], ["Actual legitimate", m.confusion.fp, m.confusion.tn]]);
    const splits = Object.entries(report.dataset.splits).map(([fold, data]) => [readable(fold), data.size, data.fraud, data.legitimate, date(data.from), date(data.to)]);
    const importance = report.featureImportance.slice(0, 16).map(item => [readable(item.name), percent(item.gainShare)]);
    const calibration = report.calibration.method === "validation_platt" ? `Validation Platt calibration · Brier ${number(report.calibration.validationBrierRaw, 4)} → ${number(report.calibration.validationBrierCalibrated, 4)}` : "Calibration unavailable · uncalibrated model ranking displayed";
    element("detect-model-extra").innerHTML = `<p class="detect-muted">${esc(modelType === "supervised" ? calibration : architecture.normalization)} · ${report.featureCount} model features</p>
      <details><summary>Dataset splits and class distribution</summary>${table(["Split", "Transactions", "Fraud", "Legitimate", "Start", "End"], splits)}${table(["Scenario", "Transactions"], Object.entries(report.dataset.distribution).map(([name, count]) => [readable(name), count]))}</details>
      <details><summary>Supervised feature importance</summary>${table(["Feature", "Training split gain share"], importance)}</details>`;
    comparisonMeta.textContent = `Same ${m.samples} held-out transactions · ${percent(report.experiment.alertBudget)} alert budget · Seed ${report.experiment.seed}`;
    element("detect-comparison").innerHTML = table(["Mode", "Precision", "Recall", "F1", "PR-AUC", "False +", "False −", "Alerts", "Precision at K", "Fallbacks", "Median ms", "P95 ms"], report.comparison.map(item => [modeLabel(item.mode), percent(item.precision), percent(item.recall), number(item.f1, 4), number(item.prAuc, 4), item.falsePositive, item.falseNegative, item.alerts, `${percent(item.precisionAtK)} (K=${item.k})`, item.fallbackCount, number(item.medianLatencyMs, 3), number(item.p95LatencyMs, 3)]))
      + `<p class="detect-muted">${esc(report.experiment.description)}</p><details><summary>Experiment configuration</summary>${table(["Dataset", "Model", "Rule config", "Graph config", "Fusion config", "Evaluated"], [[report.experiment.datasetVersion, report.version, report.experiment.ruleConfigurationVersion, report.experiment.graphConfigurationVersion, report.experiment.fusionConfigurationVersion, date(report.evaluatedAt)]])}</details>`;
    const uri = `/api/detection/models/${encodeURIComponent(report.version)}/comparison`;
    element("detect-downloads").innerHTML = `<a class="btn ghost" href="${uri}?format=csv" download>Export CSV</a><a class="btn ghost" href="${uri}" download="${esc(report.version)}-comparison.json">Export JSON</a>`;
    renderCurves();
  }

  function follow(job) {
    clearInterval(polling);
    trackedJob = job.version;
    element("detect-job").textContent = job.stage;
    controls();
    let reading = false;
    polling = setInterval(async () => {
      if (reading) return;
      reading = true;
      try {
        const result = await api(`/training/${encodeURIComponent(job.version)}`);
        element("detect-job").textContent = result.status === "FAILED" ? result.error.split(/\r?\n/).at(-1) : result.stage;
        if (result.status !== "RUNNING") {
          clearInterval(polling); trackedJob = null; controls();
          if (result.status === "COMPLETED") await show({ selectVersion: result.version });
        }
      } catch (error) { clearInterval(polling); trackedJob = null; controls(); formsError(error); }
      finally { reading = false; }
    }, 900);
  }

  function formAction(form, task) {
    form.onsubmit = async event => {
      event.preventDefault();
      const button = form.querySelector('button[type="submit"]');
      button.disabled = true;
      element("detect-message").textContent = "";
      try { await task(Object.fromEntries(new FormData(form))); } catch (error) { formsError(error); }
      finally { controls(); }
    };
  }

  formAction(configForm, async values => {
    await api("/configuration", "PUT", { mode: values.mode, method: values.method, separateGraph: values.separateGraph === "true", fallback: values.fallback, review: Number(values.review), block: Number(values.block), weights: Object.fromEntries(Object.keys(laneNames).map(key => [key, Number(values[key])])) });
    element("detect-message").textContent = "Configuration saved for subsequent transactions.";
    await show();
  });
  formAction(element("detect-dataset"), async values => {
    const historical = values.source === "HISTORICAL_VERIFIED";
    if (historical && !values.historical?.size) throw new Error("Choose a verified historical JSON file.");
    const dataset = historical ? await api("/datasets/historical", "POST", JSON.parse(await values.historical.text())) : await api("/datasets", "POST", {
      adaptive: values.source !== "LEGACY", source: values.source === "LEGACY" ? "SYNTHETIC" : values.source,
      includeSimulated: values.includeSimulated === "on", size: Number(values.size), seed: Number(values.seed), fraudRate: Number(values.fraudRate) / 100
    });
    element("detect-message").textContent = `${dataset.size.toLocaleString()} transactions · ${dataset.fraud} fraud · ${dataset.id}`;
    await show({ selectDataset: dataset.id });
  });
  element("detect-dataset").elements.source.onchange = event => { element("detect-import-label").hidden = event.target.value !== "HISTORICAL_VERIFIED"; };
  formAction(element("detect-train"), async values => follow(await api("/training", "POST", { datasetId: values.datasetId, alertBudget: Number(values.alertBudget) / 100, preset: values.preset, variant: values.variant,
    objectives: { objective: values.objective, beta: Number(values.beta), minPrecision: Number(values.minPrecision), maxFpr: Number(values.maxFpr), falsePositiveCost: Number(values.falsePositiveCost), falseNegativeCost: Number(values.falseNegativeCost) } })));
  element("detect-models").onchange = loadReport;
  element("detect-performance-model").onchange = renderReport;
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(renderCurves).observe(element("detect-performance"));
  element("detect-activate").onclick = async () => {
    const version = element("detect-models").value;
    try { await api("/model", "PUT", { modelVersion: version }); element("detect-message").textContent = `Model activated · ${version}`; await show(); }
    catch (error) { formsError(error); }
  };
  element("detect-rollback").onclick = async () => {
    try { const result = await api("/model/rollback", "POST", {}); element("detect-message").textContent = `Model restored · ${result.modelVersion}`; await show({ selectVersion: result.modelVersion }); }
    catch (error) { formsError(error); }
  };
  element("user").addEventListener("change", controls);

  function detectionMarkup(record, allowExplain) {
    const { fusion, signals } = record;
    const live = record.kind === "LIVE";
    const historic = record.kind === "LEGACY";
    const parts = Object.entries(laneNames).map(([key, name]) => {
      const signal = signals[key];
      return `<div class="detect-lane"><strong>${esc(name)}</strong>${signal?.score == null ? `<span>${esc(readable(signal?.status))}</span>` : `<progress max="100" value="${signal.score}" aria-label="${esc(name)}"></progress>`}<span>${esc(signal?.score == null ? "—" : `${number(signal.score)}/100`)}</span></div>`;
    });
    const details = Object.entries(laneNames).map(([key, label]) => {
      const signal = signals[key];
      if (!signal) return "";
      if (key === "rule") return `<details><summary>${esc(label)} evidence</summary>${table(["Matched rule", "Points"], (signal.hits || []).map(hit => [hit.ruleName, hit.scoreContribution]))}${signal.policyOnly ? "<p class=\"detect-muted\">Evaluated for the independent hard-block policy.</p>" : ""}</details>`;
      if (key === "graph") return `<details><summary>${esc(label)} evidence</summary><p class="detect-muted">${esc(signal.reason || `Point-in-time network · ${date(signal.asOf)}`)}</p>${signal.boundedScore != null && signal.score == null ? `<p class="detect-muted">Bounded result ${number(signal.boundedScore)}/100</p>` : ""}${signal.root ? '<button type="button" class="btn ghost" data-detect-action="network">Open Network Evidence</button>' : ""}${table(["Relationship signal", "Points", "Evidence"], (signal.evidence?.signals || []).map(item => [readable(item.type), item.contribution, item.explanation]))}</details>`;
      if (key === "behavior") return `<details><summary>Behavioral baseline</summary><p class="detect-muted">${esc(signal.reason || `${readable(signal.baseline)} baseline · ${signal.samples?.customer || 0} customer and ${signal.samples?.merchant || 0} merchant observations · ${percent(signal.confidence)} data sufficiency`)}</p>${table(["Feature", "Expected", "Observed", "Severity", "Explanation"], (signal.signals || []).map(item => [readable(item.name), number(item.expected), number(item.observed), `${item.severity}/100`, item.explanation]))}</details>`;
      const explanation = signal.explanation;
      const modelOutput = key === "ml" ? `Raw margin ${number(signal.rawMargin, 4)} · ${signal.calibratedProbability == null ? "Calibrated probability unavailable" : `Calibrated probability ${percent(signal.calibratedProbability)}`}` : `Raw anomaly ${number(signal.rawAnomaly, 4)} · ${signal.normalization || ""}`;
      const summary = explanation ? `${explanation.method} · ${explanation.scale}${explanation.baseline == null ? "" : ` · Baseline ${number(explanation.baseline, 4)}`}` : signal.reason || modelOutput;
      return `<details ${explanation ? "open" : ""}><summary>${esc(label)} explanation</summary><p class="detect-muted">${esc(summary)}</p>${explanation ? table(["Feature", "Value", "Contribution"], explanation.contributions.map(item => [readable(item.feature), number(item.value, 4), number(item.contribution, 5)])) : ""}</details>`;
    });
    const contributed = Object.entries(fusion.contributions || {}).map(([key, contribution]) => [laneNames[key], percent(contribution.weight), number(contribution.contribution, 4)]);
    const decision = record.transactionDecision ? `Stored investigation ${readable(record.transactionDecision.status)} · ${record.transactionDecision.actor || "System"}` : `Simulated decision ${readable(fusion.decision)}`;
    return `<div class="detect-detail-head"><h4>${live ? "Recorded at ingestion" : historic ? "Legacy rule record" : "Retrospective evaluation"}</h4><span class="detect-muted">${esc(modeLabel(fusion.mode))}</span></div>
      ${cards([["Final risk", `${number(fusion.score)}/100`], ["Policy decision", readable(fusion.decision || (fusion.paymentBlocked ? "BLOCK" : fusion.reviewStatus))], ["Evaluated", date(record.evaluatedAt)]])}
      <p class="detect-muted">${esc(decision)}${record.activeMode ? ` · Current mode ${esc(modeLabel(record.activeMode))}` : ""}</p>
      <p class="detect-muted">${esc(record.modelVersion ? `Model ${record.modelVersion}` : "Model unavailable")} · ${esc(record.configuration?.version || "Configuration unavailable")}</p>
      ${historic ? '<p class="detect-muted">Model and fusion scores are available through explicit retrospective evaluation.</p>' : ""}
      ${!live && !historic ? '<p class="detect-muted">Replay uses the original information cutoff and the selected model and current rules. Stored decisions stay intact.</p>' : ""}
      <div class="detect-lanes">${parts.join("")}</div>
      ${fusion.fallbackUsed ? `<p class="detect-muted">Fallback ${esc(readable(fusion.fallbackUsed))} · ${esc(fusion.missing.map(key => laneNames[key]).join(", "))} unavailable</p>` : ""}
      ${fusion.policy?.hardBlock ? '<p class="detect-muted">Independent rule hard block applied.</p>' : ""}
      ${allowExplain ? '<button class="btn ghost" type="button" data-detect-action="explain">Load model explanations</button>' : ""}
      ${record.explanationUnavailable ? `<p class="detect-muted">${esc(record.explanationUnavailable)}</p>` : ""}
      ${details.join("")}
      ${record.feedback ? `<p class="detect-muted">Feedback: ${esc(readable(record.feedback.status))} · ${esc(record.feedback.source || "No reviewed label")} · ${record.feedback.revisions} revision(s) · Original snapshot ${record.feedback.eligibleSnapshot ? "available" : "unavailable"} · Prediction uncertainty ${percent(record.feedback.uncertainty)}</p>` : ""}
      ${fusion.method === "LEARNED" ? `<p class="detect-muted">Learned Risk Fusion · ${esc(fusion.normalization || "")}</p>` : ""}
      ${fusion.learnedExplanation ? `<details open><summary>Learned fusion contributions</summary><p class="detect-muted">Baseline ${number(fusion.learnedExplanation.baseline, 5)} on the stack margin.</p>${table(["Signal", "Value", "Margin contribution"], fusion.learnedExplanation.contributions.map(item => [readable(item.signal), number(item.value, 4), number(item.contribution, 5)]))}</details>` : ""}
      ${record.shadow ? `<p class="detect-muted">Shadow ${esc(record.shadow.modelVersion)} · ${number(record.shadow.learnedScore ?? record.shadow.mlScore, 2)}/100</p>` : ""}
      ${contributed.length ? `<details open><summary>Final score contributions</summary>${table(["Signal", "Effective weight", "Risk points"], contributed)}<p class="detect-muted">${esc(fusion.normalization || "")}</p></details>` : ""}`;
  }

  function showDetail(record, explanation = false) {
    graphEvidence = record.signals.graph;
    const allow = !explanation && record.kind === "LIVE" && ["ml", "anomaly"].some(key => record.signals[key]?.status === "AVAILABLE");
    detailRoot.querySelector("[data-detect-result]").innerHTML = detectionMarkup(record, allow);
  }

  async function inspect(id) {
    detailRoot = element("detection-analysis");
    currentTransaction = id;
    const revision = ++detailVersion;
    detailRoot.innerHTML = `<h3>Detection Analysis</h3><div data-detect-result><p class="detect-muted">Loading detection evidence…</p></div>
      <form class="detect-form detect-section" data-detect-replay><label>Retrospective mode <select name="mode">${Object.entries(modeNames).map(([mode, label]) => `<option value="${mode}" ${mode === "FULL_HYBRID" ? "selected" : ""}>${esc(label)}</option>`).join("")}</select></label><button class="btn ghost" type="submit">Evaluate retrospectively</button></form><p class="detect-muted" data-detect-status role="status"></p>`;
    try {
      const record = await api(`/transactions/${encodeURIComponent(id)}`);
      if (revision === detailVersion) showDetail(record);
    } catch (error) { if (revision === detailVersion) detailRoot.querySelector("[data-detect-status]").textContent = error.message; }
  }

  element("detection-analysis").addEventListener("submit", async event => {
    if (!event.target.matches("[data-detect-replay]")) return;
    event.preventDefault();
    const revision = ++detailVersion;
    const status = detailRoot.querySelector("[data-detect-status]");
    const form = new FormData(event.target);
    status.textContent = "Evaluating the original information cutoff…";
    try {
      const result = await api(`/transactions/${encodeURIComponent(currentTransaction)}/replay`, "POST", { mode: form.get("mode") });
      if (revision === detailVersion) { showDetail(result, true); status.textContent = "Retrospective evaluation complete."; }
    } catch (error) { if (revision === detailVersion) status.textContent = error.message; }
  });

  element("detection-analysis").addEventListener("click", async event => {
    const action = event.target.closest("[data-detect-action]")?.dataset.detectAction;
    if (action === "network" && graphEvidence?.root) return window.kostakNetwork?.open(graphEvidence.root, { resetFilters: true, asOf: graphEvidence.asOf });
    if (action !== "explain") return;
    const revision = ++detailVersion;
    const status = detailRoot.querySelector("[data-detect-status]");
    status.textContent = "Calculating model explanations from the recorded feature vector…";
    try {
      const result = await api(`/transactions/${encodeURIComponent(currentTransaction)}?explain=true`);
      if (revision === detailVersion) { showDetail(result, true); status.textContent = ""; }
    } catch (error) { if (revision === detailVersion) status.textContent = error.message; }
  });

  if (/^\/Detection$/i.test(location.pathname)) { switchSection("detection", { route: false }); show(); }
  return { show, inspect };
})();
