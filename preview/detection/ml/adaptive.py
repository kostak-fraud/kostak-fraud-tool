import json
from pathlib import Path
from time import perf_counter

import numpy as np

from metrics import evaluation, select_threshold
from models import feature_bins, feature_importance, fit_boosting, fit_calibrator, fit_isolation, isolation_raw, margins, probabilities, anomaly_percentile
from stacking import matrix, fit_stack, score_stack, recommendations


def atomic_json(path, data):
    temporary = path.with_suffix(".pending")
    temporary.write_text(json.dumps(data, allow_nan=False, separators=(",", ":")), encoding="utf-8")
    temporary.replace(path)


def emit(stage):
    print(json.dumps({"stage": stage}), flush=True)


def baseline_hist(column, categorical=False):
    valid = column[np.isfinite(column)]
    if not len(valid):
        return None
    if categorical:
        edges = np.array([.5, 1.5])
    elif valid.min() == valid.max():
        edges = np.array([np.nextafter(valid.min(), -np.inf), np.nextafter(valid.max(), np.inf)])
    else:
        edges = np.unique(np.quantile(valid, np.arange(.1, 1, .1)))
    counts = np.bincount(np.searchsorted(edges, valid, side="right"), minlength=len(edges)+1).tolist()
    return {"edges": edges.tolist(), "counts": counts + [len(column) - len(valid)]}


def manual(signals, ml, anomaly, enabled, settings):
    a = np.column_stack([signals[:, 0], ml, anomaly, signals[:, 1], signals[:, 2]])
    keys = ["rule", "ml", "anomaly", "behavior", "graph"]
    selected = np.array([key in enabled and settings["weights"][key] > 0 for key in keys])
    usable = np.isfinite(a) & selected
    weights = usable * np.array([settings["weights"][key] for key in keys], dtype=float)
    overlapping = weights[:, 1:4]
    sum_overlap = overlapping.sum(axis=1)
    cap = ((overlapping > 0).sum(axis=1) > 1) & ((weights[:, 0]+weights[:, 4]) > 0)
    overlapping[cap] *= (overlapping[cap].max(axis=1) / sum_overlap[cap])[:, None]
    total = weights.sum(axis=1)
    fallback = (total == 0) | ((usable.sum(axis=1) < selected.sum()) & (settings["fallback"] == "RULE_ONLY"))
    rule = np.nan_to_num(a[:, 0], nan=0.0)
    return np.round(np.where(fallback, rule, (np.nan_to_num(a, nan=0.0)*weights).sum(axis=1)/np.maximum(total, 1e-12)), 2), fallback


def compare(y, scores, hard, threshold, budget, ids, channels, scenarios, calibrated=False, latency=None, fallback=None):
    scores = np.asarray(scores, dtype=float)
    ranking = np.where(hard, 101.0, scores)
    policy_scores = np.where(fallback, np.where(scores >= 60, 100, 0), ranking) if fallback is not None else ranking
    policy_scores = np.where(hard, 101.0, policy_scores)
    decision = (policy_scores >= (threshold if threshold is not None else np.inf)) | hard
    # A missing recommendation still preserves the independent rule policy.
    if fallback is not None:
        decision[fallback] = (scores[fallback] >= 60) | hard[fallback]
    k = min(len(y), max(1, int(np.ceil(len(y)*budget))))
    ranked = np.lexsort((np.asarray(ids), -ranking))[:k]
    result = evaluation(y, ranking, threshold if threshold is not None else 101, curves=False)
    confusion = evaluation(y, decision.astype(float), 1, curves=False)
    for key in ["precision", "recall", "f1", "confusion", "falsePositiveRate", "falseNegativeRate"]:
        result[key] = confusion[key]
    result.update({"threshold": threshold, "alerts": int(decision.sum()), "k": k, "precisionAtK": float(y[ranked].mean()),
                   "recallAtK": float(y[ranked].sum()/max(1,y.sum())), "brier": float(np.mean((scores/100-y)**2)) if calibrated else None,
                   "latencyMs": latency})
    for key, values in [("byChannel", channels), ("byScenario", scenarios)]:
        field = np.asarray(values)
        result[key] = {}
        for value in np.unique(field):
            m = field == value
            subset = evaluation(y[m], decision[m].astype(float), 1, curves=False)
            result[key][str(value)] = {"samples": int(m.sum()), "fraud": int(y[m].sum()), "precision": subset["precision"], "recall": subset["recall"], "f1": subset["f1"], "alerts": int(decision[m].sum()), "confusion": subset["confusion"]}
    return result


