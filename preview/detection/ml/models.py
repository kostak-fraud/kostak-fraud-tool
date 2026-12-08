import math

import numpy as np


def sigmoid(value):
    return 1.0 / (1.0 + np.exp(-np.clip(value, -35, 35)))


def feature_bins(data, count=17):
    quantiles = np.linspace(0, 1, count + 1)[1:-1]
    bins = []
    for column in data.T:
        observed = column[np.isfinite(column)]
        if len(observed) < 2 or observed.min() == observed.max():
            bins.append([])
            continue
        thresholds = np.unique(np.quantile(observed, quantiles))
        # A split at the maximum is useful for binary values (zero versus one).
        bins.append(thresholds[thresholds > observed.min()].tolist())
    return bins


def encode(data, boundaries):
    out = np.zeros(data.shape, dtype=np.uint16)
    for index, thresholds in enumerate(boundaries):
        values = data[:, index]
        available = np.isfinite(values)
        out[available, index] = 1 + np.searchsorted(thresholds, values[available], side="right")
    return out


def fit_tree(data, gradient, hessian, indices, depth, min_leaf=10, penalty=5.0):
    g = gradient[indices]
    h = hessian[indices]
    g_total = g.sum()
    h_total = h.sum()
    node = {"v": float(np.clip(g_total / (h_total + penalty), -3, 3)), "cover": int(len(indices))}
    if depth == 0 or len(indices) < min_leaf * 2:
        return node
    parent_gain = g_total ** 2 / (h_total + penalty)
    best = (.25, None)
    for feature, column in enumerate(data[indices].T):
        bins = int(column.max()) + 1
        if bins < 2 or np.all(column == column[0]):
            continue
        counts = np.bincount(column, minlength=bins)
        g_bins = np.bincount(column, weights=g, minlength=bins)
        h_bins = np.bincount(column, weights=h, minlength=bins)
        many_left = np.cumsum(counts)
        grad_left = np.cumsum(g_bins)
        hess_left = np.cumsum(h_bins)
        for missing_left in (True, False):
            start = 0 if missing_left else 1
            stop = bins - (1 if missing_left else 0)
            if stop <= start:
                continue
            points = slice(start, stop)
            count_left = many_left[points] - (0 if missing_left else counts[0])
            g_left = grad_left[points] - (0 if missing_left else g_bins[0])
            h_left = hess_left[points] - (0 if missing_left else h_bins[0])
            eligible = (count_left >= min_leaf) & (len(indices) - count_left >= min_leaf)
            if not eligible.any():
                continue
            gains = g_left ** 2 / (h_left + penalty) + (g_total - g_left) ** 2 / (h_total - h_left + penalty) - parent_gain
            gains[~eligible] = -np.inf
            split = int(gains.argmax())
            if gains[split] > best[0]:
                best = float(gains[split]), (feature, split + start, missing_left)
    if not best[1]:
        return node
    feature, split, missing_left = best[1]
    column = data[indices, feature]
    mask = np.where(column == 0, missing_left, column <= split)
    left = fit_tree(data, gradient, hessian, indices[mask], depth - 1, min_leaf, penalty)
    right = fit_tree(data, gradient, hessian, indices[~mask], depth - 1, min_leaf, penalty)
    expected = (left["v"] * left["cover"] + right["v"] * right["cover"]) / len(indices)
    return {"f": feature, "s": split, "m": missing_left, "gain": best[0], "v": expected, "l": left, "r": right, "cover": len(indices)}


def tree_values(node, bins, output, indices):
    if not len(indices):
        return
    if "f" not in node:
        output[indices] = node["v"]
        return
    column = bins[indices, node["f"]]
    left = np.where(column == 0, node["m"], column <= node["s"])
    tree_values(node["l"], bins, output, indices[left])
    tree_values(node["r"], bins, output, indices[~left])


def fit_boosting(data, labels, boundaries, depth, rounds, rate=.15):
    bins = encode(data, boundaries)
    positive_weight = math.sqrt(max(1.0, (len(labels) - labels.sum()) / max(1, labels.sum())))
    weights = np.where(labels == 1, positive_weight, 1.0)
    prior = float(np.average(labels, weights=weights))
    bias = math.log(prior / (1 - prior))
    indices = np.arange(len(data))
    margin = np.full(len(data), bias)
    trees = []
    step = np.zeros(len(data))
    for _ in range(rounds):
        probability = sigmoid(margin)
        tree = fit_tree(bins, (labels - probability) * weights, probability * (1 - probability) * weights, indices, depth)
        trees.append(tree)
        tree_values(tree, bins, step, indices)
        margin += rate * step
    return {"bias": bias, "rate": rate, "trees": trees, "boundaries": boundaries, "depth": depth, "rounds": rounds, "positiveClassWeight": positive_weight}


