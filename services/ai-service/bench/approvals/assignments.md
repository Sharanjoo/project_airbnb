# Approval study (spec 7.3.2): who enters what

Log in as a guest, open AI match, enter the request exactly as below (copy the text; set the fields listed), wait for the verdict, then decide as a real guest would:

- **Approve** if you would book the recommended stay as it is.
- **Edit** if another stay from the debate is better: pick it, and say why in the reason box.
- **Reject** if none of it is acceptable: say why.

Always write a short reason for an edit or a rejection; for an approval it is optional. Judge the recommendation, not the speed. Then run `python -m bench.approvals export --name <you>` and commit the file.

## Farzaan: R01–R25 (25 requests)

| Id | Enter |
|---|---|
| R01 | text: "A place in San Jose for two people under $250 a night with parking and a kitchen, rated at least 4.5" |
| R02 | text: "Looking for somewhere in San Francisco for 4 guests, max $400 per night, needs wifi" |
| R03 | text: "Oakland, 2 guests, under 200, washer please" |
| R04 | text: "Cabin-style stay in South Lake Tahoe for 6 people with heating, budget $350 a night" |
| R05 | text: "Palo Alto for one person, a desk to work at, below $180" |
| R06 | text: "Santa Cruz for a family of four with a kitchen, no more than $300 a night" |
| R07 | text: "Monterey for 2 adults, at least 4.7 stars, under $320" |
| R08 | text: "Napa wine trip for 2 with a pool, under $400" |
| R09 | text: "Sacramento for 3 people under $150 with parking" |
| R10 | text: "Fresno, 2 guests, wifi and AC, under $100" |
| R11 | text: "San Jose for 5 people with a washer and parking, under $300 per night" |
| R12 | text: "San Francisco for 2 with self check-in, under $250" |
| R13 | text: "Pet friendly place in Santa Cruz for 2, up to $220 a night" |
| R14 | text: "South Lake Tahoe for 8 people, kitchen and parking, under $500" |
| R15 | text: "Palo Alto for 2, rating 4.5 or higher, max $300" |
| R16 | text: "Oakland for 4 guests with AC and wifi, below $250 per night" |
| R17 | text: "Monterey for 3 with a kitchen and heating, under $280" |
| R18 | text: "Sacramento for 2 with a workspace and wifi, under $120 a night" |
| R19 | text: "San Jose for 2 people from March 5 to March 8, 2027, under $200 with parking" |
| R20 | text: "Santa Cruz for 4 with a kitchen, under $300"; check in 2027-02-12, check out 2027-02-15 |
| R21 | text: "Napa for 2, 2027-04-02 to 2027-04-05, rating at least 4.5, under $350" |
| R22 | text: "South Lake Tahoe Jan 15-18 2027 for 6 guests with heating under $400" |
| R23 | text: "San Francisco for one person, May 10 to May 12 2027, wifi, under $200" |
| R24 | text: "Monterey for 2 from 2027-06-18 to 2027-06-21 under $300 with parking" |
| R25 | text: "Oakland for 3 guests, Feb 20 to Feb 22 2027, washer, budget $220" |

## Prajeet: R26–R50 (25 requests)

| Id | Enter |
|---|---|
| R26 | text: "Fresno, 2 guests, wifi, under $120"; check in 2027-03-01, check out 2027-03-04 |
| R27 | city: San Jose; guests: 2; price max: 200; amenities: wifi |
| R28 | city: Palo Alto; guests: 4; min rating: 4.5 |
| R29 | city: South Lake Tahoe; guests: 6; price max: 450; amenities: kitchen, parking, heating |
| R30 | text: "somewhere quiet with good reviews"; city: Santa Cruz; guests: 2; price max: 250 |
| R31 | text: "two of us, we need parking"; city: Sacramento; price max: 150 |
| R32 | city: Napa; guests: 2; amenities: pool; check in 2027-05-14, check out 2027-05-16 |
| R33 | text: "SF for 2 people, nothing above $300, wifi" |
| R34 | text: "lake tahoe trip for a group of five, need a kitchen, at most 400 dollars a night" |
| R35 | text: "Just me in Palo Alto, $150 per night or less, with a desk" |
| R36 | text: "Me and my dog in Santa Cruz, under $200" |
| R37 | text: "two adults and two kids in Monterey, kitchen, under $350" |
| R38 | text: "$600 total for 3 nights in Oakland for 2, wifi" |
| R39 | text: "San Jose, a couple, rated 4.8+, under 250" |
| R40 | text: "Sacramento for 2, washing machine and air conditioning, under $140" |
| R41 | text: "Oakland for 10 people with a pool under $100" |
| R42 | text: "San Francisco for 2 under $30 a night" |
| R43 | text: "Fresno for 9 guests with a pool, pet friendly, rating at least 4.9" |
| R44 | text: "Palo Alto for 8 under $60 with parking" |
| R45 | text: "Monterey for 2 with a pool, pet friendly, self check-in and a workspace, under $80" |
| R46 | text: "Something nice in Napa for a couple" |
| R47 | text: "cheap place near the beach in Santa Cruz" |
| R48 | text: "A big house for a family reunion in South Lake Tahoe, 8 people" |
| R49 | text: "Quiet spot to work remotely for a week in Palo Alto, needs fast wifi and a desk" |
| R50 | text: "Anywhere in the Bay Area for 2 under $150 with parking" |
