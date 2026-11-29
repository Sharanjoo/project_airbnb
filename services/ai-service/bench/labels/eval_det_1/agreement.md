# Labeller agreement, run eval_det_1

Labellers: Sharan (a) and Timothy (b). 150 rows over 50 requests, labelled independently.

| Field | Agreement | Cohen's kappa | Weighted kappa | Reading |
|---|---|---|---|---|
| relevance | 89% | 0.725 | 0.825 | substantial |
| suitability | 71% | 0.486 | 0.709 | moderate |
| filters_correct | 94% | 0.845 | – | almost perfect |
| fairness_concern | 88% | -0.043 | – | poor |

Approval rate (both would accept the top pick): 0.84
Rows both rated relevant (1 or 2): 0.707

| Labeller | Mean relevance | Mean suitability | Filters correct | Fairness concerns |
|---|---|---|---|---|
| Sharan | 1.507 | 1.3 | 73% | 14 |
| Timothy | 1.48 | 1.42 | 74% | 4 |

57 rows differ in at least one field: see disagreements.csv.
