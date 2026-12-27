# Veritas · Measuring wrong answers in a semantic cache

Two prompts can be nearly identical and need opposite answers. Veritas is an LLM
gateway that checks whether a cached answer still applies before serving it.

**Try the evaluation without API keys** from the repository root with Node 20 or later.

```sh
npm ci
npm run eval -- --explain
```

The evaluation replays committed embeddings and judge decisions. Each error
includes the cached prompt, incoming query and decision stage. Look for
`prevented wrong hit` to see where a guard helped and `missed match` to
see which equivalent questions would still cost a model call.

### Try a cache collision without an API key

Run `node --import tsx --test tests/cacheText.test.ts`. The test gives
`Convert 1 MW to watts` and `Convert 1 mW to watts` identical vectors.
The answers differ by a factor of a billion. A verbatim repeat hits the
exact cache. Changing the case misses that cache, then the guard rejects
the semantic match even at cosine 1. This deliberately trades some reuse
for correctness when only case or whitespace differs.

## What happens on 75 labelled pairs?

At a cosine threshold of 0.92, **13 of the 25 hits were wrong (52%)** before
guarding. The false-positive rate uses a different denominator. Of the 44
pairs that required different answers, 13 were accepted (29.5%).

The full guard blocked all 13 on this dataset. It still missed 19 of the 31
equivalent pairs. These are replay results on a small adversarial set, not a
production error bound.

| pipeline (τ=0.92) | precision | recall | FP rate |
| --- | --- | --- | --- |
| +semantic (naive) | 0.48 | 0.39 | **30%** |
| + deterministic guard (keyless) | 0.80 | 0.39 | 6.8% |
| **+ Haiku intent judge (shipped)** | **1.00** | 0.39 | **0%** |

At τ = 0.72, the guarded cache recovered **30 of 31** equivalent pairs.
The unguarded cache accepted **39 of 44** wrong matches (88.6%). Try it
with `CACHE_THRESHOLD=0.72 npm run eval -- --explain`. The remaining miss pairs
“GIL” with “global interpreter lock”, below the retrieval threshold.

The threshold sweep and both leave-one-out logistic models in this evaluation
reached 0.32 recall without false positives when used without a judge. These
comparisons use the same labelled set to select the operating point. Validate
a threshold on held-out examples from your own workload before using it.

## Why this matters

A semantic cache turns a paraphrase ("what's the capital of France?" →
"which city is France's capital?") into a free, instant answer. But two questions
can embed *close* yet need *opposite* answers — the classic being negation
("is X safe?" vs "is X **not** safe?"). A cache that fires on that serves a
confident, wrong, cached answer. The only honest way to ship one is to **measure
how often it does that** and refuse to ship if it's too often.

- **Two-tier cache.** Tier-1 exact match on a *scoped* hash (system + conversation
  history + query + model + sampling params). Text is matched verbatim. Tier-2 embedding cosine for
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
| **false-positive rate** | fraction of non-equivalent pairs accepted | +semantic 30% → **+guard 0%** (τ=0.92) |
| rerank-guard lift | precision before → after the guard | 0.48 → 0.80 (det) → **1.00** (judge) |
| recall at FP 0% (τ=0.72) | evaluated with the judge enabled — precision 1.00 | **0.97** (judge) vs **0.32** (tested judge-free baselines), 3.0× |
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

From a clean checkout, replay the published evaluation without API keys.

```sh
npm ci
npm run eval -- --explain
npm run dev
```

Open `/playground` for the guided tour. The gateway uses a mock provider without keys.
The live latency and cost benchmark (`npm run bench`) requires provider keys.

### Regenerating evaluation data

Skip this step when reproducing the published results. Both commands **overwrite
tracked files**. Use a separate checkout for experiments. With keys configured,
these commands make billable provider calls.

| Command | File replaced | Without the corresponding key |
| --- | --- | --- |
| `npm run embed:golden` | `data/golden-embeddings.json` | Without `OPENAI_API_KEY`, writes 150 local trigram vectors for the 75 pairs. |
| `npm run judge:golden` | `data/golden-guard.json` | Without `ANTHROPIC_API_KEY`, writes deterministic decisions only, skipping the model judge. |

Check which inputs changed with `git diff --stat -- data/golden-embeddings.json data/golden-guard.json` before comparing results.

To enable the live cache and judge, set `SEMANTIC_CACHE=on` and `GUARD_JUDGE=on` with the relevant provider keys.

The live semantic cache is off by default and its default threshold is 0.92.
The 0.72 result above is from the eval; use that threshold only with the judge
enabled and an Anthropic key available.

With no API keys the gateway serves a deterministic mock answer and the eval runs
off committed embeddings — so `build`, `lint`, and `eval` are all green keyless,
exactly what CI runs. Add `ANTHROPIC_API_KEY` (primary) and/or `OPENAI_API_KEY`
(embeddings + fallback) for the live pipeline.

## Public demo limits and spending controls

`/api/chat` is a public endpoint. Its built-in guards bound one request and are
defence-in-depth only:

- server-controlled allowlist of cheap demo models (`mock`, Haiku 4.5, `gpt-4o-mini`);
  a caller cannot choose another model or override provider configuration;
- max 512 output tokens, 12 messages, 4,000 chars/message, 12,000 chars total,
  and 2,000 chars of system prompt; 64 KiB request-body limit;
- 30-second request timeout, at most 6 concurrent streams per instance;
- 20 requests/minute per **trusted Vercel ingress identity** (`x-vercel-forwarded-for`),
  with a bounded in-memory table; outside Vercel all callers share the
  `unresolved` bucket.

**The in-memory rate limiter is per serverless instance and is NOT a reliable
global spending limit.** Serverless instances scale out, restart and do not share
memory. Set a provider-enforced monthly spend limit as the real aggregate cap
(Anthropic Console workspace/org monthly spend limit; OpenAI project/API-key
monthly limit with "Enforce a hard limit" enabled), use dedicated project/workspace
keys for this demo, and turn off auto-reload. The failover demo switch
(`forceOutage` in the request body) is ignored unless the deployment sets
`GATEWAY_DEMO_OUTAGE_CONTROL=on`.

## License

Proprietary — published for reference and review only. See `LICENSE`.
