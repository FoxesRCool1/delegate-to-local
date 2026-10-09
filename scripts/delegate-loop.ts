#!/usr/bin/env bun
/**
 * delegate-loop — hand work to a local model and print a short report.
 *
 * Three modes:
 *   write  a spec with "task"/"scope" (or "passes"): the model writes the scope
 *          files of each pass (SEARCH/REPLACE edits when every scope file already
 *          exists, whole files when one is new; "patch" overrides), the script gates
 *          them, the model reviews them, errors are fed back, and nothing is committed.
 *   ask    a spec with "ask" (or --ask "question"): the model explores the project
 *          with read_file / list_dir / grep and answers. Nothing is written. File
 *          contents stay in the local model, not in the caller's context.
 *   agent  a spec with "agent" (or --agent "task"): headless Claude Code on the local
 *          model finds and edits the files in a copy of the project; the script gates,
 *          checks and reviews the change, then copies it back.
 *
 * One run at a time per server: the server has one slot, so a second run waits on
 * a lock file and says who it is waiting for.
 *
 * Usage:
 *   delegate-loop.ts <spec.json> [options]
 *   delegate-loop.ts --ask "question" --root DIR [options]
 *
 * Options:
 *   --root DIR           Target project root (overrides spec.root)
 *   --model NAME         model id (else spec.model, DELEGATE_MODEL, the config file, the only served model)
 *   --url URL            server base URL (else DELEGATE_URL, the config file, http://127.0.0.1:8080)
 *   --max-retries N      write: retries after the first attempt (default: 5)
 *   --max-tokens N       Generation budget per model call (default: 8000). A floor: a full-file write pass
 *                        raises it to fit re-emitting its existing files, and truncation doubles it, up to 65536
 *   --ctx N              Context ceiling, checked before every model call (else DELEGATE_CTX, the config file, the server's /props, 32768)
 *   --log FILE           Write progress to FILE instead of stderr. stdout is then the report only.
 *   --lock-wait N        Seconds to wait for another run to finish (default: 1800; 0 = do not wait)
 *   --diff               write: print a unified diff of every file written, after the report
 *   --no-review          write: skip the model's self-review pass
 *   --gate-timeout N     write: seconds one gate command may run before it is killed (default: 300; 0 = no limit)
 *   --ask QUESTION       ask mode without a spec file
 *   --read-budget N      ask: max read_file calls (default: 60; list_dir and grep are free)
 *   --max-turns N        ask: max model turns (default: 20)
 *   --max-seconds N      ask: answer with what it has after N seconds (default: 420);
 *                        agent: stop the agent after N seconds in all (default: 480)
 *   --max-read-chars N   ask: per-file char cap before head/tail truncation (default: 40000)
 *   --max-file-bytes N   ask: refuse to read files larger than this (default: 500000)
 *   --tool-turn-tokens N ask: generation budget of a turn that may call tools (default: 1000)
 *   --presence-penalty N ask: sampling presence penalty (default: 1.0)
 *   --stdin              ask: attach stdin to the question (log triage: `tail -500 x.log | ... --stdin`)
 *   --help               Show this message
 *
 * Spec (JSON), ask mode:
 *   { "root": "/abs/path", "ask": "List every env var read via process.env, file:line",
 *     "readBudget": 30, "maxTurns": 20 }
 *
 * Spec (JSON), write mode, one pass:
 *   {
 *     "root": "/absolute/path/to/project",
 *     "task": "the contract: what to build, every name and signature, edge behavior",
 *     "scope": ["src/utils/money.ts"],           // the ONE file the model may write
 *     "context": ["src/types/money.ts"],         // read-only files shown to the model
 *     "assert": [                                // contract checks, fed back like compiler errors
 *       "export function formatMoney(cents: number): string",   // literal text (whitespace-tolerant)
 *       { "text": ": any", "absent": true },                    // must NOT appear
 *       { "regex": "^import .* from \"\\./types\"" }            // regex when you need one
 *     ],
 *     "verify": [["/usr/bin/python3", "-m", "py_compile", "x.py"]],  // custom gate; replaces tsc+eslint
 *     "eslintScope": ["src/utils/money.ts"],     // optional, defaults to scope
 *     "maxTokens": 4000,                         // optional floor; rarely needed, see below
 *     "allowShrink": false,                      // optional, see shrink guard
 *     "patch": false,                            // optional; unset = true when every scope file exists
 *     "review": true,                            // optional, default true
 *     "model": "my-model"                        // optional
 *   }
 *
 * Spec, several passes: replace "task"/"scope"/... with "passes": [ {...}, {...} ].
 * Passes run in order in one process, so the model loads once, and a later pass
 * can list an earlier pass's output in its own "context". A failing pass stops
 * the batch. Top-level verify/eslintScope/maxTokens/allowShrink/patch/review are
 * defaults each pass may override.
 *
 * The loop, per pass:
 *   1. boundary check      scope/context may not name auth, migrations, RLS, .server.*, entitlements
 *   2. gate pre-flight     the gate must already pass on the unchanged tree
 *   3. generate            patch mode (the default when every scope file exists): <<<EDIT>>>
 *                          SEARCH/REPLACE blocks applied to the original file (all or nothing);
 *                          full mode (a scope file is new, or "patch": false): COMPLETE files
 *                          in <<<FILE>>> blocks
 *   4. shrink guard        an edit that drops >50% of an existing file is rejected
 *   5. gate + asserts      eslint --fix (or `fix`), tsc + scoped eslint (or `verify`), then the contract checks
 *   6. self-review         a fresh model call reviews the file (a diff, in patch mode)
 *                          against the contract; findings get one fix attempt, and a fix
 *                          that fails the gate is rolled back to the verified version
 *   Steps 3–5 repeat with the errors fed back until green or retries run out. Before
 *   every call the prompt is checked against --ctx; the oldest retries are dropped
 *   from the transcript to make it fit.
 *
 * Budget: a full-file pass re-emits every file it changes (about 10 tokens per line of
 * code), so before the first call its budget is sized to hold the existing scope files whole:
 *   max(maxTokens, min(ceil(existingScopeChars / 3.2 * 1.25) + 3000, 65536))
 * A truncated reply doubles the budget (up to 65536) without spending a retry. Patch
 * passes keep maxTokens as given. Budget plus prompt must fit --ctx, or the pass is refused.
 *
 * Ask mode guards: a turn that may call tools gets a small budget
 * (--tool-turn-tokens). A turn that is cut off, makes more than 10 calls, or holds a
 * malformed call is thrown away and retried once; a second bad turn ends tool use.
 * Identical calls run once, and a repeat of an earlier call gets a short note, not
 * the result again. Two turns in a row that only repeat earlier calls end tool use.
 * At 60% of the turns the model is told how many are left.
 *
 * Output: progress on stderr (or --log FILE); the report on stdout.
 *   write:  SUMMARY: pass=<name> status=green|failed files=<path>:<N>L(<new|+a/-r>) gate=<g> attempts=<n> asserts=<k>/<n> review=<r> elapsed=<s>s
 *           REVIEW:  pass=<name> ... (only when the reviewer found something)
 *           STATUS:  green — ... | failed — <reason> ...
 *   ask:    <the answer>
 *           WARNING: ... (read budget exhausted, the answer was cut off, or the answer was
 *                    forced because the turns or the context ran out)
 *           STATUS:  answered — <n> turn(s), <k> file(s) read, ... | failed — <reason>
 *   either: STATUS: aborted — <reason>
 * Exit codes: 0 green/answered, 1 internal error, 2 failed, 3 server/model unavailable, 4 bad spec or setup.
 */

import {
  existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync, writeSync, appendFileSync,
} from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve, sep } from "node:path";

// Settings, first match wins: flag > environment > config file > detection > built-in.
//   url    --url    DELEGATE_URL    "url"    else http://127.0.0.1:8080
//   model  --model  DELEGATE_MODEL  "model"  else the only model the server lists
//          (a spec's "model" sits between --model and DELEGATE_MODEL)
//   ctx    --ctx    DELEGATE_CTX    "ctx"    else the server's /props n_ctx, else 32768
const CONFIG_PATH = process.env.DELEGATE_CONFIG
  || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "delegate-to-local", "config.json");
const FALLBACK_URL = "http://127.0.0.1:8080";
const FALLBACK_CTX = 32_768;
const PROBE_TIMEOUT_MS = 300_000; // behind llama-swap, /props loads the model first
const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_MAX_TOKENS = 8000;
// 30 was too few to map a whole module (a real app, 2026-10-05: read 30 files, still had parts to go).
// The time limit below still bounds an ask.
const DEFAULT_READ_BUDGET = 60;
// Turns are cheap (1-6 s each with the prompt prefix cached); the time limit below is what
// bounds an ask. Measured 2026-10-05: three asks on a real app all used 20 turns and were right.
const DEFAULT_MAX_TURNS = 32;
// An ask must end inside one foreground Bash call (10 min), so the caller reads its answer
// in the same turn instead of waiting for a background notice and reading a file.
const DEFAULT_ASK_SECONDS = 420;
const DEFAULT_MAX_READ_CHARS = 40_000;
const DEFAULT_MAX_FILE_BYTES = 500_000;
// One line per run. Tests point DELEGATE_USAGE_LOG at a temp file so they never
// pollute the real history.
const USAGE_LOG = process.env.DELEGATE_USAGE_LOG
  || join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "delegate-to-local", "usage.jsonl");

// Run lock, one file per server. Tests point DELEGATE_LOCK_DIR at a temp dir.
const LOCK_DIR = process.env.DELEGATE_LOCK_DIR || join(homedir(), ".cache", "delegate-to-local");
const DEFAULT_LOCK_WAIT_S = 1800;
const LOCK_POLL_MS = 2000;
const LOCK_HEARTBEAT_MS = 15_000; // the holder touches its lock file this often
const LOCK_STALE_MS = 60_000;     // an untouched lock whose pid we cannot see is stale after this
const TICKET_STALE_MS = 10_000;   // a waiter touches its queue ticket every poll

const GEN_TEMPERATURE = 0.2;
// Qwen3's thinking-mode setting. A retry that only repeats attempt 1's mistake needs some spread.
const RETRY_TEMPERATURE = 0.6;
const ERROR_CONTEXT_LINES = 3; // numbered lines shown above and below each error location on a retry
const MAX_ERROR_LOCATIONS = 10;
const SAME_ERRORS_STOP = 3;    // this many attempts in a row with the same errors end the pass
const REPEAT_TASK_AFTER_CHARS = 40_000; // files longer than this get the task repeated after them
const REPEAT_TASK_MAX_CHARS = 3000;     // a longer task is pointed back to, not repeated
const REVIEW_TEMPERATURE = 0.1;
const ASK_TEMPERATURE = 0.1;
// Qwen: near-greedy decoding can repeat without end; they suggest a presence penalty.
// Seen here as one read_file call emitted 353 times in a single turn.
const DEFAULT_PRESENCE_PENALTY = 1.0;
const DEFAULT_TOOL_TURN_TOKENS = 1000;
const MAX_TOOL_CALLS_PER_TURN = 10;
// Seen 2026-09-18/20: asks ran all 20 turns with 16-20 repeated calls. The model had
// nothing new to look up but never answered. Turns that only repeat calls end tool use.
const STALL_TURNS = 2;
// Seen 2026-10-06: a four-part ask stopped on repeats after 7 of 32 turns and 34 of 420 s, and
// answered parts 2-4 with "I had not read the files" and a NOT FOUND line. Claude then read the
// files itself. An answer with a NOT FOUND line, given with at most this fraction of the turns
// and of the time used, gets one more round of tool use.
const CONTINUE_IF_USED_UNDER = 0.5;
const TURN_NUDGE_AT = 0.6;      // fraction of the turns used before the model is told how many are left
const TURN_NUDGE_MIN_TURNS = 6; // no nudge for a run this short
const DEFAULT_GATE_TIMEOUT_S = 300;
const REVIEW_DIFF_CONTEXT = 8;
const REVIEW_MAX_TOKENS = 1500;
const REQUEST_TIMEOUT_MS = 1_800_000; // 30 min; safe because chat() streams
// Thinking models (Bonsai 2, Qwen3.x served with --reasoning on). Write mode keeps thinking: measured
// 2026-09-25, Bonsai 2 failed a parser pass and a CSV pass with it off and passed both with it on. Thinking
// counts against max_tokens, so write-mode calls get this much extra room (match the server's
// --reasoning-budget). Ask and agent mode turn thinking off per request, because thinking eats their small
// tool-turn budgets. A server that does not think ignores both.
const THINK_HEADROOM = 4096;
const MAX_ERROR_CHARS = 12_000;
// The caller reads the report in its own tokens: it gets the head of the last errors,
// which is what a contract fix needs; the log keeps them whole.
const REPORT_ERROR_CHARS = 2500;
const MAX_REVIEW_CHARS = 1500;
const CHARS_PER_TOKEN = 3.5; // rough, for the prompt-size pre-flight only
// Measured prefill (Bonsai 2 27B, 24 GB GPU): ~1000 tok/s on a short prompt, ~600 at 32k, ~267 at 131k.
// For the log estimate only.
const PREFILL_TOK_PER_SEC = 600;
const SHRINK_FLOOR = 0.5; // an edited file may not drop below this fraction of its lines
const SHRINK_MIN_LINES = 20;
const TRUNCATION_GROWTH = 2;
const MAX_BUDGET_BUMPS = 4;
const MAX_TOKEN_CEILING = 65_536;
// A full-file pass sizes its first budget to re-emit the existing scope files whole:
// ceil(chars / REEMIT_CHARS_PER_TOKEN * REEMIT_MARGIN) + REEMIT_EXTRA_TOKENS, so a re-emit
// never truncates on the first attempt. Re-emitted text runs ~430 tok/s here (speculative
// decoding drafts it from the prompt), so a big budget costs little when it is used.
const REEMIT_CHARS_PER_TOKEN = 3.2;
const REEMIT_MARGIN = 1.25;
const REEMIT_EXTRA_TOKENS = 3000;

// ---------------------------------------------------------------------------
// Logging. Progress goes to stderr, or to --log FILE. The report goes to stdout.
// ---------------------------------------------------------------------------

let logSink: (line: string) => void = (line) => console.error(line);

function log(msg: string) {
  logSink(msg);
}

function useLogFile(path: string) {
  const fd = openSync(path, "a");
  logSink = (line) => writeSync(fd, line + "\n");
}

function die(msg: string, code: number): never {
  log(`Error: ${msg}`);
  console.error(`Error: ${msg}`);
  console.log(`STATUS: aborted — ${msg.split("\n")[0]}`);
  process.exit(code);
}

// ---------------------------------------------------------------------------
// Hard boundary. Path components are tokenized (camelCase / kebab-case /
// snake_case / directory separators all split) so "authMiddleware.ts",
// "user-auth/" and "auth.server.ts" all match while "author.ts" does not.
// Only the path RELATIVE TO ROOT is inspected, so a project that merely lives
// under a directory called "authly" is not refused wholesale.
// ---------------------------------------------------------------------------

const BANNED_TOKENS = new Set([
  "migration", "migrations",
  "rls",
  "auth", "authentication", "authorization",
  "entitlement", "entitlements",
]);
const BANNED_TOKEN_PAIRS: [string, string][] = [["security", "definer"]];
const SERVER_SUFFIX_RE = /\.server\.(ts|tsx|js|jsx)$/i;

function tokenize(path: string): string[] {
  return path
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[/\\._-]+/g, " ")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function boundaryReason(root: string, absPath: string): string | null {
  const rel = relative(resolve(root), absPath);
  if (SERVER_SUFFIX_RE.test(rel)) return "matches the .server.* boundary";
  const tokens = new Set(tokenize(rel));
  for (const t of BANNED_TOKENS) {
    if (tokens.has(t)) return `contains hard-boundary keyword "${t}"`;
  }
  for (const [a, b] of BANNED_TOKEN_PAIRS) {
    if (tokens.has(a) && tokens.has(b)) return `contains hard-boundary keywords "${a} ${b}"`;
  }
  return null;
}

/** Resolves relPath under root; throws if it would escape root. */
function resolveWithinRoot(root: string, relPath: string): string {
  const abs = resolve(root, relPath.replace(/^\.\/+/, ""));
  const rootAbs = resolve(root);
  if (abs !== rootAbs && !abs.startsWith(rootAbs + sep)) {
    throw new Error(`path "${relPath}" escapes the project root`);
  }
  return abs;
}

// ---------------------------------------------------------------------------
// Spec
// ---------------------------------------------------------------------------

type AssertSpec =
  | string
  | { text: string; file?: string; absent?: boolean }
  | { regex: string; file?: string; absent?: boolean };

interface Assertion {
  kind: "text" | "regex";
  value: string;
  file?: string;
  absent: boolean;
}

interface PassSpec {
  task: string;
  scope: string[];
  context?: string[];
  eslintScope?: string[];
  /** Custom gate: argv arrays run in root, all must exit 0. Replaces tsc+eslint. */
  verify?: string[][];
  /** Formatters run after each write, before the gate; exit codes ignored. Default gate: eslint --fix. */
  fix?: string[][];
  assert?: AssertSpec[];
  maxTokens?: number;
  allowShrink?: boolean;
  /** SEARCH/REPLACE edit blocks instead of whole files, for files too big to re-emit. */
  patch?: boolean;
  review?: boolean;
  name?: string;
}

interface TaskSpec extends Partial<PassSpec> {
  root?: string;
  model?: string;
  passes?: PassSpec[];
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((s) => typeof s === "string");
}

const PASS_KEYS = ["name", "task", "scope", "context", "assert", "verify", "fix", "eslintScope", "maxTokens", "allowShrink", "patch", "review"];
const PASS_DEFAULT_KEYS = ["verify", "fix", "eslintScope", "maxTokens", "allowShrink", "patch", "review"];
const ASK_KEYS = ["ask", "root", "model", "readBudget", "maxTurns", "maxSeconds", "maxReadChars", "maxFileBytes", "maxTokens", "toolTurnTokens", "presencePenalty"];

/**
 * A misspelt key must not pass in silence: "asserts" for "assert" gives a green
 * pass with no contract checks at all.
 */
function rejectUnknownKeys(obj: object, allowed: string[], where: string): void {
  const stem = (k: string) => k.toLowerCase().replace(/[^a-z]/g, "").replace(/s$/, "");
  for (const k of Object.keys(obj)) {
    if (allowed.includes(k)) continue;
    const near = allowed.find((a) => stem(a) === stem(k));
    die(`${where}: unknown key "${k}"${near ? `. Did you mean "${near}"?` : "."} Allowed keys: ${allowed.join(", ")}`, 4);
  }
}

function normalizeAssert(a: AssertSpec, where: string): Assertion {
  if (typeof a === "string") {
    if (!a.trim()) die(`${where}: an assertion string is empty`, 4);
    return { kind: "text", value: a, absent: false };
  }
  if (!a || typeof a !== "object") die(`${where}: assertion must be a string or an object`, 4);
  const o = a as { text?: unknown; regex?: unknown; file?: unknown; absent?: unknown; pattern?: unknown };
  if (o.pattern !== undefined) {
    die(`${where}: "pattern" is no longer accepted — use {"regex": ...} for a regex or {"text": ...} for literal text`, 4);
  }
  const hasText = typeof o.text === "string" && o.text.trim() !== "";
  const hasRegex = typeof o.regex === "string" && o.regex.trim() !== "";
  if (hasText === hasRegex) die(`${where}: assertion object needs exactly one of "text" or "regex"`, 4);
  if (o.file !== undefined && typeof o.file !== "string") die(`${where}: assertion "file" must be a string`, 4);
  if (o.absent !== undefined && typeof o.absent !== "boolean") die(`${where}: assertion "absent" must be a boolean`, 4);
  if (hasRegex) {
    try {
      new RegExp(o.regex as string, "m");
    } catch (e) {
      die(`${where}: /${o.regex}/ is not a valid regex: ${(e as Error).message}`, 4);
    }
  }
  return {
    kind: hasText ? "text" : "regex",
    value: (hasText ? o.text : o.regex) as string,
    file: o.file as string | undefined,
    absent: o.absent === true,
  };
}

function validatePass(p: Partial<PassSpec>, where: string, extraKeys: string[] = []): PassSpec {
  rejectUnknownKeys(p, [...PASS_KEYS, ...extraKeys], where);
  if (typeof p.task !== "string" || !p.task.trim()) die(`${where} needs a non-empty "task" string`, 4);
  if (!isStringArray(p.scope) || p.scope.length === 0 || p.scope.some((s) => !s.trim())) {
    die(`${where} needs a non-empty "scope" array of file paths`, 4);
  }
  if (p.context !== undefined && !isStringArray(p.context)) die(`${where} "context" must be an array of file paths`, 4);
  if (p.eslintScope !== undefined && !isStringArray(p.eslintScope)) die(`${where} "eslintScope" must be an array of file paths`, 4);
  if (p.verify !== undefined) {
    const ok = Array.isArray(p.verify) && p.verify.length > 0 &&
      p.verify.every((c) => isStringArray(c) && c.length > 0);
    if (!ok) die(`${where} "verify" must be a non-empty array of argv arrays, e.g. [["/usr/bin/node","--check","x.js"]]`, 4);
  }
  if (p.fix !== undefined) {
    const ok = Array.isArray(p.fix) && p.fix.every((c) => isStringArray(c) && c.length > 0);
    if (!ok) die(`${where} "fix" must be an array of argv arrays, e.g. [["/usr/bin/ruff","format","x.py"]]`, 4);
  }
  if (p.assert !== undefined) {
    if (!Array.isArray(p.assert)) die(`${where} "assert" must be an array`, 4);
    const scope = dedupe(p.scope);
    p.assert.forEach((a, i) => {
      const n = normalizeAssert(a, `${where} assert[${i}]`);
      // The model can only write scope files, so a check on any other file can never
      // be fixed: a typo here would burn every retry on correct code.
      if (n.file !== undefined && !scope.includes(n.file.replace(/^\.\/+/, ""))) {
        die(`${where} assert[${i}]: "file" is "${n.file}", which is not in this pass's "scope" (${scope.join(", ")})`, 4);
      }
    });
  }
  if (p.maxTokens !== undefined && (typeof p.maxTokens !== "number" || p.maxTokens <= 0)) {
    die(`${where} "maxTokens" must be a positive number`, 4);
  }
  if (p.allowShrink !== undefined && typeof p.allowShrink !== "boolean") die(`${where} "allowShrink" must be a boolean`, 4);
  if (p.patch !== undefined && typeof p.patch !== "boolean") die(`${where} "patch" must be a boolean`, 4);
  if (p.review !== undefined && typeof p.review !== "boolean") die(`${where} "review" must be a boolean`, 4);
  if (p.name !== undefined && typeof p.name !== "string") die(`${where} "name" must be a string`, 4);
  return p as PassSpec;
}

function loadSpec(path: string): TaskSpec {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    die(`cannot read spec "${path}": ${(e as Error).message}`, 4);
  }
  try {
    return JSON.parse(raw!) as TaskSpec;
  } catch (e) {
    die(`spec "${path}" is not valid JSON: ${(e as Error).message}`, 4);
  }
}

/** Flattens a spec into an ordered pass list, applying top-level defaults. */
function expandPasses(spec: TaskSpec): PassSpec[] {
  if (spec.passes === undefined) return [validatePass(spec, "spec", ["root", "model"])];
  if (!Array.isArray(spec.passes) || spec.passes.length === 0) die(`"passes" must be a non-empty array`, 4);
  if (spec.task !== undefined || spec.scope !== undefined) {
    die(`spec has both "passes" and a top-level "task"/"scope" — use one or the other`, 4);
  }
  rejectUnknownKeys(spec, ["root", "model", "passes", ...PASS_DEFAULT_KEYS], "spec (top level, next to \"passes\")");
  return spec.passes.map((p, i) => validatePass({
    verify: spec.verify,
    fix: spec.fix,
    eslintScope: spec.eslintScope,
    maxTokens: spec.maxTokens,
    allowShrink: spec.allowShrink,
    patch: spec.patch,
    review: spec.review,
    ...p,
  }, `passes[${i}]`));
}

