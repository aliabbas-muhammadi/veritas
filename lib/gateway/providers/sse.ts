/**
 * A minimal Server-Sent-Events reader over a fetch Response body. Anthropic and
 * OpenAI both stream SSE but in different shapes (Anthropic uses typed `event:`
 * lines; OpenAI sends bare `data:` chunks ending in `[DONE]`) — normalizing them
 * into one parsed stream is the first job of a provider-agnostic gateway.
 */
export async function* sseEvents(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<{ event?: string; data: string }> {
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let buffer = "";
  let previousChunkEndedInCR = false;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 1024 * 1024) throw new Error("Provider stream limit exceeded");
      let chunk = decoder.decode(value, { stream: true });
      if (!chunk) continue;
      // SSE accepts LF, CRLF and CR. A CRLF pair can straddle two reads.
      const endsInCR = chunk.endsWith("\r");
      if (previousChunkEndedInCR && chunk.startsWith("\n")) chunk = chunk.slice(1);
      previousChunkEndedInCR = endsInCR;
      buffer += chunk.replace(/\r\n?/g, "\n");
      let sep: number;
      // SSE messages are separated by a blank line.
      while ((sep = buffer.indexOf("\n\n")) !== -1) {
        const raw = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        let event: string | undefined;
        const dataLines: string[] = [];
        for (const line of raw.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length) yield { event, data: dataLines.join("\n") };
      }
    }
    // Stream ended: flush a trailing message that lacked a final blank line
    // (the connection can close right after the last `data:` with no `\n\n`).
    buffer += decoder.decode();
    const tail = buffer.trim();
    if (tail) {
      let event: string | undefined;
      const dataLines: string[] = [];
      for (const line of tail.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
      }
      if (dataLines.length) yield { event, data: dataLines.join("\n") };
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}
