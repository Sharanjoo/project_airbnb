# Labeller agreement, run eval_det_1

Labellers: Sharan (a) and Timothy (b). 150 rows over 50 requests, labelled independently.

| Field | Agreement | Cohen's kappa | Weighted kappa | Reading |
|---|---|---|---|---|
| relevance | 89% | 0.725 | 0.825 | substantial |
| suitability | 71% | 0.486 | 0.709 | moderate |
| filters_correct | 94% | 0.845 | – | almost perfect |
| fairness_concern | 88% | -0.043 | – | poor |

Top pick accepted by both labellers (suitability 1 or 2): 0.84. This is a labelling result, not the 7.3.2 approval study (bench.approvals: approved as-is / edited / rejected in the app).
Rows both rated relevant (1 or 2): 0.707

| Labeller | Mean relevance | Mean suitability | Filters correct | Fairness concerns |
|---|---|---|---|---|
| Sharan | 1.507 | 1.3 | 73% | 14 |
| Timothy | 1.48 | 1.42 | 74% | 4 |

57 rows differ in at least one field: see disagreements.csv.
Adjudication: all 57 disagreeing rows settled (adjudicated.csv). After adjudication: top pick accepted 0.88, rows relevant 0.747. The agreement above is the human agreement ceiling (measured before discussion).
