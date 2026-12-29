/**
 * OpenAI provider via raw HTTP (chat completions, streamed). Symmetric with the
 * Anthropic provider: parses OpenAI's `data: {choices:[{delta:{content}}]}` SSE
 * (terminated by `data: [DONE]`) into the same normalized {@link ProviderEvent}
 * stream. Doubles as the cheap fallback target (gpt-4o-mini) for failover.
 */
import { ProviderHttpError, type ChatRequest, type Provider, type ProviderEvent, type Usage } from "./types";
import { sseEvents } from "./sse";

const API = "https://api.openai.com/v1/chat/completions";

type OpenAIChunk = {
  choices?: { delta?: { content?: string; refusal?: string }; finish_reason?: string | null }[];
  error?: unknown;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
};

export class OpenAIProvider implements Provider {
  readonly name = "openai" as const;
  readonly defaultModel = process.env.GATEWAY_FALLBACK_MODEL || "gpt-4o-mini";

  canServe(model: string): boolean {
    return model.startsWith("gpt") || model.startsWith("o1") || model.startsWith("o3");
  }

  available(): boolean {
    return !!process.env.OPENAI_API_KEY;
  }

  async *stream(req: ChatRequest, signal?: AbortSignal): AsyncGenerator<ProviderEvent> {
    const key = process.env.OPENAI_API_KEY;
    if (!key) throw new Error("openai: OPENAI_API_KEY is not set");

    const messages: { role: string; content: string }[] = [];
    if (req.system) messages.push({ role: "system", content: req.system });
    for (const m of req.messages) messages.push({ role: m.role, content: m.content });

    const res = await fetch(API, {
      method: "POST", redirect: "error",
      headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: req.model,
        max_tokens: req.maxTokens,
        temperature: req.temperature ?? 0,
        top_p: req.topP,
        stream: true,
        stream_options: { include_usage: true },
        messages,
      }),
      signal,
    });
    if (!res.ok || !res.body) {
      void res.body?.cancel().catch(() => {});
      throw new ProviderHttpError("openai", res.status);
    }

    let first = true;
    let finished = false;
    let usage: Usage | undefined;
    for await (const { data } of sseEvents(res.body, signal)) {
      if (data === "[DONE]") {
        if (first || !finished) throw new Error("Incomplete completion");
        yield { type: "done", model: req.model, usage };
        return;
      }
      const chunk = JSON.parse(data) as OpenAIChunk;
      if (chunk.error || !Array.isArray(chunk.choices) || chunk.choices.length > 1)
        throw new Error("Invalid completion");
      const choice = chunk.choices[0];
      const text = choice?.delta?.content;
      if ((finished && choice) || choice?.delta?.refusal || (text != null && typeof text !== "string"))
        throw new Error("Invalid completion delta");
      if (choice?.finish_reason != null) {
        if (choice.finish_reason !== "stop") throw new Error("Interrupted completion");
        finished = true;
      }
      if (text) {
        if (first) {
          first = false;
          yield { type: "first_token", at: Date.now() };
        }
        yield { type: "text", text };
      }
      if (chunk.usage) {
        usage = {
          inputTokens: chunk.usage.prompt_tokens ?? 0,
          outputTokens: chunk.usage.completion_tokens ?? 0,
        };
      }
    }
    throw new Error("openai stream ended before [DONE]");
  }
}