// ---------------------------------------------------------------------------
// Model server client: any OpenAI-compatible /v1/chat/completions with streaming and tools
// ---------------------------------------------------------------------------

interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

interface ToolDef {
  type: "function";
  function: { name: string; description: string; parameters: unknown };
}

interface ChatResult {
  content: string;
  toolCalls: ToolCall[];
  /** "stop" | "length" | "tool_calls" | ... — "length" means the max_tokens ceiling was hit. */
  finishReason: string | null;
  elapsedMs: number;
}

async function listModels(url: string): Promise<string[]> {
  const res = await fetch(`${url}/v1/models`, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as { data?: { id: string }[] };
  return (data.data ?? []).map((m) => m.id);
}

/**
 * Streams deliberately: a cold model load or a long prefill can go minutes
 * without a content byte, and a non-streaming request would die on the HTTP
 * client's idle timeout. Streaming keeps bytes flowing.
 */
async function chat(
  messages: ChatMessage[],
  model: string,
  maxTokens: number,
  temperature: number,
  url: string,
  tools?: ToolDef[],
  sampling: Record<string, number> = {},
  think = true,
): Promise<ChatResult> {
  const started = Date.now();
  const res = await fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model, messages, max_tokens: think ? maxTokens + THINK_HEADROOM : maxTokens, temperature, stream: true, ...sampling,
      ...(think ? {} : { chat_template_kwargs: { enable_thinking: false } }),
      ...(tools && tools.length > 0 ? { tools } : {}),
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`model server HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`);
  if (!res.body) throw new Error("the model server returned no response body");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let content = "";
  const calls = new Map<number, ToolCall>();
  let finishReason: string | null = null;
  let lastTick = Date.now();

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith("data:")) continue;
      const payload = t.slice(5).trim();
      if (payload === "[DONE]") continue;
      try {
        const j = JSON.parse(payload) as {
          choices?: {
            delta?: {
              content?: string | null;
              tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
            };
            finish_reason?: string | null;
          }[];
        };
        const c = j.choices?.[0];
        if (c?.delta?.content) content += c.delta.content;
        for (const tc of c?.delta?.tool_calls ?? []) {
          const idx = tc.index ?? 0;
          const cur = calls.get(idx) ?? { id: "", type: "function" as const, function: { name: "", arguments: "" } };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.function.name += tc.function.name;
          if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
          calls.set(idx, cur);
        }
        if (c?.finish_reason) finishReason = c.finish_reason;
      } catch {
        // partial or keepalive line
      }
    }
    if (Date.now() - lastTick > 30_000) {
      lastTick = Date.now();
      log(`    ...streaming (${content.length} chars so far)`);
    }
  }
  const toolCalls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([i, c]) => ({
    ...c, id: c.id || `call_${i}`,
  }));
  return { content, toolCalls, finishReason, elapsedMs: Date.now() - started };
}

// ---------------------------------------------------------------------------
// Response protocol: <<<FILE path>>> ... <<<END>>>
// Lenient on purpose: the model slips (drops FILE, adds a bracket, lowercases
// END) and a strict regex would throw away a good file over a typo and then
// re-roll the same slip every retry. A path outside `scope` is rejected later.
// ---------------------------------------------------------------------------

const FILE_BLOCK_RE =
  /<{3,}[ \t]*(?!(?:END|SEARCH|REPLACE|EDIT)\b)(?:FILE[ \t]+)?([^\s>]+)[ \t]*>{3,}\r?\n([\s\S]*?)\r?\n?<{3,}[ \t]*END[^>\n]*>{3,}/gi;

interface ParsedFile {
  path: string;
  content: string;
}

/** Strips an accidental markdown fence around a block body. */
function stripFence(content: string): string {
  const lines = content.split("\n");
  if (lines.length >= 2 && /^```/.test(lines[0]) && /^```\s*$/.test(lines[lines.length - 1])) {
    return lines.slice(1, -1).join("\n");
  }
  return content;
}

