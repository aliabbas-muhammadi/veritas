// Both client and upstream bodies can be streamed without Content-Length.
export class BodyTooLarge extends Error {}

export async function readJson(req: Request | Response, maxBytes: number, signal?: AbortSignal): Promise<unknown> {
  if (Number(req.headers.get("content-length")) > maxBytes) {
    void req.body?.cancel().catch(() => {});
    throw new BodyTooLarge();
  }
  if (!req.body) throw new SyntaxError();
  const reader = req.body.getReader();
  const stop = () => { void reader.cancel().catch(() => {}); };
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  signal?.addEventListener("abort", stop, { once: true });
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new BodyTooLarge();
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (err) {
    stop();
    throw err;
  } finally {
    signal?.removeEventListener("abort", stop);
    reader.releaseLock();
  }
}
