import numpy as np


def ranked_curves(labels, scores):
    labels = np.asarray(labels, dtype=int)
    scores = np.asarray(scores, dtype=float)
    order = np.argsort(-scores, kind="stable")
    ordered = scores[order]
    groups = np.r_[np.flatnonzero(ordered[1:] != ordered[:-1]), len(ordered) - 1]
    tp = np.cumsum(labels[order])[groups]
    fp = groups + 1 - tp
    positives = labels.sum()
    negatives = len(labels) - positives
    recall = tp / max(1, positives)
    precision = tp / (tp + fp)
    false_positive_rate = fp / max(1, negatives)
    pr_auc = float(np.sum(np.diff(np.r_[0, recall]) * precision)) if positives else None
    roc_auc = float(np.trapezoid(np.r_[0, recall], np.r_[0, false_positive_rate])) if positives and negatives else None
    return ordered[groups], precision, recall, false_positive_rate, pr_auc, roc_auc


def select_threshold(labels, scores):
    cutoffs, precision, recall, _, _, _ = ranked_curves(labels, scores)
    f1 = np.divide(2 * precision * recall, precision + recall, out=np.zeros_like(precision), where=precision + recall > 0)
    return float(cutoffs[np.argmax(f1)])


def evaluation(labels, scores, threshold, curves=True):
    labels = np.asarray(labels, dtype=int)
    scores = np.asarray(scores, dtype=float)
    decisions = scores >= threshold
    tp = int((decisions & (labels == 1)).sum())
    fp = int((decisions & (labels == 0)).sum())
    fn = int((~decisions & (labels == 1)).sum())
    tn = int((~decisions & (labels == 0)).sum())
    precision = tp / (tp + fp) if tp + fp else 0.0
    recall = tp / (tp + fn) if tp + fn else 0.0
    _, pre, rec, false_positive, pr_auc, roc_auc = ranked_curves(labels, scores)
    result = {
        "precision": precision, "recall": recall, "f1": 2 * precision * recall / (precision + recall) if precision + recall else 0.0,
        "prAuc": pr_auc, "rocAuc": roc_auc, "threshold": float(threshold),
        "confusion": {"tp": tp, "fp": fp, "fn": fn, "tn": tn},
        "falsePositiveRate": fp / (fp + tn) if fp + tn else 0.0,
        "falseNegativeRate": fn / (fn + tp) if fn + tp else 0.0,
        "samples": len(labels), "fraud": int(labels.sum())
    }
    if curves:
        points = np.unique(np.linspace(0, len(pre) - 1, min(140, len(pre))).astype(int))
        result["precisionRecall"] = [[0.0, 1.0]] + [[float(rec[i]), float(pre[i])] for i in points]
        result["roc"] = [[0.0, 0.0]] + [[float(false_positive[i]), float(rec[i])] for i in points]
    return result
