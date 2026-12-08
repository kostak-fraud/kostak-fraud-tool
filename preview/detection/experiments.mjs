import { fuse, modes } from "./fusion.mjs";

const round = value => Math.round(value * 1000) / 1000;

export function averagePrecision(rows) {
  const ordered = [...rows].sort((a, b) => b.score - a.score);
  const positives = ordered.filter(row => row.label === 1).length;
  if (!positives) return null;
  let tp = 0;
  let area = 0;
  let previous = 0;
  for (let index = 0; index < ordered.length; index++) {
    if (ordered[index].label === 1) tp++;
    if (index + 1 < ordered.length && ordered[index].score === ordered[index + 1].score) continue;
    area += (tp - previous) / positives * tp / (index + 1);
    previous = tp;
  }
  return area;
}

export function compareConfigurations(rows, settings, budget = .10) {
  const k = Math.max(1, Math.ceil(budget * rows.length));
  return Object.entries(modes).map(([mode, requested]) => {
    const enabled = requested.filter(key => mode === "RULE_ONLY" || settings.weights[key] > 0);
    const evaluated = rows.map(row => {
      const result = fuse(row.signals, settings, mode);
      const milliseconds = row.ms.rule + (enabled.some(key => key !== "rule") ? row.ms.features : 0)
        + enabled.filter(key => key !== "rule").reduce((sum, key) => sum + (row.ms[key] || 0), 0);
      return { ...result, id: row.id, label: row.label, milliseconds };
    });
    const labels = rows.filter(row => row.label === 1).length;
    const alerts = evaluated.filter(row => row.decision !== "PASS");
    const tp = alerts.filter(row => row.label === 1).length;
    const fp = alerts.length - tp;
    const fn = labels - tp;
    const precision = alerts.length ? tp / alerts.length : 0;
    const recall = labels ? tp / labels : 0;
    const ranked = [...evaluated].sort((a, b) => Number(b.policy.hardBlock) - Number(a.policy.hardBlock) || b.score - a.score || a.id.localeCompare(b.id));
    const latency = evaluated.map(row => row.milliseconds).sort((a, b) => a - b);
    const missing = {};
    for (const row of evaluated) for (const key of row.missing) missing[key] = (missing[key] || 0) + 1;
    return {
      mode, samples: rows.length, fraud: labels, precision, recall, f1: (precision + recall) ? 2 * precision * recall / (precision + recall) : 0,
      prAuc: averagePrecision(evaluated.map(row => ({ label: row.label, score: row.policy.hardBlock ? 101 : row.score }))),
      truePositive: tp, falsePositive: fp, falseNegative: fn, trueNegative: rows.length - labels - fp, alerts: alerts.length,
      precisionAtK: ranked.slice(0, k).filter(row => row.label === 1).length / Math.min(k, rows.length), k,
      fallbackCount: evaluated.filter(row => row.fallbackUsed).length, missing,
      medianLatencyMs: round(latency[Math.floor((latency.length - 1) / 2)]), p95LatencyMs: round(latency[Math.floor(.95 * (latency.length - 1))])
    };
  });
}

export function comparisonCsv(report, adaptive = false) {
  if (adaptive && report.adaptiveComparison) {
    const fields = ["arm", "dataset", "model", "samples", "fraud", "threshold", "precision", "recall", "f1", "prAuc", "rocAuc", "precisionAtK", "recallAtK", "k", "alerts", "tp", "fp", "fn", "tn", "brier", "latencyMs"];
    return [fields.join(","), ...Object.entries(report.adaptiveComparison).map(([arm, row]) => fields.map(field => ({ arm, dataset: report.dataset.id, model: report.version, ...row, ...row.confusion })[field] ?? "").join(","))].join("\r\n") + "\r\n";
  }
  const fields = ["mode", "samples", "fraud", "precision", "recall", "f1", "prAuc", "truePositive", "falsePositive", "falseNegative", "trueNegative", "alerts", "precisionAtK", "k", "fallbackCount", "medianLatencyMs", "p95LatencyMs"];
  const identity = ["datasetVersion", "seed", "modelVersion", "ruleConfigurationVersion", "graphConfigurationVersion", "fusionConfigurationVersion", "evaluatedAt"];
  return [[...identity, ...fields].join(","), ...report.comparison.map(row => [...identity.map(key => report.experiment[key]), ...fields.map(key => row[key])].join(","))].join("\r\n") + "\r\n";
}
