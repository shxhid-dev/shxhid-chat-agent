// The Claude call against a local mock of the Messages API (no network, no API key needed):
// retired-model fallback, rejected caching/effort, and when tool calls run.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const requests = [];
let respond = () => ({ status: 200, blocks: [{ type: "text", text: "ok" }], stop: "end_turn" });

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const j = JSON.parse(body);
    requests.push(j);
    const r = respond(j);
    if (r.status !== 200) {
      res.writeHead(r.status, { "content-type": "application/json" });
      return res.end(JSON.stringify({ type: "error", error: { type: r.type, message: r.message } }));
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    ev("message_start", { message: { id: "m", type: "message", role: "assistant", model: j.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    r.blocks.forEach((b, i) => {
      if (b.type === "text") {
        ev("content_block_start", { index: i, content_block: { type: "text", text: "" } });
        ev("content_block_delta", { index: i, delta: { type: "text_delta", text: b.text } });
      } else {
        ev("content_block_start", { index: i, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
        ev("content_block_delta", { index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input || {}) } });
      }
      ev("content_block_stop", { index: i });
    });
    ev("message_delta", { delta: { stop_reason: r.stop, stop_sequence: null }, usage: { output_tokens: 1 } });
    ev("message_stop", {});
    res.end();
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${server.address().port}`;
process.env.ANTHROPIC_API_KEY = "test-key";
process.env.CHAT_MODEL = "claude-retired-model";
process.env.CHAT_FALLBACK_MODEL = "claude-current-model";

const { createClaudeService } = await import("../app/services/claude.server.js");
const claude = createClaudeService();
const call = (callbacks = {}) =>
  claude.streamConversation({ messages: [{ role: "user", content: "hi" }], promptType: "creativeAutomationAssistant", tools: [] }, { onText() {}, ...callbacks });

test.after(() => server.close());

test("a retired model switches to the fallback model and stays there", async () => {
  requests.length = 0;
  respond = (j) => (j.model === "claude-retired-model" ? { status: 404, type: "not_found_error", message: "model: claude-retired-model" } : { status: 200, blocks: [{ type: "text", text: "hello" }], stop: "end_turn" });
  const m = await call();
  assert.equal(m.stop_reason, "end_turn");
  assert.deepEqual(requests.map((r) => r.model), ["claude-retired-model", "claude-current-model"]);

  requests.length = 0;
  await call();
  assert.deepEqual(requests.map((r) => r.model), ["claude-current-model"], "later calls go straight to the fallback");
});

test("caching and effort are dropped if the API rejects them", async () => {
  requests.length = 0;
  respond = (j) => (j.output_config ? { status: 400, type: "invalid_request_error", message: "output_config: Extra inputs are not permitted" } : { status: 200, blocks: [{ type: "text", text: "ok" }], stop: "end_turn" });
  const m = await call();
  assert.equal(m.stop_reason, "end_turn");
  assert.equal(requests.length, 2);
  assert.ok(requests[0].output_config && !requests[1].output_config);
});

test("tools run only when Claude stops for them; read-only calls run together", async () => {
  const ran = [];
  respond = () => ({ status: 200, blocks: [{ type: "tool_use", id: "t1", name: "update_cart", input: { lines: [] } }], stop: "max_tokens" });
  await call({ onToolUse: (t) => ran.push(t.name) });
  assert.deepEqual(ran, [], "a tool call cut off by max_tokens must not run");

  let active = 0;
  let peak = 0;
  respond = () => ({
    status: 200,
    blocks: [
      { type: "tool_use", id: "a", name: "search_catalog", input: { catalog: { query: "contactor" } } },
      { type: "tool_use", id: "b", name: "search_catalog", input: { catalog: { query: "mcb" } } },
    ],
    stop: "tool_use",
  });
  await call({
    onToolUse: async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
    },
  });
  assert.equal(peak, 2, "two searches in one reply run in parallel");
});
