import assert from "node:assert/strict";
import { test } from "node:test";
import { streamChat } from "../components/gateway-client";

test("the playground shows a broken transport instead of accepting a partial answer", async t => {
  const delta = '{"type":"text","text":"سلام"}\n';
  let source = delta;
  t.mock.method(globalThis, "fetch", () => Promise.resolve(new Response(source)));
  const read = async () => {
    const out = [];
    for await (const event of streamChat("hello")) out.push(event.type);
    return out;
  };
  await assert.rejects(read, /interrupted/);
  source = delta + '{"type":"done","model":"mock","cached":false,"totalMs":1}';
  assert.deepEqual(await read(), ["text", "done"]);
});
