# Veritas — an LLM gateway whose cache is proven correct

A provider-agnostic LLM gateway with a **two-tier semantic cache whose
false-positive rate is measured, not assumed.** The whole industry reports a
cache *hit rate*; almost nobody reports cache-hit *precision* — so a "90% hit
rate" can quietly include answers that are wrong. (GPTCache, for instance,
publishes hit-ratio and recall but no precision; it's structurally blind to the
worst failure.) Veritas scores the metric they omit and **gates CI on it**.

> **Status: P1–P6 — cache, guard, observability, failover, a deepened eval, and a live playground, all measured.** The repo runs green keyless (the
> eval prints the precision/false-positive table + threshold sweep + learned-threshold experiment and gates CI).
> The live pipeline is verified end-to-end: a paraphrase is served from cache, a
> near-identical *negation* is correctly blocked, and a forced outage fails over
> before the first token. Every number is real and reproducible via `npm run
> eval`, never a placeholder.

### Headline result (75 adversarial pairs, real `text-embedding-3-small`)

A fixed cosine threshold **cannot** separate correct paraphrase-hits from wrong
negation-hits — on real embeddings the negations score *higher* than the
legitimate paraphrases ("is coffee **bad**…" 0.93 / "is medication **unsafe**…"
0.95 vs paraphrases 0.81–0.90). So the naive semantic cache at τ=0.92 has a **~30%
false-positive rate** — it serves the wrong answer nearly a third of the times it fires.

The two-tier guard fixes it, and the lift is measured:

| pipeline (τ=0.92) | precision | recall | FP rate |
| --- | --- | --- | --- |
| +semantic (naive) | 0.48 | 0.39 | **30%** |
| + deterministic guard (keyless) | 0.80 | 0.39 | 6.8% |
| **+ Haiku intent judge (shipped)** | **1.00** | 0.39 | **0%** |

