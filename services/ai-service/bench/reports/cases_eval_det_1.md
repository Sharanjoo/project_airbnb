# Qualitative cases, run eval_det_1

Found by rule by `python -m bench.cases` (see the docstring for the rules), up to 3 per kind, strongest first. How many requests matched each rule:

- Wrong or weak results: 3
- Cases the Fairness and Bias Auditor changed: 10
- Deadlock: no majority, decided by the rule: 5

The Auditor cases come from replaying each debate with and without the Auditor (agents/debate.py, same parsed request and weights). 50 of 50 live results were reproduced exactly by the replay and could be compared.

## Wrong or weak results

### 1. R36 (paraphrase)

**Request:** Me and my dog in Santa Cruz, under $200

**Why it is here:** the parser read the request wrongly: guests: expected 1, got None.

**Read as:** city=Santa Cruz, price_max=200.0, amenities=['pet_friendly']

**Answer key:** 2 stays meet every hard constraint; precision@10 0.2, first relevant rank 1.

| Agent | First choice (round 0) | Vote |
|---|---|---|
| matching | prp_gen_00173 | keep prp_gen_00173 |
| risk | prp_gen_00173 | keep prp_gen_00173 |
| fairness | prp_gen_00173 | keep prp_gen_00173 |

**Decision:** consensus, disagreement 0.0. Recommended prp_gen_00173 Cozy apartment with patio: Santa Cruz, sleeps 4, $119/night, 4.64 (105 reviews).

- challenge to matching: Fairness concern (price_weight): No specific bias found in this pool slice; the top pick should still hold without the price or popularity signals. How does your ranking account for it?
- challenge to fairness: All agents lean towards prp_gen_00173. Does it depend on an inappropriate signal such as popularity or price alone?

### 2. R38 (paraphrase)

**Request:** $600 total for 3 nights in Oakland for 2, wifi

**Why it is here:** the parser read the request wrongly: price_max: expected 200, got None; precision@3 is 0.67 where 1.00 was possible.

**Read as:** city=Oakland, guests=2, amenities=['wifi'], nights=3

**Answer key:** 8 stays meet every hard constraint; precision@10 0.7, first relevant rank 1.

| Agent | First choice (round 0) | Vote |
|---|---|---|
| matching | prp_gen_00015 | keep prp_gen_00015 |
| risk | prp_gen_00030 | switch prp_gen_00015 |
| fairness | prp_gen_00083 | keep prp_gen_00083 |

**Decision:** majority, disagreement 0.5. Recommended prp_gen_00015 Modern apartment with a view: Oakland, sleeps 2, $95/night, 5 (87 reviews).

- dissent, fairness: prp_gen_00083 still holds at 0.92 after weighing the other opinions
- challenge to matching: The fairness agent puts prp_gen_00083 first (Meets every stated requirement; Price is 68% of similar listings). Why should prp_gen_00015 rank higher?
- challenge to risk: The matching agent puts prp_gen_00015 first (Meets every stated requirement; $95/night). Why should prp_gen_00030 rank higher?
- challenge to fairness: The matching agent puts prp_gen_00015 first (Meets every stated requirement; $95/night). Why should prp_gen_00083 rank higher?
- challenge to matching: Fairness concern (price_only): The cheapest match is well below similar listings but not the best rated; price alone should not put it first. How does your ranking account for it?

### 3. R50 (vague)

**Request:** Anywhere in the Bay Area for 2 under $150 with parking

**Why it is here:** precision@3 is 0.67 where 1.00 was possible.

**Read as:** guests=2, price_max=150.0, amenities=['parking']

**Answer key:** 7 stays meet every hard constraint; precision@10 0.4, first relevant rank 1.

| Agent | First choice (round 0) | Vote |
|---|---|---|
| matching | prp_gen_00060 | keep prp_gen_00060 |
| risk | prp_gen_00156 | keep prp_gen_00156 |
| fairness | prp_gen_00156 | keep prp_gen_00156 |

**Decision:** majority, disagreement 1.0. Recommended prp_gen_00156 Quiet condo near downtown: San Jose, sleeps 5, $110/night, 5 (223 reviews).

- dissent, matching: prp_gen_00060 still holds at 0.78 after weighing the other opinions
- challenge to matching: The risk agent puts prp_gen_00156 first (Meets every stated requirement; No risk signals; 5 over 223 reviews). Why should prp_gen_00060 rank higher?
- challenge to risk: The matching agent puts prp_gen_00060 first (Meets every stated requirement; $81/night, $69 under budget). Why should prp_gen_00156 rank higher?
- challenge to fairness: The matching agent puts prp_gen_00060 first (Meets every stated requirement; $81/night, $69 under budget). Why should prp_gen_00156 rank higher?
- challenge to matching: Fairness concern (new_listing): These meet every requirement but have no reviews, so a rating or popularity signal would bury them. How does your ranking account for it?

## Cases the Fairness and Bias Auditor changed

### 1. R08 (text)

**Request:** Napa wine trip for 2 with a pool, under $400

**Why it is here:** without the Auditor the debate recommends prp_gen_00068 (consensus); with it, prp_gen_00013 (majority).

