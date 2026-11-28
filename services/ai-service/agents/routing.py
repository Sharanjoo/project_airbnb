"""Model routing for the request parser (LLM_ROUTING=on). Pure: same text, same tier.

The rules parser always runs first and is free. The router then looks at what the
text seems to ask for that the rules could not read (the gaps), and how hard the
text is, and picks the cheapest tier that should manage it:

  rules     no gaps: every requirement the text states was already read; no LLM call
  small     one or two gaps in a short, plain request: the local model (LLM_MODEL)
  frontier  three or more gaps, or a long or twisted request (negations, "but",
            "unless", several sentences): the frontier model (LLM_FRONTIER_MODEL)

Whatever tier answers, its values still pass the grounding check in parsing.py, so a
bigger model cannot add a requirement the guest did not write."""
import re

from .parsing import AMENITY_WORDS, LLM_AMENITY_HINTS

TIERS = ("rules", "small", "frontier")
# Words that show the text talks about a field. If the rules left that field empty,
# it is a gap the LLM may be able to fill.
CUES = {
    "guests": r"\b(people|persons?|guests?|adults?|kids?|children|family|friends|group|couple|us|myself|solo|"
              r"travell?ers?|sleeps?|party)\b",
    "price_max": r"\$|\b(dollars?|usd|budget|cheap\w*|afford\w*|price\w*|cost\w*|spend|bucks|expensive|pricey|grand)\b",
    "min_rating": r"\b(rated|ratings?|stars?|reviews?|reviewed)\b",
}
TWISTS = r"\b(not|no|never|except|unless|but|rather|instead|without|either|neither|otherwise|if)\b"
LONG_WORDS = 30
SMALL_MAX_GAPS = 2


def gaps(text: str, found: dict, refused: set[str] | frozenset = frozenset()) -> list[str]:
    """Fields the text seems to state but the rules did not read."""
    t = " ".join(text.lower().split())
    out = [] if found.get("city") else ["city"]
    out += [f for f, cue in CUES.items() if found.get(f) is None and re.search(cue, t)]
    have = set(found.get("amenities") or []) | set(refused)
    out += [f"amenity:{a}" for a in AMENITY_WORDS if a not in have
            and re.search(rf"\b(?:{AMENITY_WORDS[a]}|{LLM_AMENITY_HINTS[a]})\b", t)]
    return out


def route(text: str, found: dict, refused: set[str] | frozenset = frozenset(), *, frontier_available: bool = True) -> dict:
    """{tier, reason, gaps}. Without a frontier model, frontier requests go to the small one."""
    missing = gaps(text, found, refused)
    t = " ".join(text.lower().split())
    words = len(t.split())
    sentences = len([s for s in re.split(r"[.!?;]+", t) if s.strip()])
    twists = len(re.findall(TWISTS, t))
    if not missing:
        return {"tier": "rules", "reason": "the rules read everything the text asks for", "gaps": []}
    hard = []
    if len(missing) > SMALL_MAX_GAPS:
        hard.append(f"{len(missing)} fields the rules could not read")
    if words > LONG_WORDS:
        hard.append(f"{words} words")
    if sentences >= 3:
        hard.append(f"{sentences} sentences")
    if twists >= 2:
        hard.append("negations or conditions")
    if not hard:
        return {"tier": "small", "reason": f"short request, {len(missing)} gap(s): {', '.join(missing)}", "gaps": missing}
    reason = "hard request: " + ", ".join(hard)
    if not frontier_available:
        return {"tier": "small", "reason": reason + " (frontier tier off, small model used)", "gaps": missing}
    return {"tier": "frontier", "reason": reason, "gaps": missing}
