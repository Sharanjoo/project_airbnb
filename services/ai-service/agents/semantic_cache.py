"""Semantic cache for the LLM step of the request parser (SEMANTIC_CACHE=on).

An LLM parse costs seconds on the local model and money on the frontier one, and many
requests say the same thing in different words. The cache stores what the LLM added
to a request (after grounding) and reuses it for a new request whose meaning is close
enough (cosine similarity of the two embeddings >= SEMANTIC_CACHE_THRESHOLD).

Similar sentences can still differ in the one detail that matters: "for 2 under $200"
and "for 4 under $200" embed almost the same. So a hit needs two things:

1. the same signature: the numbers in the text, the city, amenities wanted and refused
   (as the rules read them) and whether there is a negation must be identical; only
   entries with the same signature are compared at all;
2. every cached value must still be supported by the new text (numbers present, the
   city named, each amenity mentioned). Otherwise it is a miss and the LLM runs.

Embeddings: an Ollama embedding model when SEMANTIC_CACHE_EMBED_MODEL is set, else a
hashed bag of words and word pairs, which needs no model (lexical, so it catches
rewordings that share words, not true synonyms; the report says which one ran)."""
import hashlib
import json
import math
import re
import uuid
from difflib import SequenceMatcher

import httpx

from app import config
from app.envelope import utc_now_iso

from .parsing import AMENITY_WORDS, CITY_ALIASES, LLM_AMENITY_HINTS, WORDS, _money

DIM = 512
NEGATION = r"\b(no|not|without|don'?t|never|except|avoid)\b"


def normalize(text: str) -> str:
    return " ".join(text.lower().replace("’", "'").split())


def numbers(t: str) -> list[float]:
    found = [_money(n) for n in re.findall(r"\d+(?:,\d{3})*(?:\.\d+)?", t)]
    found += [float(n) for w, n in WORDS.items() if re.search(rf"\b{w}\b", t)]
    return sorted(set(found))


def signature(text: str, found: dict, refused=frozenset()) -> str:
    """What must match exactly before two requests are compared."""
    t = normalize(text)
    sig = {"numbers": numbers(t), "city": found.get("city"), "amenities": sorted(found.get("amenities") or []),
           "refused": sorted(refused), "negation": bool(re.search(NEGATION, t))}
    return hashlib.sha256(json.dumps(sig, sort_keys=True).encode()).hexdigest()[:32]


def _tokens(t: str) -> list[str]:
    words = re.findall(r"[a-z']+|#", re.sub(r"\d+(?:[.,]\d+)*", "#", t))
    return words + [f"{a} {b}" for a, b in zip(words, words[1:])]


class HashEmbedder:
    name = "hashed-bow"

    async def embed(self, text: str) -> list[float]:
        v = [0.0] * DIM
        for tok in _tokens(normalize(text)):
            h = int(hashlib.md5(tok.encode()).hexdigest(), 16)
            v[h % DIM] += 1.0 if (h >> 9) & 1 else -1.0
        return v


class OllamaEmbedder:
    def __init__(self, model: str):
        self.model, self.name = model, f"ollama:{model}"
        self.fallback = HashEmbedder()

    async def embed(self, text: str) -> list[float]:
        try:
            async with httpx.AsyncClient(timeout=config.LLM_TIMEOUT_S) as client:
                r = await client.post(f"{config.LLM_BASE_URL.rstrip('/')}/api/embed", json={"model": self.model, "input": normalize(text)})
                r.raise_for_status()
                return r.json()["embeddings"][0]
        except (httpx.HTTPError, ValueError, KeyError, IndexError, TypeError):
            raise EmbedError(f"embedding model {self.model} unavailable") from None


class EmbedError(Exception):
    pass


def cosine(a: list[float], b: list[float]) -> float:
    if len(a) != len(b):
        return 0.0
    na, nb = math.sqrt(sum(x * x for x in a)), math.sqrt(sum(y * y for y in b))
    return sum(x * y for x, y in zip(a, b)) / (na * nb) if na and nb else 0.0


def _names_city(city: str, t: str) -> bool:
    names = [city.lower(), *CITY_ALIASES.get(city, [])]
    if any(re.search(rf"\b{re.escape(n)}\b", t) for n in names):
        return True
    words, n = t.split(), len(city.split())
    return any(SequenceMatcher(None, city.lower(), " ".join(words[i:i + n])).ratio() >= 0.8 for i in range(len(words)))