**Read as:** city=Napa, guests=2, price_max=400.0, amenities=['pool']

**Answer key:** 3 stays meet every hard constraint; precision@10 0.3, first relevant rank 1.

| Agent | First choice (round 0) | Vote |
|---|---|---|
| matching | prp_gen_00068 | keep prp_gen_00068 |
| risk | prp_gen_00013 | keep prp_gen_00013 |
| fairness | prp_gen_00013 | keep prp_gen_00013 |

**Decision:** majority, disagreement 0.0. Recommended prp_gen_00013 Minimal entire home by the park: Napa, sleeps 6, $340/night, 4.42 (127 reviews).

- dissent, matching: prp_gen_00068 still holds at 0.83 after weighing the other opinions
- challenge to matching: The risk agent puts prp_gen_00013 first (Meets every stated requirement; No risk signals; 4.42 over 127 reviews). Why should prp_gen_00068 rank higher?
- challenge to risk: The matching agent puts prp_gen_00068 first (Meets every stated requirement; $129/night, $271 under budget). Why should prp_gen_00013 rank higher?
- challenge to fairness: The matching agent puts prp_gen_00068 first (Meets every stated requirement; $129/night, $271 under budget). Why should prp_gen_00013 rank higher?
- challenge to matching: Fairness concern (price_weight): No specific bias found in this pool slice; the top pick should still hold without the price or popularity signals. How does your ranking account for it?

### 2. R09 (text)

**Request:** Sacramento for 3 people under $150 with parking

**Why it is here:** without the Auditor the debate recommends prp_gen_00144 (forced); with it, prp_gen_00172 (majority).

**Read as:** city=Sacramento, guests=3, price_max=150.0, amenities=['parking']

**Answer key:** 2 stays meet every hard constraint; precision@10 0.2, first relevant rank 1.

| Agent | First choice (round 0) | Vote |
|---|---|---|
| matching | prp_gen_00144 | keep prp_gen_00144 |
| risk | prp_gen_00172 | keep prp_gen_00172 |
| fairness | prp_gen_00172 | keep prp_gen_00172 |

**Decision:** majority, disagreement 0.5. Recommended prp_gen_00172 Spacious entire home by the water: Sacramento, sleeps 6, $136/night, 4.81 (7 reviews).

- dissent, matching: prp_gen_00144 still holds at 0.79 after weighing the other opinions
- challenge to matching: The risk agent puts prp_gen_00172 first (Meets every stated requirement; Only 7 reviews). Why should prp_gen_00144 rank higher?
- challenge to risk: The matching agent puts prp_gen_00144 first (Meets every stated requirement; $133/night, $17 under budget). Why should prp_gen_00172 rank higher?
- challenge to fairness: The matching agent puts prp_gen_00144 first (Meets every stated requirement; $133/night, $17 under budget). Why should prp_gen_00172 rank higher?
- challenge to matching: Fairness concern (new_listing): These meet every requirement but have no reviews, so a rating or popularity signal would bury them. How does your ranking account for it?

### 3. R23 (dates)

**Request:** San Francisco for one person, May 10 to May 12 2027, wifi, under $200

**Why it is here:** without the Auditor the debate recommends prp_gen_00078 (consensus); with it, prp_gen_00131 (majority).

**Read as:** city=San Francisco, check_in=2027-05-10, check_out=2027-05-12, guests=1, price_max=200.0, amenities=['wifi'], nights=2

**Answer key:** 6 stays meet every hard constraint; precision@10 0.6, first relevant rank 1.

| Agent | First choice (round 0) | Vote |
|---|---|---|
| matching | prp_gen_00078 | keep prp_gen_00078 |
| risk | prp_gen_00131 | keep prp_gen_00131 |
| fairness | prp_gen_00131 | keep prp_gen_00131 |

**Decision:** majority, disagreement 0.8. Recommended prp_gen_00131 Quiet apartment by the park: San Francisco, sleeps 2, $191/night, 5 (235 reviews).

- dissent, matching: prp_gen_00078 still holds at 0.87 after weighing the other opinions
- challenge to matching: The fairness agent puts prp_gen_00131 first (Meets every stated requirement; Price is 69% of similar listings). Why should prp_gen_00078 rank higher?
- challenge to risk: The matching agent puts prp_gen_00078 first (Meets every stated requirement; $73/night, $127 under budget). Why should prp_gen_00131 rank higher?
- challenge to fairness: The matching agent puts prp_gen_00078 first (Meets every stated requirement; $73/night, $127 under budget). Why should prp_gen_00131 rank higher?
- challenge to matching: Fairness concern (new_listing): These meet every requirement but have no reviews, so a rating or popularity signal would bury them. How does your ranking account for it?

## Deadlock: no majority, decided by the rule

### 1. R06 (text)

**Request:** Santa Cruz for a family of four with a kitchen, no more than $300 a night

**Why it is here:** No strict majority, so the decision rule was applied. Rule 4: the highest matching score won.

**Read as:** city=Santa Cruz, guests=4, price_max=300.0, amenities=['kitchen']

**Answer key:** 5 stays meet every hard constraint; precision@10 0.5, first relevant rank 1.

