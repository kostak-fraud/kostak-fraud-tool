import json
import os
from pathlib import Path
import re
import sys
from time import perf_counter

os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")

import numpy as np

from metrics import evaluation, ranked_curves, select_threshold
from models import (anomaly_percentile, feature_bins, feature_importance, fit_boosting,
                    fit_calibrator, fit_isolation, isolation_raw, margins, probabilities, sigmoid)
from stacking import live_fusion


def write(path, data):
    temporary = path.with_suffix(".pending")
    temporary.write_text(json.dumps(data, allow_nan=False, separators=(",", ":")), encoding="utf-8")
    temporary.replace(path)


def emit(data):
    print(json.dumps(data, allow_nan=False, separators=(",", ":")), flush=True)


def train(source, directory):
    started = perf_counter()
    payload = json.loads(source.read_text(encoding="utf-8"))
    names = payload["features"]
    rows = payload["rows"]
    matrix = np.asarray([row["x"] for row in rows], dtype=float)
    labels = np.asarray([row["label"] for row in rows], dtype=int)
    splits = {fold: np.array([row["split"] == fold for row in rows]) for fold in ("train", "validation", "test")}
    train_set, validate, test_set = (splits[fold] for fold in ("train", "validation", "test"))
    if matrix.shape != (len(rows), len(names)) or any(len(set(labels[fold])) != 2 for fold in splits.values()):
        raise ValueError("Each chronological split must contain both labels and a valid feature vector.")
    training_data, training_labels = matrix[train_set], labels[train_set]
    validation_data, validation_labels = matrix[validate], labels[validate]
    test_data, test_labels = matrix[test_set], labels[test_set]
    boundaries = feature_bins(training_data)
    candidates = []
    classifier_started = perf_counter()
    quick = payload.get("preset") == "QUICK"
    for depth, rounds in (((2, 24), (3, 32)) if quick else ((2, 38), (3, 62))):
        emit({"stage": f"Training boosted trees (depth {depth}, {rounds} rounds)"})
        model = fit_boosting(training_data, training_labels, boundaries, depth, rounds)
        raw = margins(model, validation_data)[0]
        validation_ap = ranked_curves(validation_labels, raw)[-2]
        candidates.append((validation_ap, model, raw))
    validation_ap, classifier, validation_margin = max(candidates, key=lambda item: item[0])
    calibration = fit_calibrator(validation_margin, validation_labels)
    threshold = select_threshold(validation_labels, probabilities(validation_margin, calibration))
    classifier_ms = (perf_counter() - classifier_started) * 1000
    emit({"stage": "Training Isolation Forest"})
    forest_started = perf_counter()
    isolation = fit_isolation(training_data, payload["seed"], trees=32 if quick else 64)
    validation_anomaly = isolation_raw(isolation, validation_data)
    reference = np.sort(validation_anomaly)
    anomaly_threshold = select_threshold(validation_labels, anomaly_percentile(validation_anomaly, reference))
    anomaly_ms = (perf_counter() - forest_started) * 1000
    emit({"stage": "Evaluating untouched test split"})
    test_margin = margins(classifier, test_data)[0]
    test_probability = probabilities(test_margin, calibration)
    test_anomaly = isolation_raw(isolation, test_data)
    anomaly_score = anomaly_percentile(test_anomaly, reference)
    result = {
        "supervised": evaluation(test_labels, test_probability, threshold),
        "anomaly": evaluation(test_labels, anomaly_score, anomaly_threshold),
        "calibration": calibration, "validationAveragePrecision": validation_ap,
        "featureImportance": feature_importance(classifier, names),
        "architecture": {
            "supervised": {"name": "Histogram gradient-boosted decision trees", "depth": classifier["depth"], "trees": classifier["rounds"], "positiveClassWeight": classifier["positiveClassWeight"]},
            "anomaly": {"name": "Isolation Forest", "trees": len(isolation["trees"]), "subsample": isolation["sample"], "normalization": "Validation empirical anomaly percentile"}
        },
        "candidates": [{"depth": model["depth"], "trees": model["rounds"], "validationAveragePrecision": ap} for ap, model, _ in candidates]
    }
    bundle = {"version": payload["version"], "schema": payload["schema"], "features": names, "classifier": classifier,
              "calibration": calibration, "classifierThreshold": threshold, "isolation": isolation,
              "anomalyReference": reference.tolist(), "anomalyThreshold": anomaly_threshold}
    write(directory / "bundle.json", bundle)
    predictions = []
    ml_times = []
    isolation_times = []
    for position, condition in enumerate(test_set):
        if not condition:
            continue
        x = matrix[position:position + 1]
        t = perf_counter()
        single, _, _ = margins(classifier, x)
        supervised = probabilities(single, calibration)[0]
        ml_times.append((perf_counter() - t) * 1000)
        t = perf_counter()
        isolated = isolation_raw(isolation, x)
        normalized = anomaly_percentile(isolated, reference)[0]
        isolation_times.append((perf_counter() - t) * 1000)
        predictions.append({"id": rows[position]["id"], "ml": float(supervised * 100), "anomaly": float(normalized),
                            "mlMs": ml_times[-1], "anomalyMs": isolation_times[-1]})
    result["benchmark"] = {"modelTrainingMs": classifier_ms + anomaly_ms, "supervisedTrainingMs": classifier_ms,
                           "anomalyTrainingMs": anomaly_ms, "pythonJobMs": (perf_counter() - started) * 1000,
                           "supervisedMedianInferenceMs": float(np.median(ml_times)), "supervisedP95InferenceMs": float(np.quantile(ml_times, .95)),
                           "anomalyMedianInferenceMs": float(np.median(isolation_times)), "anomalyP95InferenceMs": float(np.quantile(isolation_times, .95)),
                           "inferenceSamples": len(ml_times)}
    write(directory / "evaluation.json", {"report": result, "predictions": predictions})