def margins(model, data, explain=False):
    bins = encode(data, model["boundaries"])
    result = np.full(len(data), model["bias"])
    baseline = model["bias"]
    weights = np.zeros(data.shape) if explain else None
    if not explain:
        step = np.zeros(len(data))
        indices = np.arange(len(data))
        for tree in model["trees"]:
            tree_values(tree, bins, step, indices)
            result += model["rate"] * step
        return result, baseline, weights
    for tree in model["trees"]:
        baseline += model["rate"] * tree["v"]
        for i, row in enumerate(bins):
            node = tree
            while "f" in node:
                value = row[node["f"]]
                child = node["l"] if (node["m"] if not value else value <= node["s"]) else node["r"]
                weights[i, node["f"]] += model["rate"] * (child["v"] - node["v"])
                node = child
            result[i] += model["rate"] * node["v"]
    return result, baseline, weights


def feature_importance(model, names):
    gain = np.zeros(len(names))
    todo = list(model["trees"])
    while todo:
        node = todo.pop()
        if "f" in node:
            gain[node["f"]] += node["gain"]
            todo.extend([node["l"], node["r"]])
    total = gain.sum() or 1
    return [{"name": names[i], "gainShare": float(gain[i] / total)} for i in np.argsort(-gain) if gain[i] > 0]


def fit_calibrator(raw, labels):
    design = np.column_stack([raw, np.ones_like(raw)])
    coefficients = np.array([1.0, 0.0])
    penalty = .18
    for _ in range(50):
        p = sigmoid(design @ coefficients)
        derivative = design.T @ (p - labels) + penalty * (coefficients - np.array([1.0, 0.0]))
        curvature = (design.T * (p * (1 - p))) @ design + np.eye(2) * penalty
        step = np.linalg.solve(curvature, derivative)
        coefficients -= np.clip(step, -1.5, 1.5)
        coefficients[0] = np.clip(coefficients[0], .025, 12)
        if np.linalg.norm(step) < 1e-7:
            break
    uncalibrated = float(np.mean((sigmoid(raw) - labels) ** 2))
    fitted = float(np.mean((sigmoid(design @ coefficients) - labels) ** 2))
    if fitted > uncalibrated:
        return {"method": "unavailable", "slope": 1.0, "intercept": 0.0, "validationBrierRaw": uncalibrated, "validationBrierCalibrated": None}
    return {"method": "validation_platt", "slope": float(coefficients[0]), "intercept": float(coefficients[1]), "validationBrierRaw": uncalibrated, "validationBrierCalibrated": fitted}


def probabilities(raw, calibrator):
    return sigmoid(raw * calibrator["slope"] + calibrator["intercept"])


def average_path(size):
    if size <= 1:
        return 0.0
    return 2 * sum(1 / n for n in range(1, size)) - 2 * (size - 1) / size


def isolation_tree(data, depth, rng):
    if len(data) <= 1 or depth <= 0:
        return {"n": len(data)}
    lower = data.min(axis=0)
    upper = data.max(axis=0)
    available = np.flatnonzero(upper > lower)
    if len(available) == 0:
        return {"n": len(data)}
    feature = int(rng.choice(available))
    split = float(rng.uniform(lower[feature], upper[feature]))
    mask = data[:, feature] < split
    return {"f": feature, "s": split, "l": isolation_tree(data[mask], depth - 1, rng), "r": isolation_tree(data[~mask], depth - 1, rng)}


def fit_isolation(data, seed, trees=64, sample_limit=192):
    rng = np.random.default_rng(seed)
    medians = []
    for column in data.T:
        observed = column[np.isfinite(column)]
        medians.append(float(np.median(observed)) if len(observed) else 0.0)
    imputed = np.where(np.isfinite(data), data, medians)
    sample = min(len(data), sample_limit)
    depth = math.ceil(math.log2(sample))
    forest = [isolation_tree(imputed[rng.choice(len(data), size=sample, replace=False)], depth, rng) for _ in range(trees)]
    return {"medians": medians, "trees": forest, "sample": sample, "pathLengths": [average_path(size) for size in range(sample + 1)]}


def isolation_raw(model, data):
    imputed = np.where(np.isfinite(data), data, model["medians"])
    totals = np.zeros(len(data))

    def visit(node, indices, depth):
        if not len(indices):
            return
        if "n" in node:
            totals[indices] += depth + model["pathLengths"][node["n"]]
            return
        mask = imputed[indices, node["f"]] < node["s"]
        visit(node["l"], indices[mask], depth + 1)
        visit(node["r"], indices[~mask], depth + 1)

    indices = np.arange(len(data))
    for tree in model["trees"]:
        visit(tree, indices, 0)
    return np.power(2.0, -totals / (len(model["trees"]) * model["pathLengths"][-1]))


def anomaly_percentile(raw, reference):
    low = np.searchsorted(reference, raw, side="left")
    high = np.searchsorted(reference, raw, side="right")
    return 50.0 * (low + high) / len(reference)