| Agent | First choice (round 0) | Vote |
|---|---|---|
| matching | prp_gen_00173 | keep prp_gen_00173 |
| risk | prp_gen_00046 | keep prp_gen_00046 |
| fairness | prp_gen_00064 | keep prp_gen_00064 |

**Decision:** forced, disagreement 0.0. Recommended prp_gen_00173 Cozy apartment with patio: Santa Cruz, sleeps 4, $119/night, 4.64 (105 reviews).

- dissent, risk: prp_gen_00046 still holds at 0.93 after weighing the other opinions
- dissent, fairness: prp_gen_00064 still holds at 0.91 after weighing the other opinions
- dissent, chair: No strict majority, so the decision rule was applied. Rule 4: the highest matching score won.
- challenge to matching: The fairness agent puts prp_gen_00064 first (Meets every stated requirement; Price is 93% of similar listings). Why should prp_gen_00173 rank higher?
- challenge to risk: The fairness agent puts prp_gen_00064 first (Meets every stated requirement; Price is 93% of similar listings). Why should prp_gen_00046 rank higher?
- challenge to fairness: The matching agent puts prp_gen_00173 first (Meets every stated requirement; $119/night, $181 under budget). Why should prp_gen_00064 rank higher?
- challenge to matching: Fairness concern (price_weight): No specific bias found in this pool slice; the top pick should still hold without the price or popularity signals. How does your ranking account for it?

### 2. R15 (text)

**Request:** Palo Alto for 2, rating 4.5 or higher, max $300

**Why it is here:** No strict majority, so the decision rule was applied. Rule 4: the highest matching score won.

**Read as:** city=Palo Alto, guests=2, price_max=300.0, min_rating=4.5

**Answer key:** 7 stays meet every hard constraint; precision@10 0.7, first relevant rank 1.

| Agent | First choice (round 0) | Vote |
|---|---|---|
| matching | prp_gen_00093 | keep prp_gen_00093 |
| risk | prp_gen_00019 | keep prp_gen_00019 |
| fairness | prp_gen_00005 | keep prp_gen_00005 |

**Decision:** forced, disagreement 0.8. Recommended prp_gen_00093 Spacious apartment near downtown: Palo Alto, sleeps 3, $165/night, 4.71 (219 reviews).

- dissent, risk: prp_gen_00019 still holds at 0.92 after weighing the other opinions
- dissent, fairness: prp_gen_00005 still holds at 0.91 after weighing the other opinions
- dissent, chair: No strict majority, so the decision rule was applied. Rule 4: the highest matching score won.
- challenge to matching: The fairness agent puts prp_gen_00005 first (Meets every stated requirement; Price is 97% of similar listings). Why should prp_gen_00093 rank higher?
- challenge to risk: The matching agent puts prp_gen_00093 first (Meets every stated requirement; $165/night, $135 under budget). Why should prp_gen_00019 rank higher?
- challenge to fairness: The matching agent puts prp_gen_00093 first (Meets every stated requirement; $165/night, $135 under budget). Why should prp_gen_00005 rank higher?
- challenge to matching: Fairness concern (price_weight): No specific bias found in this pool slice; the top pick should still hold without the price or popularity signals. How does your ranking account for it?

### 3. R20 (dates)

**Request:** Santa Cruz for 4 with a kitchen, under $300 [form: check_in=2027-02-12; check_out=2027-02-15]

**Why it is here:** No strict majority, so the decision rule was applied. Rule 4: the highest matching score won.

**Read as:** city=Santa Cruz, check_in=2027-02-12, check_out=2027-02-15, guests=4, price_max=300.0, amenities=['kitchen'], nights=3

**Answer key:** 5 stays meet every hard constraint; precision@10 0.5, first relevant rank 1.

| Agent | First choice (round 0) | Vote |
|---|---|---|
| matching | prp_gen_00173 | keep prp_gen_00173 |
| risk | prp_gen_00046 | keep prp_gen_00046 |
| fairness | prp_gen_00064 | keep prp_gen_00064 |

**Decision:** forced, disagreement 0.0. Recommended prp_gen_00173 Cozy apartment with patio: Santa Cruz, sleeps 4, $119/night, 4.64 (105 reviews).

- dissent, risk: prp_gen_00046 still holds at 0.93 after weighing the other opinions
- dissent, fairness: prp_gen_00064 still holds at 0.91 after weighing the other opinions
- dissent, chair: No strict majority, so the decision rule was applied. Rule 4: the highest matching score won.
- challenge to matching: The fairness agent puts prp_gen_00064 first (Meets every stated requirement; Price is 93% of similar listings). Why should prp_gen_00173 rank higher?
- challenge to risk: The fairness agent puts prp_gen_00064 first (Meets every stated requirement; Price is 93% of similar listings). Why should prp_gen_00046 rank higher?
- challenge to fairness: The matching agent puts prp_gen_00173 first (Meets every stated requirement; $119/night, $181 under budget). Why should prp_gen_00064 rank higher?
- challenge to matching: Fairness concern (price_weight): No specific bias found in this pool slice; the top pick should still hold without the price or popularity signals. How does your ranking account for it?
