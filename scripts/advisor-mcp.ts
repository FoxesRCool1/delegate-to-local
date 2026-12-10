#!/usr/bin/env bun
/**
 * The advisor as an MCP server for the local agent run: one tool, "ask", so a stuck agent can
 * call a stronger model itself instead of waiting for a gate failure. delegate-loop starts this
 * child (--mcp-config) only when advice is possible, and points it at the relay's POST /advise
 * through DELEGATE_ADVISOR_URL; the relay calls advise(), which skips without a key or budget.
 *
 * Minimal MCP over stdio: newline-delimited JSON-RPC 2.0 on stdin/stdout. It answers
 * initialize, ping, tools/list and tools/call (ask); a notification gets no reply; any other
 * method with an id gets a -32601 error. One question at a time (the agent asks, waits, reads).
 */
import { createInterface } from "node:readline";

const NOT_AVAILABLE = "The advisor is not available; continue on your own.";
const TOOLS = [{
  name: "ask",
  description: "Ask a stronger model for guidance when you are stuck: an error you cannot explain, or a fix that failed twice. Give the exact error, the file and what you tried. At most 3 per task.",
  inputSchema: { type: "object", properties: { question: { type: "string" } }, required: ["question"] },
}];

const send = (msg: Record<string, unknown>): void => { process.stdout.write(JSON.stringify(msg) + "\n"); };
const reply = (id: unknown, result: unknown): void => send({ jsonrpc: "2.0", id, result });
const fail = (id: unknown, message: string): void => send({ jsonrpc: "2.0", id, error: { code: -32601, message } });

/** The relay's /advise: the run's advise() answer, or NOT_AVAILABLE on any error or empty text. */
async function ask(question: string): Promise<string> {
  try {
    const base = process.env.DELEGATE_ADVISOR_URL ?? "";
    const res = await fetch(`${base}/advise`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question }),
      signal: AbortSignal.timeout(100_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = String(((await res.json()) as { text?: unknown }).text ?? "").trim();
    return text || NOT_AVAILABLE;
  } catch {
    return NOT_AVAILABLE;
  }
}

const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  let msg: { id?: string | number | null; method?: string; params?: Record<string, unknown> };
  try {
    msg = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    continue;
  }
  if (msg.id === undefined) continue; // a notification (notifications/initialized, cancelled): no reply
  const params = (msg.params ?? {}) as { protocolVersion?: unknown; name?: unknown; arguments?: unknown };
  switch (msg.method) {
    case "initialize":
      reply(msg.id, {
        protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "advisor", version: "1.0.0" },
      });
      break;
    case "ping":
      reply(msg.id, {});
      break;
    case "tools/list":
      reply(msg.id, { tools: TOOLS });
      break;
    case "tools/call": {
      const args = (params.arguments ?? {}) as { question?: unknown };
      const question = typeof args.question === "string" ? args.question : "";
      const name = typeof params.name === "string" ? params.name : "";
      const text = name === "ask" ? await ask(question) : `unknown tool ${name}`;
      reply(msg.id, { content: [{ type: "text", text }] });
      break;
    }
    default:
      fail(msg.id, "method not found");
  }
}
