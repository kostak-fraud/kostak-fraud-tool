# Kostak Fraud Tool

Kostak is a local-first fraud monitoring and investigation prototype for Wallet,
Virtual POS and Physical POS channels. This repository version is the canonical
baseline for continued development and the UMDE vize delivery.

## Current application

The complete runnable workflow lives in `preview/` and uses a dependency-free
Node.js HTTP server with JSON persistence. It includes:

- channel-specific transaction schemas and server-side pagination;
- typed central filters, saved defaults and drag-and-drop column ordering;
- cell copy/equal-filter actions, analyst assignment and investigation history;
- a no-code temporal rule builder with COUNT, SUM, AVG, MIN, MAX and DISTINCT;
- per-metric time windows, independent grouping and arithmetic formulas;
- Wallet customer profiles with wallets, prepaid cards, devices and activity.

`backend/` and `frontend/` are production-shaped Spring Boot and Next.js migration
targets. They are retained for the next architecture phase, but do not yet have
feature parity with the canonical local prototype.

## Quick start

Node.js 22 or newer is required.

```powershell
.\start-local.ps1
```

Open `http://localhost:3000`, then stop the application with:

```powershell
.\stop-local.ps1
```

Local data is written to `preview/data/kostak.json` and is intentionally ignored
by Git.

## Network Intelligence

Open **Network Intelligence** and choose an entity, or use **View Network** from
a transaction or Customer Profile. **Load synthetic example** adds an idempotent
set of linked Wallet, Virtual POS and Physical POS transactions. Search for
`CUS-NETWORK-001` to investigate a chronological transfer cycle, shared
instruments and an audited synthetic fraud decision. `CUS-NETWORK-006` shows
legitimate device and IP sharing.

The explorer follows directed relationships. Component and community views use a
weak projection. Weighted path cost is `1 / (1 + log2(observations))` per edge.
The API serves `options`, `search`, `network`, `entity`, `edge` and `path` under
`/api/graph/`. `POST /api/graph/demo` loads the example. The server bounds graph
analysis and reports incomplete results when it reaches a limit.

Use the **As of** control for historical evaluation. Audited transaction
decisions contribute from their recorded decision time. Legacy transactions use
their available creation timestamp and require an immutable transfer observation
to support a cycle. A graph score reflects network evidence and leaves the
transaction decision, rule score and blocking behavior independent.

`KOSTAK_GRAPH_RISK` accepts a JSON object to override signal `weights`,
`relationshipStrengths`, `propagationHops` or `halfLifeDays`. For example,
`{"weights":{"SHARED_IP":2},"propagationHops":3}` adjusts the shared-IP
signal. Restart the preview to apply the configuration.

## Hybrid detection

The Node.js preview starts in **Rule-Based Only** mode. Install the Python
dependency to enable model training and inference:

```powershell
python -m pip install -r preview/detection/ml/requirements.txt
.\start-local.ps1
```

On PowerShell, set `$env:KOSTAK_PYTHON` to a specific Python executable before
starting the preview if you use a virtual environment. The Python inference
process starts on demand and keeps model bundles loaded across transactions.

Open [Detection Management](http://localhost:3000/Detection) to generate or
select a dataset, train and compare models, activate a trained version, and
save a detection mode for new transactions. Existing transactions retain their
recorded decisions at a mode switch. **Detection Analysis** in the transaction
drawer shows the recorded result and offers a retrospective evaluation with the
selected model and current rules. The replay uses the original transaction's
information cutoff.

The two NumPy models use 97 transaction, temporal, customer and merchant features.
The network lane contributes up to 11 graph features and evidence separately.
It uses the previous closed 15-minute observation window and excludes truncated
results from automatic fusion. The classifier uses histogram gradient boosting
and validation Platt calibration. The Isolation Forest score is a validation
rarity percentile. Classifier explanations use additive raw-margin tree path
contributions. Anomaly explanations measure the effect of replacing one feature
with its training median. The fusion policy retains the existing rule hard block
and reports which required signals were unavailable.

Datasets, model bundles, and evaluation results are stored under
`preview/data/detection/` and are ignored by Git. The six-mode comparison uses
one chronological held-out split and one alert budget. It exports CSV and JSON
from **Detection Comparison**. All benchmark results and performance metrics
refer to synthetic data and the current machine.

The `/api/detection` endpoints are `GET /`, `PUT /configuration`, `POST /datasets`,
`POST /training`, `GET /training/{version}`, `GET /models/{version}`,
`GET /models/{version}/comparison`, `PUT /model`, and `POST /model/rollback`.
Read recorded results at `GET /transactions/{id}` or run a non-mutating
`POST /transactions/{id}/replay` under the same prefix.

## Adaptive learning

The Detection Management page includes feedback counts, an active learning queue,
training history, drift, and comparisons of trained versions. Fraud and Not Fraud
reviews are stored with revisions and the original feature snapshot. A review with
no original snapshot remains visible and is excluded from training. Unreviewed
cases, system decisions and model predictions provide no training labels.

The dataset builder accepts adaptive synthetic data, verified analyst feedback,
a combination of the two, or historical verified JSON. Historical rows provide
`verified`, `id`, `group`, `observed`, `labelAt`, `label`, `provenance`, `channel`,
and an original `snapshot` from the detection schema. The combined source uses
verified reviews in base training and independent synthetic cohorts for later
stages. Selection bias remains relevant when evaluating reviewed populations.
The Active Learning Queue mixes uncertainty, diversity and low-risk audit sampling.

Adaptive models have five chronological stages for base training, calibration,
stacking, validation and final testing. The graph-enriched classifier uses up to
108 fields. The Isolation Forest remains tabular. Learned Risk Fusion uses an L2
logistic stacker with missing-signal indicators and logs additive margin
contributions. Both manual and learned fusion retain rule hard blocks. Users can
review validation recommendations and explicitly apply mode-specific thresholds.

Automatic retraining is opt-in and creates candidates when eligible feedback and
configured triggers meet the data requirements. Shadow predictions and training
jobs leave the live decision policy untouched. A separate activation action
promotes a model. Rollback and legacy 97-feature model loading remain supported.
Model drift uses PSI, including a missing-values bin. Outcome degradation uses
mature verified reviews, and its estimate reflects the reviewed population.

For isolated browser or API tests, `KOSTAK_SIMULATED_FEEDBACK=1` marks all analyst
reviews as simulated. An explicit dataset option is required to include those
reviews in an experiment. Production feedback counters exclude those labels.

## Quality gate

The rule-only preview requires Node.js. Install the Python requirement to
exercise model training, inference, and rollback in the local quality gate.
Set `$env:KOSTAK_REQUIRE_ML='1'` to require those tests explicitly.

```powershell
npm run ci
```

The command performs the repository lint policy, JavaScript syntax checks, an API
smoke test and Wallet/rule-engine invariant tests against an isolated temporary
data store. The same commands run in GitHub Actions as `frontend-ci` and
`backend-ci`.

## Demo identities

The UI can switch between `analyst.one`, `analyst.two`, `rule.author` and
`viewer`. Requests carry the selected identity in an `X-Demo-User` header. This
mechanism is limited to the local academic prototype.

## Project continuity

The repository history before this baseline records the first two UMDE reporting
periods and the earlier Spring/Next foundation work. The current tree replaces
the runnable product baseline without rewriting that history. See
`docs/UMDE_TRANSITION.md` for the transition boundary and scope.