def supported(fields: dict, text: str) -> bool:
    """Is every cached value still backed by the new text?"""
    t = normalize(text)
    have = set(numbers(t))
    for k in ("guests", "price_max", "min_rating"):
        if fields.get(k) is not None and float(fields[k]) not in have:
            return False
    if fields.get("city") and not _names_city(fields["city"], t):
        return False
    return all(re.search(rf"\b(?:{AMENITY_WORDS[a]}|{LLM_AMENITY_HINTS[a]})\b", t) for a in fields.get("amenities") or [])


class MemoryCacheStore:
    def __init__(self):
        self.docs: list[dict] = []

    async def candidates(self, sig: str, embedder: str, limit: int) -> list[dict]:
        return [d for d in reversed(self.docs) if d["signature"] == sig and d["embedder"] == embedder][:limit]

    async def insert(self, doc: dict):
        self.docs.append(dict(doc))

    async def hit(self, cache_id: str):
        for d in self.docs:
            if d["cache_id"] == cache_id:
                d["hits"] += 1


class MongoCacheStore:
    """Collection ai_semantic_cache, indexed on (signature, embedder)."""

    def __init__(self, db):
        self.col = db.ai_semantic_cache
        self.ready = False

    async def _index(self):
        if not self.ready:
            await self.col.create_index([("signature", 1), ("embedder", 1), ("created_at", -1)])
            self.ready = True

    async def candidates(self, sig: str, embedder: str, limit: int) -> list[dict]:
        await self._index()
        return await self.col.find({"signature": sig, "embedder": embedder}, {"_id": 0}).sort("created_at", -1).to_list(limit)

    async def insert(self, doc: dict):
        await self._index()
        await self.col.insert_one(dict(doc))

    async def hit(self, cache_id: str):
        await self.col.update_one({"cache_id": cache_id}, {"$inc": {"hits": 1}, "$set": {"last_hit_at": utc_now_iso()}})


class SemanticCache:
    def __init__(self, store, embedder=None, threshold: float | None = None, max_candidates: int = 200):
        self.store = store
        self.embedder = embedder or HashEmbedder()
        self.threshold = config.SEMANTIC_CACHE_THRESHOLD if threshold is None else threshold
        self.max_candidates = max_candidates

    async def _vector(self, text: str) -> tuple[list[float], str]:
        try:
            return await self.embedder.embed(text), self.embedder.name
        except EmbedError:
            fallback = HashEmbedder()
            return await fallback.embed(text), fallback.name

    async def lookup(self, text: str, sig: str) -> tuple[dict | None, dict]:
        """(cached LLM fields or None, details for the parse record)."""
        vector, embedder = await self._vector(text)
        best, best_sim = None, 0.0
        for doc in await self.store.candidates(sig, embedder, self.max_candidates):
            sim = cosine(vector, doc["vector"])
            if sim > best_sim:
                best, best_sim = doc, sim
        info = {"embedder": embedder, "similarity": round(best_sim, 4), "threshold": self.threshold}
        if best and best_sim >= self.threshold and supported(best["fields"], text):
            await self.store.hit(best["cache_id"])
            return best["fields"], {**info, "status": "hit", "cache_id": best["cache_id"], "source_tier": best.get("tier")}
        return None, {**info, "status": "miss", "vector": vector}

    async def put(self, text: str, sig: str, fields: dict, *, tier: str, model: str | None, miss: dict | None = None):
        """Store an LLM answer. miss is lookup()'s details, to reuse its embedding."""
        if miss and miss.get("vector") is not None:
            vector, embedder = miss["vector"], miss["embedder"]
        else:
            vector, embedder = await self._vector(text)
        await self.store.insert({"cache_id": f"sc_{uuid.uuid4().hex}", "signature": sig, "embedder": embedder,
                                 "vector": vector, "text": normalize(text), "fields": fields, "tier": tier,
                                 "model": model, "hits": 0, "created_at": utc_now_iso()})


def make_cache(db=None) -> SemanticCache | None:
    """The configured cache, or None when SEMANTIC_CACHE is off."""
    if not config.SEMANTIC_CACHE:
        return None
    store = MongoCacheStore(db) if db is not None else MemoryCacheStore()
    embedder = OllamaEmbedder(config.SEMANTIC_CACHE_EMBED_MODEL) if config.SEMANTIC_CACHE_EMBED_MODEL else HashEmbedder()
    return SemanticCache(store, embedder)
