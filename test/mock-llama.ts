#!/usr/bin/env bun
/**
 * Mock llama-swap for deterministic tests of delegate-loop.ts.
 *
 * Usage: mock-llama.ts <replies-dir> <port> [requests.jsonl]
 *
 * Serves /v1/models (by default two ids, like a llama-swap with two entries; the tests
 * pick one through DELEGATE_MODEL; MOCK_MODELS="a,b" serves other ids, e.g. flash-next),
 * /props (n_ctx 98304, like llama-server; delegate-loop no longer reads it, so a test can
 * show the built-in ctx wins) and /v1/chat/completions.
 * Each chat request streams the next scripted reply from <replies-dir>:
 *   N.txt         plain content, finish_reason "stop"
 *   N.length.txt  plain content, finish_reason "length" (a truncated reply)
 *   N.tool.json   a JSON array of {name, arguments} streamed as tool_calls deltas;
 *                 {name, raw} sends raw as the arguments text (a half-written call)
 *   N.tool.length.json  the same, but finish_reason "length" (a runaway turn cut off)
 *   N.error.txt   HTTP 500 with the file as its body (a server that failed, e.g. a model that would not start)
 * Every request is appended to requests.jsonl as
 * {"model": id, "max_tokens": n, "temperature": n, "presence_penalty": n, "thinking": false|null, "messages": [...], "tools": n},
 * one per line, so a test can check what the loop actually sent.
 * MOCK_DELAY_MS delays every chat reply, so a test can overlap two runs.
 * POST /v1/messages (agent mode's relay) is logged as {"anthropic": true, "messages": [...]}
 * and answered with a short message; it does not use a scripted reply.
 * Stands in for DeepSeek too (DELEGATE_CLOUD_URL): GET /user/balance answers MOCK_BALANCE (USD,
 * default 10.00) and needs an Authorization header; /anthropic/v1/messages is /v1/messages; a request
 * that carries a key or DeepSeek's `thinking` field logs them as "auth" and "cloud_thinking".
 * POST /advise (the relay's advisor endpoint, so scripts/advisor-mcp.ts has something to call)
 * answers {"text":"MOCK ADVICE"}; with a requests.jsonl it logs {"advise": true, "question": ...}.
 */
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [dir, portArg, requestsPath] = process.argv.slice(2);
if (!dir || !portArg) {
  console.error("usage: mock-llama.ts <replies-dir> <port> [requests.jsonl]");
  process.exit(4);
}

interface Reply {
  content: string;
  finish: string;
  calls?: { name: string; arguments?: unknown; raw?: string }[];
}

const replies: Reply[] = readdirSync(dir)
  .map((f) => ({ f, m: /^(\d+)(?:\.(length|tool|tool\.length|error))?\.(txt|json)$/.exec(f) }))
  .filter((x): x is { f: string; m: RegExpExecArray } => x.m !== null)
  .sort((a, b) => Number(a.m[1]) - Number(b.m[1]))
  .map(({ f, m }) => {
    const raw = readFileSync(join(dir, f), "utf8");
    if (m[2] === "tool") return { content: "", finish: "tool_calls", calls: JSON.parse(raw) };
    if (m[2] === "tool.length") return { content: "", finish: "length", calls: JSON.parse(raw) };
    if (m[2] === "error") return { content: raw, finish: "error" };
    return { content: raw, finish: m[2] === "length" ? "length" : "stop" };
  });

