import { createHash } from "node:crypto";

export const modes = {
  RULE_ONLY: ["rule"], ML_ONLY: ["ml"], GRAPH_ONLY: ["graph"], RULE_ML: ["rule", "ml"],
  RULE_ML_BEHAVIOR: ["rule", "ml", "behavior"], FULL_HYBRID: ["rule", "ml", "anomaly", "behavior", "graph"]
};

const defaults = { rule: 30, ml: 35, anomaly: 8, behavior: 9, graph: 18 };
export const mechanisms = Object.keys(defaults);
export function thresholdMode(mode, settings) {
  return mode === "FULL_HYBRID" && settings.method === "LEARNED" ? (settings.separateGraph === false ? "FULL_HYBRID_LEARNED_NO_GRAPH" : "FULL_HYBRID_LEARNED") : mode;
}

export function configuration(input = {}) {
  const { mode = "RULE_ONLY", review = 60, block = 95, fallback = "AVAILABLE" } = input;
  if (!Object.hasOwn(modes, mode)) throw new Error("Unknown detection mode.");
  if (!Number.isInteger(review) || !Number.isInteger(block) || review < 1 || block > 100 || review >= block) throw new Error("Thresholds must satisfy 1 ≤ review < block ≤ 100.");
  if (!["AVAILABLE", "RULE_ONLY"].includes(fallback)) throw new Error("Unknown missing-signal policy.");
  const weights = { ...defaults };
  for (const [key, value] of Object.entries(input.weights || {})) {
    if (!Object.hasOwn(weights, key) || !Number.isFinite(value) || value < 0 || value > 100) throw new Error(`Invalid weight for ${key}.`);
    weights[key] = value;
  }
  if (mode !== "RULE_ONLY" && !modes[mode].some(key => weights[key] > 0)) throw new Error("The mode requires at least one positive signal weight.");
  const settings = { mode, weights, review, block, fallback };
  if (input.method !== undefined) {
    if (!["MANUAL", "LEARNED"].includes(input.method)) throw new Error("Unknown fusion method.");
    settings.method = input.method;
  }
  if (input.separateGraph !== undefined) {
    if (typeof input.separateGraph !== "boolean") throw new Error("Invalid separate graph setting.");
    settings.separateGraph = input.separateGraph;
  }
  if (input.thresholds !== undefined) {
    settings.thresholds = {};
    for (const [key, item] of Object.entries(input.thresholds)) {
      if (key === "RULE_ONLY" || ![...Object.keys(modes), "FULL_HYBRID_LEARNED", "FULL_HYBRID_LEARNED_NO_GRAPH"].includes(key)
        || !Number.isFinite(item.review) || item.review < 0 || item.review > 100 || item.block !== null && (!Number.isFinite(item.block) || item.block <= item.review || item.block > 100)) throw new Error(`Invalid policy thresholds for ${key}.`);
      settings.thresholds[key] = { review: item.review, block: item.block, objective: item.objective ?? null, modelVersion: item.modelVersion ?? null };
    }
  }
  const version = createHash("sha256").update(JSON.stringify(settings)).digest("hex").slice(0, 12);
  return { ...settings, version: `fusion-1-${version}` };
}

export function fuse(signals, settings, selectedMode = settings.mode) {
  const requested = modes[selectedMode];
  const preferLearned = selectedMode === "FULL_HYBRID" && settings.method === "LEARNED";
  const ruleScore = signals.rule.score;
  const hardBlock = signals.rule.hardBlock;
  let active = requested.filter(key => selectedMode === "RULE_ONLY" || settings.weights[key] > 0);
  const missing = active.filter(key => signals[key]?.status !== "AVAILABLE" || !Number.isFinite(signals[key]?.score));
  const usable = active.filter(key => !missing.includes(key));
  const ruleFallback = missing.length > 0 && (settings.fallback === "RULE_ONLY" || usable.length === 0);
  let decisionMode = selectedMode;
  if (ruleFallback) { active = ["rule"]; decisionMode = "RULE_ONLY"; }
  else active = usable;
  const detail = {};
  let exact = 0;
  const learned = preferLearned && !ruleFallback && signals.learned?.status === "AVAILABLE" && Number.isFinite(signals.learned.score);
  if (learned) {
    exact = signals.learned.score;
  } else if (decisionMode === "RULE_ONLY") {
    exact = ruleScore;
    detail.rule = { weight: 1, contribution: ruleScore };
  } else {
    const weights = Object.fromEntries(active.map(key => [key, settings.weights[key]]));
    const overlapping = active.filter(key => ["ml", "anomaly", "behavior"].includes(key));
    if (overlapping.length > 1 && active.length > overlapping.length) {
      const strongest = Math.max(...overlapping.map(key => weights[key]));
      const total = overlapping.reduce((sum, key) => sum + weights[key], 0);
      for (const key of overlapping) weights[key] *= strongest / total;
    }
    const total = Object.values(weights).reduce((sum, value) => sum + value, 0);
    for (const key of active) {
      const weight = weights[key] / total;
      const contribution = signals[key].score * weight;
      detail[key] = { weight, contribution };
      exact += contribution;
    }
  }
  const score = Math.max(0, Math.min(100, Math.round(exact * 100) / 100));
  const policyMode = learned ? thresholdMode(selectedMode, settings) : decisionMode;
  const thresholds = settings.thresholds?.[policyMode];
  const review = decisionMode === "RULE_ONLY" ? 60 : thresholds?.review ?? settings.review;
  const block = decisionMode === "RULE_ONLY" ? 100 : thresholds ? thresholds.block : settings.block;
  const blocked = hardBlock || block !== null && score >= block;
  return {
    mode: selectedMode, decisionMode, score, exactScore: exact, contributions: detail, missing,
    fallbackUsed: ruleFallback ? "RULE_ONLY" : preferLearned && !learned ? "MANUAL_FUSION" : missing.length ? "AVAILABLE" : null,
    policy: { review, block, hardBlock },
    decision: blocked ? "BLOCK" : score >= review ? "REVIEW" : "PASS",
    reviewStatus: blocked || score >= review ? "WAITING_FOR_REVIEW" : "NOT_FRAUD",
    paymentBlocked: blocked,
    method: learned ? "LEARNED" : "MANUAL", learnedExplanation: learned ? signals.learned.explanation : undefined,
    normalization: learned ? "Learned risk ranking score from logistic stacking. Contributions are on the raw log-odds margin." : "Weighted mean of available 0-100 scores. When rule or graph evidence is present, ML, anomaly and behavior share at most their largest configured weight. A rule hard block overrides the mean.",
    configurationVersion: settings.version
  };
}
