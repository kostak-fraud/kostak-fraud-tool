import numpy as np

from models import sigmoid


signal_names = ["rule", "ml", "anomaly", "behavior", "graph", "behavior_sufficiency", "graph_complete"]
channel_names = ["WALLET", "POS", "PHYSICAL_POS"]


def matrix(signals, ml, anomaly, channels, include_graph=True):
    base = np.asarray(signals, dtype=float)
    values = np.column_stack([base[:, 0], ml, anomaly, base[:, 1], base[:, 2], base[:, 3], base[:, 4]])
    use = [i for i, name in enumerate(signal_names) if include_graph or name not in ("graph", "graph_complete")]
    channel = np.asarray(channels)
    flags = np.column_stack([channel == item for item in channel_names]).astype(float)
    used = values[:, use]
    names = [signal_names[i] for i in use]
    return np.column_stack([used, np.isfinite(used), flags]), names + [f"{name}_available" for name in names] + channel_names


def fit_stack(raw, labels, names, penalty=2.0):
    medians = np.array([np.median(column[np.isfinite(column)]) if np.isfinite(column).any() else 0.0 for column in raw.T])
    filled = np.where(np.isfinite(raw), raw, medians)
    scales = np.maximum(filled.std(axis=0), .01)
    centered = (filled - medians) / scales
    x = np.column_stack([np.ones(len(raw)), centered])
    reg = np.r_[.01, np.full(raw.shape[1], penalty)]
    w = np.zeros(x.shape[1]); w[0] = np.log(labels.sum() / (len(labels) - labels.sum()))
    for _ in range(65):
        p = sigmoid(x @ w)
        step = np.linalg.solve((x.T * (p * (1 - p))) @ x + np.diag(reg), x.T @ (p - labels) + reg * w)
        w -= np.clip(step, -1.0, 1.0)
        if np.max(np.abs(step)) < 1e-7:
            break
    return {"names": names, "median": medians.tolist(), "scale": scales.tolist(), "bias": float(w[0]), "weights": w[1:].tolist(), "penalty": penalty}


def score_stack(model, raw):
    filled = np.where(np.isfinite(raw), raw, model["median"])
    terms = (filled - model["median"]) / model["scale"] * model["weights"]
    margin = model["bias"] + terms.sum(axis=1)
    return sigmoid(margin) * 100, margin, terms


def live_fusion(bundle, predictions, inputs, explain=False):
    if not bundle.get("stack") or not inputs:
        return
    include_graph = inputs.get("includeSeparateGraph", True)
    key = "all" if include_graph else "no_graph"
    stack = bundle["stack"].get(key)
    if stack is None:
        return
    ml = [item.get("ml", {}).get("score") for item in predictions]
    anomaly = [item.get("anomaly", {}).get("score") for item in predictions]
    raw, _ = matrix(inputs["signals"], ml, anomaly, inputs["channels"], include_graph)
    scores, margins, contributions = score_stack(stack, raw)
    for i, item in enumerate(predictions):
        item["learned"] = {"status": "AVAILABLE", "score": float(scores[i]), "rawMargin": float(margins[i]), "modelVersion": bundle["version"],
                            "schema": "fusion-stacking-1", "separateGraph": include_graph, "scoreMeaning": "Learned risk ranking score, 0–100"}
        if explain:
            item["learned"]["explanation"] = {"method": "L2 logistic stacking", "scale": "log-odds margin", "baseline": stack["bias"],
                "contributions": [{"signal": name, "value": float(raw[i,j]) if np.isfinite(raw[i,j]) else None, "contribution": float(contributions[i,j])} for j, name in enumerate(stack["names"])]}


def recommendations(labels, scores, hard, budget, precision=.75, fpr=.03, beta=2, fp_cost=1, fn_cost=8):
    scores = np.asarray(scores, float)
    hard = np.asarray(hard, bool)
    available = np.flatnonzero(~hard & (scores >= 0))
    order = available[np.argsort(-scores[available], kind="stable")]
    sorted_scores = scores[order]
    groups = np.r_[np.flatnonzero(sorted_scores[1:] != sorted_scores[:-1]), len(order)-1] if len(order) else np.array([], dtype=int)
    cutoffs = np.r_[np.inf, sorted_scores[groups]]
    tp = (labels[hard] == 1).sum() + np.r_[0, np.cumsum(labels[order])[groups]]
    fp = (labels[hard] == 0).sum() + np.r_[0, groups+1 - np.cumsum(labels[order])[groups]]
    positives = int(labels.sum()); negatives = len(labels) - positives
    recall = tp / max(1, positives)
    ppv = np.divide(tp, tp+fp, out=np.zeros(len(tp)), where=tp+fp>0)
    fbeta = lambda b: (1+b*b) * tp / np.maximum(1, (1+b*b)*tp + b*b*(positives-tp) + fp)
    objectives = {
        "MAX_F1": (fbeta(1), np.ones(len(tp), bool)), "MAX_F_BETA": (fbeta(beta), np.ones(len(tp), bool)),
        "MAX_RECALL": (recall, np.ones(len(tp), bool)), "MIN_PRECISION": (recall, (ppv >= precision) & (tp > 0)),
        "MAX_FPR": (recall, fp / max(1, negatives) <= fpr), "FIXED_BUDGET": (recall, tp + fp <= max(1, int(np.ceil(budget * len(labels))))),
        "COST_SENSITIVE": (-(fp * fp_cost + (positives - tp) * fn_cost), np.ones(len(tp), bool)),
    }
    def at(i):
        return {"threshold": float(cutoffs[i]) if np.isfinite(cutoffs[i]) else None, "tp": int(tp[i]), "fp": int(fp[i]),
                "fn": int(positives - tp[i]), "precision": float(ppv[i]), "recall": float(recall[i]), "f1": float(fbeta(1)[i]), "alerts": int(tp[i] + fp[i])}
    out = {}
    for name, (target, allowed) in objectives.items():
        if allowed.any():
            out[name] = at(int(np.argmax(np.where(allowed, target, -np.inf))))
        else:
            out[name] = {"status": "INFEASIBLE"}
    extra_tp = tp - tp[0]
    extra_fp = fp - fp[0]
    extra_ppv = np.divide(extra_tp, extra_tp + extra_fp, out=np.zeros(len(tp)), where=extra_tp+extra_fp>0)
    block = (extra_ppv >= .98) & (extra_fp / max(1, negatives) <= .005) & (extra_tp >= 5) & np.isfinite(cutoffs)
    if block.any():
        i = int(np.argmax(np.where(block, recall, -np.inf)))
        out["BLOCK"] = {**at(i), "tp": int(extra_tp[i]), "fp": int(extra_fp[i]), "precision": float(extra_ppv[i]), "alerts": int(extra_tp[i] + extra_fp[i]), "incremental": True}
    else:
        out["BLOCK"] = {"threshold": None, "status": "INSUFFICIENT_EVIDENCE"}
    return out