function parseFileBlocks(response: string): ParsedFile[] {
  const out: ParsedFile[] = [];
  for (const m of response.matchAll(FILE_BLOCK_RE)) {
    out.push({ path: m[1].trim().replace(/^\.\/+/, ""), content: stripFence(m[2]) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Patch protocol, for files too big to re-emit whole:
//   <<<EDIT path>>>  <<<SEARCH>>> old lines  <<<REPLACE>>> new lines  <<<END>>>
// Every attempt is applied to the pass's ORIGINAL file, so the model always
// sends its full set of edits and a failed attempt leaves nothing half-applied.
// SEARCH matches exactly first, then line by line ignoring trailing whitespace,
// then ignoring indentation (REPLACE is re-indented to fit). It must match once.
// ---------------------------------------------------------------------------

const EDIT_BLOCK_RE = /<{3,}[ \t]*EDIT[ \t]+([^\s>]+)[ \t]*>{3,}[ \t]*\r?\n([\s\S]*?)<{3,}[ \t]*END[^>\n]*>{3,}/gi;
const EDIT_MARKER_RE = /<{3,}[ \t]*(SEARCH|REPLACE)[ \t]*>{3,}[ \t]*(?:\r?\n)?/i;

interface ParsedEdit {
  path: string;
  search: string;
  replace: string;
}

interface PatchResponse {
  edits: ParsedEdit[];
  malformed: string[];
  /** Whole-file blocks outside the EDIT blocks (new files). */
  files: ParsedFile[];
}

function parsePatchResponse(response: string): PatchResponse {
  const edits: ParsedEdit[] = [];
  const malformed: string[] = [];
  let n = 0;
  const rest = response.replace(EDIT_BLOCK_RE, (_all, rawPath: string, body: string) => {
    n++;
    const path = rawPath.trim().replace(/^\.\/+/, "");
    // split() with a capture group interleaves the marker names: [lead, "SEARCH", s, "REPLACE", r, ...]
    const parts = body.split(new RegExp(EDIT_MARKER_RE.source, "gi"));
    const pairs: ParsedEdit[] = [];
    let ok = parts[0].trim() === "" && parts.length >= 5 && (parts.length - 1) % 4 === 0;
    for (let i = 1; ok && i < parts.length; i += 4) {
      ok = parts[i].toUpperCase() === "SEARCH" && parts[i + 2].toUpperCase() === "REPLACE";
      const section = (s: string) => stripFence(s.replace(/\r?\n$/, ""));
      if (ok) pairs.push({ path, search: section(parts[i + 1]), replace: section(parts[i + 3]) });
    }
    if (ok) edits.push(...pairs);
    else malformed.push(`EDIT block ${n} (${path}) is malformed: it needs <<<SEARCH>>>, the old lines, <<<REPLACE>>>, the new lines, then <<<END>>>.`);
    return "";
  });
  return { edits, malformed, files: parseFileBlocks(rest) };
}

function lineOf(content: string, offset: number): number {
  return content.slice(0, offset).split("\n").length;
}

function leadingSpace(s: string): string {
  return /^\s*/.exec(s)![0];
}

/** Moves REPLACE to the file's indentation when SEARCH only matched with indentation ignored. */
function reindent(replace: string[], fileLine: string, searchLine: string): string[] {
  const fi = leadingSpace(fileLine);
  const si = leadingSpace(searchLine);
  if (fi === si) return replace;
  if (fi.endsWith(si)) {
    const add = fi.slice(0, fi.length - si.length);
    return replace.map((l) => (l.trim() ? add + l : l));
  }
  if (si.endsWith(fi)) {
    const cut = si.slice(0, si.length - fi.length);
    return replace.map((l) => (l.startsWith(cut) ? l.slice(cut.length) : l));
  }
  return replace;
}

function applyEdit(content: string, search: string, replace: string): { content: string } | { error: string } {
  if (search.trim() === "") return { error: "SEARCH is empty. It must quote the existing lines to change." };

  const first = content.indexOf(search);
  if (first !== -1) {
    const offsets = [first];
    for (let at = content.indexOf(search, first + 1); at !== -1 && offsets.length < 5; at = content.indexOf(search, at + 1)) offsets.push(at);
    if (offsets.length > 1) {
      return { error: `SEARCH matches ${offsets.length === 5 ? "5 or more" : offsets.length} places (lines ${offsets.map((o) => lineOf(content, o)).join(", ")}). Add neighbouring lines so it matches exactly one.` };
    }
    let end = first + search.length;
    // Deleting whole lines: take the line break too, so no blank line is left behind.
    if (replace === "" && content[end] === "\n" && (first === 0 || content[first - 1] === "\n")) end++;
    return { content: content.slice(0, first) + replace + content.slice(end) };
  }

  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  const needle = search.split(/\r?\n/);
  while (needle.length > 1 && needle[0].trim() === "") needle.shift();
  while (needle.length > 1 && needle[needle.length - 1].trim() === "") needle.pop();
  const replaceLines = replace === "" ? [] : replace.split(/\r?\n/);
  const anchor = needle.findIndex((l) => l.trim() !== "");

  for (const [norm, fuzzyIndent] of [[(l: string) => l.trimEnd(), false], [(l: string) => l.trim(), true]] as const) {
    const have = lines.map(norm);
    const want = needle.map(norm);
    const hits: number[] = [];
    outer: for (let i = 0; i + want.length <= have.length; i++) {
      for (let j = 0; j < want.length; j++) if (have[i + j] !== want[j]) continue outer;
      hits.push(i);
    }
    if (hits.length > 1) {
      return { error: `SEARCH matches ${hits.length} places (lines ${hits.slice(0, 5).map((h) => h + 1).join(", ")}). Add neighbouring lines so it matches exactly one.` };
    }
    if (hits.length === 1) {
      const at = hits[0];
      const body = fuzzyIndent ? reindent(replaceLines, lines[at + anchor], needle[anchor]) : replaceLines;
      lines.splice(at, needle.length, ...body);
      return { content: lines.join(eol) };
    }
  }

  const probe = needle[anchor].trim();
  const near = lines.flatMap((l, i) => (l.trim() === probe ? [i] : [])).slice(0, 3);
  if (near.length === 0) {
    const c = closestLine(lines.join("\n"), needle.join("\n"));
    if (!c) return { error: `SEARCH was not found. No line in the file matches its first line:\n    ${probe}\n  Copy SEARCH exactly from the current file.` };
    const from = Math.max(0, c.n - 3);
    const to = Math.min(lines.length, c.n + Math.min(needle.length, 10) + 1);
    const window = lines.slice(from, to).map((l, k) => `${String(from + k + 1).padStart(6)}| ${l}`).join("\n");
    return { error: `SEARCH was not found. No line in the file matches its first line:\n    ${probe}\n  The most similar part of the current file:\n${window}\n  Copy SEARCH exactly from the current file.` };
  }
  const windows = near.map((i) => {
    const from = Math.max(0, i - 1);
    const to = Math.min(lines.length, i + Math.min(needle.length, 10) + 1);
    return lines.slice(from, to).map((l, k) => `${String(from + k + 1).padStart(6)}| ${l}`).join("\n");
  });
  return {
    error: `SEARCH was not found. Its first line occurs, but the lines after it differ. The current file there:\n${windows.join("\n   ...\n")}\n  Copy SEARCH exactly from these lines.`,
  };
}

interface PatchOutcome {
  files: ParsedFile[];
  errors: string[];
  rejected: string[];
}

/** Applies every edit to the original files. Any error means nothing may be written. */
function applyPatch(parsed: PatchResponse, scope: string[], baseline: Map<string, string | null>): PatchOutcome {
  const out: PatchOutcome = { files: [], errors: [...parsed.malformed], rejected: [] };
  const working = new Map<string, string>();
  parsed.edits.forEach((e, i) => {
    if (!scope.includes(e.path)) { out.rejected.push(e.path); return; }
    const current = working.get(e.path) ?? baseline.get(e.path);
    if (current == null) {
      out.errors.push(`EDIT ${i + 1} on ${e.path}: the file does not exist yet. Create it with a <<<FILE ${e.path}>>> block.`);
      return;
    }
    const r = applyEdit(current, e.search, e.replace);
    if ("error" in r) out.errors.push(`EDIT ${i + 1} on ${e.path}: ${r.error}`);
    else working.set(e.path, r.content);
  });
  for (const f of parsed.files) {
    if (scope.includes(f.path) && baseline.get(f.path) != null) {
      out.errors.push(`${f.path} already exists, so change it with EDIT blocks. Do not re-emit the whole file.`);
    } else {
      out.files.push(f);
    }
  }
  for (const [path, content] of working) out.files.push({ path, content });
  return out;
}

// ---------------------------------------------------------------------------
// Commands and the gate
// ---------------------------------------------------------------------------

interface CmdResult {
  ok: boolean;
  output: string;
}

/**
 * Never throws. A program that cannot start (a wrong path in `verify`) and one that
 * hangs (a test runner in watch mode, an endless loop in generated code) both come
 * back as a failed command, so the run still ends with a report.
 */
async function runCommand(cmd: string[], cwd: string, timeoutMs = 0): Promise<CmdResult> {
  let proc: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">>;
  try {
    proc = Bun.spawn(cmd, { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (e) {
    return { ok: false, output: `cannot run "${cmd[0]}": ${(e as Error).message}` };
  }
  const finished = Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (timeoutMs <= 0) {
    const [stdout, stderr, code] = await finished;
    return { ok: code === 0, output: (stdout + stderr).trim() };
  }
  // Raced, not awaited after the kill: a grandchild can hold the pipes open.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((r) => { timer = setTimeout(() => r(null), timeoutMs); });
  const done = await Promise.race([finished, timedOut]);
  clearTimeout(timer);
  if (done === null) {
    proc.kill("SIGKILL");
    return { ok: false, output: `timed out after ${Math.round(timeoutMs / 1000)}s and was killed. A gate must end on its own: no watch mode, no prompt for input, no endless loop. Raise --gate-timeout only when the gate is slow but correct.` };
  }
  const [stdout, stderr, code] = done;
  return { ok: code === 0, output: (stdout + stderr).trim() };
}

function hasEslintConfig(root: string): boolean {
  const candidates = [
    "eslint.config.js", "eslint.config.mjs", "eslint.config.cjs", "eslint.config.ts",
    ".eslintrc", ".eslintrc.js", ".eslintrc.cjs", ".eslintrc.json", ".eslintrc.yml", ".eslintrc.yaml",
  ];
  if (candidates.some((f) => existsSync(join(root, f)))) return true;
  const pkgPath = join(root, "package.json");
  if (existsSync(pkgPath)) {
    try {
      if (JSON.parse(readFileSync(pkgPath, "utf8")).eslintConfig) return true;
    } catch {
      // fall through
    }
  }
  return false;
}

/**
 * Runs the formatters on the scope files the model just wrote, before the gate: the
 * spec's `fix` commands, or `eslint --fix` under the default gate. A model writes code
 * that is right but not formatted the way prettier/prettier wants, and feeding those
 * errors back burned every retry on whitespace. Exit codes are ignored: whatever
 * the fix leaves broken, the gate reports. Returns the files it changed.
 */
async function autoFix(root: string, pass: PassSpec, scope: string[], eslintTargets: string[], timeoutMs: number): Promise<string[]> {
  const cmds = pass.fix ?? (pass.verify || !hasEslintConfig(root) ? [] : (() => {
    const files = eslintTargets.filter((p) => scope.includes(p) && existsSync(resolveWithinRoot(root, p)));
    return files.length > 0 ? [["bunx", "eslint", "--fix", "--no-error-on-unmatched-pattern", ...files]] : [];
  })());
  if (cmds.length === 0) return [];
  const before = new Map<string, string | null>();
  for (const p of scope) {
    const abs = resolveWithinRoot(root, p);
    before.set(p, existsSync(abs) ? await readFile(abs, "utf8") : null);
  }
  for (const cmd of cmds) {
    const r = await runCommand(cmd, root, timeoutMs);
    if (!r.ok && /^cannot run /.test(r.output)) log(`  fix: ${r.output.split("\n")[0]}`);
  }
  const changed: string[] = [];
  for (const [p, body] of before) {
    const abs = resolveWithinRoot(root, p);
    const now = existsSync(abs) ? await readFile(abs, "utf8") : null;
    if (now !== body) changed.push(p);
  }
  if (changed.length > 0) log(`  ${pass.fix ? "fix" : "eslint --fix"} changed: ${changed.join(", ")}`);
  return changed;
}

/** Runs the gate and returns the failing sections (empty means green). */
async function runGate(root: string, pass: PassSpec, eslintTargets: string[], quiet: boolean, timeoutMs: number): Promise<string[]> {
  const failures: string[] = [];
  // eslint and most test runners print absolute paths; relative ones cost the model
  // and the caller a long prefix on every error line.
  const rel = (out: string) => truncate(out.split(resolve(root) + sep).join(""), MAX_ERROR_CHARS);
  if (pass.verify) {
    for (const cmd of pass.verify) {
      if (!quiet) log(`  running ${cmd.join(" ")}`);
      const r = await runCommand(cmd, root, timeoutMs);
      if (!r.ok) failures.push(`--- ${cmd.join(" ")} ---\n${rel(r.output)}`);
    }
    return failures;
  }
  if (!quiet) log("  running tsc --noEmit");
  const tsc = await runCommand(["bunx", "tsc", "--noEmit"], root, timeoutMs);
  // A TypeScript project without an eslint config gets tsc alone, not a refusal.
  const existing = hasEslintConfig(root) ? eslintTargets.filter((p) => existsSync(resolveWithinRoot(root, p))) : [];
  if (!quiet && existing.length > 0) log(`  running eslint on ${existing.length} file(s)`);
  const eslint = existing.length > 0
    ? await runCommand(["bunx", "eslint", "--no-error-on-unmatched-pattern", ...existing], root, timeoutMs)
    : { ok: true, output: "" };
  if (!tsc.ok) failures.push(`--- tsc --noEmit ---\n${rel(tsc.output)}`);
  if (!eslint.ok) failures.push(`--- eslint ---\n${rel(eslint.output)}`);
  return failures;
}

const TSC_ERROR_RE = /^(\S[^(\n]*?)\(\d+,\d+\): (error TS\d+: .*)$/;
const sansNumbers = (s: string) => s.replace(/\d+/g, "#");

/** tsc's errors in a gate section, each with its indented continuation lines. */
function tscErrors(body: string): { path: string; key: string; text: string }[] {
  const out: { path: string; key: string; text: string }[] = [];
  for (const line of body.split("\n")) {
    const m = TSC_ERROR_RE.exec(line);
    if (m) out.push({ path: m[1], key: `${m[1]}: ${m[2]}`, text: line });
    else if (out.length > 0 && /^\s/.test(line)) out[out.length - 1].text += `\n${line}`;
  }
  return out;
}

/**
 * The gate sections minus what already failed before the change (`before`, the pre-flight).
 * A tsc error counts when it is new (compared without line and column, as a multiset) or in
 * a file in `touched`; any other section counts unless it reads as before, numbers aside.
 * ponytail: both sides are truncated to MAX_ERROR_CHARS, so in a project with pages of old
 * errors, fixing early ones can bring later old ones into view as "new".
 */
function newGateErrors(before: string[], after: string[], touched: Set<string>): { failures: string[]; leftOut: number; leftOutFiles: string[] } {
  const known = new Map<string, number>();
  for (const s of before) for (const e of tscErrors(s)) known.set(e.key, (known.get(e.key) ?? 0) + 1);
  const failures: string[] = [];
  const files = new Set<string>();
  let leftOut = 0;
  for (const section of after) {
    const [header, ...rest] = section.split("\n");
    const errs = tscErrors(rest.join("\n"));
    if (errs.length === 0) {
      if (before.some((b) => sansNumbers(b) === sansNumbers(section))) {
        leftOut++;
        for (const p of errorLocations(section).keys()) files.add(p);
      } else {
        failures.push(section);
      }
      continue;
    }
    const kept = errs.filter((e) => {
      const n = known.get(e.key) ?? 0;
      if (touched.has(e.path) || n === 0) return true;
      known.set(e.key, n - 1);
      files.add(e.path);
      return false;
    });
    const old = errs.length - kept.length;
    leftOut += old;
    if (kept.length > 0) {
      failures.push(`${header}\n${kept.map((e) => e.text).join("\n")}` +
        (old > 0 ? `\n(${old} more error(s) from before your change, in files you did not change, are left out.)` : ""));
    }
  }
  return { failures, leftOut, leftOutFiles: [...files].sort() };
}

function gateLabel(pass: PassSpec, root: string): string {
  if (!pass.verify) return hasEslintConfig(root) ? "tsc+eslint" : "tsc";
  return [...new Set(pass.verify.map((c) => c[0].split("/").pop() ?? c[0]))].join("+");
}

// ---------------------------------------------------------------------------
// Contract assertions. Literal text is matched with all whitespace removed and
// trailing commas before ) ] } dropped, so a signature the model wrapped onto
// two lines still matches while a wrong name or type still fails. A regex is
// tried strictly first, then with the same whitespace tolerance.
// ---------------------------------------------------------------------------

interface AssertOutcome {
  total: number;
  matched: number;
  failures: string[];
}

function squash(s: string): string {
  return s.replace(/\s+/g, "").replace(/,(?=[)\]}])/g, "");
}

/**
 * An assert's text, squashed like the file and without a trailing comma: squash() drops
 * the file's comma before a closing bracket, so "paidAt: x ?? null," on an object's last
 * property could otherwise never match.
 */
function squashAssert(s: string): string {
  const q = squash(s);
  return q.length > 1 ? q.replace(/,$/, "") : q;
}

function assertionHits(a: Assertion, body: string): boolean {
  if (a.kind === "text") return squash(body).includes(squashAssert(a.value));
  if (new RegExp(a.value, "m").test(body)) return true;
  try {
    return new RegExp(a.value.replace(/ /g, ""), "m").test(squash(body));
  } catch {
    return false;
  }
}

function describeAssertion(a: Assertion): string {
  const what = a.kind === "text" ? `\`${a.value}\`` : `/${a.value}/`;
  const where = a.file ? ` in ${a.file}` : "";
  if (a.absent) return `must NOT contain${where}: ${what}`;
  return a.kind === "text" ? `must contain verbatim${where}: ${what}` : `must match regex${where}: ${what}`;
}

async function checkAsserts(root: string, asserts: Assertion[], scope: string[]): Promise<AssertOutcome> {
  if (asserts.length === 0) return { total: 0, matched: 0, failures: [] };
  const cache = new Map<string, string>();
  const read = async (rel: string): Promise<string> => {
    if (!cache.has(rel)) {
      const abs = resolveWithinRoot(root, rel);
      cache.set(rel, existsSync(abs) ? await readFile(abs, "utf8") : "");
    }
    return cache.get(rel)!;
  };

  const failures: string[] = [];
  let matched = 0;
  for (const a of asserts) {
    const targets = a.file ? [a.file] : scope;
    let hitIn = "";
    for (const t of targets) {
      if (assertionHits(a, await read(t))) { hitIn = t; break; }
    }
    const hit = hitIn !== "";
    if (a.absent ? !hit : hit) {
      matched++;
    } else if (a.absent) {
      failures.push(`FORBIDDEN: ${hitIn} contains ${a.kind === "text" ? "the text" : "text matching the regex"} ${a.kind === "text" ? `\`${a.value}\`` : `/${a.value}/`}. Remove every occurrence.`);
    } else if (a.kind === "text") {
      let near = "";
      for (const t of targets) {
        const c = closestLine(await read(t), a.value);
        if (c) { near = `\n  The closest line is ${t}:${c.n}:\n  ${c.line}`; break; }
      }
      failures.push(`REQUIRED: ${targets.join(" or ")} must contain this text verbatim and does not:\n  ${a.value}${near}`);
    } else {
      failures.push(`REQUIRED: ${targets.join(" or ")} must contain text matching the regex /${a.value}/ and does not.`);
    }
  }
  return { total: asserts.length, matched, failures };
}

/** The line of `body` sharing the most identifiers with `text`, when it shares enough to be a near miss. */
function closestLine(body: string, text: string): { n: number; line: string } | null {
  const words = new Set(text.match(/[A-Za-z_$][\w$]+/g) ?? []);
  let best = { n: 0, line: "", score: 0 };
  body.split("\n").forEach((line, i) => {
    const seen = new Set(line.match(/[A-Za-z_$][\w$]+/g) ?? []);
    let score = 0;
    for (const w of words) if (seen.has(w)) score++;
    if (score > best.score) best = { n: i + 1, line, score };
  });
  return best.score >= Math.max(2, Math.ceil(words.size / 2)) ? { n: best.n, line: best.line.trim() } : null;
}

/** path -> line numbers, from tsc `p(l,c)`, eslint's file header + `l:c`, Python's `File "p", line l`, and `p:l[:c]`. */
function errorLocations(text: string): Map<string, number[]> {
  const out = new Map<string, number[]>();
  const add = (p: string, l: number) => {
    const rel = p.replace(/^\.\/+/, "");
    const ls = out.get(rel) ?? [];
    if (!ls.includes(l)) ls.push(l);
    out.set(rel, ls);
  };
  let header: string | null = null;
  for (const line of text.split("\n")) {
    let m: RegExpExecArray | null;
    if ((m = /^(\S[^(\n]*?)\((\d+),\d+\): error/.exec(line))) { add(m[1], Number(m[2])); continue; }
    if (/^[^\s:]+\.\w+$/.test(line)) { header = line; continue; }
    if (header && (m = /^\s+(\d+):\d+\s+(error|warning)\b/.exec(line))) { add(header, Number(m[1])); continue; }
    if (!line.trim()) header = null;
    if ((m = /File "([^"]+)", line (\d+)/.exec(line))) add(m[1], Number(m[2]));
    for (const g of line.matchAll(/([\w@.\/-]+\.\w+):(\d+)(?::\d+)?/g)) add(g[1], Number(g[2]));
  }
  return out;
}

/** Project files named by `errorLocations`, as relative paths that exist (no node_modules). */
function errorFiles(root: string, text: string): string[] {
  return [...errorLocations(text).keys()].filter((p) => {
    if (p.includes("node_modules")) return false;
    try {
      const abs = resolveWithinRoot(root, p);
      return existsSync(abs) && statSync(abs).isFile();
    } catch {
      return false;
    }
  });
}

/**
 * The numbered lines around each error, as the files are on disk now. Gate errors point
 * at the patched file, which in patch mode the model has never seen; this shows it what
 * its own edit did there. A file outside scope is labelled read-only.
 */
async function errorContext(root: string, text: string, scope: string[]): Promise<string> {
  const locations = errorLocations(text);
  const inScope = new Set(scope.map((p) => resolveWithinRoot(root, p)));
  const sections: string[] = [];
  let shown = 0;
  for (const p of errorFiles(root, text)) {
    if (shown >= MAX_ERROR_LOCATIONS) break;
    const abs = resolveWithinRoot(root, p);
    const body = (await readFile(abs, "utf8")).split("\n");
    const lines = locations.get(p)!.filter((l) => l >= 1 && l <= body.length).sort((a, b) => a - b).slice(0, MAX_ERROR_LOCATIONS - shown);
    if (lines.length === 0) continue;
    shown += lines.length;
    const windows: [number, number][] = [];
    for (const l of lines) {
      const from = Math.max(1, l - ERROR_CONTEXT_LINES);
      const to = Math.min(body.length, l + ERROR_CONTEXT_LINES);
      const last = windows[windows.length - 1];
      if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
      else windows.push([from, to]);
    }
    const shownLines = windows
      .map(([from, to]) => body.slice(from - 1, to).map((l, i) => `${String(from + i).padStart(6)}| ${l}`).join("\n"))
      .join("\n   ...\n");
    const label = inScope.has(abs)
      ? `${p}, as it is now with your edits`
      : `${p}: outside your scope, read-only. Your change broke this use; keep the API it relies on`;
    sections.push(`--- ${label} ---\n${shownLines}`);
  }
  return sections.length > 0 ? `\n\nThe lines around each error:\n\n${sections.join("\n\n")}` : "";
}

// ---------------------------------------------------------------------------
// Self-review: a fresh conversation judges the file against the contract.
// ---------------------------------------------------------------------------

const REVIEW_SYSTEM = [
  "You are a strict senior code reviewer. Judge ONLY whether the code meets the task contract.",
  "",
  "Reply with exactly the single word OK when every requirement is met and you see no real defect.",
  "Otherwise reply with a numbered list of at most 5 concrete defects. Each item names the file and",
  "line, says what is wrong, and says what the contract requires instead.",
  "",
  "Report only real defects: a contract requirement not met, an edge case the contract names that is",
  "not handled, wrong arithmetic or index math, a name or signature that differs from the contract,",
  "or a change the task did not ask for. Ignore style, formatting, naming taste, comments, and",
  "hypothetical improvements. Never rewrite the code. Never reply with anything but OK or the list.",
  "",
  "Read each requirement's scope exactly: a rule for one case says nothing about the other cases",
  "(\"when there are up to three, use X\" leaves more than three as it was). When a requirement can",
  "be read two ways and the code follows one of them, it is not a defect.",
].join("\n");

function numbered(content: string): string {
  return content.replace(/\n$/, "").split("\n").map((l, i) => `${String(i + 1).padStart(4)}| ${l}`).join("\n");
}

/**
 * Returns null when the reviewer is satisfied, else its findings. `sections` are
 * the numbered files, or in patch mode unified diffs, so a huge file is not re-sent.
 */
async function reviewFiles(
  task: string,
  checks: string[],
  sections: string[],
  opts: RunOptions,
): Promise<string | null> {
  const user = [
    `Task contract:\n${task}`,
    checks.length > 0 ? `Contract checks (already verified mechanically):\n${checks.map((c) => `- ${c}`).join("\n")}` : "",
    ...sections,
  ].filter(Boolean).join("\n\n");
  const messages: ChatMessage[] = [{ role: "system", content: REVIEW_SYSTEM }, { role: "user", content: user }];
  if (transcriptTokens(messages) + REVIEW_MAX_TOKENS > opts.ctx) {
    throw new Error(`review prompt ~${transcriptTokens(messages)} tok does not fit the ${opts.ctx} tok context`);
  }
  const r = await chat(messages, opts.model, REVIEW_MAX_TOKENS, REVIEW_TEMPERATURE, opts.url);
  const text = r.content.trim();
  log(`  review: ${Math.round(r.elapsedMs / 1000)}s, ${text.length} chars`);
  if (text === "" || /^(ok\b|no (real )?(defects?|issues?|problems?)|looks good|lgtm)/i.test(text)) return null;
  return truncate(text, MAX_REVIEW_CHARS);
}

// ---------------------------------------------------------------------------
// Diff, via the system `diff` binary
// ---------------------------------------------------------------------------

async function unifiedDiff(workDir: string, relPath: string, before: string | null, after: string, context = 3): Promise<string> {
  const oldFile = before === null ? "/dev/null" : join(workDir, "old");
  const newFile = join(workDir, "new");
  if (before !== null) await writeFile(oldFile, before);
  await writeFile(newFile, after);
  const { output } = await runCommand([
    "diff", `-U${context}`,
    "--label", before === null ? "/dev/null" : `a/${relPath}`,
    "--label", `b/${relPath}`,
    oldFile, newFile,
  ], workDir);
  return output;
}

function diffCounts(d: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of d.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  return { added, removed };
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max) + `\n...[truncated, ${s.length - max} more chars]`;
}

function countLines(s: string): number {
  return s === "" ? 0 : s.replace(/\n$/, "").split("\n").length;
}

function estimateTokens(s: string): number {
  return Math.ceil(s.length / CHARS_PER_TOKEN);
}

function transcriptTokens(messages: ChatMessage[]): number {
  return messages.reduce((n, m) => n + estimateTokens((m.content ?? "") + (m.tool_calls ? JSON.stringify(m.tool_calls) : "")), 0);
}

/**
 * Makes a write-mode transcript fit before a call: [system, task, (reply, feedback)*].
 * Every reply re-sends the complete change, so the oldest exchanges are safe to drop.
 * Returns false when even the shortest transcript does not fit.
 */
function fitTranscript(messages: ChatMessage[], budget: number, ctx: number): boolean {
  let dropped = 0;
  while (transcriptTokens(messages) + budget > ctx && messages.length > 4) {
    messages.splice(2, 2);
    dropped++;
  }
  if (dropped > 0) log(`  dropped the ${dropped} oldest attempt(s) from the transcript to fit the ${ctx} tok context`);
  return transcriptTokens(messages) + budget <= ctx;
}

function dedupe(paths: string[]): string[] {
  return [...new Set(paths.map((s) => s.replace(/^\.\/+/, "")))];
}

// ---------------------------------------------------------------------------
// One pass
// ---------------------------------------------------------------------------

interface FileReport {
  path: string;
  lines: number;
  isNew: boolean;
  added: number;
  removed: number;
}

interface PassResult {
  name: string;
  green: boolean;
  attempts: number;
  files: FileReport[];
  asserts: AssertOutcome;
  gate: string;
  review: string;
  reviewNotes: string;
  elapsedMs: number;
  lastErrors: string;
  note: string;
  /** Resolved edit mode: the spec's "patch", else true when every scope file exists. */
  patch: boolean;
  /** Why each attempt was sent back (no-blocks, edit, shrink, scope, gate, assert, gate+assert), for the usage log. */
  kinds: string[];
  /** Gate errors from before the pass, outside its scope, still there and not counted. */
  leftOut: { count: number; files: string[] };
}

interface RunOptions {
  root: string;
  url: string;
  model: string;
  maxRetries: number;
  maxTokens: number;
  ctx: number;
  review: boolean;
  gateTimeoutMs: number;
  workDir: string;
}

interface ApplyOutcome {
  accepted: string[];
  rejected: string[];
  shrunk: string[];
  boundary: string | null;
}

/** Writes the in-scope files from a model response to disk, with the guards. */
async function applyResponse(
  files: ParsedFile[],
  scope: string[],
  baseline: Map<string, string | null>,
  allowShrink: boolean,
  root: string,
): Promise<ApplyOutcome> {
  const out: ApplyOutcome = { accepted: [], rejected: [], shrunk: [], boundary: null };
  for (const f of files) {
    if (!scope.includes(f.path)) { out.rejected.push(f.path); continue; }
    let abs: string;
    try {
      abs = resolveWithinRoot(root, f.path);
    } catch {
      out.rejected.push(f.path);
      continue;
    }
    const reason = boundaryReason(root, abs);
    if (reason) { out.boundary = `${f.path} (${reason})`; return out; }

    const content = f.content.endsWith("\n") ? f.content : f.content + "\n";
    const before = baseline.get(f.path);
    if (!allowShrink && before) {
      const beforeLines = countLines(before);
      const afterLines = countLines(content);
      if (beforeLines >= SHRINK_MIN_LINES && afterLines < beforeLines * SHRINK_FLOOR) {
        out.shrunk.push(`${f.path}: ${beforeLines} lines -> ${afterLines} lines`);
        continue;
      }
    }
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
    out.accepted.push(f.path);
  }
  return out;
}

async function readScope(root: string, scope: string[]): Promise<ParsedFile[]> {
  const out: ParsedFile[] = [];
  for (const p of scope) {
    const abs = resolveWithinRoot(root, p);
    if (existsSync(abs)) out.push({ path: p, content: await readFile(abs, "utf8") });
  }
  return out;
}

async function runPass(
  pass: PassSpec,
  opts: RunOptions,
  baselineAll: Map<string, string | null>,
  /** "run": a failing pre-flight refuses the pass. "skip": the previous pass left this gate green.
   *  "after-pass": an earlier pass of this batch changed the tree, so a failure may be the very
   *  thing this pass fixes (code first, then its tests); only a gate that cannot run refuses. */
  preflight: "run" | "skip" | "after-pass",
): Promise<PassResult> {
  const { root } = opts;
  const started = Date.now();
  const scope = dedupe(pass.scope);
  const context = dedupe(pass.context ?? []);
  const eslintTargets = dedupe(pass.eslintScope ?? pass.scope);
  const asserts = (pass.assert ?? []).map((a, i) => normalizeAssert(a, `assert[${i}]`));
  const name = pass.name ?? scope[0];
  const gate = gateLabel(pass, root);
  const reviewOn = opts.review && pass.review !== false;

  const result: PassResult = {
    name, green: false, attempts: 0, files: [],
    asserts: { total: asserts.length, matched: 0, failures: [] },
    gate, review: reviewOn ? "skipped" : "off", reviewNotes: "",
    elapsedMs: 0, lastErrors: "", note: "", patch: pass.patch === true, kinds: [], leftOut: { count: 0, files: [] },
  };
  const finish = (): PassResult => {
    result.elapsedMs = Date.now() - started;
    return result;
  };

  // --- Boundary check on the declared scope/context, before any network call.
  const violations: string[] = [];
  for (const p of [...scope, ...context]) {
    try {
      const reason = boundaryReason(root, resolveWithinRoot(root, p));
      if (reason) violations.push(`  ${p} — ${reason}`);
    } catch (e) {
      violations.push(`  ${p} — ${(e as Error).message}`);
    }
  }
  if (violations.length > 0) {
    log(`[${name}] refusing: scope/context touches a hard-boundary path\n${violations.join("\n")}`);
    result.note = "boundary violation";
    result.lastErrors = violations.join("\n");
    return finish();
  }

  // --- A context file that is not there is a typo, and the model would then guess
  //     the names the contract told it to copy. Checked per pass, not at load, because
  //     a later pass may list an earlier pass's output.
  const missing = context.filter((p) => {
    const abs = resolveWithinRoot(root, p);
    return !existsSync(abs) || !statSync(abs).isFile();
  });
  if (missing.length > 0) {
    log(`[${name}] refusing: context file(s) not found under ${root}: ${missing.join(", ")}`);
    result.note = "context file not found";
    result.lastErrors = `Not a file under ${root}:\n${missing.map((p) => `  ${p}`).join("\n")}\nFix the path in "context", or remove it.`;
    return finish();
  }

  // --- Snapshot the scope files, for the shrink guard and the diff.
  const baseline = new Map<string, string | null>();
  for (const p of scope) {
    const abs = resolveWithinRoot(root, p);
    const body = existsSync(abs) ? await readFile(abs, "utf8") : null;
    baseline.set(p, body);
    if (!baselineAll.has(p)) baselineAll.set(p, body);
  }

  // --- Mode. Unset "patch" means edit blocks when every scope file already exists and
  //     whole files when one is new. Measured 2026-09-30 on Bonsai 2 27B: patch mode was exact
  //     on the first attempt at 723, 1495 and 2689 lines and 1.3-1.7x faster than a re-emit,
  //     and a re-emit of 2689 lines quietly changed untouched code in 2 runs of 2.
  const newFiles = scope.filter((p) => baseline.get(p) == null);
  const patch = pass.patch ?? newFiles.length === 0;
  result.patch = patch;
  const why = pass.patch !== undefined ? `"patch": ${pass.patch} in the spec`
    : newFiles.length === 0 ? `all ${scope.length} scope file(s) exist`
    : `${newFiles.join(", ")} ${newFiles.length === 1 ? "is" : "are"} new`;
  log(`[${name}] mode: ${patch ? "patch" : "full"} (${why})`);

  // --- Gate pre-flight on the UNCHANGED tree.
  let known: string[] = [];
  const gateErrors = async () => {
    const run = newGateErrors(known, await runGate(root, pass, eslintTargets, false, opts.gateTimeoutMs), new Set(scope));
    result.leftOut = { count: run.leftOut, files: run.leftOutFiles };
    return run.failures;
  };
  if (preflight === "skip") {
    log(`[${name}] gate pre-flight skipped (previous pass left the tree green)`);
  } else {
    const preFailures = await runGate(root, pass, eslintTargets, true, opts.gateTimeoutMs);
    log(`[${name}] gate pre-flight (${gate}): ${preFailures.length === 0 ? "clean" : "FAILING"}`);
    const unrunnable = preFailures.some((f) => /\n(cannot run "|timed out after \d+s)/.test(f));
    if (preFailures.length > 0 && preflight === "after-pass" && !unrunnable) {
      log(`  the gate fails after the earlier pass(es) of this batch; continuing, since this pass may be what fixes it`);
    } else if (unrunnable) {
      log(`[${name}] refusing: the gate cannot run on the unchanged tree.\n\n${truncate(preFailures.join("\n\n"), MAX_ERROR_CHARS)}`);
      result.note = "gate cannot run";
      result.lastErrors = truncate(preFailures.join("\n\n"), MAX_ERROR_CHARS);
      return finish();
    } else if (preFailures.length > 0) {
      // The baseline, as in agent mode: only new errors, or errors in scope files, count. A
      // test-first pass and a new file the project already imports need no flag any more.
      known = preFailures;
      log(`  the gate already fails; those errors are the baseline (only new ones, or ones in scope files, count)`);
    }
  }

  // --- Prompts.
  const formatRules = patch
    ? [
      "These files are large, so never re-emit an existing file whole. Respond ONLY with edit blocks,",
      "one per change, in exactly this format:",
      "",
      "<<<EDIT relative/path/to/file>>>",
      "<<<SEARCH>>>",
      "the existing lines to change, copied exactly from the current file",
      "<<<REPLACE>>>",
      "the lines that take their place",
      "<<<END>>>",
      "",
      "Rules:",
      `- Only these files may be edited: ${scope.join(", ")}`,
      "- Never emit any other file path, even a related one.",
      "- SEARCH is copied character for character from the current file, indentation included, and must",
      "  match exactly ONE place. When those lines also occur elsewhere, add a neighbouring unchanged line.",
      "- Keep each SEARCH short: the lines that change plus at most 2 unchanged lines around them.",
      "- Blocks apply in order. A later block sees the file as the earlier blocks left it.",
      "- To delete lines, leave REPLACE empty. To insert, SEARCH for the line just before the insertion",
      "  point and repeat that line at the top of REPLACE, followed by the new lines.",
      "- To create a scope file that does not exist yet, use <<<FILE relative/path>>>, its complete",
      "  contents, and <<<END>>> instead.",
      "- No text outside the blocks: no explanations, no markdown fences.",
    ]
    : [
      "Respond ONLY with one block per file you create or modify, in exactly this format:",
      "",
      "<<<FILE relative/path/to/file.ts>>>",
      "...complete file contents...",
      "<<<END>>>",
      "",
      "Rules:",
      `- Only these files may be created or edited: ${scope.join(", ")}`,
      "- Never emit any other file path, even a related one.",
      "- Emit the COMPLETE contents of each file you touch, never a diff or a partial snippet.",
      "- When editing an existing file, keep every part you were not asked to change, byte for byte.",
      "- If a scope file needs no change, omit its block entirely.",
      "- No text outside the blocks: no explanations, no markdown fences.",
    ];
  const systemPrompt = [
    "You are a senior engineer making one scoped code change. Follow the task contract exactly:",
    "implement everything it asks for, add nothing it does not ask for, and match every name and",
    "signature it gives character for character.",
    "",
    ...formatRules,
  ].join("\n");

  const checks = asserts.map(describeAssertion);
  const contextSections: string[] = [];
  for (const p of context) {
    contextSections.push(`--- Read-only context: ${p} ---\n${await readFile(resolveWithinRoot(root, p), "utf8")}`);
  }
  const scopeSections = scope.map((p) => {
    const existing = baseline.get(p);
    if (existing == null) return `--- ${p} does not exist yet (create it) ---`;
    return `--- Current contents of ${p} (${patch ? "change it with EDIT blocks" : "edit this"}) ---\n${existing}`;
  });
  // After tens of thousands of tokens of files, the task is far behind the point where the
  // reply starts. Repeat it (or, when long, point back to it) just before that point.
  const fileChars = [...contextSections, ...scopeSections].reduce((n, x) => n + x.length, 0);
  const reminder = fileChars < REPEAT_TASK_AFTER_CHARS ? ""
    : pass.task.length <= REPEAT_TASK_MAX_CHARS ? `Now make the change. The task again:\n${pass.task}`
    : "Now make the change: every numbered part of the Task at the top, nothing more.";
  const userPrompt = [
    `Task:\n${pass.task}`,
    checks.length > 0 ? `Contract checks (run automatically on your output):\n${checks.map((c) => `- ${c}`).join("\n")}` : "",
    ...contextSections,
    ...scopeSections,
    reminder,
  ].filter(Boolean).join("\n\n");

  // --- Budget. A full-file reply re-emits every file it changes, so a budget sized for
  //     the change alone truncates and each bump re-pays the prompt. Size it up front
  //     from the existing scope files; a configured maxTokens is a floor, never lowered.
  const configured = pass.maxTokens ?? opts.maxTokens;
  let maxTokens = configured;
  if (!patch) {
    const existingChars = [...baseline.values()].reduce((n, body) => n + (body?.length ?? 0), 0);
    const needed = Math.ceil(existingChars / REEMIT_CHARS_PER_TOKEN * REEMIT_MARGIN) + REEMIT_EXTRA_TOKENS;
    maxTokens = Math.max(configured, Math.min(needed, MAX_TOKEN_CEILING));
    if (maxTokens > configured) {
      log(`  budget auto-sized ${configured} -> ${maxTokens} tok to re-emit ${existingChars} chars of existing scope${needed > MAX_TOKEN_CEILING ? ` (capped at ${MAX_TOKEN_CEILING})` : ""}`);
    }
  }

  // --- Prompt-size pre-flight. Prefill is paid before the first output token.
  const promptTokens = estimateTokens(systemPrompt + userPrompt);
  log(`  prompt ~${promptTokens} tok (~${Math.round(promptTokens / PREFILL_TOK_PER_SEC)}s prefill), budget ${maxTokens} tok`);
  if (promptTokens + maxTokens > opts.ctx) {
    log(`[${name}] refusing: prompt ~${promptTokens} tok + budget ${maxTokens} tok exceeds the ${opts.ctx} tok context ceiling. Trim "context"${patch ? "" : ", split the scope across passes, or use patch mode"}.`);
    result.note = "prompt exceeds context ceiling";
    return finish();
  }

  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt },
  ];
  const totalAttempts = 1 + opts.maxRetries;
  const touched = new Set<string>();
  let budgetBumps = 0;
  let lastSignature = "";
  let sameErrors = 0;   // attempts in a row with the same errors
  let outsideOnly = 0;  // attempts in a row whose gate errors were all outside scope
  const reemit = patch
    ? `Re-emit the COMPLETE set of EDIT blocks: every change the task needs, not only the fixes. They are applied to the ORIGINAL file shown in the first message, not to your earlier attempt. Only touch: ${scope.join(", ")}.`
    : `Re-emit the COMPLETE corrected contents of every file that needs to change, using the same <<<FILE path>>> / <<<END>>> format. Only touch: ${scope.join(", ")}.`;
  /** A reply as full file contents to write, or as errors to feed back. */
  const extract = (text: string): PatchOutcome =>
    patch ? applyPatch(parsePatchResponse(text), scope, baseline) : { files: parseFileBlocks(text), errors: [], rejected: [] };

  // --- Generate / gate / retry.
  for (let attempt = 1; attempt <= totalAttempts; attempt++) {
    result.attempts = attempt;
    if (!fitTranscript(messages, maxTokens, opts.ctx)) {
      result.note = "prompt exceeds context ceiling";
      result.lastErrors = `prompt ~${transcriptTokens(messages)} tok + budget ${maxTokens} tok does not fit the ${opts.ctx} tok context, even with the earlier attempts dropped`;
      log(`[${name}] refusing: ${result.lastErrors}`);
      break;
    }
    log(`[${name}] attempt ${attempt}/${totalAttempts}: requesting ${opts.model} (budget ${maxTokens})`);
    let response: ChatResult;
    try {
      response = await chat(messages, opts.model, maxTokens, attempt === 1 ? GEN_TEMPERATURE : RETRY_TEMPERATURE, opts.url);
    } catch (e) {
      log(`  model server request failed: ${(e as Error).message}`);
      result.note = "model server request failed";
      result.lastErrors = (e as Error).message;
      break;
    }
    // No tok/s here: the wall time includes prefill and thinking, so a rate would mislead.
    log(`  ${Math.round(response.elapsedMs / 1000)}s, ${response.content.length} chars out, finish=${response.finishReason ?? "?"}`);

    if (response.finishReason === "length") {
      // A truncated reply is not kept in the transcript: it would inflate the
      // prompt and teach the model that half a file is acceptable. A budget set
      // too low is the caller's mistake, so the bump does not cost a retry.
      const room = opts.ctx - transcriptTokens(messages);
      const grown = Math.min(maxTokens * TRUNCATION_GROWTH, MAX_TOKEN_CEILING, room);
      if (grown <= maxTokens || budgetBumps >= MAX_BUDGET_BUMPS) {
        result.note = `still truncated at ${maxTokens} tokens after ${budgetBumps} budget bump(s) — split the work into smaller passes${patch ? "" : ", or use patch mode"}`;
        result.lastErrors = result.note;
        break;
      }
      budgetBumps++;
      log(`  hit the ${maxTokens} token ceiling; raising budget to ${grown} (bump ${budgetBumps}/${MAX_BUDGET_BUMPS}, not a retry)`);
      maxTokens = grown;
      attempt--;
      continue;
    }

    messages.push({ role: "assistant", content: response.content });
    const extracted = extract(response.content);
    if (extracted.files.length === 0 && extracted.errors.length === 0 && extracted.rejected.length === 0) {
      result.kinds.push("no-blocks");
      const excerpt = response.content.trim().replace(/\s+/g, " ").slice(0, 400);
      log(`  no ${patch ? "<<<EDIT ...>>>" : "<<<FILE ...>>>"} blocks in the response (${response.content.length} chars); it began: ${excerpt || "(empty)"}`);
      messages.push({
        role: "user",
        content: patch
          ? `Your response contained no usable edit block. Re-emit it with the markers written EXACTLY like this, ` +
            `each with exactly three angle brackets:\n\n<<<EDIT ${scope[0]}>>>\n<<<SEARCH>>>\n...existing lines...\n<<<REPLACE>>>\n...new lines...\n<<<END>>>`
          : `Your response contained no usable file block. Re-emit it with the markers written EXACTLY like this, ` +
            `including the word FILE and exactly three angle brackets:\n\n` +
            scope.map((p) => `<<<FILE ${p}>>>\n...complete contents of ${p}...\n<<<END>>>`).join("\n\n"),
      });
      continue;
    }
    if (extracted.errors.length > 0) {
      result.kinds.push("edit");
      result.lastErrors = `--- edits not applied ---\n${extracted.errors.join("\n")}`;
      log(`  ${extracted.errors.length} edit error(s); nothing was written`);
      messages.push({ role: "user", content: `None of your edits were applied, because:\n\n${extracted.errors.join("\n\n")}\n\nFix these. ${reemit}` });
      continue;
    }

    const applied = await applyResponse(extracted.files, scope, baseline, pass.allowShrink === true, root);
    applied.rejected.push(...extracted.rejected);
    if (applied.boundary) {
      log(`[${name}] refusing: model returned a hard-boundary path ${applied.boundary}`);
      result.note = "model returned a hard-boundary path";
      return finish();
    }
    if (applied.rejected.length > 0) log(`  ignored out-of-scope files: ${applied.rejected.join(", ")}`);
    if (applied.shrunk.length > 0) {
      result.kinds.push("shrink");
      log(`  rejected as truncated re-emit: ${applied.shrunk.join("; ")}`);
      messages.push({
        role: "user",
        content: patch
          ? `Your edits removed most of the file:\n${applied.shrunk.join("\n")}\n\nChange only what the task asks for. ${reemit}`
          : `You dropped most of the file:\n${applied.shrunk.join("\n")}\n\n` +
            `Re-emit the COMPLETE file. Keep every existing declaration, import, comment and export that ` +
            `the task did not ask you to change, and apply only the requested change.`,
      });
      continue;
    }
    if (applied.accepted.length === 0) {
      result.kinds.push("scope");
      messages.push({
        role: "user",
        content: `None of the files you returned (${applied.rejected.join(", ")}) are in the allowed scope: ${scope.join(", ")}. ${reemit}`,
      });
      continue;
    }
    for (const p of applied.accepted) touched.add(p);
    log(`  wrote: ${applied.accepted.join(", ")}`);

    await autoFix(root, pass, scope, eslintTargets, opts.gateTimeoutMs);
    const failures = await gateErrors();
    const outcome = await checkAsserts(root, asserts, scope);
    result.asserts = outcome;
    if (outcome.total > 0) {
      log(`  contract checks: ${outcome.matched}/${outcome.total}`);
      if (outcome.failures.length > 0) failures.push(`--- contract checks ---\n${outcome.failures.join("\n")}`);
    }
    if (failures.length === 0) {
      result.green = true;
      break;
    }
    result.lastErrors = failures.join("\n\n");
    // Name the failing command and its first lines here too: a log that says only
    // "failed verification" cannot tell a gate error from a contract miss.
    log(`  attempt ${attempt} failed verification:\n${truncate(failures.join("\n"), 1200)}`);

    const assertMissed = failures.some((f) => f.startsWith("--- contract checks ---"));
    result.kinds.push(failures.length > (assertMissed ? 1 : 0) ? (assertMissed ? "gate+assert" : "gate") : "assert");
    // Retries that cannot help end the pass early, with a cause the caller can act on.
    const signature = result.lastErrors.replace(/\(\d+,\d+\)|:\d+(?::\d+)?|\s+/g, "");
    sameErrors = signature === lastSignature ? sameErrors + 1 : 1;
    lastSignature = signature;
    const gateText = failures.filter((f) => !f.startsWith("--- contract checks ---")).join("\n");
    const gateFiles = errorFiles(root, gateText);
    const scopeAbs = new Set(scope.map((p) => resolveWithinRoot(root, p)));
    const outside = gateFiles.filter((p) => !scopeAbs.has(resolveWithinRoot(root, p)));
    outsideOnly = gateFiles.length > 0 && outside.length === gateFiles.length ? outsideOnly + 1 : 0;
    if (outsideOnly >= 2 && attempt < totalAttempts) {
      result.note = `errors only outside scope: ${outside.join(", ")}`;
      log(`[${name}] stopping: two attempts in a row broke only files outside scope (${outside.join(", ")})`);
      break;
    }
    if (sameErrors >= SAME_ERRORS_STOP && attempt < totalAttempts) {
      result.note = `same errors ${SAME_ERRORS_STOP} attempts in a row`;
      log(`[${name}] stopping: the same errors ${SAME_ERRORS_STOP} attempts in a row`);
      break;
    }
    if (attempt < totalAttempts) {
      const scopeNote = applied.rejected.length > 0
        ? `\n\nNote: these returned paths were ignored as out of scope: ${applied.rejected.join(", ")}. Only touch: ${scope.join(", ")}.`
        : "";
      const around = await errorContext(root, gateText, scope);
      messages.push({ role: "user", content: `Verification failed:\n\n${result.lastErrors}${around}${scopeNote}\n\nFix these errors. ${reemit}` });
    }
  }

  // --- Self-review of the green result. One fix attempt; a fix that does not
  //     come back green is rolled back, so review can never make things worse.
  if (result.green && reviewOn) {
    log(`[${name}] self-review`);
    const verified = await readScope(root, [...touched]);
    const sections: string[] = [];
    for (const f of verified) {
      sections.push(patch
        ? `--- ${f.path}: unified diff of the change (+ added, - removed) ---\n${await unifiedDiff(opts.workDir, f.path, baseline.get(f.path) ?? null, f.content, REVIEW_DIFF_CONTEXT)}`
        : `--- ${f.path} ---\n${numbered(f.content)}`);
    }
    let findings: string | null = null;
    try {
      findings = await reviewFiles(pass.task, checks, sections, opts);
    } catch (e) {
      log(`  review request failed: ${(e as Error).message}`);
      result.review = "error";
    }
    if (findings === null && result.review !== "error") {
      result.review = "OK";
    } else if (findings !== null) {
      log(`  review found:\n${findings}`);
      result.reviewNotes = findings;
      messages.push({
        role: "user",
        content: `A code review of your output found these defects:\n\n${findings}\n\nFix ONLY these defects. Change nothing else. ${reemit}`,
      });
      result.attempts++;
      let fixed = false;
      try {
        if (!fitTranscript(messages, maxTokens, opts.ctx)) throw new Error(`the fix prompt does not fit the ${opts.ctx} tok context`);
        const fix = await chat(messages, opts.model, maxTokens, GEN_TEMPERATURE, opts.url);
        log(`  fix attempt: ${Math.round(fix.elapsedMs / 1000)}s, finish=${fix.finishReason ?? "?"}`);
        if (fix.finishReason !== "length") {
          const extracted = extract(fix.content);
          if (extracted.errors.length > 0) {
            log(`  fix edits not applied:\n${truncate(extracted.errors.join("\n"), 1200)}`);
          } else {
            const applied = await applyResponse(extracted.files, scope, baseline, pass.allowShrink === true, root);
            if (!applied.boundary && applied.shrunk.length === 0 && applied.accepted.length > 0) {
              for (const p of applied.accepted) touched.add(p);
              await autoFix(root, pass, scope, eslintTargets, opts.gateTimeoutMs);
              const failures = await gateErrors();
              const outcome = await checkAsserts(root, asserts, scope);
              if (failures.length === 0 && outcome.failures.length === 0) {
                result.asserts = outcome;
                fixed = true;
              } else {
                log(`  fix failed verification:\n${truncate(failures.concat(outcome.failures).join("\n"), 1200)}`);
              }
            }
          }
        }
      } catch (e) {
        log(`  fix request failed: ${(e as Error).message}`);
      }
      if (fixed) {
        result.review = "fixed";
      } else {
        for (const f of verified) await writeFile(resolveWithinRoot(root, f.path), f.content);
        result.review = "kept-verified";
        log(`  rolled back to the verified version; review notes are in the report`);
      }
    }
  }

  // --- Per-file report data.
  for (const p of touched) {
    const abs = resolveWithinRoot(root, p);
    const after = existsSync(abs) ? await readFile(abs, "utf8") : "";
    const before = baseline.get(p) ?? null;
    const { added, removed } = before === null ? { added: countLines(after), removed: 0 } : diffCounts(await unifiedDiff(opts.workDir, p, before, after));
    result.files.push({ path: p, lines: countLines(after), isNew: before === null, added, removed });
  }
  return finish();
}

// ---------------------------------------------------------------------------
// Ask mode: read-only. The model explores the project with read_file, list_dir
// and grep and answers a question. Nothing is written. Every path is sandboxed
// to root; binaries and oversized files are refused; reads are budgeted; each
// distinct call runs once; tool turns get a small token budget, and a runaway
// turn is thrown away, so the model cannot spiral into unbounded exploration.
// ---------------------------------------------------------------------------

interface AskSpec {
  ask: string;
  root?: string;
  model?: string;
  readBudget?: number;
  maxTurns?: number;
  maxSeconds?: number;
  maxReadChars?: number;
  maxFileBytes?: number;
  maxTokens?: number;
  toolTurnTokens?: number;
  presencePenalty?: number;
}

const BINARY_EXTS = new Set([
  ".onnx", ".pdf", ".zip", ".tar", ".gz", ".bz2", ".xz", ".7z",
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp",
  ".mp3", ".mp4", ".wav", ".flac", ".mov", ".avi", ".mkv", ".ogg", ".m4a",
  ".pkl", ".bin", ".pt", ".safetensors", ".gguf", ".ggml",
  ".exe", ".dll", ".dylib", ".so", ".a", ".o",
  ".ttf", ".otf", ".woff", ".woff2", ".eot",
  ".jar", ".class", ".pyc", ".pyo",
  ".sqlite", ".sqlite3", ".db",
]);
const SKIP_DIRS = [
  ".git", "node_modules", ".next", ".nuxt", ".svelte-kit", "dist", "build", "out", "target",
  ".venv", "venv", "__pycache__", ".cache", ".turbo", ".parcel-cache", "vendor", "coverage",
];
const GREP_SUMMARY_OVER = 200;  // more matches than this come back as per-file counts, not lines
const MAX_GREP_SUMMARY_FILES = 80;
const MAX_GREP_PER_FILE = 40;   // rg --max-count is PER FILE, not global
const MAX_GREP_LINE = 200;
const MAX_LIST_ENTRIES = 300;
const MAX_STDIN_CHARS = 200_000;
const MIN_TOOL_ROOM_CHARS = 500;

const ASK_TOOLS: ToolDef[] = [
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Read a text file inside the project; each line comes back as its line number, a tab, and the text. " +
        "Binary files and files over the byte cap are refused. A long file comes back as head and tail with " +
        "the middle omitted; read omitted lines with start_line and end_line. Read each part once: it stays " +
        "in the conversation, and reading it again returns only a short note.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path relative to the project root." },
          start_line: { type: "integer", description: "Optional first line to read, 1-based." },
          end_line: { type: "integer", description: "Optional last line to read, inclusive." },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_dir",
      description: "List the entries of a directory inside the project, one per line, marked DIR or FILE. Free.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Directory relative to the project root. '.' is the root." } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "grep",
      description:
        `Regex search across text files under a directory. Returns matches as path:line:text; over ${GREP_SUMMARY_OVER} matches ` +
        "it returns only a count per file, so start with a specific symbol or string and a path, not a common word. " +
        "Skips binaries, build output and ignored files. Free: use it instead of reading many files.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Regex, ripgrep syntax." },
          path: { type: "string", description: "Directory or file relative to the project root. Default '.'." },
          glob: { type: "string", description: "Optional filename glob such as '*.ts'." },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "outline",
      description:
        "List what a source file declares (functions, classes, types, top-level constants, SQL functions and tables), " +
        "one per line as line number, a tab, and the declaration. Free. Use it to see what a big file holds before " +
        "reading ranges of it, and for any question that lists a file's functions.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "File relative to the project root." } },
        required: ["path"],
      },
    },
  },
];

// Declarations, by language. A regex outline misses some and that is fine: it is a map, not a parser.
const OUTLINE_RES = [
  /^\s*(export\s+)?(default\s+)?(async\s+)?function\*?\s+[\w$]+/,
  /^\s*(export\s+)?(default\s+)?(abstract\s+)?class\s+[\w$]+/,
  /^\s*(export\s+)?(declare\s+)?(interface|type|enum|namespace)\s+[\w$]+/,
  /^\s*(export\s+)?(const|let|var)\s+[\w$]+\s*(:[^=]+)?=\s*(async\s+)?(\([^)]*\)|[\w$]+)\s*(:[^=]+)?=>/,
  /^\s*(export\s+)?const\s+[\w$]+\s*=\s*(use[A-Z]\w*|React\.memo|memo|forwardRef|create\w*)\s*[(<]/,
  /^(export\s+)?(const|let)\s+[\w$]+/,
  /^\s*(async\s+)?def\s+\w+/,
  /^\s*class\s+\w+/,
  /^func\s/,
  /^type\s+\w+\s/,
  /^\s*(pub(\([^)]*\))?\s+)?(async\s+)?(fn|struct|enum|trait|impl)\b/,
  /^\s*create\s+(or\s+replace\s+)?(function|procedure|table|view|trigger|policy|type)\b/i,
];
const MAX_OUTLINE_ENTRIES = 400;
const MAX_LAYOUT_DIRS = 30;
const MAX_LAYOUT_SUBDIRS = 12;
const MAX_LAYOUT_ROOT_FILES = 30;

interface AskState {
  root: string;
  readBudget: number;
  maxReadChars: number;
  maxFileBytes: number;
  reads: number;
  greps: number;
  lists: number;
  budgetExhausted: boolean;
}

function safePath(root: string, raw: string): { abs: string; rel: string } | string {
  try {
    const abs = resolveWithinRoot(root, raw || ".");
    return { abs, rel: relative(root, abs) || "." };
  } catch {
    return `Error: path "${raw}" is outside the project root.`;
  }
}

async function looksBinary(abs: string): Promise<string | null> {
  const ext = extname(abs).toLowerCase();
  if (BINARY_EXTS.has(ext)) return `extension ${ext} is binary`;
  const head = new Uint8Array(await Bun.file(abs).slice(0, 1024).arrayBuffer());
  return head.includes(0) ? "file contains null bytes" : null;
}

/** Cuts a list or grep result to the context that is left, and says so. */
function fitResult(text: string, room: number, what: string): string {
  if (text.length <= room) return text;
  const cut = text.slice(0, Math.max(0, room - 200));
  return `${cut.slice(0, cut.lastIndexOf("\n") + 1)}[${what} cut to fit the context that is left; narrow the pattern or path]`;
}

/** A 1-based line number from a tool argument, or null when it is missing or not a number. */
function lineArg(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.max(1, Math.floor(n)) : null;
}

/**
 * Numbers lines first..last of `lines` (1-based, inclusive) as "n<TAB>text". Whole lines
 * only: a ranged read that outgrows `max` stops early and says where to go on; a whole
 * file keeps its head (60%) and tail (40%) and names the omitted range. The model cites
 * path:line, so it must see the numbers rather than count lines itself.
 */
function numberLines(lines: string[], first: number, last: number, max: number, ranged: boolean): string {
  const fmt = (i: number) => `${i}\t${lines[i - 1]}`;
  const take = (from: number, to: number, step: 1 | -1, cap: number): string[] => {
    const out: string[] = [];
    let used = 0;
    for (let i = from; step > 0 ? i <= to : i >= to; i += step) {
      const l = fmt(i);
      if (used + l.length + 1 > cap && out.length > 0) break;
      out.push(l);
      used += l.length + 1;
    }
    return step > 0 ? out : out.reverse();
  };
  const total = last - first + 1;
  const all = take(first, last, 1, max);
  if (all.length === total) return all.join("\n");
  if (ranged) {
    const stop = first + all.length - 1;
    return `${all.join("\n")}\n...[stopped at line ${stop} to fit ${max} chars; read on with start_line ${stop + 1}]`;
  }
  const head = take(first, last, 1, Math.floor(max * 0.6));
  const tail = take(last, first + head.length, -1, max - Math.floor(max * 0.6));
  const from = first + head.length;
  const to = last - tail.length;
  return `${head.join("\n")}\n...[lines ${from}-${to} of ${lines.length} omitted; read them with start_line ${from} and end_line ${to}, a part at a time, or grep]...\n${tail.join("\n")}`;
}

async function toolReadFile(state: AskState, args: { path?: unknown; start_line?: unknown; end_line?: unknown }, room: number): Promise<string> {
  const p = safePath(state.root, String(args.path ?? ""));
  if (typeof p === "string") return p;
  if (!existsSync(p.abs)) return `Error: "${p.rel}" does not exist.`;
  const st = statSync(p.abs);
  if (!st.isFile()) return `Error: "${p.rel}" is not a regular file.`;
  if (st.size > state.maxFileBytes) {
    return `Error: "${p.rel}" is ${st.size} bytes, over the ${state.maxFileBytes}-byte cap. Use grep on it instead.`;
  }
  const bin = await looksBinary(p.abs);
  if (bin) return `Error: refusing to read "${p.rel}": ${bin}.`;
  if (state.reads >= state.readBudget) {
    state.budgetExhausted = true;
    return `Error: read budget exhausted (${state.readBudget} files). Use grep, or answer with what you have.`;
  }
  const text = await readFile(p.abs, "utf8");
  const lines = text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const startArg = lineArg(args.start_line);
  const endArg = lineArg(args.end_line);
  const ranged = startArg !== null || endArg !== null;
  const first = startArg ?? 1;
  const last = Math.min(endArg ?? lines.length, lines.length);
  if (first > lines.length) return `Error: "${p.rel}" has only ${lines.length} lines.`;
  if (last < first) return `Error: end_line ${endArg} is before start_line ${first}.`;
  const content = numberLines(lines, first, last, state.maxReadChars, ranged);
  if (content.length > room) {
    return `Error: "${p.rel}" is ${content.length} chars, but only about ${room} chars of context are left. Read a smaller range with start_line and end_line, grep it, or answer with what you have.`;
  }
  state.reads++;
  return content;
}

async function toolOutline(state: AskState, args: { path?: unknown }, room: number): Promise<string> {
  const p = safePath(state.root, String(args.path ?? ""));
  if (typeof p === "string") return p;
  if (!existsSync(p.abs) || !statSync(p.abs).isFile()) return `Error: "${p.rel}" is not a file. outline takes one file; list_dir shows a directory.`;
  const binary = await looksBinary(p.abs);
  if (binary) return `Error: refusing to outline "${p.rel}": ${binary}.`;
  if (statSync(p.abs).size > state.maxFileBytes) return `Error: "${p.rel}" is over ${state.maxFileBytes} bytes.`;
  const found: string[] = [];
  (await readFile(p.abs, "utf8")).split("\n").forEach((line, i) => {
    if (OUTLINE_RES.some((re) => re.test(line))) found.push(`${i + 1}\t${line.trim().slice(0, 160)}`);
  });
  if (found.length === 0) return `(no declarations found in ${p.rel}; grep or read_file it instead)`;
  const shown = found.slice(0, MAX_OUTLINE_ENTRIES);
  if (found.length > MAX_OUTLINE_ENTRIES) shown.push(`(+${found.length - MAX_OUTLINE_ENTRIES} more; grep for the rest)`);
  return fitResult(shown.join("\n"), room, "outline");
}

function toolListDir(state: AskState, args: { path?: unknown }, room: number): string {
  const p = safePath(state.root, String(args.path ?? "."));
  if (typeof p === "string") return p;
  if (!existsSync(p.abs) || !statSync(p.abs).isDirectory()) return `Error: "${p.rel}" is not a directory.`;
  state.lists++;
  const isDir = (name: string): boolean => {
    try {
      return statSync(join(p.abs, name)).isDirectory(); // follows symlinks
    } catch {
      return false;
    }
  };
  const entries = readdirSync(p.abs)
    .map((name) => ({ name, dir: isDir(name) }))
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
  const lines = entries.slice(0, MAX_LIST_ENTRIES).map((e) => `${e.dir ? "DIR " : "FILE"}  ${e.name}`);
  if (entries.length > MAX_LIST_ENTRIES) lines.push(`(+${entries.length - MAX_LIST_ENTRIES} more)`);
  return lines.length > 0 ? fitResult(lines.join("\n"), room, "listing") : "(empty)";
}

let rgAvailable: boolean | null = null;

async function toolGrep(state: AskState, args: { pattern?: unknown; path?: unknown; glob?: unknown }, room: number): Promise<string> {
  const pattern = String(args.pattern ?? "");
  if (!pattern) return "Error: grep needs a pattern.";
  const p = safePath(state.root, String(args.path ?? "."));
  if (typeof p === "string") return p;
  if (!existsSync(p.abs)) return `Error: "${p.rel}" does not exist.`;
  state.greps++;
  if (rgAvailable === null) rgAvailable = Bun.which("rg") !== null;
  const glob = args.glob ? String(args.glob) : "";
  const cmd = rgAvailable
    ? ["rg", "-nH", "--no-heading", "--color", "never", "--no-messages", "--max-count", String(MAX_GREP_PER_FILE),
       ...(glob ? ["-g", glob] : []), "-e", pattern, p.rel]
    : ["grep", "-rnHIE", ...SKIP_DIRS.map((d) => `--exclude-dir=${d}`),
       ...(glob ? [`--include=${glob}`] : []), "-e", pattern, p.rel];
  const proc = Bun.spawn(cmd, { cwd: state.root, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  if (code === 1) return `No matches for /${pattern}/ in ${p.rel}.`;
  if (code !== 0) return `Error: grep failed: ${stderr.trim().slice(0, 300) || `exit ${code}`}`;
  const lines = stdout.split("\n").filter(Boolean);
  const perFile = new Map<string, number>();
  for (const l of lines) {
    const f = l.slice(0, l.indexOf(":"));
    perFile.set(f, (perFile.get(f) ?? 0) + 1);
  }
  const atCap = (n: number) => rgAvailable === true && n >= MAX_GREP_PER_FILE;
  // A broad first grep ("order", "notification") used to hand back 400 lines, ~13k
  // tokens that every later turn re-paid in prefill. Past the threshold the model
  // gets where the hits cluster and drills in with a path or a tighter pattern.
  if (lines.length > GREP_SUMMARY_OVER) {
    const files = [...perFile.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const capped = files.filter(([, n]) => atCap(n)).length;
    const out = [
      `${lines.length}${capped > 0 ? "+" : ""} matches for /${pattern}/ in ${files.length} files: too many to list. ` +
        `Matches per file, most first${capped > 0 ? ` ("${MAX_GREP_PER_FILE}+" = at the per-file cap)` : ""}. ` +
        "To see lines, grep one path or a tighter pattern:",
      ...files.slice(0, MAX_GREP_SUMMARY_FILES).map(([f, n]) => `${f}: ${atCap(n) ? `${MAX_GREP_PER_FILE}+` : n}`),
    ];
    if (files.length > MAX_GREP_SUMMARY_FILES) out.push(`(+${files.length - MAX_GREP_SUMMARY_FILES} more files)`);
    return fitResult(out.join("\n"), room, "grep output");
  }
  const shown = lines.map((l) => (l.length > MAX_GREP_LINE ? l.slice(0, MAX_GREP_LINE) + "…" : l));
  const capped = [...perFile.values()].filter((n) => atCap(n)).length;
  if (capped > 0) shown.push(`[${capped} file(s) hit the ${MAX_GREP_PER_FILE}-match-per-file cap and may have more; grep those paths directly]`);
  return fitResult(shown.join("\n"), room, "grep output");
}

/** The call's arguments as an object, or null for a half-written or malformed call. */
function parseToolArgs(call: ToolCall): Record<string, unknown> | null {
  try {
    const v: unknown = call.function.arguments.trim() ? JSON.parse(call.function.arguments) : {};
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A call's identity, so "./a.ts" and "a.ts", or a missing and a "." path, count as the same call. */
function callKey(root: string, name: string, args: Record<string, unknown>): string {
  const norm: Record<string, string> = {};
  for (const [k, v] of Object.entries(args)) {
    if (v !== undefined && v !== null && v !== "") norm[k] = String(v);
  }
  const p = safePath(root, norm.path ?? ".");
  if (typeof p !== "string") norm.path = p.rel;
  return `${name} ${JSON.stringify(Object.keys(norm).sort().map((k) => [k, norm[k]]))}`;
}

/** `room` is how many chars of result still fit the context. */
async function executeTool(state: AskState, name: string, args: Record<string, unknown>, room: number): Promise<string> {
  if (room < MIN_TOOL_ROOM_CHARS) return "Error: the context window is nearly full. Answer now with what you have.";
  switch (name) {
    case "read_file": return toolReadFile(state, args, room);
    case "list_dir": return toolListDir(state, args, room);
    case "grep": return toolGrep(state, args, room);
    case "outline": return toolOutline(state, args, room);
    default: return `Error: unknown tool "${name}".`;
  }
}

/** Why a tool turn must be thrown away, or null when it is usable. */
function brokenTurn(r: ChatResult, budget: number): string | null {
  const calls = r.toolCalls.length;
  if (calls > MAX_TOOL_CALLS_PER_TURN) return `made ${calls} tool calls, over the limit of ${MAX_TOOL_CALLS_PER_TURN} per turn`;
  if (r.finishReason === "length") return `was cut off at the ${budget} token limit${calls > 0 ? ` after ${calls} tool call(s)` : ""}`;
  if (r.toolCalls.some((c) => parseToolArgs(c) === null)) return "held a half-written or malformed tool call";
  if (calls === 0 && r.content.includes("<tool_call>")) return "held a tool call the server could not parse";
  return null;
}

interface AskOptions {
  root: string;
  url: string;
  model: string;
  maxTokens: number;
  ctx: number;
  readBudget: number;
  maxTurns: number;
  maxSeconds: number;
  maxReadChars: number;
  maxFileBytes: number;
  toolTurnTokens: number;
  presencePenalty: number;
}

interface AskResult {
  answer: string | null;
  turns: number;
  state: AskState;
  truncated: boolean;
  note: string;
  elapsedMs: number;
  /** Turns thrown away: cut off, too many calls, or a malformed call. */
  discarded: number;
  /** Tool use ended early because a retried turn was thrown away too. */
  toolsEnded: boolean;
  /** Calls not run again: duplicates within a turn, or repeats of an earlier turn. */
  repeats: number;
  /** Tool use ended early because STALL_TURNS turns in a row only repeated earlier calls. */
  stalled: boolean;
  /** The first answer had a NOT FOUND line with budget left, so the model was sent back to look once more. */
  continued: boolean;
  /** Why the answer turn had no tools, when the model did not choose to answer: out of turns, or out of context. */
  forced: "turns" | "context" | "time" | null;
  /** Size of the transcript when the run ended, for the usage log. */
  contextTokens: number;
}

/** The parts the model's NOT FOUND line names, or null when it has none ("NOT FOUND: none" is none). */
function notFoundParts(answer: string): string | null {
  const missing = /^\s*\**NOT FOUND:?\**:?\s*(.+)$/im.exec(answer)?.[1]?.trim();
  return missing && !/^(none|nothing|n\/a)\b/i.test(missing) ? missing : null;
}

function askSystemPrompt(opts: AskOptions): string {
  const layout = projectLayout(opts.root);
  return [
    `You are a senior engineer answering a question about the project at ${opts.root}.`,
    `Tools: read_file, list_dir, grep, outline. Budget: ${opts.readBudget} file reads and ${opts.maxTurns} turns. list_dir, grep and outline cost no reads, but every turn counts.`,
    ...(layout ? ["", "Project layout (directory, file count, biggest subdirectories):", layout] : []),
    "",
    "Rules:",
    "- Look before you answer. Never guess at code you have not seen.",
    "- grep first when you look for a symbol, string or pattern. Use a specific pattern and a path; a common word only returns counts. Search every directory that may hold the answer (database code, server functions and scripts too, not only the app source).",
    "- outline a big file to see what it declares and where. When the outline answers the question (a list of its functions, where something is declared), answer from it; do not read the file to confirm. Otherwise read only the ranges you need: a file under about 800 lines whole, a longer one in ranges of up to about 400 lines. Cite the line numbers read_file, grep and outline show.",
    `- Batch independent tool calls into one turn, at most ${MAX_TOOL_CALLS_PER_TURN} calls per turn: when you know you need several files or several parts of one file, ask for them all at once.`,
    "- Never repeat a call. Do not re-list a directory or re-read a file you already saw.",
    "- Around 60% of the read budget or of the turns, stop gathering and write the answer.",
    "- When you have nothing new to look up, answer. Do not search again for what you already found.",
    "- Cite path:line for every concrete claim.",
    "- When you can answer, reply in plain text with no tool call. Lead with the answer, cover every part of the question, then stop: no preamble, no restating the question, no closing summary. Do not apologise.",
    "- Keep the answer as short as a complete one allows: an inventory is a bare list, one item per line; anything else stays under about 200 words unless the question sets a length.",
    "- If part of the question is not answered by what you found, end with one line: NOT FOUND: <those parts>. Leave the line out when everything is answered.",
  ].join("\n");
}

/**
 * Top-level directories with their file counts and biggest subdirectories, and the root
 * files: one look that saves a list_dir turn and points at directories outside src.
 */
function projectLayout(root: string): string {
  let files: string[];
  try {
    files = projectFiles(root);
  } catch {
    return "";
  }
  const dirs = new Map<string, { count: number; subs: Map<string, number> }>();
  const rootFiles: string[] = [];
  for (const f of files) {
    const parts = f.split("/");
    if (parts.length === 1) { rootFiles.push(f); continue; }
    const d = dirs.get(parts[0]) ?? { count: 0, subs: new Map<string, number>() };
    d.count++;
    if (parts.length > 2) d.subs.set(parts[1], (d.subs.get(parts[1]) ?? 0) + 1);
    dirs.set(parts[0], d);
  }
  const lines = [...dirs.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, MAX_LAYOUT_DIRS).map(([name, d]) => {
    const subs = [...d.subs.entries()].sort((a, b) => b[1] - a[1]);
    const shown = subs.slice(0, MAX_LAYOUT_SUBDIRS).map(([s, n]) => `${s}/ ${n}`);
    if (subs.length > MAX_LAYOUT_SUBDIRS) shown.push(`+${subs.length - MAX_LAYOUT_SUBDIRS} more`);
    return `${name}/ ${d.count}${shown.length > 0 ? `: ${shown.join(", ")}` : ""}`;
  });
  if (dirs.size > MAX_LAYOUT_DIRS) lines.push(`(+${dirs.size - MAX_LAYOUT_DIRS} more directories)`);
  if (rootFiles.length > 0) {
    lines.push(`root files: ${rootFiles.slice(0, MAX_LAYOUT_ROOT_FILES).join(", ")}${rootFiles.length > MAX_LAYOUT_ROOT_FILES ? `, +${rootFiles.length - MAX_LAYOUT_ROOT_FILES} more` : ""}`);
  }
  return lines.join("\n");
}

function validateAsk(spec: AskSpec): void {
  rejectUnknownKeys(spec, ASK_KEYS, "ask spec");
  if (typeof spec.ask !== "string" || !spec.ask.trim()) die(`"ask" must be a non-empty string`, 4);
  for (const k of ["readBudget", "maxTurns", "maxSeconds", "maxReadChars", "maxFileBytes", "maxTokens", "toolTurnTokens"] as const) {
    const v = spec[k];
    if (v !== undefined && (typeof v !== "number" || !Number.isFinite(v) || v <= 0)) die(`"${k}" must be a positive number`, 4);
  }
  const pp = spec.presencePenalty;
  if (pp !== undefined && (typeof pp !== "number" || !Number.isFinite(pp) || pp < 0)) die(`"presencePenalty" must be a number >= 0`, 4);
}

async function runAsk(question: string, opts: AskOptions): Promise<AskResult> {
  const started = Date.now();
  const state: AskState = {
    root: opts.root, readBudget: opts.readBudget, maxReadChars: opts.maxReadChars, maxFileBytes: opts.maxFileBytes,
    reads: 0, greps: 0, lists: 0, budgetExhausted: false,
  };
  const result: AskResult = {
    answer: null, turns: 0, state, truncated: false, note: "", elapsedMs: 0, discarded: 0, toolsEnded: false, repeats: 0,
    stalled: false, continued: false, forced: null, contextTokens: 0,
  };
  const messages: ChatMessage[] = [
    { role: "system", content: askSystemPrompt(opts) },
    { role: "user", content: question },
  ];
  const done = new Set<string>(); // keys of calls whose full result is already in the transcript
  const sampling = { presence_penalty: opts.presencePenalty };
  let retrying = false;
  let idleTurns = 0; // turns in a row whose every call repeated an earlier one
  const nudgeTurn = opts.maxTurns >= TURN_NUDGE_MIN_TURNS ? Math.ceil(opts.maxTurns * TURN_NUDGE_AT) + 1 : 0;
  let nudged = false;

  const request = async (budget: number, tools: ToolDef[] | undefined): Promise<ChatResult> => {
    const r = await chat(messages, opts.model, budget, ASK_TEMPERATURE, opts.url, tools, sampling, false);
    log(`  ${Math.round(r.elapsedMs / 1000)}s, ${r.toolCalls.length} tool call(s), ${r.content.length} chars, finish=${r.finishReason ?? "?"}`);
    return r;
  };

  for (let turn = 1; turn <= opts.maxTurns; turn++) {
    result.turns = turn;
    const last = turn === opts.maxTurns;
    const late = Date.now() - started > opts.maxSeconds * 1000;
    const nearCeiling = transcriptTokens(messages) + opts.maxTokens > opts.ctx * 0.9;
    // The tools stay in every request, the answer turn too: the chat template renders them at
    // the top of the prompt, so dropping them re-reads the whole transcript (measured
    // 2026-10-05: an answer took 83-149 s at 49-66k tokens without tools, 7 s with them).
    const tools: ToolDef[] = ASK_TOOLS.filter((t) => !(state.budgetExhausted && t.function.name === "read_file"));
    let answerOnly = false;
    let forced: AskResult["forced"] = null;
    if (last || late || nearCeiling || result.toolsEnded || result.stalled) {
      answerOnly = true;
      const why = result.stalled ? `Your last ${STALL_TURNS} turns only repeated calls you had already made, so there is nothing new to find.`
        : result.toolsEnded ? "Your tool calls kept failing, so tool use has ended."
        : last ? "This is your last turn."
        : late ? "Time is up."
        : "The conversation is near the context limit.";
      if (!result.stalled && !result.toolsEnded) forced = last ? "turns" : late ? "time" : "context";
      messages.push({ role: "user", content: `${why} Answer now with what you have. Do not call tools. End with a NOT FOUND: line naming any part you did not get to.` });
    } else if (turn === nudgeTurn && !nudged) {
      nudged = true;
      messages.push({
        role: "user",
        content: `Turn ${turn} of ${opts.maxTurns}. ${opts.maxTurns - turn} turn(s) are left after this one, and the last one allows no tools. Make only the calls you still need, then answer.`,
      });
    }
    // Checked before every call, not once: the transcript grows each turn.
    const promptTokens = transcriptTokens(messages);
    if (promptTokens + opts.maxTokens > opts.ctx) {
      result.note = `prompt ~${promptTokens} tok + answer budget ${opts.maxTokens} tok exceeds the ${opts.ctx} tok context ceiling`;
      log(`[ask] not sending: ${result.note}`);
      break;
    }
    const budget = answerOnly ? opts.maxTokens : Math.min(opts.toolTurnTokens, opts.maxTokens);
    log(`[ask] turn ${turn}/${opts.maxTurns}${retrying ? " (retry)" : ""}: prompt ~${promptTokens} tok, reads ${state.reads}/${opts.readBudget}, budget ${budget}${answerOnly ? " (answer only)" : ""}`);

    let r: ChatResult;
    let used = budget;
    try {
      r = await request(budget, tools);
      // A tool turn's small budget stops a runaway loop in seconds. A plain answer
      // that outgrows it is not a loop: ask again with the full answer budget.
      if (!answerOnly && r.finishReason === "length" && r.toolCalls.length === 0 && r.content.trim() && !r.content.includes("<tool_call>")) {
        used = opts.maxTokens;
        log(`  the answer outgrew the ${budget} tok tool-turn budget; asking again with ${used}`);
        r = await request(used, tools);
      }
    } catch (e) {
      result.note = `model server request failed: ${(e as Error).message}`;
      break;
    }

    // Never keep a broken turn: a half-written call in the transcript is what made
    // the next prompt millions of tokens long and the server fail.
    const broken = answerOnly ? null : brokenTurn(r, used);
    if (broken) {
      result.discarded++;
      if (!retrying) {
        retrying = true;
        log(`  threw the turn away: it ${broken}. Retrying once.`);
        messages.push({
          role: "user",
          content: `Your last reply was thrown away because it ${broken}. Make each distinct tool call once, at most ${MAX_TOOL_CALLS_PER_TURN} calls in a turn, or answer in plain text.`,
        });
        turn--;
        continue;
      }
      log(`  threw the retry away too: it ${broken}. Tool use has ended.`);
      retrying = false;
      result.toolsEnded = true;
      continue;
    }
    retrying = false;

    if (!answerOnly && r.toolCalls.length > 0) {
      const calls: { call: ToolCall; key: string; args: Record<string, unknown> }[] = [];
      const keys = new Set<string>();
      for (const call of r.toolCalls) {
        const args = parseToolArgs(call)!;
        const key = callKey(opts.root, call.function.name, args);
        if (keys.has(key)) continue;
        keys.add(key);
        calls.push({ call, key, args });
      }
      const dupes = r.toolCalls.length - calls.length;
      if (dupes > 0) {
        result.repeats += dupes;
        log(`  dropped ${dupes} duplicate call(s) from this turn`);
      }
      messages.push({ role: "assistant", content: r.content || null, tool_calls: calls.map((c) => c.call) });
      let fresh = 0; // calls in this turn that were not repeats of an earlier turn
      for (const { call, key, args } of calls) {
        let out: string;
        if (done.has(key)) {
          result.repeats++;
          out = `Already done in an earlier turn: that ${call.function.name} result is above and has not changed. Do not repeat this call. If you have nothing new to look up, answer now in plain text.`;
        } else {
          const room = Math.floor((opts.ctx * 0.9 - opts.maxTokens - transcriptTokens(messages)) * CHARS_PER_TOKEN);
          out = await executeTool(state, call.function.name, args, room);
          if (!out.startsWith("Error:")) done.add(key);
          fresh++;
        }
        const err = out.startsWith("Error:") ? ` ${out.slice(0, 120)}` : "";
        log(`  ${call.function.name}(${call.function.arguments.slice(0, 120)}) -> ${out.length} chars${err}`);
        messages.push({ role: "tool", tool_call_id: call.id, content: out });
      }
      idleTurns = fresh === 0 ? idleTurns + 1 : 0;
      if (idleTurns >= STALL_TURNS) {
        log(`  ${idleTurns} turns in a row only repeated earlier calls. Tool use has ended.`);
        result.stalled = true;
      }
      continue;
    }
    if (answerOnly && !r.content.trim() && r.toolCalls.length > 0) {
      // Rare: it called a tool anyway. Ask once more with none offered (slow: a full re-read).
      log(`  it called tools on the answer turn; asking again with no tools offered`);
      try {
        r = await request(opts.maxTokens, undefined);
      } catch (e) {
        result.note = `model server request failed: ${(e as Error).message}`;
        break;
      }
    }
    const missing = notFoundParts(r.content);
    if (
      missing && !result.continued && !forced && !result.toolsEnded &&
      turn <= opts.maxTurns * CONTINUE_IF_USED_UNDER &&
      Date.now() - started <= opts.maxSeconds * 1000 * CONTINUE_IF_USED_UNDER &&
      state.reads < opts.readBudget &&
      transcriptTokens(messages) + opts.maxTokens <= opts.ctx * 0.9
    ) {
      // Once per ask. Tools were never taken away (the list stays in every request, see above),
      // so only what blocks them is reset: the stall and its idle-turn count.
      const turnsLeft = opts.maxTurns - turn;
      const readsLeft = opts.readBudget - state.reads;
      log(`  the answer has a NOT FOUND line (${missing}) with ${turnsLeft} turn(s) and ${readsLeft} read(s) left; sending the model back once`);
      result.continued = true;
      result.stalled = false;
      idleTurns = 0;
      messages.push({ role: "assistant", content: r.content.trim() });
      messages.push({
        role: "user",
        content: `You still have ${turnsLeft} turns and ${readsLeft} file reads. Before you answer, look up what your NOT FOUND line names: ${missing}. grep for each name if you do not know the file, then read the code. Then answer the whole question again, complete, and end with a NOT FOUND: line only for what is still missing.`,
      });
      continue;
    }
    if (r.content.trim()) {
      result.answer = r.content.trim();
      result.truncated = r.finishReason === "length";
      result.forced = forced;
      break;
    }
    messages.push({ role: "assistant", content: "" });
    messages.push({ role: "user", content: "Your reply was empty. Answer the question in plain text." });
  }
  if (result.answer === null && !result.note) result.note = `no answer after ${result.turns} turn(s)`;
  result.elapsedMs = Date.now() - started;
  result.contextTokens = transcriptTokens(messages);
  return result;
}

// ---------------------------------------------------------------------------
// Agent mode: headless Claude Code driven by the local model. The caller writes a
// short task, with no scope: the agent finds the files itself. The script then holds
// it to the write-mode bar: formatting, gate, asserts, the hard boundary, a self-review,
// and failures sent back into the same session. Measured 2026-10-01 on a 2-file
// edit in a real app: green in round 1, 31 turns, 413 s, about 2.7x the time of write mode.
// ---------------------------------------------------------------------------

interface AgentSpec {
  agent: string;
  root?: string;
  model?: string;
  assert?: AssertSpec[];
  verify?: string[][];
  fix?: string[][];
  maxTurns?: number;
  maxSeconds?: number;
  review?: boolean;
}

const AGENT_KEYS = ["agent", "root", "model", "assert", "verify", "fix", "maxTurns", "maxSeconds", "review"];
const DEFAULT_AGENT_TURNS = 60;
const DEFAULT_AGENT_RETRIES = 2;
// The whole run, all rounds and the review fix. Seen 2026-10-05 on a real app: green in 237 s,
// then a review-fix round ran on for 25+ min until the caller stopped it. Thinking-off E1 runs
// took 205-473 s. 480 s plus a last gate fits one foreground Bash call (10 min).
const DEFAULT_AGENT_SECONDS = 480;
const MIN_AGENT_ROUND_MS = 60_000; // less time left than this: no new round, no review
const SNAPSHOT_MAX_BYTES = 1_000_000;
const AGENT_REPLY_CHARS = 600;
const LINTABLE_RE = /\.(c|m)?[jt]sx?$/;
const TEST_FILE_RE = /(\.(test|spec)\.[^/]+|_test\.\w+|(^|\/)test_[^/]+\.py)$/;
const ASSERT_LINE_RE = /\b(expect|assert\w*)\s*\(|^\s*assert\b/;
const REMOVED_ASSERTS_MAX = 12;
const KNOWN_ERRORS_CHARS = 4000; // the gate errors from before the run, shown to the agent with the task

/**
 * Assert statements in existing test files whose checked values are gone after the change.
 * Seen on E1 (2026-10-05): the agent changed behaviour the task left alone, rewrote the old
 * assert to match, the gate passed and the review said OK. Shown with the old asserts in the
 * review prompt, the review still said OK, and on a correct diff it rambled about a
 * non-defect; so they go only to the report, for the caller to check against the task.
 * Listing every missing line was noise: 11 of 11 listed on 2026-10-05 were only reshaped
 * (toBe to toEqual, a deeper key, an added argument, a loop nested one level), so an old
 * assert is listed only when no new assert holds all its values, paired with its closest new one.
 */
interface RemovedAssert { path: string; text: string; now?: string }
const STRING_RE = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g;
const VALUE_RE = new RegExp(`${STRING_RE.source}|\\d+(?:\\.\\d+)?|([A-Za-z_$][\\w$]*)`, "g");
const MATCHER_WORD_RE = /^(expect|assert\w*|not|resolves|rejects|to[A-Z]\w*)$/;
const ASSERT_MAX_LINES = 15;

// One normalised string per assert statement: from an assert line until its parentheses balance.
function assertStatements(src: string): string[] {
  const lines = src.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!ASSERT_LINE_RE.test(lines[i]!)) continue;
    let depth = 0, end = i;
    for (; end < Math.min(lines.length, i + ASSERT_MAX_LINES) - 1; end++) {
      const code = lines[end]!.replace(STRING_RE, '""');
      depth += (code.match(/\(/g)?.length ?? 0) - (code.match(/\)/g)?.length ?? 0);
      if (depth <= 0) break;
    }
    out.push(lines.slice(i, end + 1).join(" ").replace(/\s+/g, " ").trim());
  }
  return out;
}

// Multisets of a statement's values (strings, numbers) and of its identifiers.
function assertParts(stmt: string): { vals: Map<string, number>; ids: Map<string, number> } {
  const vals = new Map<string, number>(), ids = new Map<string, number>();
  for (const m of stmt.matchAll(VALUE_RE)) {
    if (m[1] !== undefined && MATCHER_WORD_RE.test(m[1])) continue;
    const into = m[1] !== undefined ? ids : vals;
    const key = m[1] ?? (/^[\d]/.test(m[0]) ? `#${m[0]}` : m[0].slice(1, -1));
    into.set(key, (into.get(key) ?? 0) + 1);
  }
  return { vals, ids };
}

function removedAsserts(changes: ProjectChange[]): { items: RemovedAssert[]; reshaped: number } {
  const items: RemovedAssert[] = [];
  let reshaped = 0;
  const flat = (s: string) => s.replace(/\s+/g, "");
  for (const c of changes) {
    if (c.before === null || !TEST_FILE_RE.test(c.path)) continue;
    const before = assertStatements(c.before);
    const after = assertStatements(c.after ?? "").map((s) => ({ s, ...assertParts(s) }));
    const had = new Set(before.map(flat)), has = new Set(after.map((a) => flat(a.s)));
    const fresh = after.filter((a) => !had.has(flat(a.s)));
    for (const old of new Set(before.filter((s) => !has.has(flat(s))))) {
      const p = assertParts(old);
      const key = p.vals.size > 0 ? "vals" : "ids"; // no values: fall back to the names it uses
      const want = p[key];
      // A string also counts when a new string holds it: toContain("x") became toBe("a x").
      const held = (have: Map<string, number>, k: string) => key === "ids" || k.startsWith("#") ? have.get(k) ?? 0
        : [...have].reduce((sum, [h, n]) => sum + (!h.startsWith("#") && h.includes(k) ? n : 0), 0);
      if (after.some((a) => [...want].every(([k, n]) => held(a[key], k) >= n))) { reshaped++; continue; }
      let now: string | undefined, best = 0;
      for (const f of fresh) {
        let shared = 0;
        for (const [k, n] of want) shared += Math.min(n, f[key].get(k) ?? 0);
        if (shared > best) { best = shared; now = f.s; }
      }
      items.push({ path: c.path, text: old, now });
    }
  }
  return { items: items.slice(0, REMOVED_ASSERTS_MAX), reshaped };
}
// Bash with NO allowlist: Claude Code's own read-only check then passes rg -n/-l, grep, find,
// ls, head, tail, wc and sed -n Np, and refuses `rg --pre prog`, `rg --files` and `sed w file`,
// which an allowlisted `Bash(rg:*)` / `Bash(sed -n:*)` ran (probed 2026-10-05, Claude Code
// 2.1.289). This build offers no Grep or Glob tool: `--tools` silently drops them, and an
// agent given only Read guessed paths for 40 turns. acceptEdits still lets touch, rm, mkdir,
// cp and `>` run inside the root, as it always did; the snapshot sees those in files git
// sees, not in ignored ones. Edit only works in acceptEdits mode under -p.
const AGENT_TOOLS = "Bash,Edit,Read";
// git log/show pass the read-only check, and on E1 (2026-10-05) the agent spent ~15 of 54
// calls digging through history it did not need. Refused, it gets "Permission ... denied"
// and stops. Runners and builds only ever got "This command requires approval", which it
// read as worth another try: 30 of 122 turns went on `deno check` in a real run
// (2026-10-05), 6 on `bun test` in another. Denied outright, like git.
const AGENT_DENIED = ["git", "deno", "bun", "bunx", "npx", "npm", "pnpm", "yarn", "node", "tsc", "eslint", "prettier",
  "vitest", "jest", "python", "python3", "pytest", "cargo", "go", "make"].map((c) => `Bash(${c}:*)`).join(",");
const agentSystem = (root: string) => [
  "You work alone in the project in the working directory; nobody answers questions.",
  `The project root is ${root}. Read and Edit need absolute paths: put that root, exactly, in front of each relative path.`,
  "Find code through Bash with rg -n, rg -l, grep -n, find and ls (rg --files is refused; use find). Read files with Read (offset and limit for a long file).",
  "Change files only with Edit. To create a file, Edit it with an empty old_string.",
  "Do not run builds, tests, installs or git; they are refused. A script checks your work when you finish and sends you any errors.",
  // 2026-10-08: no agent transcript so far had two tool calls in one reply; every read was a turn.
  "When you need several files or searches, make all those calls in one reply.",
  "Never edit files about auth, migrations, RLS, security definer or entitlements, or *.server.* files.",
  // The core of the ponytail ladder (github.com/DietrichGebert/ponytail); --bare keeps the plugin's hooks out.
  "Read the code the change touches first, then make the smallest change that does the task.",
  "Before you write new code, use what exists: a helper in this project, then the standard library, then a dependency the project already has. Add no new dependency.",
  "Fix a bug at its root: find every caller of the function you change and fix the shared function once.",
  "Add nothing the task does not ask for: no new abstraction, option or file for later. Never drop input checks, error handling or security code to make a diff smaller.",
  "When the task is done, reply with one line per file you changed, then one line naming anything you could not do.",
].join("\n");

/**
 * Claude Code sends role:"system" messages inside `messages` (the date, reminders), and
 * the Qwen chat template refuses a system message after the first ("System message must
 * be at the beginning", HTTP 500). Each becomes a user turn in place, wrapped in
 * <system-reminder>, so the cached prompt prefix does not move.
 * Thinking goes off for every agent turn: at an 86K context each reply streamed 140-470 KB
 * of thinking and took 27-72 s (server logs, 2026-10-05). The kwarg wins over a
 * `thinking` field in the request (probed on llama-server's /v1/messages).
 */
function relayMessages(body: string, think: AgentThink = "off"): string {
  let json: { messages?: { role?: string; content?: unknown }[]; chat_template_kwargs?: Record<string, unknown> };
  try {
    json = JSON.parse(body);
  } catch {
    return body;
  }
  // "plan": thinking until the agent's first Edit, so the plan gets it and the edit turns,
  // at a large context, stay fast.
  const edited = () => (json.messages ?? []).some((m) => m?.role === "assistant" && Array.isArray(m.content)
    && (m.content as { type?: string; name?: string }[]).some((b) => b?.type === "tool_use" && b.name === "Edit"));
  const thinking = think === "on" || (think === "plan" && !edited());
  json.chat_template_kwargs = { ...json.chat_template_kwargs, enable_thinking: thinking };
  // llama-server maps an Anthropic thinking budget to its per-request reasoning budget;
  // a turn at the server's own budget streamed up to 1.1 MB and took 106 s (2026-10-08).
  if (thinking) (json as Record<string, unknown>).thinking = { type: "enabled", budget_tokens: AGENT_THINK_BUDGET };
  if (!Array.isArray(json.messages) || !json.messages.some((m) => m?.role === "system")) return JSON.stringify(json);
  json.messages = json.messages.map((m) => {
    if (m?.role !== "system") return m;
    const text = typeof m.content === "string" ? m.content
      : Array.isArray(m.content)
        ? (m.content as { type?: string; text?: string }[]).filter((b) => b?.type === "text").map((b) => b.text ?? "").join("\n")
        : "";
    return { role: "user", content: [{ type: "text", text: `<system-reminder>\n${text}\n</system-reminder>` }] };
  });
  return JSON.stringify(json);
}

/** A relay on a free local port, between Claude Code and the model server. */
type AgentThink = "off" | "plan" | "on";
// Experiment switch, not for callers: DELEGATE_AGENT_THINK=plan|on.
const AGENT_THINK: AgentThink = (["plan", "on"] as const).find((v) => v === process.env.DELEGATE_AGENT_THINK) ?? "off";
const AGENT_THINK_BUDGET = Number(process.env.DELEGATE_AGENT_THINK_BUDGET) || 1024;

function startRelay(upstream: string): { url: string; stop: () => void } {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const headers = new Headers(req.headers);
      headers.delete("host");
      headers.delete("content-length");
      let body: string | undefined;
      if (req.method !== "GET" && req.method !== "HEAD") {
        body = await req.text();
        if (url.pathname.startsWith("/v1/messages")) body = relayMessages(body, AGENT_THINK);
      }
      try {
        const res = await fetch(upstream + url.pathname + url.search, { method: req.method, headers, body });
        // fetch has decoded the body, so the length and encoding headers no longer hold.
        const out = new Headers(res.headers);
        out.delete("content-encoding");
        out.delete("content-length");
        return new Response(res.body, { status: res.status, headers: out });
      } catch (e) {
        return Response.json({ type: "error", error: { type: "api_error", message: `relay: ${(e as Error).message}` } }, { status: 502 });
      }
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

/** Regular files under root. The dirs named in `skip`, and symlinks, go to `skipped` instead. */
function walkFiles(root: string, skip: string[], skipped: string[] = []): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isSymbolicLink() || (e.isDirectory() && skip.includes(e.name))) {
        skipped.push(rel);
      } else if (e.isDirectory()) {
        walk(rel);
      } else if (e.isFile()) {
        out.push(rel);
      }
    }
  };
  walk("");
  return out;
}

/** The project's files: git's view (tracked + untracked, not ignored) in a repo, else a walk. */
function projectFiles(root: string): string[] {
  const git = Bun.spawnSync(["git", "ls-files", "-co", "--exclude-standard", "-z"], { cwd: root, stdout: "pipe", stderr: "ignore" });
  if (git.exitCode === 0) return git.stdout.toString().split("\0").filter(Boolean);
  return walkFiles(root, SKIP_DIRS);
}

/** What projectFiles leaves out but a gate may need: node_modules, build output, .env. */
function leftOutEntries(root: string): string[] {
  const git = Bun.spawnSync(["git", "ls-files", "-oi", "--exclude-standard", "--directory", "-z"], { cwd: root, stdout: "pipe", stderr: "ignore" });
  if (git.exitCode === 0) return git.stdout.toString().split("\0").filter(Boolean).map((p) => p.replace(/\/$/, ""));
  const skipped: string[] = [];
  walkFiles(root, SKIP_DIRS, skipped);
  return skipped;
}

/**
 * The agent works in a copy of the project, so the caller can go on editing during a run.
 * Seen 2026-10-05 on a real app: the caller's own edits made during the run were counted as the
 * agent's, the review called them defects, and the fix round was told to undo them.
 * What git ignores (node_modules, .env, build output) is symlinked, so the gate runs as in
 * the project. ponytail: writes through those links still reach the project (as before).
 */
async function makeWorkCopy(root: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "delegate-agent-"));
  for (const rel of projectFiles(root)) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await copyFile(join(root, rel), join(dir, rel)).catch(() => {}); // tracked but deleted, or a link to a dir
  }
  for (const rel of leftOutEntries(root)) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await symlink(join(root, rel), join(dir, rel)).catch(() => {});
  }
  return dir;
}

