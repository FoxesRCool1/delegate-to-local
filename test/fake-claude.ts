#!/usr/bin/env bun
/**
 * Stands in for the claude CLI in agent-mode tests. Usage: FAKE_DIR=<dir> fake-claude.ts <claude args...>
 * (a per-test wrapper script bakes FAKE_DIR in, because delegate-loop gives the child a clean env).
 *
 * Each run:
 * - appends {"argv": [...], "stdinChars": N, "stdin": first 120 chars, "env": [sorted keys], "base": ANTHROPIC_BASE_URL} to <dir>/runs.jsonl;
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

// Like the real CLI's option parser: an argument that starts with "-" before "--" is an option.
const dash = process.argv.slice(2).findIndex((a, i, all) => a.startsWith("--- ") && !all.slice(0, i).includes("--"));
if (dash >= 0) {
  console.error(`error: unknown option '${process.argv[2 + dash].split("\n")[0]}'`);
  process.exit(1);
}

const dir = process.env.FAKE_DIR;
if (!dir) {
  console.error("fake-claude: FAKE_DIR is not set");
  process.exit(9);
}
// The ask and look paths send the prompt on stdin (a big one in argv hits E2BIG); the agent path leaves stdin closed.
const stdin = await Bun.stdin.text();
const countFile = join(dir, "count");
const n = (existsSync(countFile) ? Number(readFileSync(countFile, "utf8")) : 0) + 1;
writeFileSync(countFile, String(n));
appendFileSync(join(dir, "runs.jsonl"), JSON.stringify({
  argv: process.argv.slice(2), stdinChars: stdin.length, stdin: stdin.slice(0, 120), env: Object.keys(process.env).sort(), base: process.env.ANTHROPIC_BASE_URL ?? null,
}) + "\n");

const roundFile = join(dir, `${n}.json`);
const round = existsSync(roundFile) ? JSON.parse(readFileSync(roundFile, "utf8")) : {};
const base = process.env.ANTHROPIC_BASE_URL;
if (base && !round.silent) {
  try {
    await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY ?? "" },
      body: JSON.stringify({
        // the model Claude Code was started with, as the real one sends it (the relay picks thinking by it)
        model: process.argv.includes("--model") ? process.argv[process.argv.indexOf("--model") + 1] : "m", max_tokens: 10, system: [{ type: "text", text: "sys" }],
        // <rounds>/effort: Claude Code's output_config.effort, which llama-server passes to the template
        // (a file: the loop gives its child a clean environment)
        ...(existsSync(join(dir, "effort")) ? { output_config: { effort: readFileSync(join(dir, "effort"), "utf8").trim() } } : {}),
        messages: [
          { role: "user", content: "hi" }, { role: "system", content: [{ type: "text", text: "Today's date is X." }] },
          // "edited": an Edit earlier in the transcript, like a resumed session's first round
          ...(round.edited ? [
            { role: "assistant", content: [{ type: "tool_use", id: "e0", name: "Edit", input: { file_path: "/p/f.ts" } }] },
            { role: "user", content: [{ type: "tool_result", tool_use_id: "e0", content: "done" }] },
            // "round2": a new prompt after that: the start of the resumed round
            ...(round.round2 ? [{ role: "user", content: "round 2 prompt" }] : []),
          ] : []),
          // "refused": N ends the transcript with the same Bash call refused N times in a row
          ...Array.from({ length: round.refused ?? 0 }, (_, i) => [
            { role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "Bash", input: { command: "cat > x.ts <<'EOF'" } }] },
            { role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, is_error: true, content: "Contains brace with quote character" }] },
          ]).flat(),
          // "repeat": N ends it with the same grep N times, each with the same empty result
          ...Array.from({ length: round.repeat ?? 0 }, (_, i) => [
            { role: "assistant", content: [{ type: "tool_use", id: `r${i}`, name: "Bash", input: { command: "rg -n orders_this_month src/board.tsx" } }] },
            { role: "user", content: [{ type: "tool_result", tool_use_id: `r${i}`, content: "(Bash completed with no output)" }] },
          ]).flat(),
          // "reads": N ends it with N different Reads and no Edit
          ...Array.from({ length: round.reads ?? 0 }, (_, i) => [
            { role: "assistant", content: [{ type: "tool_use", id: `d${i}`, name: "Read", input: { file_path: `/p/f${i}.ts` } }] },
            { role: "user", content: [{ type: "tool_result", tool_use_id: `d${i}`, content: `line ${i}` }] },
          ]).flat(),
        ],
      }),
    });
  } catch {
    // the relay test reads the mock's log; a failure shows up there as a missing line
  }
}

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