And the guard **dominates the whole curve** — precision 1.00 / FP 0% at *every*
threshold — so with the judge you can lower τ to **0.72 for recall 0.97 at FP 0%**, where the raw
cache's FP rate is ~75%. (The raw cache only reaches FP 0% at τ=0.96, where recall
collapses to 0.32.) The deterministic tier catches lexical flips for free
(good/bad, legal/illegal, today/tomorrow, 2023/2024); the answer-grounded Haiku
judge catches the semantic ones it can't ("avoid learning X", "is it vegan?" vs
"does it contain animal products?", swapped unit conversions). This is the vCache /
MeanCache finding reproduced on our own data — and the guard that answers it. (The
lone remaining miss is a fundamental embedding limit: "GIL" and "global interpreter
lock" embed at cosine 0.56, too far apart to ever be a candidate.)

**Is the judge necessary, or can a learned threshold replace it?** A leave-one-out
logistic regression on cheap features (cosine, deterministic-flip) answers it: no
judge-free rule beats recall **0.32 at FP 0%** — the decision is monotonic in
cosine, and there's nothing to learn when negations outscore paraphrases — while
the judge reaches **0.97** at the same safety, a **3.0× recall gap** that is the
judge's measured, irreplaceable value. (`npm run eval` prints this experiment.)

## Why this matters

A semantic cache turns a paraphrase ("what's the capital of France?" →
"which city is France's capital?") into a free, instant answer. But two questions
can embed *close* yet need *opposite* answers — the classic being negation
("is X safe?" vs "is X **not** safe?"). A cache that fires on that serves a
confident, wrong, cached answer. The only honest way to ship one is to **measure
how often it does that** and refuse to ship if it's too often.

- **Two-tier cache.** Tier-1 exact match on a *scoped* hash (system + conversation
  history + query + model + sampling params) — 100% precise, free. Tier-2 embedding cosine for
  paraphrases — where false positives live.
- **An adversarial eval.** A labeled golden set of pairs: paraphrases that
  *should* hit, and negation / different-answer / scope-flip pairs that *must
  not*. The harness reports precision, recall, and **false-positive rate** of
  cache hits, sweeps a precision-recall curve across thresholds, and gates CI.
- **Measured guards (P2+).** A rerank guard confirms intent on the top semantic
  candidate; scope isolation refuses cross-scope hits. Each guard's precision
  lift is measured, not asserted.
- **Provider-agnostic.** One normalized stream over Anthropic + OpenAI (raw
  HTTP, no SDK lock-in), with a deterministic offline mock so it runs — and the
  demo stays nearly free — with no keys.

## Architecture

```
client → /api/chat (NDJSON stream)
  scopeKey  → cache.lookup:  Tier-1 EXACT ─hit─┐ (free)
                             Tier-2 SEMANTIC cosine ≥ τ → [P2 guard] ─hit─┤
                                                                          │
              miss → provider (anthropic → openai → mock) → stream ───────┤→ cache.put
                                                                          │
  observe (P3): gen_ai.* — TTFT, p50/p95, cache hit rate, $ saved, FP rate
```

## Eval — the centerpiece

```
npm run eval        # keyless: scores cache-hit precision / recall / FP rate,
                    # sweeps a PR curve, and FAILS the build if the shipped
                    # pipeline's FP rate exceeds FP_BUDGET (the inverse of a
                    # RAG recall gate — don't serve wrong cached answers).
```

| metric | meaning | status |
| --- | --- | --- |
| cache-hit precision | of hits served, how many were correct | +semantic 0.48 → **+guard 1.00** (τ=0.92) |
| **false-positive rate** | how often a wrong cached answer is served | +semantic 30% → **+guard 0%** (τ=0.92) |
| rerank-guard lift | precision before → after the guard | 0.48 → 0.80 (det) → **1.00** (judge) |
| recall at FP 0% (τ=0.72) | evaluated with the judge enabled — precision 1.00 | **0.97** (judge) vs **0.32** (any judge-free cut), 3.0× |
| p50/p95 latency · TTFT | from `npm run bench` (26-req stream) | TTFT p50 ~0.9s / p95 ~1.8s · cache replay ~0 ms |
| cost saved | cache hit = $0; from `npm run bench` | 38% hit-rate → **42% of provider spend avoided** |
| failover rescued rate | outages caught before the first token | live: provider outage → served by fallback |

_Measured on the 75-pair adversarial set (`eval/golden.json`), real OpenAI embeddings; cost/latency from `npm run bench`._

## Build phases

- **Scaffold (done):** repo, types, two-tier cache (exact tier live, semantic
  off behind the guard), mock + live providers, eval harness + seed golden set,
  keyless CI gate.
- **P1 (done):** real OpenAI embeddings (`npm run embed:golden`); exact-only vs
  +semantic precision/recall measured; live pipeline verified end-to-end.
- **P2 (done):** adversarial golden set + two-tier rerank guard (deterministic +
  Haiku judge); measured precision lift 0.48 → 1.00 at FP 0%; CI gate flipped to
  the guarded semantic arm; live guard verified.
- **P3 (done):** observability — OpenTelemetry `gen_ai.*` events in an in-memory
  ring, `GET /api/metrics` with hit-rate by tier, TTFT/total **percentiles**,
  `$ spent` and `$ saved`, and the failover-rescued rate (cost from a dated
  `data/pricing.json` snapshot, so the figures are honest estimates).
- **P4 (done):** resilience — circuit breaker + **pre-first-token failover**
  (`establishStream` commits to a provider only once it yields its first event;
  a failure before that is a rescue, after it is surfaced as partial + error — the
  mid-stream wall, documented not faked). Plus a deliberately minimal, **off-by-
  default** router framed honestly against RouterArena (no unmeasured "beats X"
  claim — a routing-quality eval is the bar).
- **Routing eval (done, negative result):** `npm run judge:routing` records blind
  pass/fail verdicts for a 48-prompt set (24 easy, 24 hard, four adversarial
  buckets); `npm run eval` scores always-cheap, always-strong, routed and an oracle
  from the committed file, keyless. Result: Haiku 4.5 and Opus 4.8 each pass
  47/48 (both miss the same item), so the router gains no quality (0.979 vs 0.979)
  and costs $0.0054 a query vs $0.0010 for always-cheap. The gate reports NOT
  PROVEN and routing stays off; it fails the build once `GATEWAY_ROUTING=on` or
  `ROUTING_GATE=enforce`. Strong answers ran without extended thinking.
- **Harder routing set (v2, negative result):** 32 prompts with computed answers
  (`ROUTING_SET=v2 npm run judge:routing`, $0.88). Haiku 4.5 passes 24/32, Opus 4.8
  30/32, the router 26/32 at 53% of always-strong's cost. It beats always-cheap but
  falls 0.125 short of always-strong: the keyword heuristic sends only 2 of Haiku's
  8 misses to Opus, because hard prompts without hint words (calendar, Josephus,
  letter counting) stay on Haiku. A perfect router would match Opus at 55% of its
  cost, so the gap is in the routing signal, not the model pair.
- **P5 (done):** deepened + **maximized** the eval — grew the adversarial set to
  **75 pairs**, then pushed the pipeline to its ceiling: an answer-grounded judge
  prompt + a lower operating τ lift **recall 0.84 → 0.97 at FP 0%** (precision 1.00);
  a stronger embedder (text-embedding-3-large) was tested and is *worse* (compresses
  paraphrases and negations together); the lone remaining miss is a fundamental
  embedding limit ("GIL" vs "global interpreter lock" at cosine 0.56). Added a
  **learned-threshold experiment** (`boundary.ts`, leave-one-out logistic) — no
  judge-free rule beats recall 0.32 vs the judge's 0.97, a **3.0×** gap — and a
  reproducible **cost/latency benchmark** (`npm run bench`).
- **P6 (done):** the interactive playground (`/playground`) — a guided tour over
  the *real* gateway: a paraphrase reused at $0, a polarity flip blocked by the
  keyless guard, a reframing blocked by the LLM judge (each showing the candidate
  it refused and the cosine it scored), and a forced outage rescued by
  pre-first-token failover — with the live `/api/metrics` strip (hit rate, guard
  blocks, $ saved, TTFT percentiles). A `/api/capabilities` probe shows whether
  semantic + judge are wired, so a misconfigured deploy is obvious, not silent.

## Run

```
npm install
npm run embed:golden     # builds data/golden-embeddings.json (uses OPENAI_API_KEY
                         # if set; otherwise a deterministic local bootstrap)
npm run judge:golden     # builds data/golden-guard.json (Haiku intent verdicts;
                         # ANTHROPIC_API_KEY for the full guard, else Tier-A only)
npm run eval             # precision/FP table + threshold sweep + learned-threshold
                         # experiment, gates CI keyless
npm run bench            # live cost/latency benchmark (needs keys): hit-rate,
                         # TTFT/total percentiles, $ spent vs saved
npm run dev              # POST /api/chat — streams NDJSON (mock provider if no keys);
                         # visit /playground for the guided live tour (set
                         # SEMANTIC_CACHE=on GUARD_JUDGE=on for the cache + guard)
```

The live semantic cache is off by default and its default threshold is 0.92.
The 0.72 result above is from the eval; use that threshold only with the judge
enabled and an Anthropic key available.

With no API keys the gateway serves a deterministic mock answer and the eval runs
off committed embeddings — so `build`, `lint`, and `eval` are all green keyless,
exactly what CI runs. Add `ANTHROPIC_API_KEY` (primary) and/or `OPENAI_API_KEY`
(embeddings + fallback) for the live pipeline.

## License

Proprietary — published for reference and review only. See `LICENSE`.