/**
 * Puts the agent's changes into the project. A file that changed in the project during the
 * run is left as it is and returned: the caller's edit wins.
 */
async function applyChanges(root: string, changes: ProjectChange[]): Promise<ProjectChange[]> {
  const conflicts: ProjectChange[] = [];
  for (const c of changes) {
    const abs = resolveWithinRoot(root, c.path);
    const now = existsSync(abs) ? await readFile(abs, "utf8") : null;
    if (now === c.after) continue;
    if (now !== c.before) {
      conflicts.push(c);
    } else if (c.after === null) {
      await rm(abs, { force: true });
    } else {
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, c.after);
    }
  }
  return conflicts;
}

/** Text files up to SNAPSHOT_MAX_BYTES, path -> content: what the agent may have changed. */
async function snapshotProject(root: string, files = projectFiles(root)): Promise<Map<string, string>> {
  const snap = new Map<string, string>();
  const decoder = new TextDecoder();
  for (const rel of files) {
    const abs = join(root, rel);
    let size: number;
    try {
      const st = statSync(abs);
      if (!st.isFile()) continue;
      size = st.size;
    } catch {
      continue;
    }
    if (size > SNAPSHOT_MAX_BYTES) continue;
    const bytes = await Bun.file(abs).bytes();
    if (bytes.subarray(0, 1024).includes(0)) continue;
    snap.set(rel, decoder.decode(bytes));
  }
  return snap;
}

