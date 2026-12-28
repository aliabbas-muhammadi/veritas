import { isIP } from "node:net";
import { providerChain } from "@/lib/gateway/providers";
import type { GatewayRequest } from "@/lib/gateway/types";
import type { Message } from "@/lib/gateway/providers/types";

const CHEAP_PRIMARY = new Set(["claude-haiku-4-5", "claude-haiku-4-5-20251001"]);
const CHEAP_FALLBACK = "gpt-4o-mini";
const EMBEDDER = "text-embedding-3-small";

// Public HTTP policy only. Benchmarks and the offline evaluator have their own
// settings. Snapshot the actual fallback and auxiliary models before any I/O.
export function demoPolicy(mockOnly = false) {
  const providers = providerChain();
  const live = !mockOnly && process.env.GATEWAY_LIVE_DEMO === "on" &&
    providers.every(p => p.name === "mock" ||
      (p.name === "anthropic" && CHEAP_PRIMARY.has(p.defaultModel)) ||
      (p.name === "openai" && p.defaultModel === CHEAP_FALLBACK));
  const chain = live ? providers : providers.filter(p => p.name === "mock");
  const primary = chain[0]!;
  const threshold = Number(process.env.CACHE_THRESHOLD ?? "0.92");
  const validThreshold = Number.isFinite(threshold) && threshold >= 0.72 && threshold <= 1;
  const judgeModel = process.env.GUARD_JUDGE_MODEL || primary.defaultModel;
  const embeddingModel = process.env.EMBEDDING_MODEL || EMBEDDER;
  // Never turn a broken judge configuration into unguarded semantic reuse.
  const semantic = validThreshold && process.env.SEMANTIC_CACHE === "on" &&
    process.env.GUARD_JUDGE === "on" && primary.name === "anthropic" &&
    chain.some(p => p.name === "openai") && CHEAP_PRIMARY.has(judgeModel) && embeddingModel === EMBEDDER;
  const capabilities = {
    model: primary.defaultModel, liveProvider: primary.name !== "mock",
    semantic, judge: semantic, threshold: validThreshold ? threshold : 0.92,
    outageControl: primary.name === "anthropic" && process.env.GATEWAY_DEMO_OUTAGE_CONTROL === "on",
  };
  return { capabilities, providers: chain, ...(semantic ? { embeddingModel, judgeModel } : {}) };
}

type Capabilities = ReturnType<typeof demoPolicy>["capabilities"];

function objectWithKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every(k => keys.includes(k));
}

export function parseChat(input: unknown, caps: Capabilities): GatewayRequest | null {
  if (!objectWithKeys(input, ["model", "messages", "maxTokens", "system", "temperature", "topP", "cache", "forceOutage"])) return null;
  const { model = caps.model, messages, system, maxTokens = 512, temperature = 0, topP, cache, forceOutage } = input;
  // A client may ask for a keyless reply or assert the selected model. It
  // cannot change the live route, fallback order, judge or similarity cutoff.
  if (model !== caps.model && model !== "mock") return null;
  if (typeof maxTokens !== "number" || !Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 512) return null;
  if (typeof temperature !== "number" || !(temperature >= 0 && temperature <= 1)) return null;
  if (topP !== undefined && (typeof topP !== "number" || !(topP > 0 && topP <= 1))) return null;
  if (system !== undefined && (typeof system !== "string" || system.length > 2000)) return null;
  if (cache !== undefined && (!objectWithKeys(cache, ["mode"]) || (cache.mode !== "auto" && cache.mode !== "off"))) return null;
  if (forceOutage != null && (forceOutage !== "anthropic" || !caps.outageControl || model === "mock")) return null;
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > 12) return null;
  const turns: Message[] = [];
  for (const message of messages) {
    if (!objectWithKeys(message, ["role", "content"])) return null;
    const { role, content } = message;
    if ((role !== "user" && role !== "assistant") || typeof content !== "string" ||
        !content.trim() || content.length > 4000) return null;
    turns.push({ role, content });
  }
  if (turns.at(-1)?.role !== "user") return null;
  // Count the bytes of the exact structured text we will send, including
  // escaped controls and role framing, not a chars/4 guess for multilingual input.
  if (Buffer.byteLength(JSON.stringify({ system, messages: turns })) > 8192) return null;
  return {
    messages: turns, model, system, maxTokens, temperature, topP, forceOutage,
    cache: { mode: cache?.mode === "off" || forceOutage ? "off" : "auto", threshold: caps.threshold },
  };
}

export function clientIdentity(headers: Headers): string {
  const ip = process.env.VERCEL === "1" && headers.get("x-vercel-forwarded-for")?.trim();
  if (!ip || ip.includes("%")) return "unresolved";
  if (isIP(ip) === 4) return ip;
  return isIP(ip) === 6 ? new URL(`http://[${ip}]`).hostname : "unresolved";
}

// Accepted timestamps only, in last-acceptance order. Denials cannot grow
// either bound, extend a lockout or evict another client's active window.
export function createLimiter() {
  const hits = new Map<string, number[]>();
  return (id: string, now = Date.now()) => {
    const cutoff = now - 60_000;
    const recent = (hits.get(id) ?? []).filter(t => t > cutoff);
    if (recent.length >= 20) return false;
    if (!hits.has(id) && hits.size >= 5000) {
      const [oldest, times] = hits.entries().next().value!;
      if (times.at(-1)! > cutoff) return false;
      hits.delete(oldest);
    }
    hits.delete(id);
    recent.push(now);
    hits.set(id, recent);
    return true;
  };
}
