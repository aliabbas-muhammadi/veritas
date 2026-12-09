/**
 * Routing — deliberately minimal and honest.
 *
 * The independent RouterArena benchmark (arXiv:2510.00202) found that most
 * "smart" routers reach only ~60–75% of oracle accuracy, frequently fail to beat
 * a single strong model, and can have enough overhead to erase their own savings.
 * So this module ships a TRANSPARENT, conservative cascade heuristic, OFF by
 * default (GATEWAY_ROUTING=on), and makes no quality claim it hasn't measured.
 *
 * The bar to clear before trusting a router: a routing-quality eval showing it
 * beats BOTH always-cheap and always-strong on held-out prompts without
 * collapsing to one model. The eval exists (`npm run eval`, routing section) and
 * this heuristic does not clear the bar: on the 48-prompt routing set (2026-12-09)
 * Haiku 4.5 and Opus 4.8 both pass 47/48, so routing adds no quality (0.979 vs
 * 0.979) at 5.5x the cost of always-cheap. On the harder 32-prompt v2 set Haiku
 * misses 8, but the router recovers only 2 of them (0.813 vs 0.938 always-strong):
 * hard prompts without hint words stay cheap. Routing stays off until a better
 * signal than keywords clears both sets.
 */
import type { GatewayRequest } from "./types";

export const STRONG = process.env.GATEWAY_STRONG_MODEL || "claude-opus-4-8";
export const CHEAP = process.env.GATEWAY_PRIMARY_MODEL || "claude-haiku-4-5";

// Signals a prompt MIGHT need the strong model. Prompt length is a known-weak
// proxy for complexity (RouterArena), so this is a starting point, not a verdict.
const COMPLEX_HINTS =
  /\b(prove|derive|step[- ]by[- ]step|analy[sz]e|refactor|debug|edge cases?|trade[- ]?offs?|architect)\b/i;

export function routingEnabled(): boolean {
  return process.env.GATEWAY_ROUTING === "on";
}

/** A conservative cascade pick: cheap unless the prompt looks hard. No-op unless
 * GATEWAY_ROUTING=on, so the shipped default path is unaffected. */
export function routeModel(req: GatewayRequest, query: string): string {
  if (!routingEnabled()) return req.model;
  return pickModel(query) === "strong" ? STRONG : CHEAP;
}

/** The raw heuristic, independent of GATEWAY_ROUTING, so the routing eval scores
 * the real decision rather than the off-by-default no-op. */
export function pickModel(query: string): "cheap" | "strong" {
  return query.length > 600 || COMPLEX_HINTS.test(query) ? "strong" : "cheap";
}