interface ProjectChange {
  path: string;
  before: string | null;
  after: string | null;
}

function changesBetween(before: Map<string, string>, after: Map<string, string>): ProjectChange[] {
  const out: ProjectChange[] = [];
  for (const p of new Set([...before.keys(), ...after.keys()])) {
    const b = before.get(p) ?? null;
    const a = after.get(p) ?? null;
    if (b !== a) out.push({ path: p, before: b, after: a });
  }
  return out.sort((x, y) => x.path.localeCompare(y.path));
}

/** Puts each changed file back as it was before the change. */
async function restoreChanges(root: string, changes: ProjectChange[]): Promise<void> {
  for (const c of changes) {
    const abs = resolveWithinRoot(root, c.path);
    if (c.before === null) await rm(abs, { force: true });
    else {
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, c.before);
    }
  }
}

const TIME_UP = "stopped at the time limit";

interface AgentRun {
  /** False when the run never got going (no CLI, server errors): nothing to check. */
  ran: boolean;
  sessionId: string | null;
  reply: string;
  turns: number;
  outOfTurns: boolean;
  note: string;
  elapsedMs: number;
}

/** One `claude -p` run (or a resume of the session) against the relay. */
async function runClaude(
  prompt: string,
  sessionId: string | null,
  o: { root: string; relayUrl: string; model: string; ctx: number; maxTurns: number; timeoutMs: number },
): Promise<AgentRun> {
  const started = Date.now();
  const done = (r: Omit<AgentRun, "elapsedMs">): AgentRun => ({ ...r, elapsedMs: Date.now() - started });
  const bin = process.env.DELEGATE_CLAUDE_BIN || Bun.which("claude");
  if (!bin) return done({ ran: false, sessionId, reply: "", turns: 0, outOfTurns: false, note: "cannot find the claude CLI on PATH" });
  const cmd = [
    bin, "-p", prompt, "--bare", "--restricted", "--strict-mcp-config", "--model", o.model,
    "--tools", AGENT_TOOLS, "--disallowedTools", AGENT_DENIED, "--permission-mode", "acceptEdits",
    "--append-system-prompt", agentSystem(o.root), "--max-turns", String(o.maxTurns), "--output-format", "json",
    ...(sessionId ? ["--resume", sessionId] : []),
  ];
  // A clean environment: the caller's own CLAUDE_* and ANTHROPIC_* settings (a desktop
  // session's entrypoint, OAuth, hooks) must not reach the child.
  const env: Record<string, string> = {
    HOME: process.env.HOME ?? homedir(), PATH: process.env.PATH ?? "", LANG: process.env.LANG ?? "C.UTF-8", TERM: "dumb",
    ANTHROPIC_BASE_URL: o.relayUrl, ANTHROPIC_API_KEY: "local",
    ANTHROPIC_DEFAULT_HAIKU_MODEL: o.model, ANTHROPIC_DEFAULT_SONNET_MODEL: o.model, ANTHROPIC_DEFAULT_OPUS_MODEL: o.model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(o.ctx),
  };
  let proc: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">>;
  try {
    proc = Bun.spawn(cmd, { cwd: o.root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (e) {
    return done({ ran: false, sessionId, reply: "", turns: 0, outOfTurns: false, note: `cannot run "${bin}": ${(e as Error).message}` });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((r) => { timer = setTimeout(() => r(null), o.timeoutMs); });
  const finished = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  const res = await Promise.race([finished, timedOut]);
  clearTimeout(timer);
  if (res === null) {
    proc.kill("SIGKILL");
    return done({ ran: true, sessionId, reply: "", turns: 0, outOfTurns: false, note: TIME_UP });
  }
  const [stdout, stderr, code] = res;
  let d: { session_id?: string; result?: string; num_turns?: number; is_error?: boolean; subtype?: string; terminal_reason?: string };
  try {
    d = JSON.parse(stdout.trim());
  } catch {
    const why = (stderr.trim() || stdout.trim()).split("\n").filter((l) => !l.includes("unrecognized_model")).join(" ").slice(0, 400);
    return done({ ran: false, sessionId, reply: "", turns: 0, outOfTurns: false, note: `claude exited ${code} without a result: ${why || "(no output)"}` });
  }
  const outOfTurns = d.subtype === "error_max_turns";
  const failed = d.is_error === true && !outOfTurns;
  return done({
    ran: !failed || (d.num_turns ?? 0) > 1,
    sessionId: d.session_id ?? sessionId,
    reply: (d.result ?? "").trim(),
    turns: d.num_turns ?? 0,
    outOfTurns,
    note: failed ? `the run ended with ${d.terminal_reason ?? d.subtype ?? "an error"}: ${(d.result ?? "").slice(0, 300)}` : "",
  });
}

async function mainAgent(
  spec: AgentSpec,
  flags: Record<string, string | boolean>,
  base: { root: string; url: string; model: string | null; ctx: number | null },
  lockWait: number,
) {
  rejectUnknownKeys(spec, AGENT_KEYS, "agent spec");
  if (typeof spec.agent !== "string" || !spec.agent.trim()) die(`"agent" must be a non-empty string`, 4);
  const isArgvList = (v: unknown) => Array.isArray(v) && v.every((c) => isStringArray(c) && c.length > 0);
  if (spec.verify !== undefined && (!isArgvList(spec.verify) || spec.verify.length === 0)) {
    die(`"verify" must be a non-empty array of argv arrays, e.g. [["/usr/bin/node","--check","x.js"]]`, 4);
  }
  if (spec.fix !== undefined && !isArgvList(spec.fix)) die(`"fix" must be an array of argv arrays`, 4);
  if (spec.assert !== undefined && !Array.isArray(spec.assert)) die(`"assert" must be an array`, 4);
  if (spec.review !== undefined && typeof spec.review !== "boolean") die(`"review" must be a boolean`, 4);
  if (spec.maxTurns !== undefined && (typeof spec.maxTurns !== "number" || !(spec.maxTurns >= 1))) die(`"maxTurns" must be a number >= 1`, 4);
  if (spec.maxSeconds !== undefined && (typeof spec.maxSeconds !== "number" || !(spec.maxSeconds >= 1))) die(`"maxSeconds" must be a number >= 1`, 4);
  const asserts = (spec.assert ?? []).map((a, i) => normalizeAssert(a, `assert[${i}]`));
  const task = spec.agent.trim();
  const { root } = base;
  const maxTurns = numberFlag(flags, "max-turns", spec.maxTurns ?? DEFAULT_AGENT_TURNS);
  const maxRetries = numberFlag(flags, "max-retries", DEFAULT_AGENT_RETRIES);
  const maxSeconds = numberFlag(flags, "max-seconds", spec.maxSeconds ?? DEFAULT_AGENT_SECONDS);
  const gateTimeoutMs = numberFlag(flags, "gate-timeout", DEFAULT_GATE_TIMEOUT_S) * 1000;
  const reviewOn = !flags["no-review"] && spec.review !== false;
  const pass: PassSpec = { task, scope: [], verify: spec.verify, fix: spec.fix };
  // Without a verify gate or a tsconfig there is nothing to run; the report says so.
  const gated = spec.verify !== undefined || existsSync(join(root, "tsconfig.json"));
  const gate = gated ? gateLabel(pass, root) : "none";

  const wait = await acquireLock(base.url, "agent", root, lockWait);
  const { model, ctx } = await checkServer(base.url, base.model, base.ctx);
  const workDir = await mkdtemp(join(tmpdir(), "delegate-loop-"));
  const started = Date.now();
  const left = () => started + maxSeconds * 1000 - Date.now();
  let timedOut = false;
  const timeUp = (what: string) => {
    timedOut = true;
    return `the ${maxSeconds}s time limit ${what} (raise --max-seconds for a big task)`;
  };
  const work = await makeWorkCopy(root);
  const snap = async () => snapshotProject(work, walkFiles(work, []));
  let conflicts: ProjectChange[] = [];
  const warnings: string[] = [];
  let green = false;
  let note = "";
  let lastErrors = "";
  let attempts = 0;
  let turns = 0;
  let reply = "";
  let review = reviewOn ? "skipped" : "off";
  let reviewNotes = "";
  let changes: ProjectChange[] = [];
  let outcome: AssertOutcome = { total: asserts.length, matched: 0, failures: [] };
  let known: string[] = [];
  let leftOut = { count: 0, files: [] as string[] };
  let outOfTurns = false; // the last round ended on the turn limit
  const relay = startRelay(base.url);
  try {
    // A gate that already fails is the baseline, not a refusal. Seen on 2 of 6 real runs
    // (2026-10-05): the caller had changed a shared file on purpose and handed the broken
    // callers to the agent. The agent is shown the errors; afterwards only new errors, or
    // errors in files it changed, count against it.
    if (gated) {
      const pre = await runGate(work, pass, [], true, gateTimeoutMs);
      log(`[agent] gate pre-flight (${gate}): ${pre.length === 0 ? "clean" : "FAILING"}`);
      if (pre.some((f) => /\n(cannot run "|timed out after \d+s)/.test(f))) {
        note = "gate cannot run";
        lastErrors = pre.join("\n\n");
      } else {
        known = pre;
      }
    }
    const baseline = note ? new Map<string, string>() : await snap();
    if (!note) log(`[agent] ${baseline.size} files copied to ${work}; model ${model} through the relay at ${relay.url}`);
    let session: string | null = null;
    let prompt = known.length === 0 ? task
      : `${task}\n\nBefore your change, the checks already fail with these errors. Fix the ones this task is about and leave the rest:\n\n${truncate(known.join("\n\n"), KNOWN_ERRORS_CHARS)}`;
    const ro = { root: work, relayUrl: relay.url, model, ctx, maxTurns };

    /** Runs the agent once and checks the whole result. Empty failures means green. */
    const round = async (): Promise<string[] | null> => {
      const run = await runClaude(prompt, session, { ...ro, timeoutMs: left() });
      session = run.sessionId;
      turns += run.turns;
      if (run.reply) reply = run.reply.replaceAll(work, root);
      if (run.note === TIME_UP) warnings.push(timeUp("stopped the agent mid-round; its work may be unfinished"));
      log(`  ${run.turns} turn(s), ${Math.round(run.elapsedMs / 1000)}s${run.note ? `; ${run.note}` : ""}`);
      if (!run.ran) {
        note = "agent run failed";
        lastErrors = run.note;
        return null;
      }
      outOfTurns = run.outOfTurns;
      changes = changesBetween(baseline, await snap());
      const failures: string[] = [];
      const offLimits = changes.filter((c) => boundaryReason(work, resolveWithinRoot(work, c.path)) !== null);
      if (offLimits.length > 0) {
        await restoreChanges(work, offLimits);
        changes = changes.filter((c) => !offLimits.includes(c));
        log(`  reverted off-limits edits: ${offLimits.map((c) => c.path).join(", ")}`);
        failures.push(`--- off limits ---\nYour edits to ${offLimits.map((c) => c.path).join(", ")} were reverted: those files may not be changed. Do the task without them.`);
      }
      if (changes.length === 0) {
        failures.push("--- no change ---\nNo file has changed. Do the task: change the files with Edit.");
        return failures;
      }
      log(`  changed: ${changes.map((c) => c.path).join(", ")}`);
      const scope = changes.filter((c) => c.after !== null).map((c) => c.path);
      const lintable = scope.filter((p) => LINTABLE_RE.test(p));
      if (gated) {
        await autoFix(work, pass, scope, lintable, gateTimeoutMs);
        const gateRun = newGateErrors(known, await runGate(work, pass, lintable, false, gateTimeoutMs), new Set(scope));
        failures.push(...gateRun.failures);
        leftOut = { count: gateRun.leftOut, files: gateRun.leftOutFiles };
      }
      outcome = await checkAsserts(work, asserts, scope);
      if (outcome.failures.length > 0) failures.push(`--- contract checks ---\n${outcome.failures.join("\n")}`);
      return failures;
    };

    for (let attempt = 1; !note && attempt <= 1 + maxRetries; attempt++) {
      if (attempt > 1 && left() < MIN_AGENT_ROUND_MS) {
        warnings.push(timeUp(`left no time for round ${attempt}`));
        break;
      }
      attempts = attempt;
      log(`[agent] round ${attempt}/${1 + maxRetries}: ${session ? `resuming ${session}` : "new session"}`);
      const failures = await round();
      if (failures === null) break;
      if (failures.length === 0) {
        green = true;
        break;
      }
      lastErrors = failures.join("\n\n");
      log(`  round ${attempt} failed verification:\n${truncate(lastErrors, 1200)}`);
      prompt = `The checks on your changes failed:\n\n${truncate(lastErrors, MAX_ERROR_CHARS)}\n\nFix these with Edit. Change nothing else.`;
    }

    /** One more round on a green result; one that does not come back green is rolled back. */
    const extraRound = async (what: string, text: string): Promise<boolean> => {
      log(`[agent] ${what}`);
      const verified = await snap();
      const verifiedChanges = changes;
      const verifiedOutcome = outcome;
      attempts++;
      prompt = text;
      const failures = await round();
      if (failures !== null && failures.length === 0) return true;
      await restoreChanges(work, changesBetween(verified, await snap()));
      changes = verifiedChanges;
      outcome = verifiedOutcome;
      if (note === "agent run failed") note = "";
      log(`  not green; rolled back to the verified version`);
      return false;
    };

    // --- Out of turns but green: the gate checks types, not that every part of the task is
    //     done. Seen 2026-10-08 (E2, a 2-file sku change; a real 4-file run on 2026-10-05):
    //     green after using all 60 turns, with nothing to say whether work was left.
    if (green && outOfTurns && left() >= MIN_AGENT_ROUND_MS) {
      outOfTurns = false;
      await extraRound("out of turns while green: one round to finish",
        "You used all your turns before you said you were done. The checks pass. If any part of the task is not done yet, finish it now with Edit. If all of it is done, change nothing. Then reply with one line per file you changed, then one line naming anything you could not do.");
    }

    // --- Old asserts whose values changed: the agent names the task words that ask for each,
    //     or puts the old behaviour back. E1, thinking off, 4 of 8 runs (2026-10-05/08): it
    //     rewrote the 4+ tile grid the task left alone and changed the old assert to match, and
    //     the review said OK each time. After: 3 of 3 right, one of them put right by this round.
    const changedAsserts = green ? removedAsserts(changes).items : [];
    if (changedAsserts.length > 0 && left() >= MIN_AGENT_ROUND_MS) {
      await extraRound(`asking about ${changedAsserts.length} changed old assert(s)`, [
        "Your change rewrote these existing test asserts (the old one, then the closest new one):",
        "",
        ...changedAsserts.flatMap((r) => [`${r.path}: ${r.text}`, ...(r.now ? [`  now: ${r.now}`] : [])]),
        "",
        "For each, find the words in the task that ask for that change in behaviour. Where the task asks for it, leave it.",
        "Where it does not, the old behaviour must stay: put it back in the code with Edit, and put the old assert back.",
        "Change nothing else. Then reply with one line per assert: kept, quoting the task words, or restored.",
      ].join("\n"));
    }

    // --- Self-review of the green result. Its findings go to the caller; nothing is changed.
    //     Its fixes made things worse every time they were looked at: on E1 (2026-10-05) it
    //     "fixed" correct code and its tests; on E2 (2026-10-08) both fixes rewrote a deliberate
    //     choice, one claiming code was missing that was in the diff.
    if (green && reviewOn && left() < MIN_AGENT_ROUND_MS) {
      review = "no-time";
      warnings.push(timeUp("left no time for the self-review"));
    } else if (green && reviewOn) {
      log(`[agent] self-review`);
      const sections: string[] = [];
      for (const c of changes) {
        sections.push(c.after === null
          ? `--- ${c.path}: deleted ---`
          : `--- ${c.path}: unified diff of the change (+ added, - removed) ---\n${await unifiedDiff(workDir, c.path, c.before, c.after, REVIEW_DIFF_CONTEXT)}`);
      }
      const ropts: RunOptions = {
        root: work, url: base.url, model, ctx, maxRetries, maxTokens: DEFAULT_MAX_TOKENS,
        review: true, gateTimeoutMs, workDir,
      };
      try {
        const findings = await reviewFiles(task, asserts.map(describeAssertion), sections, ropts);
        review = findings === null ? "OK" : "found";
        if (findings !== null) {
          log(`  review found:\n${findings}`);
          reviewNotes = findings;
        }
      } catch (e) {
        log(`  review request failed: ${(e as Error).message}`);
        review = "error";
      }
    }
    // Into the project only now, so the caller's edits during the run were never touched.
    conflicts = await applyChanges(root, changes);
  } finally {
    relay.stop();
  }
  if (conflicts.length === 0) await rm(work, { recursive: true, force: true });
  lastErrors = lastErrors.replaceAll(work, root);

  const files: string[] = [];
  for (const c of changes) {
    if (c.after === null) {
      files.push(`${c.path}:deleted`);
      continue;
    }
    const { added, removed } = c.before === null ? { added: countLines(c.after), removed: 0 } : diffCounts(await unifiedDiff(workDir, c.path, c.before, c.after));
    files.push(fileTag({ path: c.path, lines: countLines(c.after), isNew: c.before === null, added, removed }));
  }
  await rm(workDir, { recursive: true, force: true });
  const elapsed = Math.round((Date.now() - started) / 1000);
  const asserted = outcome.total > 0 ? `${outcome.matched}/${outcome.total}` : "n/a";
  console.log(
    `SUMMARY: pass=agent status=${green ? "green" : "failed"} files=${files.join(",") || "none"} gate=${gate} ` +
    `attempts=${attempts} asserts=${asserted} review=${review} turns=${turns} elapsed=${elapsed}s` + (note ? ` note="${note}"` : ""),
  );
  if (reply) console.log(`AGENT: ${truncate(reply.replace(/\s*\n\s*/g, " | "), AGENT_REPLY_CHARS)}`);
  if (outOfTurns) warnings.push(`the agent used all ${maxTurns} turns in its last round; its work may be unfinished (raise --max-turns or narrow the task)`);
  for (const w of warnings) console.log(`WARNING: ${w}`);
  const removed = removedAsserts(changes);
  if (removed.items.length > 0) {
    const lines = removed.items.flatMap((r) => [`  ${r.path}: ${r.text}`, ...(r.now ? [`    now: ${r.now}`] : [])]);
    if (removed.reshaped > 0) lines.push(`  (${removed.reshaped} more asserts reshaped with the same values; not listed)`);
    console.log(`REMOVED ASSERTS (old checks whose values changed; check the task asked for each):\n${lines.join("\n")}`);
  }
  if (green && !gated) console.log(`WARNING: no gate ran (no tsconfig.json in root and no "verify"); only the asserts and the review checked the work.`);
  if (leftOut.count > 0) {
    console.log(`WARNING: the gate already failed before the run; ${leftOut.count} of those error(s) remain in files the agent did not change` +
      `${leftOut.files.length > 0 ? `: ${leftOut.files.join(", ")}` : ""} (not counted against it).`);
  }
  if (reviewNotes) {
    console.log(`REVIEW: pass=agent found (not applied; it is often wrong, check each against the task):\n${reviewNotes.split("\n").map((l) => `  ${l}`).join("\n")}`);
  }
  for (const c of conflicts) {
    console.log(`CONFLICT: ${c.path} changed in the project during the run, so the agent's change was not applied. ` +
      (c.after === null ? "The agent deleted it." : `Its version: ${join(work, c.path)}`));
  }
  const waited = waitNote(wait);
  if (waited) console.log(waited);
  const logNote = flags.log ? ` Log: ${flags.log}` : "";
  if (green) {
    console.log(`STATUS: green — the agent's changes verified in ${elapsed}s.`);
  } else {
    const reason = note || (timedOut ? `time limit (${maxSeconds}s) reached` : `retries exhausted (${attempts} rounds)`);
    console.log(`STATUS: failed — ${reason}. ${elapsed}s.${logNote}`);
    const fix = !note && timedOut
      ? "Split the task, or raise --max-seconds (past ~540 s the Bash call moves to the background). Changed files are in the project for you to inspect."
      : note === "agent run failed"
      ? "The agent never got going; the error below says why (no claude CLI on PATH, or the model server refused the requests: check that it serves /v1/messages)."
      : note ? failureFix(note)
      : "Read the errors. Name the files and functions in the task, or use write mode with a contract and a scope. Changed files stay on disk for you to inspect.";
    console.log(`FIX: ${fix}`);
    if (lastErrors) {
      if (lastErrors.length > REPORT_ERROR_CHARS) log(`\n--- last errors (whole) ---\n${truncate(lastErrors, MAX_ERROR_CHARS)}`);
      console.log(`\n--- last errors ---\n${lastErrors.length > REPORT_ERROR_CHARS ? `${lastErrors.slice(0, REPORT_ERROR_CHARS)}\n...[${lastErrors.length - REPORT_ERROR_CHARS} more chars in the log]` : lastErrors}`);
    }
  }
  recordUsage({
    mode: "agent", root, status: green ? "green" : "failed", attempts, turns, elapsed,
    files: changes.map((c) => `${c.path}:${c.after === null ? "deleted" : countLines(c.after)}`),
    ...(green ? {} : { note: note || "retries exhausted" }),
    ...(wait.holder ? { waited: wait.waitedS } : {}),
    task: task.replace(/\s+/g, " ").slice(0, 200),
  });
  process.exit(green ? 0 : 2);
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

// allow-dirty-gate does nothing since 2026-10-08 (a failing gate is the baseline); still accepted.
const BOOLEAN_FLAGS = new Set(["help", "diff", "no-review", "allow-dirty-gate", "stdin"]);
const VALUE_FLAGS = new Set([
  "root", "model", "url", "max-retries", "max-tokens", "ctx", "log", "lock-wait", "gate-timeout", "ask", "agent", "read-budget", "max-turns",
  "max-seconds", "from", "max-read-chars", "max-file-bytes", "tool-turn-tokens", "presence-penalty",
]);

const LIST_FLAGS = new Set(["verify"]); // may be given more than once

function parseArgs(argv: string[]) {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  const lists: Record<string, string[]> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h") { flags.help = true; continue; }
    if (!a.startsWith("--")) { positional.push(a); continue; }
    const name = a.slice(2);
    if (BOOLEAN_FLAGS.has(name)) { flags[name] = true; continue; }
    if (VALUE_FLAGS.has(name) || LIST_FLAGS.has(name)) {
      const v = argv[++i];
      if (v === undefined) die(`--${name} needs a value`, 4);
      if (LIST_FLAGS.has(name)) (lists[name] ??= []).push(v);
      else flags[name] = v;
      continue;
    }
    die(`unknown option --${name} (see --help)`, 4);
  }
  return { flags, positional, lists };
}

const HELP = `delegate-loop — hand work to a local model and print a short report.

Usage:
  delegate-loop.ts <spec.json> [options]            write mode (spec has task/scope or passes)
                                                    or ask mode (spec has "ask")
  delegate-loop.ts --ask "question" --root DIR      ask mode without a spec file
  delegate-loop.ts --agent "task" --root DIR        agent mode without a spec file

Options:
  --root DIR           Target project root (overrides spec.root)
  --model NAME         Model id (else spec.model, DELEGATE_MODEL, the config file, or the only model served)
  --url URL            Server base URL (else DELEGATE_URL, the config file, or ${FALLBACK_URL})
  --max-tokens N       Generation budget per model call (default: ${DEFAULT_MAX_TOKENS}). In write mode a floor: a
                       full-mode pass raises it to fit re-emitting its files, truncation doubles it (max ${MAX_TOKEN_CEILING})
  --ctx N              Context ceiling in tokens, checked before every model call (else DELEGATE_CTX, the
                       config file, the size the server reports at /props, or ${FALLBACK_CTX})
  --log FILE           Write progress to FILE instead of stderr; stdout is then the report only
  --lock-wait N        Seconds to wait while another run uses the server (default: ${DEFAULT_LOCK_WAIT_S}; 0 = fail at once)
  --help               Show this message
Write mode:
  --max-retries N      Retries after the first attempt (default: ${DEFAULT_MAX_RETRIES})
  --diff               Print a unified diff of every file written, after the report
  --no-review          Skip the model's self-review pass
  --from NAME          Start at this pass (its name or 1-based number); the passes before it are skipped.
                       For re-running a batch after a failed pass, once its spec is fixed
  --gate-timeout N     Seconds one gate command may run before it is killed and counted as failed
                       (default: ${DEFAULT_GATE_TIMEOUT_S}; 0 = no limit)
Ask mode:
  --ask QUESTION       The question (or put "ask" in the spec). "-" reads it from stdin (a quoted heredoc)
  --read-budget N      Max read_file calls (default: ${DEFAULT_READ_BUDGET}); list_dir and grep are free
  --max-turns N        Max model turns (default: ${DEFAULT_MAX_TURNS})
  --max-seconds N      After N seconds the model must answer with what it has (default: ${DEFAULT_ASK_SECONDS}),
                       so an ask fits one foreground Bash call
  --max-read-chars N   Per-file char cap before head/tail truncation (default: ${DEFAULT_MAX_READ_CHARS})
  --max-file-bytes N   Refuse to read files larger than this (default: ${DEFAULT_MAX_FILE_BYTES})
  --tool-turn-tokens N Budget of a turn that may call tools (default: ${DEFAULT_TOOL_TURN_TOKENS}); an answer that
                       outgrows it is asked for again with --max-tokens
  --presence-penalty N Sampling presence penalty (default: ${DEFAULT_PRESENCE_PENALTY}); guards against repetition loops
  --stdin              Attach stdin to the question, e.g. tail -500 x.log | delegate-loop.ts --ask "..." --stdin
Agent mode:
  --agent TASK         The task (or put "agent" in the spec, with optional assert, verify, fix,
                       maxTurns, maxSeconds, review). "-" reads it from stdin (a quoted heredoc)
  --verify "CMD ARGS"  A gate command, split on spaces, program found on PATH; repeat for more.
                       Replaces tsc+eslint, so add --verify "bunx tsc --noEmit" to keep tsc
  --max-turns N        Agent turns per round (default: ${DEFAULT_AGENT_TURNS})
  --max-retries N      Rounds after the first that get the failed checks back (default: ${DEFAULT_AGENT_RETRIES})
  --max-seconds N      Time for the whole run (default: ${DEFAULT_AGENT_SECONDS}); the agent works in a copy of
                       the project, and its changes reach the project at the end
  --no-review, --gate-timeout N   as in write mode. A gate that already fails is no reason to stop:
                       those errors are shown to the agent, and only new ones, or ones in files it
                       changed, count

Settings, first match wins: flag > environment > config file > detection > built-in.
The config file is ${CONFIG_PATH} (DELEGATE_CONFIG moves it) and holds {"url", "model",
"ctx"}; a spec's "model" sits between --model and DELEGATE_MODEL. With no model set,
the only model the server lists is used. The server is anything OpenAI-compatible with
streaming and tool calls: llama-server, llama-swap, Ollama, LM Studio, vLLM. Agent mode
also needs the Anthropic Messages API (/v1/messages) on the same server. llama-server
reports its context size at /props (behind llama-swap, /upstream/<model>/props); other
servers do not, so set "ctx" to the model's real context size or prompts that overflow
it are cut by the server without a word. DELEGATE_USAGE_LOG and DELEGATE_LOCK_DIR move
the usage log (${USAGE_LOG}) and the lock directory.

Ask mode is read-only: the model explores the project with read_file, list_dir
and grep (sandboxed to root, binaries refused, reads budgeted) and prints its
answer, then a STATUS line with the turn and read counts. File contents stay in
the local model, not in the caller's context. Each distinct call runs once. A turn
that is cut off, makes more than ${MAX_TOOL_CALLS_PER_TURN} calls, or holds a malformed call is thrown away
and retried once; a second bad turn ends tool use and a WARNING says so. ${STALL_TURNS} turns in a
row that only repeat earlier calls end tool use too. A WARNING also says when the
answer was forced because the turns or the context ran out. The model is told to keep
answers short: an inventory as a bare list, anything else under about 200 words
unless the question sets a length.

Agent mode runs headless Claude Code (claude -p --bare --restricted) on the local
model, through a relay that turns Claude Code's mid-conversation system messages
into user turns (the Qwen template refuses them). It gets Read, Edit and look-only
Bash (rg, grep, ls, head, tail, wc, sed -n), finds the files itself, and resumes its
session with the errors when the checks fail. Afterwards the script compares the
project to a snapshot, reverts edits to hard-boundary paths, runs the fix and the
gate on the changed files (tsc+eslint when root has a tsconfig.json, else "verify",
else none), the asserts, and a self-review. Needs the claude CLI on PATH
(DELEGATE_CLAUDE_BIN overrides it).

One run at a time: the server has one slot, so a second run waits for the first
(see --lock-wait) and prints a NOTE saying how long it waited and for whom.

Spec (JSON), write mode, one pass:
  {
    "root": "/absolute/path/to/project",
    "task": "the contract: what to build, every exported name and signature, edge behavior",
    "scope": ["src/utils/money.ts"],
    "context": ["src/types/money.ts"],
    "assert": [
      "export function formatMoney(cents: number): string",
      { "text": ": any", "absent": true },
      { "regex": "^import .* from \\"\\\\./types\\"" }
    ],
    "verify": [["/usr/bin/python3", "-m", "py_compile", "x.py"]],
    "review": true
  }

Several passes: replace "task"/"scope"/... with "passes": [ {...}, {...} ]. They run
in order in one process (the model loads once), a later pass may list an earlier
pass's output in "context", and a failing pass stops the batch.

"patch" — leave it out. A pass whose scope files all exist runs in patch mode; a pass
with any new scope file runs in full mode. true or false forces one. Patch mode: the
model answers with <<<EDIT path>>> <<<SEARCH>>> old lines <<<REPLACE>>> new lines
<<<END>>> blocks, applied to the original file, all or nothing. SEARCH must match
exactly one place (trailing whitespace and indentation are forgiven). A new file in a
patch pass is still written whole with <<<FILE>>>. The self-review is shown the diff.
Full mode: the model re-emits each file whole in <<<FILE>>> blocks. On Bonsai 2 27B patch
mode was exact up to 2689 lines and faster; a whole re-emit that long changed code it
was not asked to touch. Force "patch": false only to rewrite most of a file.

Budget: leave "maxTokens" out. A full-mode pass sizes its budget to re-emit its existing
scope files whole (re-emitted code runs about 10 tokens per line):
ceil(chars / ${REEMIT_CHARS_PER_TOKEN} * ${REEMIT_MARGIN}) + ${REEMIT_EXTRA_TOKENS} tokens, at most ${MAX_TOKEN_CEILING}. A truncated reply doubles
it without spending a retry. "maxTokens" (or --max-tokens) only sets a floor. Patch
passes use it as given (default ${DEFAULT_MAX_TOKENS}). A pass whose prompt plus budget does not
fit the context is refused before any model call.

"assert" — contract checks. A plain string is literal text that must appear in a
scope file (whitespace-tolerant, no escaping needed). {"text": ..., "absent": true}
must NOT appear. {"regex": ...} is a JavaScript regex. Failures are fed back to the
model like compiler errors, so the loop self-corrects on the contract.

"verify" — the gate for non-TypeScript projects: argv arrays run in root, all must
exit 0. Without it the gate is tsc + eslint on the scope files (tsc alone when root
has no eslint config), which needs tsconfig.json in root. Check only files that
already exist.

"fix" — formatters run on the scope files after each write, before the gate, exit
codes ignored: [["/usr/bin/ruff","format","x.py"]]. The default gate runs
eslint --fix on its scope files first, so prettier and other fixable lint never cost
a retry.

Refuses paths that name: auth, migrations, RLS, security definer, entitlements,
.server.* — on the declared scope/context and on every path the model returns.

Spec keys. Write, per pass: ${PASS_KEYS.join(", ")}.
Top level: root, model, and either those pass keys or "passes", next to which
${PASS_DEFAULT_KEYS.join(", ")} are defaults for every pass.
Ask: ${ASK_KEYS.join(", ")}.
A spec with an unknown key, an assert "file" outside "scope", or (per pass) a
"context" file that does not exist is refused before any model call.

Never commits or pushes. Exit codes: 0 green/answered, 1 internal error, 2 failed,
3 server/model unavailable, 4 bad spec or setup.`;

// ---------------------------------------------------------------------------
// Run lock. The server runs the delegate model with one slot (-np 1), so a
// second run's requests just queue inside the server and both runs look hung.
// One lock file per server URL; a second run waits and logs who holds it.
// ---------------------------------------------------------------------------

interface LockHolder {
  pid: number;
  mode: string;
  root: string;
  started: string;
}

interface LockWait {
  waitedS: number;
  /** The run this one waited for, or null when the lock was free. */
  holder: LockHolder | null;
}

let heldLock: string | null = null;
let queueTicket: string | null = null;

function lockPath(url: string): string {
  let host = url;
  try {
    host = new URL(url).host;
  } catch {
    // an odd --url still gets its own lock file
  }
  return join(LOCK_DIR, `${host.replace(/[^A-Za-z0-9.-]+/g, "_")}.lock`);
}

function readHolder(path: string): LockHolder | null {
  try {
    const h = JSON.parse(readFileSync(path, "utf8")) as LockHolder;
    return typeof h.pid === "number" ? h : null;
  } catch {
    return null;
  }
}

/** True when pid is a live delegate-loop process; a pid reused by something else counts as gone. */
function holderAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("delegate-loop");
  } catch {
    return true; // no /proc: trust kill(0)
  }
}

function describeHolder(h: LockHolder | null): string {
  return h ? `pid ${h.pid}, ${h.mode} on ${h.root}, started ${h.started}` : "pid unknown";
}

/** Queue tickets of other live waiters that arrived before `mine`; clears dead ones. */
function ticketsAhead(queueDir: string, mine: string): string[] {
  const ahead: string[] = [];
  for (const name of readdirSync(queueDir)) {
    if (name >= mine) continue;
    let ageMs: number;
    try {
      ageMs = Date.now() - statSync(join(queueDir, name)).mtimeMs;
    } catch {
      continue; // it just took the lock or gave up
    }
    // A waiter touches its ticket every poll, so an untouched ticket with no live pid is dead.
    if (ageMs > TICKET_STALE_MS && !holderAlive(Number(name.split("-")[1]))) {
      rmSync(join(queueDir, name), { force: true });
      continue;
    }
    ahead.push(name);
  }
  return ahead;
}

async function acquireLock(url: string, mode: string, root: string, waitS: number): Promise<LockWait> {
  const path = lockPath(url);
  const queueDir = `${path}.queue`;
  try {
    mkdirSync(queueDir, { recursive: true });
  } catch (e) {
    die(`cannot create the run lock directory ${queueDir} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}). Point DELEGATE_LOCK_DIR at a writable directory`, 4);
  }
  const started = Date.now();
  const info = JSON.stringify({ pid: process.pid, mode, root, started: new Date(started).toISOString() });
  // Waiters take the lock in arrival order. Without a queue, a run started the moment
  // the lock frees (a script looping over asks) wins every race and starves the rest.
  const ticket = `${String(started).padStart(15, "0")}-${process.pid}`;
  const ticketPath = join(queueDir, ticket);
  writeFileSync(ticketPath, info);
  queueTicket = ticketPath;
  let waitingOn: LockHolder | null = null;
  let queuedBehind = 0;
  for (;;) {
    try {
      utimesSync(ticketPath, new Date(), new Date());
    } catch {
      writeFileSync(ticketPath, info); // cleared as stale while this process was paused
    }
    const ahead = ticketsAhead(queueDir, ticket);
    if (ahead.length === 0) {
      try {
        writeFileSync(path, info, { flag: "wx" });
        heldLock = path;
        rmSync(ticketPath, { force: true });
        queueTicket = null;
        setInterval(() => {
          try {
            utimesSync(path, new Date(), new Date());
          } catch {
            // lock removed under us; nothing to keep alive
          }
        }, LOCK_HEARTBEAT_MS).unref();
        return { waitedS: Math.round((Date.now() - started) / 1000), holder: waitingOn };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") die(`cannot create the run lock ${path}: ${(e as Error).message}`, 4);
      }
    }
    const holder = readHolder(path);
    let ageMs = Infinity;
    try {
      ageMs = Date.now() - statSync(path).mtimeMs;
    } catch {
      // no lock file: free, or released a moment ago
    }
    // Stale only when its pid is gone AND its heartbeat stopped. The age check covers a
    // holder mid-write, and a holder in a sandbox whose pids this process cannot see.
    if (ageMs !== Infinity && ageMs > LOCK_STALE_MS && !(holder && holderAlive(holder.pid))) {
      log(`removing a stale run lock (${holder ? `pid ${holder.pid} is gone` : "unreadable"}): ${path}`);
      rmSync(path, { force: true });
      continue;
    }
    if (holder && holder.pid !== waitingOn?.pid) {
      waitingOn = holder;
      log(
        `waiting: another delegate-loop run (${describeHolder(holder)}) is using the model. ` +
        `The server answers one request at a time, so this run starts when that one ends (--lock-wait ${waitS}s).`,
      );
    }
    if (ahead.length > 0 && ahead.length !== queuedBehind) {
      log(`waiting: ${ahead.length} earlier run(s) are queued for the model ahead of this one.`);
      waitingOn ??= holder;
    }
    queuedBehind = ahead.length;
    if (Date.now() - started >= waitS * 1000) {
      const who = holder ?? waitingOn;
      die(
        `another delegate-loop run (${describeHolder(who)}) still holds the model after ${waitS}s of waiting` +
        `${ahead.length > 0 ? `, with ${ahead.length} run(s) queued ahead` : ""}. Let it finish, or raise --lock-wait`,
        3,
      );
    }
    await Bun.sleep(LOCK_POLL_MS);
  }
}

function releaseLock() {
  if (queueTicket) rmSync(queueTicket, { force: true });
  queueTicket = null;
  if (heldLock && readHolder(heldLock)?.pid === process.pid) rmSync(heldLock, { force: true });
  heldLock = null;
}

process.on("exit", releaseLock);
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
  process.on(signal, () => process.exit(code));
}

function waitNote(w: LockWait): string | null {
  if (!w.holder) return null;
  return `NOTE: waited ${w.waitedS}s for another delegate-loop run (${describeHolder(w.holder)}). The server runs one request at a time; runs queue, they do not go faster in parallel.`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

/**
 * What to do about a failed pass, printed after STATUS so the caller needs no table of
 * notes in its docs: the docs load on every run, a failure is rare.
 */
function failureFix(note: string): string {
  if (note === "gate cannot run") return "`cannot run`: fix the verify path. `timed out`: the gate never ends (watch mode, a prompt), or raise --gate-timeout.";
  if (note === "context file not found") return "Fix the path in \"context\", or remove it.";
  if (note === "prompt exceeds context ceiling") return "Trim \"context\" (no lockfiles, minified files or big JSON), or split the scope across passes.";
  if (note.startsWith("still truncated")) return "Split the edits across passes; a new file too big for one reply goes in several smaller files.";
  if (note === "boundary violation" || note === "model returned a hard-boundary path") return "Off limits to delegation: write it yourself or hand it to the user.";
  if (note === "model server request failed") return "The error below is the server's reply; check the server's log, and ctx against the model's real context size.";
  if (note.startsWith("errors only outside scope: ")) {
    return `The change broke ${note.slice("errors only outside scope: ".length)}, which the pass may not edit. Add those files to "scope" (and say in the task what changes there), or tell the task to keep the API they use.`;
  }
  if (note.startsWith("same errors")) {
    return "The model could not fix these errors. Read them: say in the task exactly what the fix is (a name, a type, an import), or add the file they point at to scope. Re-run at most twice.";
  }
  return "Usually an ambiguous contract, or an assert on text the task did not dictate verbatim. Read the errors, tighten that part of the task, re-run (at most twice).";
}

function fileTag(f: FileReport): string {
  return `${f.path}:${f.lines}L(${f.isNew ? "new" : `+${f.added}/-${f.removed}`})`;
}

/**
 * Reaches the server, settles the model (the configured one, else the only one
 * served) and the context ceiling (the configured one, else what the server
 * reports, else the fallback). Called after the run lock is held, because behind
 * llama-swap the /props probe loads the model and must not swap out another run's.
 */
async function checkServer(url: string, model: string | null, ctxSetting: number | null): Promise<{ model: string; ctx: number }> {
  let available: string[];
  try {
    available = await listModels(url);
  } catch (e) {
    die(`cannot reach the model server at ${url} (${(e as Error).message}). Is it running? If it listens elsewhere, pass --url, set DELEGATE_URL, or put "url" in ${CONFIG_PATH}`, 3);
  }
  const how = `pass --model, set DELEGATE_MODEL, or put "model" in ${CONFIG_PATH}`;
  let source = "";
  if (model === null) {
    if (available!.length === 1) {
      model = available![0]!;
      source = " (the only one served)";
    } else if (available!.length === 0) {
      die(`the server at ${url} lists no models; ${how}`, 3);
    } else {
      die(`the server at ${url} serves ${available!.length} models and none is configured: ${available!.join(", ")}. Pick one: ${how}`, 3);
    }
  } else if (!available!.includes(model)) {
    die(`model "${model}" is not served at ${url}. Available: ${available!.join(", ") || "(none)"}`, 3);
  }
  let ctx = ctxSetting;
  let ctxSource = "";
  if (ctx === null) {
    ctx = await probeCtx(url, model);
    if (ctx === null) {
      ctx = FALLBACK_CTX;
      ctxSource = ` (assumed: the server reports none. Set --ctx, DELEGATE_CTX, or "ctx" in ${CONFIG_PATH} to the model's real context size)`;
    } else {
      ctxSource = " (reported by the server)";
    }
  }
  log(`model ${model}${source} at ${url}, context ceiling ${ctx} tok${ctxSource}`);
  return { model, ctx };
}

/** llama-server reports its context size at /props; behind llama-swap that is /upstream/<model>/props. */
async function probeCtx(url: string, model: string): Promise<number | null> {
  for (const path of ["/props", `/upstream/${encodeURIComponent(model)}/props`]) {
    try {
      const res = await fetch(`${url}${path}`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      if (!res.ok) continue;
      const data = (await res.json()) as { default_generation_settings?: { n_ctx?: unknown } };
      const n = data.default_generation_settings?.n_ctx;
      if (typeof n === "number" && n > 0) return n;
    } catch {
      // not a llama-server, or nothing at that path
    }
  }
  return null;
}

interface UserConfig { url?: string; model?: string; ctx?: number }

/** ${CONFIG_PATH}: {"url", "model", "ctx"}, all optional. A typo is refused, like a spec key. */
function loadConfig(): UserConfig {
  if (!existsSync(CONFIG_PATH)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  } catch (e) {
    die(`cannot read ${CONFIG_PATH}: ${(e as Error).message}`, 4);
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) die(`${CONFIG_PATH} must hold a JSON object`, 4);
  const c = raw as Record<string, unknown>;
  const out: UserConfig = {};
  for (const k of Object.keys(c)) {
    const v = c[k];
    if (k === "url" || k === "model") {
      if (typeof v !== "string" || !v) die(`"${k}" in ${CONFIG_PATH} must be a non-empty string`, 4);
      out[k] = v;
    } else if (k === "ctx") {
      if (typeof v !== "number" || !(v > 0)) die(`"ctx" in ${CONFIG_PATH} must be a positive number`, 4);
      out.ctx = v;
    } else {
      die(`unknown key "${k}" in ${CONFIG_PATH}; the keys are url, model, ctx`, 4);
    }
  }
  return out;
}

function numberFlag(flags: Record<string, string | boolean>, name: string, fallback: number): number {
  const v = flags[name] === undefined ? fallback : Number(flags[name]);
  if (!Number.isFinite(v) || v < 0) die(`--${name} must be a number`, 4);
  return v;
}

/** A --verify command line as argv, its program resolved on PATH (a gate runs absolute paths). */
function verifyArgv(cmd: string): string[] {
  const argv = cmd.trim().split(/\s+/).filter(Boolean);
  if (argv.length === 0) die(`--verify needs a command`, 4);
  const bin = argv[0].includes("/") ? argv[0] : Bun.which(argv[0]);
  if (!bin) die(`--verify: "${argv[0]}" is not on PATH`, 4);
  return [bin, ...argv.slice(1)];
}

async function main() {
  const { flags, positional, lists } = parseArgs(process.argv.slice(2));
  if (flags.help || (positional.length === 0 && !flags.ask && !flags.agent)) {
    console.log(HELP);
    process.exit(flags.help ? 0 : 4);
  }
  if ([positional.length > 0, flags.ask !== undefined, flags.agent !== undefined].filter(Boolean).length > 1) {
    die(`give one of a spec file, --ask or --agent`, 4);
  }
  if (flags.log) useLogFile(String(flags.log));
  // `--ask -` / `--agent -` read the text from stdin, so a quoted heredoc keeps $ and
  // backticks. Seen 2026-10-05: "$orderId" in a double-quoted --ask was expanded away by
  // the shell, and the model reported the route file "not located".
  for (const k of ["ask", "agent"] as const) {
    if (flags[k] !== "-") continue;
    if (flags.stdin) die(`--${k} - reads the text from stdin, so --stdin cannot pipe input too`, 4);
    flags[k] = (await Bun.stdin.text()).trim();
    if (!flags[k]) die(`--${k} -: stdin was empty`, 4);
  }
  if (lists.verify && !flags.agent) die(`--verify goes with --agent; a spec file has "verify"`, 4);

  const spec: TaskSpec & Partial<AskSpec> & Partial<AgentSpec> = flags.ask ? { ask: String(flags.ask) }
    : flags.agent ? { agent: String(flags.agent), ...(lists.verify ? { verify: lists.verify.map(verifyArgv) } : {}) }
    : loadSpec(positional[0]);
  const root = resolve(String(flags.root ?? spec.root ?? process.cwd()));
  if (!existsSync(root)) die(`root "${root}" does not exist`, 4);
  const config = loadConfig();
  const url = String(flags.url ?? process.env.DELEGATE_URL ?? config.url ?? FALLBACK_URL).replace(/\/+$/, "");
  const modelSetting: string | null = flags.model !== undefined ? String(flags.model)
    : spec.model ?? process.env.DELEGATE_MODEL ?? config.model ?? null;
  const ctxSetting: number | null = flags.ctx !== undefined ? numberFlag(flags, "ctx", 0)
    : process.env.DELEGATE_CTX ? Number(process.env.DELEGATE_CTX)
    : config.ctx ?? null;
  if (ctxSetting !== null && !(ctxSetting > 0)) die(`the context ceiling must be a positive number, got "${flags.ctx ?? process.env.DELEGATE_CTX}"`, 4);
  const lockWait = numberFlag(flags, "lock-wait", DEFAULT_LOCK_WAIT_S);

  if (spec.ask !== undefined && spec.agent !== undefined) die(`a spec has "ask" or "agent", not both`, 4);
  if (spec.ask !== undefined) {
    await mainAsk(spec as AskSpec, flags, { root, url, model: modelSetting, ctx: ctxSetting }, lockWait);
    return;
  }
  if (spec.agent !== undefined) {
    await mainAgent(spec as AgentSpec, flags, { root, url, model: modelSetting, ctx: ctxSetting }, lockWait);
    return;
  }
  let passes = expandPasses(spec);
  // --from: re-run a batch from the pass that failed, after fixing the spec; the passes
  // before it are already green on disk.
  if (flags.from !== undefined) {
    const at = passes.findIndex((p, i) => (p.name ?? p.scope[0]) === flags.from || String(i + 1) === flags.from);
    if (at < 0) die(`--from "${flags.from}" names no pass; passes: ${passes.map((p, i) => `${i + 1}=${p.name ?? p.scope[0]}`).join(", ")}`, 4);
    passes = passes.slice(at);
  }
  const maxRetries = numberFlag(flags, "max-retries", DEFAULT_MAX_RETRIES);
  const maxTokens = numberFlag(flags, "max-tokens", DEFAULT_MAX_TOKENS);
  const gateTimeoutS = numberFlag(flags, "gate-timeout", DEFAULT_GATE_TIMEOUT_S);

  // --- The default gate needs tsconfig.json (eslint only when configured); `verify` does not.
  if (passes.some((p) => !p.verify)) {
    if (!existsSync(join(root, "tsconfig.json"))) {
      die(`root "${root}" has no tsconfig.json — point root at a project that has one, or add a "verify" gate to the spec`, 4);
    }
  }

  const wait = await acquireLock(url, "write", root, lockWait);
  const { model, ctx } = await checkServer(url, modelSetting, ctxSetting);
  const workDir = await mkdtemp(join(tmpdir(), "delegate-loop-"));
  const opts: RunOptions = {
    root, url, model, ctx, maxRetries, maxTokens,
    review: !flags["no-review"],
    gateTimeoutMs: gateTimeoutS * 1000,
    workDir,
  };

  const started = Date.now();
  const baselineAll = new Map<string, string | null>();
  const results: PassResult[] = [];
  // What the gate checks, not just its name: two passes with `go test -run A` and `-run B`,
  // or tsc+eslint over different files, share a label but not a verdict.
  const gateKey = (p: PassSpec) => JSON.stringify(p.verify ?? (hasEslintConfig(root) ? ["tsc+eslint", p.eslintScope ?? p.scope] : ["tsc"]));
  let prevGreenGate: string | null = null;
  try {
    for (const pass of passes) {
      const preflight = results.length === 0 ? "run" : prevGreenGate === gateKey(pass) ? "skip" : "after-pass";
      const r = await runPass(pass, opts, baselineAll, preflight);
      results.push(r);
      prevGreenGate = r.green ? gateKey(pass) : null;
      if (!r.green) {
        log(`[${r.name}] FAILED — stopping the batch`);
        break;
      }
    }

    // --- Report.
    const elapsed = Math.round((Date.now() - started) / 1000);
    const allGreen = results.length === passes.length && results.every((r) => r.green);
    for (const r of results) {
      const files = r.files.length > 0 ? r.files.map(fileTag).join(",") : "none";
      const asserts = r.asserts.total > 0 ? `${r.asserts.matched}/${r.asserts.total}` : "n/a";
      console.log(
        `SUMMARY: pass=${r.name} status=${r.green ? "green" : "failed"} files=${files} gate=${r.gate} ` +
        `attempts=${r.attempts} asserts=${asserts} review=${r.review} elapsed=${Math.round(r.elapsedMs / 1000)}s` +
        (r.note ? ` note="${r.note}"` : ""),
      );
    }
    for (const r of results) {
      if (r.leftOut.count > 0) {
        console.log(`WARNING: pass=${r.name}: the gate already failed before the pass; ${r.leftOut.count} of those error(s) remain outside its scope` +
          `${r.leftOut.files.length > 0 ? `: ${r.leftOut.files.join(", ")}` : ""} (not counted against it).`);
      }
      if (r.reviewNotes) {
        const verdict = r.review === "fixed" ? "found and fixed" : "found; fix failed the gate, so the verified version was kept";
        console.log(`REVIEW: pass=${r.name} ${verdict}:\n${r.reviewNotes.split("\n").map((l) => `  ${l}`).join("\n")}`);
      }
    }
    // The caller passed --log, so a green report does not repeat the path.
    const logNote = flags.log ? ` Log: ${flags.log}` : "";
    const greenCount = results.filter((r) => r.green).length;
    const note = waitNote(wait);
    if (note) console.log(note);
    if (allGreen) {
      console.log(`STATUS: green — ${greenCount}/${passes.length} pass(es) verified in ${elapsed}s.`);
    } else {
      const failed = results[results.length - 1];
      const reason = failed?.note || `retries exhausted (${failed?.attempts ?? 0} attempts)`;
      console.log(`STATUS: failed — ${reason}. ${greenCount}/${passes.length} pass(es) green after ${elapsed}s.${logNote}`);
      console.log(`FIX: ${failureFix(failed?.note ?? "")}`);
      if (failed?.lastErrors) {
        const errs = failed.lastErrors;
        if (errs.length > REPORT_ERROR_CHARS) log(`\n--- last errors (whole) ---\n${truncate(errs, MAX_ERROR_CHARS)}`);
        console.log(`\n--- last errors ---\n${errs.length > REPORT_ERROR_CHARS ? `${errs.slice(0, REPORT_ERROR_CHARS)}\n...[${errs.length - REPORT_ERROR_CHARS} more chars in the log]` : errs}`);
      }
    }
    if (flags.diff) await printDiff(root, baselineAll, results, workDir);
    recordUsage({
      mode: "write", root, status: allGreen ? "green" : "failed", passes: results.length,
      attempts: results.reduce((n, r) => n + r.attempts, 0),
      files: results.flatMap((r) => r.files.map((f) => `${f.path}:${f.lines}`)), elapsed,
      ...(results.some((r) => r.patch) ? { patch: true } : {}),
      // Why attempts were sent back: what the next round of tuning needs to see.
      ...(results.some((r) => r.kinds.length > 0) ? { kinds: results.flatMap((r) => r.kinds) } : {}),
      ...(allGreen ? {} : { note: results[results.length - 1]?.note || "retries exhausted" }),
      ...(wait.holder ? { waited: wait.waitedS } : {}),
    });
    process.exit(allGreen ? 0 : 2);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

async function mainAsk(
  spec: AskSpec,
  flags: Record<string, string | boolean>,
  base: { root: string; url: string; model: string | null; ctx: number | null },
  lockWait: number,
) {
  validateAsk(spec);
  const limits = {
    maxTokens: numberFlag(flags, "max-tokens", spec.maxTokens ?? DEFAULT_MAX_TOKENS),
    readBudget: numberFlag(flags, "read-budget", spec.readBudget ?? DEFAULT_READ_BUDGET),
    maxTurns: numberFlag(flags, "max-turns", spec.maxTurns ?? DEFAULT_MAX_TURNS),
    maxSeconds: numberFlag(flags, "max-seconds", spec.maxSeconds ?? DEFAULT_ASK_SECONDS),
    maxReadChars: numberFlag(flags, "max-read-chars", spec.maxReadChars ?? DEFAULT_MAX_READ_CHARS),
    maxFileBytes: numberFlag(flags, "max-file-bytes", spec.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES),
    toolTurnTokens: numberFlag(flags, "tool-turn-tokens", spec.toolTurnTokens ?? DEFAULT_TOOL_TURN_TOKENS),
    presencePenalty: numberFlag(flags, "presence-penalty", spec.presencePenalty ?? DEFAULT_PRESENCE_PENALTY),
  };
  if (limits.maxTurns < 1) die(`--max-turns must be at least 1`, 4);
  if (limits.maxReadChars < 1) die(`--max-read-chars must be at least 1`, 4);
  if (limits.maxFileBytes < 1) die(`--max-file-bytes must be at least 1`, 4);
  if (limits.toolTurnTokens < 1) die(`--tool-turn-tokens must be at least 1`, 4);

  let question = spec.ask.trim();
  if (flags.stdin) {
    let input = await Bun.stdin.text();
    if (input.length > MAX_STDIN_CHARS) {
      const head = Math.floor(MAX_STDIN_CHARS * 0.6);
      input = `${input.slice(0, head)}\n\n...[truncated: input was ${input.length} chars]...\n\n${input.slice(-(MAX_STDIN_CHARS - head))}`;
    }
    question += `\n\nInput:\n\`\`\`\n${input.trimEnd()}\n\`\`\``;
  }
  const wait = await acquireLock(base.url, "ask", base.root, lockWait);
  const { model, ctx } = await checkServer(base.url, base.model, base.ctx);
  const opts: AskOptions = { ...base, model, ctx, ...limits };

  const r = await runAsk(question, opts);
  const s = r.state;
  const elapsed = Math.round(r.elapsedMs / 1000);
  const logNote = flags.log ? ` Log: ${flags.log}` : "";
  const extras = [
    r.repeats > 0 ? `${r.repeats} repeated call(s) skipped` : "",
    r.discarded > 0 ? `${r.discarded} turn(s) thrown away` : "",
    r.stalled ? "tool use ended on repeats" : "",
    r.continued ? "continued once after NOT FOUND" : "",
    r.forced === "turns" ? "answered at the turn limit" : r.forced === "time" ? "answered at the time limit" : r.forced === "context" ? "answered at the context limit" : "",
  ].filter(Boolean).map((x) => `, ${x}`).join("");
  const counts = `${r.turns} turn(s), ${s.reads} file(s) read of ${opts.readBudget}, ${s.greps} grep(s), ${s.lists} list(s)${extras}, ${elapsed}s`;
  const note = waitNote(wait);
  if (r.answer !== null) {
    // "NOT FOUND: none" is the model saying it found everything: no news, no tokens.
    console.log(r.answer.replace(/\n*^\s*\**NOT FOUND:?\**:?\s*(none|nothing|n\/a)\b.*$/gim, "").trimEnd());
    console.log("");
    if (s.budgetExhausted) {
      console.log(`WARNING: read budget exhausted at ${opts.readBudget} file(s); the answer covers only the files read. Re-run with --read-budget ${opts.readBudget * 2} or narrow the question.`);
    }
    if (r.truncated) {
      console.log(`WARNING: the answer was cut off at ${opts.maxTokens} tokens. Re-run with --max-tokens ${Math.min(opts.maxTokens * 2, MAX_TOKEN_CEILING)}.`);
    }
    // A forced answer is usually complete (three of three were, 2026-10-05), so the limit
    // alone is no warning; the model's own NOT FOUND line says what is missing.
    const missing = notFoundParts(r.answer);
    if (missing) {
      const why = r.forced === "turns" ? ` It used all ${opts.maxTurns} turns (--max-turns ${opts.maxTurns * 2} gives more).`
        : r.forced === "time" ? ` It reached the ${opts.maxSeconds}s limit.`
        : r.forced === "context" ? " The context filled up." : "";
      console.log(`WARNING: not found: ${missing}.${why} Re-ask only that part, naming the files or symbols you know.`);
    }
    if (r.toolsEnded) {
      console.log(`WARNING: the model's tool calls broke twice in a row (runaway or cut off), so tool use ended early. The answer covers only what it had read. A narrower question usually avoids this.`);
    }
    if (note) console.log(note);
    console.log(`STATUS: answered — ${counts}.`);
  } else {
    if (note) console.log(note);
    console.log(`STATUS: failed — ${r.note}. ${counts}.${logNote}`);
  }
  recordUsage({
    mode: "ask", root: opts.root, status: r.answer !== null ? "answered" : "failed",
    turns: r.turns, reads: s.reads, greps: s.greps, elapsed,
    // Answer size is what the caller pays in its own tokens; context size is what the model paid.
    ...(r.answer !== null ? { answerChars: r.answer.length } : {}),
    ctxTok: r.contextTokens,
    ...(r.discarded > 0 ? { discarded: r.discarded } : {}),
    ...(r.repeats > 0 ? { repeats: r.repeats } : {}),
    ...(r.stalled ? { stalled: true } : {}),
    ...(r.continued ? { continued: true } : {}),
    ...(r.forced ? { forced: r.forced } : {}),
    ...(wait.holder ? { waited: wait.waitedS } : {}),
    maxTurns: opts.maxTurns,
    // Which questions run long is what the next round of tuning needs to see.
    question: spec.ask.trim().replace(/\s+/g, " ").slice(0, 200),
  });
  process.exit(r.answer !== null ? 0 : 2);
}

async function printDiff(root: string, baseline: Map<string, string | null>, results: PassResult[], workDir: string) {
  const touched = [...new Set(results.flatMap((r) => r.files.map((f) => f.path)))];
  if (touched.length === 0) {
    console.log("\n(no files were written)");
    return;
  }
  console.log("\n--- diff ---");
  for (const p of touched) {
    const abs = resolveWithinRoot(root, p);
    const after = existsSync(abs) ? await readFile(abs, "utf8") : "";
    const d = await unifiedDiff(workDir, p, baseline.get(p) ?? null, after);
    if (d) console.log(d);
  }
}

/** One line per run in ~/.claude/delegate-usage.jsonl, so offloading stays measurable. */
function recordUsage(entry: Record<string, unknown>) {
  try {
    mkdirSync(dirname(USAGE_LOG), { recursive: true });
    appendFileSync(USAGE_LOG, JSON.stringify({ ts: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), ...entry }) + "\n");
  } catch {
    // never fail a run over bookkeeping
  }
}

// An unexpected throw must still end in a STATUS line: the caller reads only the report.
main().catch((e) => die(`internal error: ${(e as Error)?.message ?? e}`, 1));
