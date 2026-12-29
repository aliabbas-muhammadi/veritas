/**
 * Anthropic (Claude) provider via raw HTTP — no SDK, so the streaming format is
 * fully under our control and symmetric with the OpenAI provider. Parses the
 * Messages API SSE (`content_block_delta` → text) into the normalized
 * {@link ProviderEvent} stream. Degrades to the mock provider upstream when no
 * key is set; throws on transport error so resilience (P4) can fail over.
 */
import { ProviderHttpError, type ChatRequest, type Provider, type ProviderEvent, type Usage } from "./types";
import { sseEvents } from "./sse";

const API = "https://api.anthropic.com/v1/messages";
const VERSION = "2023-06-01";

// Opus 4.7 and every later model reject `temperature` / `top_p` with a 400, so
// only the models released before it get the caller's sampling parameters.
// ponytail: an allow-list of older ids, so an unknown newer model gets none; extend it only for an older id.
const ACCEPTS_SAMPLING = /^claude-(?:3|haiku-4-5|sonnet-4|opus-4-(?:[0-6](?!\d)|\d{8}))/;
export const acceptsSampling = (model: string) => ACCEPTS_SAMPLING.test(model);

// Models that take sampling parameters accept only one of the two per request.
const samplingParams = (req: ChatRequest) => {
  if (!acceptsSampling(req.model)) return {};
  // top_p 1 means "no limit", so it must not cost the caller their temperature.
  return req.topP === undefined || req.topP === 1 ? { temperature: req.temperature ?? 0 } : { top_p: req.topP };
};

type AnthropicDelta = { type?: string; text?: string; stop_reason?: string };
type AnthropicStreamEvent = {
  delta?: AnthropicDelta;
  message?: { usage?: { input_tokens?: number } };
  usage?: { output_tokens?: number };
};

export class AnthropicProvider implements Provider {
  readonly name = "anthropic" as const;
  readonly defaultModel = process.env.GATEWAY_PRIMARY_MODEL || "claude-haiku-4-5";

  canServe(model: string): boolean {
    return model.startsWith("claude");
  }

  available(): boolean {
    return !!process.env.ANTHROPIC_API_KEY;
  }

  async *stream(req: ChatRequest, signal?: AbortSignal): AsyncGenerator<ProviderEvent> {
    const key = process.env.ANTHROPIC_API_KEY;
    if (!key) throw new Error("anthropic: ANTHROPIC_API_KEY is not set");

    const res = await fetch(API, {
      method: "POST", redirect: "error",
      headers: {
        "x-api-key": key,
        "anthropic-version": VERSION,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: req.model,
        max_tokens: req.maxTokens,
        ...samplingParams(req),
        system: req.system,
        stream: true,
        messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
      }),
      signal,
    });
    if (!res.ok || !res.body) {
      void res.body?.cancel().catch(() => {});
      throw new ProviderHttpError("anthropic", res.status);
    }

    let first = true;
    let finished = false;
    let usage: Usage | undefined;
    for await (const { event, data } of sseEvents(res.body, signal)) {
      const ev = JSON.parse(data) as AnthropicStreamEvent;
      if (event === "message_stop") {
        if (first || !finished) throw new Error("Incomplete message");
        yield { type: "done", model: req.model, usage };
        return;
      }
      if (event === "message_delta" && ev.delta?.stop_reason != null) {
        if (ev.delta.stop_reason !== "end_turn") throw new Error("Interrupted message");
        finished = true;
      }
      if (event === "content_block_delta" && ev.delta?.type === "text_delta") {
        if (finished || typeof ev.delta.text !== "string") throw new Error("Invalid message delta");
        if (!ev.delta.text) continue;
        if (first) {
          first = false;
          yield { type: "first_token", at: Date.now() };
        }
        yield { type: "text", text: ev.delta.text };
      } else if (event === "message_start" && ev.message?.usage) {
        usage = { inputTokens: ev.message.usage.input_tokens ?? 0, outputTokens: 0 };
      } else if (event === "message_delta" && ev.usage) {
        usage = {
          inputTokens: usage?.inputTokens ?? 0,
          outputTokens: ev.usage.output_tokens ?? 0,
        };
      } else if (event === "error") {
        throw new Error("Anthropic stream error");
      }
    }
    throw new Error("anthropic stream ended before message_stop");
  }
}