def infer(bundle, vectors, requested, explain=False):
    data = np.asarray(vectors, dtype=float)
    names = bundle["features"]
    if data.ndim != 2 or data.shape[1] != len(names):
        raise ValueError("Inference vector does not match the trained feature schema.")
    results = [{} for _ in data]
    if "ml" in requested:
        raw, baseline, contributions = margins(bundle["classifier"], data, explain)
        calibration = bundle["calibration"]
        scores = probabilities(raw, calibration)
        for index, result in enumerate(results):
            result["ml"] = {"status": "AVAILABLE", "score": float(scores[index] * 100), "rawMargin": float(raw[index]),
                            "rawPrediction": float(sigmoid(raw[index])), "calibratedProbability": float(scores[index]) if calibration["method"] != "unavailable" else None,
                            "calibration": calibration["method"], "modelVersion": bundle["version"], "evaluationThreshold": bundle["classifierThreshold"]}
            if explain:
                values = contributions[index]
                order = np.argsort(-np.abs(values), kind="stable")
                result["ml"]["explanation"] = {"method": "Training-cover weighted additive tree path contributions", "scale": "raw log-odds margin", "baseline": float(baseline),
                    "contributions": [{"feature": names[i], "value": float(data[index, i]) if np.isfinite(data[index, i]) else None, "contribution": float(values[i])} for i in order if abs(values[i]) > 1e-12]}
    if "anomaly" in requested:
        isolation = bundle["isolation"]
        reference = bundle["anomalyReference"]
        anomaly_data = data[:, :bundle.get("isolationFeatureCount", data.shape[1])]
        raw = isolation_raw(isolation, anomaly_data)
        scores = anomaly_percentile(raw, reference)
        for index, result in enumerate(results):
            result["anomaly"] = {"status": "AVAILABLE", "score": float(scores[index]), "rawAnomaly": float(raw[index]), "modelVersion": bundle["version"],
                                 "evaluationThreshold": bundle["anomalyThreshold"], "normalization": "Percentile of validation anomaly scores"}
            if explain:
                valid = np.flatnonzero(np.isfinite(anomaly_data[index]))
                replacements = np.tile(anomaly_data[index], (len(valid), 1))
                replacements[np.arange(len(valid)), valid] = np.asarray(isolation["medians"])[valid]
                shifts = raw[index] - isolation_raw(isolation, replacements)
                order = np.argsort(-np.abs(shifts), kind="stable")[:12]
                result["anomaly"]["explanation"] = {"method": "Replace one feature with its training median, then rescore", "scale": "raw Isolation Forest score difference", "additive": False,
                    "contributions": [{"feature": names[valid[i]], "value": float(data[index, valid[i]]), "median": isolation["medians"][valid[i]], "contribution": float(shifts[i])} for i in order if abs(shifts[i]) > 1e-10]}
    return results


def serve(root):
    cache = {}
    for line in sys.stdin:
        message = None
        try:
            message = json.loads(line)
            if message.get("operation") == "ping":
                emit({"id": message["id"], "result": {"numpy": np.__version__}})
                continue
            version = message["version"]
            if not re.fullmatch(r"model-[a-z0-9-]+", version):
                raise ValueError("Invalid model version.")
            if version not in cache:
                bundle = json.loads((root / version / "bundle.json").read_text(encoding="utf-8"))
                if bundle["version"] != version or bundle["schema"] != message["schema"]:
                    raise ValueError("Saved model version or feature schema is incompatible.")
                cache[version] = bundle
                if len(cache) > 3:
                    del cache[next(iter(cache))]
            result = infer(cache[version], message["vectors"], message["requested"], message.get("explain", False))
            live_fusion(cache[version], result, message.get("fusion"), message.get("explain", False))
            emit({"id": message["id"], "result": result})
        except Exception as error:
            emit({"id": message.get("id") if isinstance(message, dict) else None, "error": str(error)})


if __name__ == "__main__":
    if sys.argv[1] == "train":
        train(Path(sys.argv[2]), Path(sys.argv[3]))
    elif sys.argv[1] == "train-adaptive":
        from adaptive import train as train_adaptive
        train_adaptive(Path(sys.argv[2]), Path(sys.argv[3]))
    elif sys.argv[1] == "serve":
        serve(Path(sys.argv[2]))
    else:
        raise SystemExit("Use 'train' or 'serve'.")
