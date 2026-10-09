#!/usr/bin/env bun
/**
 * Stands in for the claude CLI in agent-mode tests. Usage: FAKE_DIR=<dir> fake-claude.ts <claude args...>
 * (a per-test wrapper script bakes FAKE_DIR in, because delegate-loop gives the child a clean env).
 *
 * Each run:
 * - appends {"argv": [...], "env": [sorted keys], "base": ANTHROPIC_BASE_URL} to <dir>/runs.jsonl;
 * - POSTs to ANTHROPIC_BASE_URL/v1/messages a body with a mid-conversation system message,
 *   so a test can see what the relay passed on;
 * - applies round N (1-based, counted in <dir>/count) from <dir>/N.json:
 *   {"write": {"rel/path": "content"}, "delete": ["rel/path"], "result": "...",
 *    "subtype": "success", "is_error": false, "turns": 3, "raw": "printed instead of JSON", "sleep": 5}
 *   paths are relative to the working directory, like the real agent's edits; an absolute
 *   path stands in for the caller editing the project during the run; "sleep" waits first;
 * - prints the result JSON the way `claude -p --output-format json` does.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";

const dir = process.env.FAKE_DIR;
if (!dir) {
  console.error("fake-claude: FAKE_DIR is not set");
  process.exit(9);
}
const countFile = join(dir, "count");
const n = (existsSync(countFile) ? Number(readFileSync(countFile, "utf8")) : 0) + 1;
writeFileSync(countFile, String(n));
appendFileSync(join(dir, "runs.jsonl"), JSON.stringify({
  argv: process.argv.slice(2), env: Object.keys(process.env).sort(), base: process.env.ANTHROPIC_BASE_URL ?? null,
}) + "\n");

const base = process.env.ANTHROPIC_BASE_URL;
if (base) {
  try {
    await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY ?? "" },
      body: JSON.stringify({
        model: "m", max_tokens: 10, system: [{ type: "text", text: "sys" }],
        messages: [{ role: "user", content: "hi" }, { role: "system", content: [{ type: "text", text: "Today's date is X." }] }],
      }),
    });
  } catch {
    // the relay test reads the mock's log; a failure shows up there as a missing line
  }
}

const roundFile = join(dir, `${n}.json`);
const round = existsSync(roundFile) ? JSON.parse(readFileSync(roundFile, "utf8")) : {};
if (round.sleep) await Bun.sleep(round.sleep * 1000);
for (const [p, content] of Object.entries((round.write ?? {}) as Record<string, string>)) {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}
for (const p of (round.delete ?? []) as string[]) rmSync(p, { force: true });

if (round.raw !== undefined) {
  console.log(round.raw);
  process.exit(1);
}
console.log(JSON.stringify({
  type: "result", subtype: round.subtype ?? "success", is_error: round.is_error ?? false,
  num_turns: round.turns ?? 3, session_id: "fake-session", result: round.result ?? `round ${n} done`,
}));