let next = 0;
const delayMs = Number(process.env.MOCK_DELAY_MS ?? 0);
const models = (process.env.MOCK_MODELS || "qwen3.8-27b-delegate,qwen3.8-27b-chat").split(",").filter(Boolean);
const enc = new TextEncoder();
const chunk = (delta: unknown, finish: string | null = null, timings?: { prompt_n: number; cache_n: number }) =>
  enc.encode(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }], ...(timings ? { timings } : {}) })}\n\n`);

Bun.serve({
  port: Number(portArg),
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === "/props") {
      return Response.json({ default_generation_settings: { n_ctx: 98304 } });
    }
    // MOCK_SLOTS_BUSY=1: llama-server's /slots (direct or through llama-swap) says another client is mid-request.
    if (process.env.MOCK_SLOTS_BUSY && (pathname === "/slots" || /^\/upstream\/[^/]+\/slots$/.test(pathname))) {
      return Response.json([{ id: 0, is_processing: true }]);
    }
    if (pathname === "/v1/models") {
      return Response.json({ data: models.map((id) => ({ id })) });
    }
    // The relay's advisor endpoint, stood in for so scripts/advisor-mcp.ts can be tested alone.
    if (pathname === "/advise") {
      const q = (await req.json().catch(() => ({}))) as { question?: unknown };
      if (requestsPath) appendFileSync(requestsPath, JSON.stringify({ advise: true, question: q?.question ?? null }) + "\n");
      return Response.json({ text: "MOCK ADVICE" });
    }
    const auth = req.headers.get("authorization") ?? undefined;
    if (pathname === "/user/balance") {
      if (!auth) return new Response("no key", { status: 401 });
      return Response.json({ is_available: true, balance_infos: [{ currency: "USD", total_balance: process.env.MOCK_BALANCE ?? "10.00" }] });
    }
    if (pathname === "/v1/messages" || pathname === "/anthropic/v1/messages") {
      // Anthropic endpoint, for agent mode's relay: record what arrived, answer briefly.
      const body = (await req.json()) as {
        messages?: { role: string; content: unknown }[]; chat_template_kwargs?: { enable_thinking?: boolean }; thinking?: { type?: string };
        output_config?: { effort?: string };
      };
      if (requestsPath) {
        appendFileSync(requestsPath, JSON.stringify({
          anthropic: true, messages: body.messages ?? [], thinking: body.chat_template_kwargs?.enable_thinking ?? null,
          path: pathname === "/v1/messages" ? undefined : pathname, auth, cloud_thinking: body.thinking?.type,
          effort: body.output_config?.effort, // omitted when not sent
        }) + "\n");
      }
      return Response.json({ type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" });
    }
    if (pathname !== "/v1/chat/completions") return new Response("not found", { status: 404 });

    const body = (await req.json()) as {
      model?: string; messages: unknown; tools?: unknown[]; max_tokens?: number; temperature?: number; presence_penalty?: number;
      chat_template_kwargs?: { enable_thinking?: boolean }; thinking?: { type?: string }; thinking_budget_tokens?: number;
    };
    if (requestsPath) {
      appendFileSync(requestsPath, JSON.stringify({
        model: body.model, max_tokens: body.max_tokens, temperature: body.temperature ?? null, presence_penalty: body.presence_penalty ?? null,
        thinking: body.chat_template_kwargs?.enable_thinking ?? null, messages: body.messages, tools: body.tools?.length ?? 0,
        auth, cloud_thinking: body.thinking?.type, thinking_budget: body.thinking_budget_tokens, // omitted when not sent
      }) + "\n");
    }
    if (delayMs > 0) await Bun.sleep(delayMs);
    const r = replies[next++] ?? { content: "(mock: out of scripted replies)", finish: "stop" };
    if (r.finish === "error") return new Response(r.content, { status: 500 }); // N.error.txt: the server failed

    // stream: false (look mode) gets one JSON reply, like llama-server.
    if ((body as { stream?: boolean }).stream === false) {
      return Response.json({ choices: [{ message: { role: "assistant", content: r.content }, finish_reason: r.finish }], timings: { prompt_n: 7, cache_n: 5 } });
    }
    const stream = new ReadableStream({
      start(c) {
        if (r.calls) {
          // Like llama.cpp: id + name + the first byte of arguments, then the rest in pieces.
          r.calls.forEach((call, index) => {
            const args = call.raw ?? JSON.stringify(call.arguments ?? {});
            c.enqueue(chunk({ tool_calls: [{ index, id: `mock_${next}_${index}`, type: "function", function: { name: call.name, arguments: args.slice(0, 1) } }] }));
            const half = Math.ceil(args.length / 2);
            for (const piece of [args.slice(1, half), args.slice(half)]) {
              c.enqueue(chunk({ tool_calls: [{ index, function: { arguments: piece } }] }));
            }
          });
        } else {
          // Two chunks, so the client's line-splitting path is exercised too.
          const half = Math.ceil(r.content.length / 2);
          for (const piece of [r.content.slice(0, half), r.content.slice(half)]) c.enqueue(chunk({ content: piece }));
        }
        c.enqueue(chunk({}, r.finish, { prompt_n: 7, cache_n: 5 }));
        c.enqueue(enc.encode("data: [DONE]\n\n"));
        c.close();
      },
    });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
  },
});
console.log(`mock llama-swap on :${portArg} with ${replies.length} scripted reply(ies)`);