def train(input_path, directory):
    start = perf_counter()
    data = json.loads(input_path.read_text(encoding="utf-8"))
    names = data["features"]
    n_tab = data["tabularCount"]
    rows = data["rows"]
    ids = np.asarray([r["id"] for r in rows]); y = np.array([r["label"] for r in rows], dtype=int)
    x = np.asarray([r["x"] for r in rows], dtype=float)
    signals = np.asarray([r["signals"] for r in rows], dtype=float)
    hard = np.asarray([r["hardBlock"] for r in rows], dtype=bool)
    channels = np.asarray([r["channel"] for r in rows]); scenarios = np.asarray([r["scenario"] for r in rows])
    split = np.asarray([r["split"] for r in rows])
    stages = ["train", "calibration", "stack", "validation", "test"]
    fit, calibrate, stack_set, tune, test = [split == stage for stage in stages]
    if not all(len(np.unique(y[split == stage])) == 2 for stage in stages):
        raise ValueError("Every independent learning stage must contain both verified classes.")
    objective = data["objectives"]
    budget = data["budget"]
    options = {"beta": objective["beta"], "precision": objective["minPrecision"], "fpr": objective["maxFpr"], "fp_cost": objective["falsePositiveCost"], "fn_cost": objective["falseNegativeCost"]}
    objective_key = objective["objective"]
    def recommend(values, hard_override=hard):
        return recommendations(y[tune], values[tune], hard_override[tune], budget, **options)
    def cutoff(recs):
        selected = recs[objective_key]
        return 60 if selected.get("status") == "INFEASIBLE" else selected["threshold"]
    def note(values, threshold, is_probability=False, override=hard, fallback=None, latency=None):
        return compare(y[test], values[test], override[test], threshold, budget, ids[test], channels[test], scenarios[test], is_probability, latency, None if fallback is None else fallback[test])

    quick = data.get("preset") == "QUICK"
    emit("Fitting tabular and graph-enriched models on base-training partition")
    models = {}
    for variant, width in [("TABULAR", n_tab), ("GRAPH_ENRICHED", len(names))]:
        subset = x[:, :width]
        started = perf_counter()
        model = fit_boosting(subset[fit], y[fit], feature_bins(subset[fit]), 2, 24 if quick else 38)
        calibration = fit_calibrator(margins(model, subset[calibrate])[0], y[calibrate])
        prediction_start = perf_counter()
        prediction = probabilities(margins(model, subset)[0], calibration) * 100
        inference = (perf_counter() - prediction_start)*1000/len(x)
        models[variant] = {"model": model, "calibration": calibration, "prediction": prediction, "width": width,
                           "trainingMs": (perf_counter()-started)*1000, "batchInferenceMsPerRow": inference}

    emit("Fitting Isolation Forest and chronological stacking models")
    isolation = fit_isolation(x[fit, :n_tab], data["seed"], trees=32 if quick else 64)
    reference = np.sort(isolation_raw(isolation, x[calibrate, :n_tab]))
    anomalies = anomaly_percentile(isolation_raw(isolation, x[:, :n_tab]), reference)
    anomaly_threshold = select_threshold(y[tune], anomalies[tune])
    stacks = {}
    for variant, item in models.items():
        for graph in (True, False):
            raw, labels = matrix(signals, item["prediction"], anomalies, channels, graph)
            learned = fit_stack(raw[stack_set], y[stack_set], labels)
            stacks[(variant, graph)] = {"model": learned, "scores": np.round(score_stack(learned, raw)[0], 2)}

    emit("Selecting policy thresholds on validation and scoring untouched test partition")
    selected = models[data["variant"]]
    ml = selected["prediction"]
    stack_scores = stacks[(data["variant"], True)]["scores"]
    rule = np.nan_to_num(signals[:, 0], nan=0.0)
    mode_keys = {
        "ML_ONLY": ["ml"], "GRAPH_ONLY": ["graph"], "RULE_ML": ["rule", "ml"],
        "RULE_ML_BEHAVIOR": ["rule", "ml", "behavior"], "FULL_HYBRID": ["rule", "ml", "anomaly", "behavior", "graph"]
    }
    modes = {"RULE_ONLY": (rule, np.zeros(len(rows), dtype=bool))}
    for mode, keys in mode_keys.items():
        modes[mode] = manual(signals, ml, anomalies, keys, data["settings"])
    modes["FULL_HYBRID_LEARNED"] = (stack_scores, np.zeros(len(rows), dtype=bool))
    modes["FULL_HYBRID_LEARNED_NO_GRAPH"] = (stacks[(data["variant"], False)]["scores"], np.zeros(len(rows), dtype=bool))
    threshold_reports = {}
    for mode, (scores, fallback) in modes.items():
        # Rule fallbacks have their own fixed cutoff, so keep their outcomes constant during the search.
        search = np.where(fallback, -1, scores)
        threshold_reports[mode] = recommend(search, hard | (fallback & (scores >= 60)))
    score_threshold = select_threshold(y[tune], ml[tune])
    manual_tab, missing_tab = manual(signals, models["TABULAR"]["prediction"], anomalies, mode_keys["FULL_HYBRID"], data["settings"])
    manual_rec = recommend(np.where(missing_tab, -1, manual_tab), hard | (missing_tab & (manual_tab >= 60)))
    tabular = models["TABULAR"]["prediction"]
    enriched = models["GRAPH_ENRICHED"]["prediction"]
    learned_tab = stacks[("TABULAR", True)]["scores"]
    learned_graph = stacks[("GRAPH_ENRICHED", True)]["scores"]
    learned_graph_no = stacks[("GRAPH_ENRICHED", False)]["scores"]
    cf = {}
    def arm(key, scores, threshold, **extra):
        cf[key] = note(scores, threshold, **extra)
    arm("RULE_BASED_ONLY", rule, 60)
    arm("EXISTING_TABULAR_ML", tabular, select_threshold(y[tune], tabular[tune]), is_probability=True, latency=models["TABULAR"]["batchInferenceMsPerRow"])
    arm("GRAPH_ENRICHED_ML", enriched, select_threshold(y[tune], enriched[tune]), is_probability=True, latency=models["GRAPH_ENRICHED"]["batchInferenceMsPerRow"])
    arm("EXISTING_MANUAL_WEIGHTED_HYBRID", manual_tab, data["settings"]["review"], fallback=missing_tab)
    arm("THRESHOLD_OPTIMIZED_MANUAL_HYBRID", manual_tab, cutoff(manual_rec), fallback=missing_tab)
    arm("LEARNED_RISK_FUSION", learned_tab, cutoff(recommend(learned_tab)))
    arm("LEARNED_RISK_FUSION_GRAPH", learned_graph, cutoff(recommend(learned_graph)))
    arm("LEARNED_RISK_FUSION_GRAPH_NO_SEPARATE_GRAPH", learned_graph_no, cutoff(recommend(learned_graph_no)))
    if any(row["source"] != "SYNTHETIC" for row in rows if row["split"] == "train"):
        cf["RETRAINED_VERIFIED_FEEDBACK"] = note(ml, score_threshold, is_probability=True, latency=selected["batchInferenceMsPerRow"])
        synthetic_fit = fit & np.array([row["source"] == "SYNTHETIC" for row in rows])
        if len(np.unique(y[synthetic_fit])) == 2:
            width = selected["width"]
            base = fit_boosting(x[synthetic_fit, :width], y[synthetic_fit], feature_bins(x[synthetic_fit, :width]), 2, selected["model"]["rounds"])
            raw = margins(base, x[:, :width])[0]
            p = probabilities(raw, fit_calibrator(raw[calibrate], y[calibrate])) * 100
            cf["MATCHED_SYNTHETIC_ONLY_BASELINE"] = note(p, select_threshold(y[tune], p[tune]), is_probability=True)

    comparison = None
    champion = data.get("champion")
    if champion and champion.get("sameEvaluationPopulation") is not False:
        bundle = json.loads(Path(champion["path"]).read_text(encoding="utf-8"))
        lookup = {name: i for i, name in enumerate(names)}
        old_x = x[:, [lookup[name] for name in bundle["features"]]]
        tick = perf_counter()
        old = probabilities(margins(bundle["classifier"], old_x)[0], bundle["calibration"]) * 100
        latency = (perf_counter()-tick)*1000/len(x)
        mode = data["settings"]["mode"]
        method = data["settings"].get("method", "MANUAL")
        separation = data["settings"].get("separateGraph", True)
        learned_mode = "FULL_HYBRID_LEARNED" if separation else "FULL_HYBRID_LEARNED_NO_GRAPH"
        profile = data["settings"].get("thresholds", {}).get(learned_mode if mode == "FULL_HYBRID" and method == "LEARNED" else mode, {})
        comparable_threshold = profile.get("review", data["settings"]["review"])
        if mode == "RULE_ONLY":
            # The configured Rule-Based Only policy is model-independent; compare classifier scores with its common review threshold.
            a, b, fa, fb, policy = old, ml, None, None, "ML_ONLY_COMMON_POLICY_WHILE_RULE_ONLY_IS_ACTIVE"
        else:
            old_iso = anomaly_percentile(isolation_raw(bundle["isolation"], old_x[:, :bundle.get("isolationFeatureCount", len(bundle["features"]))]), bundle["anomalyReference"])
            if mode == "FULL_HYBRID" and method == "LEARNED" and bundle.get("stack"):
                separate = separation
                data_old, _ = matrix(signals, old, old_iso, channels, separate)
                a = np.round(score_stack(bundle["stack"]["all" if separate else "no_graph"], data_old)[0],2)
                b = stacks[(data["variant"], separate)]["scores"]
                fa, fb, policy = None, None, "FULL_HYBRID_LEARNED"
            else:
                a, fa = manual(signals, old, old_iso, mode_keys[mode], data["settings"])
                b, fb = modes[mode]
                policy = mode + "_MANUAL_COMPARABLE"
        comparison = {"championVersion": bundle["version"], "challengerVersion": data["version"], "sampleSize": int(test.sum()), "fraud": int(y[test].sum()),
                      "sameAlertBudget": budget, "policy": policy, "enoughForPromotionEvidence": int(y[test].sum()) >= 30 and int(test.sum()) >= 300,
                      "champion": note(a, comparable_threshold, is_probability=policy.startswith("ML_ONLY"), latency=latency, fallback=fa),
                      "challenger": note(b, comparable_threshold, is_probability=policy.startswith("ML_ONLY"), latency=selected["batchInferenceMsPerRow"], fallback=fb)}
    elif champion:
        comparison = {"status": "REUSED_OR_UNKNOWN_TEST_POPULATION", "championVersion": champion["version"]}

    references = {}
    for i, name in enumerate(names):
        hist = baseline_hist(x[calibrate, i])
        if hist:
            references[name] = hist
    references["$score"] = baseline_hist(ml[calibrate]); references["$channel"] = baseline_hist(np.array([{"WALLET": 0, "POS": 1, "PHYSICAL_POS": 2}.get(c, np.nan) for c in channels[calibrate]]), True)
    no_graph_stack = stacks.get((data["variant"], False))
    if no_graph_stack is None:
        raw, fields = matrix(signals, ml, anomalies, channels, False)
        no_graph_stack = {"model": fit_stack(raw[stack_set], y[stack_set], fields)}
    bundle = {"version": data["version"], "schema": data["schema"], "features": names[:selected["width"]], "classifier": selected["model"],
              "calibration": selected["calibration"], "classifierThreshold": score_threshold/100, "isolation": isolation,
              "isolationFeatureCount": n_tab, "anomalyReference": reference.tolist(), "anomalyThreshold": anomaly_threshold,
              "variant": data["variant"], "stack": {"all": stacks[(data["variant"], True)]["model"], "no_graph": no_graph_stack["model"]}}
    atomic_json(directory / "bundle.json", bundle)
    result = {"supervised": evaluation(y[test], ml[test]/100, score_threshold/100), "anomaly": evaluation(y[test], anomalies[test], anomaly_threshold),
              "calibration": selected["calibration"], "featureImportance": feature_importance(selected["model"], bundle["features"]),
              "architecture": {"supervised": {"name": "Histogram gradient-boosted decision trees", "depth": 2, "trees": selected["model"]["rounds"], "positiveClassWeight": selected["model"]["positiveClassWeight"]},
                               "anomaly": {"name": "Isolation Forest", "trees": len(isolation["trees"]), "subsample": isolation["sample"], "normalization": "Chronological calibration empirical percentile"},
                               "fusion": {"name": "Regularized logistic stacking", "schema": "fusion-stacking-1", "penalty": 2}},
              "reference": references, "recommendations": threshold_reports, "championComparison": comparison, "adaptiveComparison": cf,
              "modeComparison": {mode: note(score, 60 if mode == "RULE_ONLY" else data["settings"]["review"], fallback=fallback) for mode, (score, fallback) in modes.items() if mode in mode_keys or mode == "RULE_ONLY"},
              "stacking": {"stages": {name: {"size": int((split==name).sum()), "fraud": int(y[split==name].sum())} for name in stages},
                           "objective": objective, "basePredictions": "Chronological out-of-sample on the separate stacking partition"},
              "benchmark": {"pythonMs": (perf_counter()-start)*1000, "tabularTrainingMs": models["TABULAR"]["trainingMs"],
                            "graphTrainingMs": models["GRAPH_ENRICHED"]["trainingMs"], "tabularBatchInferenceMsPerRow": models["TABULAR"]["batchInferenceMsPerRow"],
                            "graphBatchInferenceMsPerRow": models["GRAPH_ENRICHED"]["batchInferenceMsPerRow"]}}
    atomic_json(directory / "adaptive-evaluation.json", result)
