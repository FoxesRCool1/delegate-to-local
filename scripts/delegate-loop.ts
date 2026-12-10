#!/usr/bin/env bun
/**
 * delegate-loop — hand work to a local model and print a short report.
 *
 * Personal build, tuned for one server: llama-swap at http://127.0.0.1:8081 serving
 * qwen4-35b (Qwen4-35B-A3B on the Avalon fork, text + images, a thinking model; since 2026-12-06) with a
 * 524288-token context and one request slot. Those are the built-in defaults; the flags, env vars and config
 * file below still override them.
 *
 * Two modes:
 *   write  a spec with "task"/"scope" (or "passes"): the model writes the scope
 *          files of each pass (SEARCH/REPLACE edits when every scope file already
 *          exists, whole files when one is new; "patch" overrides), the script gates
 *          them, the model reviews them, errors are fed back, and nothing is committed.
 *   ask    a spec with "ask" (or --ask "question"): the model explores the project
 *          with read_file / list_dir / grep and answers. Nothing is written. File
 *          contents stay in the local model, not in the caller's context.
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
 *   --model NAME         model id (else spec.model, DELEGATE_MODEL, the config file, qwen4-35b)
 *   --url URL            server base URL (else DELEGATE_URL, the config file, http://127.0.0.1:8081)
 *   --max-retries N      write: retries after the first attempt (default: 5)
 *   --max-tokens N       Generation budget per model call (default: 8000). A floor: a full-file write pass
 *                        raises it to fit re-emitting its existing files, and truncation doubles it, up to 65536
 *   --ctx N              Context ceiling, checked before every model call (else DELEGATE_CTX, the config file, 262144)
 *   --log FILE           Write progress to FILE instead of the default log file. stdout is always the report only.
 *   --verbose            Progress on stderr, no log file; --log wins if both are given.
 *   --lock-wait N        Seconds to wait for another run to finish (default: 150 for an ask, 120 for an agent run), then move on to DeepSeek or Haiku
 *   --no-overflow        Wait, then exit 3, instead of moving on
 *   --cloud              run on DeepSeek (flash for asks, v4-pro for changes), paced to $10 a month; see --help
 *   --haiku              run an ask or agent task on Haiku 5.5 (the user's Claude login)
 *   --diff               write: print a unified diff of every file written, after the report
 *   --no-review          write: skip the model's self-review pass
 *   --gate-timeout N     write: seconds one gate command may run before it is killed (default: 300; 0 = no limit)
 *   --ask QUESTION       ask mode without a spec file; repeat it for several questions, one answer each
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
 * Output: progress to a log file (one per run under the usage log's directory, or --log FILE; --verbose keeps it on stderr); the report on stdout.
 *   write:  SUMMARY: pass=<name> status=green|failed files=<path>:<N>L(<new|+a/-r>) gate=<g> [attempts=<n>] [asserts=<k>/<n>] review=<r> elapsed=<s>s
 *           REVIEW:  pass=<name> ... (only when the reviewer found something)
 *           STATUS:  green — ... | failed — <reason> ...
 *   ask:    <the answer>
 *           WARNING: ... (read budget exhausted, the answer was cut off, or the answer was
 *                    forced because the turns or the context ran out)
 *           STATUS:  answered — <n> turn(s), <k> file(s) read, ... | failed — <reason>
 *   either: STATUS: aborted — <reason>
 * Exit codes: 0 green/answered, 1 internal error, 2 failed, 3 server/model unavailable, 4 bad spec or setup,
 * 5 the --cloud budget is used up, 6 refused for --cloud (security boundary), 7 the call deadline passed (+grace).
 */

import {
  existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, writeSync, appendFileSync,
} from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";

// Settings, first match wins: flag > environment > config file > built-in. The built-ins
// are the one server this build targets; the rest exist only to point somewhere else.
//   url    --url    DELEGATE_URL    "url"    else http://127.0.0.1:8081
//   model  --model  DELEGATE_MODEL  "model"  else qwen4-35b, else the only model the server lists
//          (a spec's "model" sits between --model and DELEGATE_MODEL)
//   ctx    --ctx    DELEGATE_CTX    "ctx"    else 262144 (the server's -c)
//   vision —        DELEGATE_VISION_MODEL "visionModel" else the text model (DELEGATE_MODEL, "model", qwen4-35b)
const CONFIG_PATH = process.env.DELEGATE_CONFIG
  || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "delegate-to-local", "config.json");
const FALLBACK_URL = "http://127.0.0.1:8081";
const FALLBACK_MODEL = "qwen4-35b";
const FALLBACK_CTX = 524_288;
const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_MAX_TOKENS = 8000;
// Ask answers run long (median ~450 words) because the prompt says to cite and cover
// everything; 2000 tokens keeps the default short, and the cut-off warning points at
// --max-tokens 8000 for the long form.
const ASK_DEFAULT_MAX_TOKENS = 2000;
// Every answer char stays in the caller's context for the rest of its session. 2026-11-10..12-01:
// answers averaged 2,568 chars (prompt asks for ~200 words), p90 5,666; 29% ran past 3,000. A cut there
// would drop the end of the answer, so a long answer goes back to the same model once to be shortened
// (GPU seconds, no caller tokens), and the shorter one is used only when it keeps every path:line.
const ASK_CONDENSE_CHARS = 3000;
const ASK_CONDENSE_TOKENS = 900;
// 30 was too few to map a whole module (a real project, 2026-10-05: read 30 files, still had parts to go).
// The time limit below still bounds an ask.
const DEFAULT_READ_BUDGET = 60;
// Turns are cheap (1-6 s each with the prompt prefix cached); the time limit below is what
// bounds an ask. Measured 2026-10-05: three web-app asks all used 20 turns and were right.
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

// Local cooldown. 2026-11-29 12:21-12:43: the vision entry would not start ("upstream command exited
// prematurely") and 37 look calls in a row each failed on it. After LOCAL_TRIP_FAILS server failures of
// one entry inside LOCAL_TRIP_WINDOW_MS, runs for that entry skip the local model until
// LOCAL_COOLDOWN_MS after the last failure; one good local run clears it. Only server failures count
// (HTTP errors, refused connections), never a task the model could not do.
const LOCAL_HEALTH = join(dirname(USAGE_LOG), "local-health.json");
const LOCAL_TRIP_FAILS = 3;
const LOCAL_TRIP_WINDOW_MS = 10 * 60_000;
const LOCAL_COOLDOWN_MS = 10 * 60_000;

function readHealth(): Record<string, number[]> {
  try {
    return JSON.parse(readFileSync(LOCAL_HEALTH, "utf8")) as Record<string, number[]>;
  } catch {
    return {};
  }
}

function writeHealth(h: Record<string, number[]>): void {
  try {
    mkdirSync(dirname(LOCAL_HEALTH), { recursive: true });
    writeFileSync(LOCAL_HEALTH, JSON.stringify(h));
  } catch {
    // never fail a run over bookkeeping
  }
}

/** A server failure of this llama-swap entry; keeps only failures inside the trip window. */
function noteLocalServerFailure(entry: string, now = Date.now()): void {
  const h = readHealth();
  h[entry] = [...(h[entry] ?? []).filter((t) => now - t < LOCAL_TRIP_WINDOW_MS), now];
  writeHealth(h);
}

/** A local run on this entry reached the model and got a reply: the entry is healthy again. */
function noteLocalServerOk(entry: string): void {
  const h = readHealth();
  if (!h[entry]) return;
  delete h[entry];
  writeHealth(h);
}

/** When this entry is cooling down: how many failures tripped it and when it may be tried again. */
function localCooldown(entry: string, now = Date.now()): { fails: number; until: number } | null {
  const times = (readHealth()[entry] ?? []).filter((t) => now - t < LOCAL_TRIP_WINDOW_MS);
  if (times.length < LOCAL_TRIP_FAILS) return null;
  const until = Math.max(...times) + LOCAL_COOLDOWN_MS;
  return until > now ? { fails: times.length, until } : null;
}

const isServerFailure = (note: string, errors = ""): boolean => note.startsWith("model server request failed")
  // Agent mode reaches the model through the claude CLI and a relay: a dead server shows up as the CLI's error.
  || (note === "agent run failed" && /API Error:? ?5\d\d|status (code )?5\d\d|ECONNREFUSED|Connection error|exited prematurely/i.test(errors));

// Run lock, one file per server. Tests point DELEGATE_LOCK_DIR at a temp dir.
const LOCK_DIR = process.env.DELEGATE_LOCK_DIR || join(homedir(), ".cache", "delegate-to-local");
// 2026-11-04: 20% of runs waited (median 58 s, p90 128 s), and parallel subagents can queue far
// longer. An ask or agent run that would wait past this goes to the next backend (see leaveLocal).
const DEFAULT_LOCK_WAIT_S = 120;
// Runs queued ahead (the holder not counted) that send an ask or agent run on at once: with a
// median ask of 52 s and agent run of 124 s, two ahead plus the holder already means minutes.
// ponytail: a count, not a time estimate; weigh the holder's age and mode if it overflows too early.
const OVERFLOW_QUEUE = 2;
// 2026-11-08: 126 asks overflowed to Haiku at once with 2 queued ahead, and 112 after the 120 s wait; a local ask
// is about 60 s (median), so one or two ahead usually clear within 150 s, and the GPU answer costs nothing.
const DEFAULT_LOCK_WAIT_ASK_S = 150;
const OVERFLOW_QUEUE_ASK = 3;
// Seconds a run is expected to hold the GPU, written into its lock and ticket. A waiter adds them up
// (etaAhead) and moves on at once when the wait cannot fit its --lock-wait.
// Local run times, usage log 2026-10-25..11-10: ask median 60-93 s, agent 142-170 s, look 10 s.
const EXPECT_S = { ask: 90, look: 15, agent: 200, write: 300 };
const LOCK_POLL_MS = 2000;
const LOCK_HEARTBEAT_MS = 15_000; // the holder touches its lock file this often
const LOCK_STALE_MS = 60_000;     // an untouched lock whose pid we cannot see is stale after this
const TICKET_STALE_MS = 10_000;   // a waiter touches its queue ticket every poll

// DeepSeek, only with --cloud: for work that would otherwise land on Claude (the local model busy
// or failed, or a task too big for it). Prices 2026-11-02, CNY per 1M tokens off-peak (peak, Beijing
// 9-12 and 14-18 on weekdays, is 2x): flash 0.02 cache hit / 1 miss / 4 out; v4-pro 0.15 / 4.5 / 13.5.
// Priced on usage.jsonl's runs: a pro agent run ~$0.06, a flash ask ~$0.02. Asks and an agent's first
// round run on flash (SWE-bench Verified 78.6 vs pro 79.4, at about a quarter of the price); a failed
// agent round moves to pro. Write passes stay on pro.
const CLOUD_URL = (process.env.DELEGATE_CLOUD_URL || "https://api.deepseek.com").replace(/\/+$/, "");
const CLOUD_FLASH_MODEL = "deepseek-flash";
const CLOUD_PRO_MODEL = "deepseek-v4-pro";
// Never sent to DeepSeek (the user's rule): the run is refused, exit 6. 2026-11-04: invoice-payment
// idempotency tasks went to --cloud although the skill says payments never do.
const CLOUD_BOUNDARY = /\b(auth|authn|authz|authenticat\w*|authoriz\w*|oauth|jwt|log ?in|sign ?in|passwords?|payments?|stripe|billing|migrations?|rls|row[- ]level security|secrets?|credentials?|api[ _-]?keys?|private[ _-]?keys?|personal data|pii)\b/i;
const CLOUD_KEY_PATH = join(dirname(CONFIG_PATH), "deepseek.key");
// $10 a month, paced by the week so one heavy day cannot spend it all, and by the day so one
// busy day (2026-11-04: the week's $2.30 in 2 hours) cannot spend the week.
const CLOUD_WEEK_USD = Number(process.env.DELEGATE_CLOUD_WEEK_USD) || 2.3;
// The day's cap: half of what the week had left when the day began, at least $0.50, so one busy day
// leaves the rest of the week some DeepSeek. A fixed $0.50 (until 2026-11-20) sent 54 runs to Haiku on two
// busy days while the weeks spent about $0.60 of their $2.30. The week cap still bounds the month.
// DELEGATE_CLOUD_DAY_USD sets a fixed cap instead.
const CLOUD_DAY_USD_FIXED = Number(process.env.DELEGATE_CLOUD_DAY_USD) || 0;
const CLOUD_DAY_MIN_USD = 0.5;
function cloudDayCap(weekSpent: number, todaySpent: number): number {
  if (CLOUD_DAY_USD_FIXED) return CLOUD_DAY_USD_FIXED;
  return Math.max(CLOUD_DAY_MIN_USD, (CLOUD_WEEK_USD - weekSpent + todaySpent) / 2);
}
const CLOUD_MIN_BALANCE_USD = 0.3;
// The advisor (advise() near cloudGate): a stuck local run gets short guidance from DeepSeek
// instead of failing over. Full DeepSeek runs stop once the week's spend reaches the week minus
// this share; the share is kept for advice, which runs up to the full CLOUD_WEEK_USD and the day cap.
const ADVICE_RESERVE_SHARE = 0.2;
const ADVICE_MAX_PER_RUN = 3;
const CLOUD_LEDGER = join(dirname(USAGE_LOG), "cloud-balance.jsonl");
const CNY_PER_USD = 7.1;
let cloudKey: string | null = null; // set by --cloud; every request to the server then carries it
// Haiku 5.5 on the user's Claude login, the last backend: local model -> DeepSeek -> Haiku -> the caller.
// It costs Pro usage, but far less than the caller (Opus or Sonnet) doing the work in its own
// context, and it takes the boundary tasks DeepSeek may not see. Ask and agent mode only.
// Probed 2026-11-04: `claude -p --model claude-haiku-5-5` through a pass-through relay keeps its OAuth login.
const HAIKU_URL = (process.env.DELEGATE_HAIKU_URL || "https://api.anthropic.com").replace(/\/+$/, "");
const HAIKU_MODEL = "claude-haiku-5-5";
type Backend = "local" | "cloud" | "haiku";
let backend: Backend = "local";
let overflowNote = ""; // why this run left the local model, for the report and the usage log
const PROCESS_STARTED = Date.now();
let lastAgentFailure = ""; // why the last agent run failed ("time limit", "retries exhausted", a round note)
let lastAgentErrors = ""; // the error text that came with it (for "agent run failed": what the claude CLI said)
let reserveSecondRun = false; // a single foreground agent run: keep time in the call for a second run
const LOCAL_END_S = 420;        // such a local run ends by this second of the call (12 of 398 went green later, 13 failed later)
const FALLBACK_CALL_S = 570;    // a foreground Bash call ends at 600 s; everything must finish inside it
const MIN_RESERVED_RUN_S = 240; // but no run gets less than this, however long it waited
let holdFailureDetail = false; // a failed agent run keeps its FIX and errors back: a second run may follow
let heldFailureDetail = "";
let stdinText: string | null = null; // --stdin input, read once: a second run and each ask of a batch get it too
// What the agent relay's background reader summed over the run's Anthropic events, for the usage log.
let relayPromptTokens = 0;
let relayCachedTokens = 0;
const authHeaders = (): Record<string, string> => (cloudKey ? { Authorization: `Bearer ${cloudKey}` } : {});
// What a cloud run may not read or copy: the code goes to DeepSeek, the project's secrets must not.
const SECRET_FILE_RE =
  /(^|\/)(\.env(?!\.(example|sample|template)$)(\.[\w.-]+)?|[^/]*\.(pem|key|p12|pfx|keystore)|id_(rsa|dsa|ecdsa|ed25519)|\.npmrc|\.netrc|\.pgpass|credentials(\.json)?|[^/]*secrets?\.(json|ya?ml|toml|env))$/i;
// And everything under a directory with one of these names.
const SECRET_DIR_RE = /(^|\/)(\.?secrets?|\.ssh|\.aws|\.gnupg|\.docker|credentials)(\/|$)/i;
const isSecretFile = (rel: string) => cloudKey !== null && (SECRET_FILE_RE.test(rel) || SECRET_DIR_RE.test(rel));

// Qwen's thinking-mode setting (model card: temp 1.0; top-p 0.95 and top-k 20 come from the server).
// Measured 2026-10-20, llm-bench's three write passes x3: 0.2 with 0.6 on retries took 20 attempts and
// 1921 s, 1.0 took 18 and 1525 s; all 18 green. No worse; most of the time gap is one slow 0.2 run.
const GEN_TEMPERATURE = 1.0;
// Write and fix calls think unless DELEGATE_WRITE_THINK=off (experiment switch). Measured on qwen38-27b
// 2026-10-09, llm-bench's three write passes: thinking on, green on attempt 1 twice and attempt 2 once
// (26, 110, 203 s); off, 2-3 attempts each (15, 88, 141 s) and the review found more to fix. Off writes
// 3-5x faster but is wrong more often; on stays the default.
const WRITE_THINK = process.env.DELEGATE_WRITE_THINK !== "off";
const ERROR_CONTEXT_LINES = 3; // numbered lines shown above and below each error location on a retry
const MAX_ERROR_LOCATIONS = 10;
const CITE_LINES_MAX = 60;     // --cite-lines N: at most this many lines around each cited line
const CITE_MAX_CITATIONS = 8;  // --cite-lines: at most this many path:line citations are printed
const CITE_MAX_FILE_BYTES = 2_000_000; // --cite-lines: files over this are skipped
const QUOTE_MAX_LINES = 400;   // path:start-end ranges and cited excerpts: lines printed per call, all files together
const QUOTE_MAX_CHARS = 24_000; // ... and characters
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
// Qwen4 review calls: one diff, a short verdict; more thinking only circled (2026-12-06).
const REVIEW_THINK_BUDGET = Number(process.env.DELEGATE_REVIEW_THINK_BUDGET) || 2048;
const REQUEST_TIMEOUT_MS = 1_800_000; // 30 min; safe because chat() streams
const RELAY_REQUEST_MS = 600_000; // one model request through the relay; the claude child's own stall watchdog and timeout cover the run
// qwen38-27b thinks (--reasoning-budget 4096). Thinking counts against max_tokens, so a call that
// thinks gets this much extra room (the server's --reasoning-budget). Ask and agent turns never think:
// thinking eats the small tool-turn budgets and, at a big context, took 27-72 s per turn.
// Write and fix calls: DELEGATE_WRITE_THINK=on|off (experiment switch, see WRITE_THINK). The review
// call always thinks: one small call, and it has to reason about a diff.
const THINK_HEADROOM = 4096;
// Qwen4-35B (2026-12-06): hard tasks think 13-29k tokens (Reddit, Unsloth); a 4k cap cut its plans short.
// Its llama-swap entry sets --reasoning-budget to the same value.
const QWEN4_THINK_HEADROOM = Number(process.env.DELEGATE_QWEN4_THINK_HEADROOM) || 16384;
const thinkHeadroom = (model: string): number => (/qwen4/i.test(model) ? QWEN4_THINK_HEADROOM : THINK_HEADROOM);
const MAX_ERROR_CHARS = 12_000;
// The caller reads the report in its own tokens: it gets the head of the last errors,
// which is what a contract fix needs; the log keeps them whole.
const REPORT_ERROR_CHARS = 2500;
const MAX_REVIEW_CHARS = 1500;
const CHARS_PER_TOKEN = 3.5; // rough, for the prompt-size pre-flight only
// qwen4-35b prefill: ~5,500 tok/s on long prompts (2026-12-06; the removed flash-next ~4,000, the 27B ~480). For the log estimate only.
const PREFILL_TOK_PER_SEC = 5500;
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
// Logging. Progress goes to a log file (one per run under the usage log's directory, or
// --log FILE); --verbose keeps it on stderr. The report goes to stdout.
// ---------------------------------------------------------------------------

let logSink: (line: string) => void = (line) => console.error(line);
let logPath: string | null = null; // where progress goes; the failed-run report names it

function log(msg: string) {
  logSink(msg);
  progress(); // a log line is progress: bump the registry's mtime (at most once every 5 s)
}

function useLogFile(path: string) {
  const fd = openSync(path, "a");
  logSink = (line) => writeSync(fd, line + "\n");
  logPath = path;
}

// Where a run's progress goes when --log is not given: one file per run, kept 7 days.
const RUNS_DIR = join(dirname(USAGE_LOG), "runs");

function pruneRunsDir() {
  try {
    const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
    for (const f of readdirSync(RUNS_DIR)) {
      const p = join(RUNS_DIR, f);
      if (f.endsWith(".log") && statSync(p).mtimeMs < cutoff) rmSync(p);
    }
  } catch {
    // a missing or unreadable runs dir is no reason to fail a run
  }
}

function defaultLogPath(): string {
  mkdirSync(RUNS_DIR, { recursive: true });
  pruneRunsDir();
  const d = new Date();
  const p2 = (n: number) => String(n).padStart(2, "0");
  return join(RUNS_DIR, `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}-${process.pid}.log`);
}

function die(msg: string, code: number): never {
  log(`Error: ${msg}`);
  console.error(`Error: ${msg}`);
  console.log(`STATUS: aborted — ${msg.split("\n")[0]}`);
  process.exit(code);
}

// ---------------------------------------------------------------------------
// Live-run registry: one file per running process, so another session can ask
// --status whether a background run is alive and making progress.
// ---------------------------------------------------------------------------

const ACTIVE_DIR = join(dirname(USAGE_LOG), "active");

type RunPhase = "waiting for GPU" | "model" | "gate" | "review" | "applying";

interface ActiveRun {
  pid: number;
  mode: "ask" | "agent" | "batch" | "look" | "write";
  root: string;
  started: string;
  log: string | null;
  tasks: number;
  deadline: string | null; // the call deadline (ISO), from --deadline or its default; null only before main() sets it
  task: string;
  phase: string;
}

let activeInfo: ActiveRun | null = null;
let activePath: string | null = null;
let lastActiveTouch = 0;

// The call deadline: the absolute end time (ms) of this whole process, so a background run
// always ends and its caller is always woken. null until main() computes it from --deadline.
let callDeadlineAt: number | null = null;
let callDeadlineS = 0; // the --deadline value in seconds, for the report lines
// Grace after the deadline before the hard backstop kills a call stuck in an await that
// never returns; DELEGATE_DEADLINE_GRACE_MS shrinks it for tests.
const DEADLINE_GRACE_MS = Number(process.env.DELEGATE_DEADLINE_GRACE_MS ?? 60_000);
// True while an agent applyChanges or a write-mode applyResponse is writing files: the
// backstop waits for it to finish before it kills the descendants, so a file is never
// left half-written.
let applying = false;

/** Seconds left until the call deadline, or null when there is none. */
function deadlineLeftMs(): number | null {
  return callDeadlineAt === null ? null : callDeadlineAt - Date.now();
}

/**
 * The hard backstop: a call stuck in an await that never returns (a server that accepts and
 * never answers, a stream that never ends). It fires deadline + grace, waits for any file
 * application to finish, SIGKILLs every descendant of this process, prints the abort line
 * and exits 5. The exit handler removes the lock and the registry file.
 */
function armDeadlineBackstop(): void {
  if (callDeadlineAt === null) return;
  setTimeout(() => {
    const phase = activeInfo?.phase ?? "model";
    const task = activeInfo?.task ?? "1/1";
    const finish = () => {
      // Every descendant of this process: walk /proc, field 4 of stat is the ppid.
      const pids = new Set<number>([process.pid]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const e of readdirSync("/proc")) {
          if (!/^\d+$/.test(e)) continue;
          let stat: string;
          try { stat = readFileSync(`/proc/${e}/stat`, "utf8"); } catch { continue; }
          const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
          if (pids.has(ppid) && !pids.has(Number(e))) { pids.add(Number(e)); changed = true; }
        }
      }
      for (const pid of pids) {
        if (pid === process.pid) continue;
        try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
      }
      const line = `STATUS: aborted — call deadline ${callDeadlineS}s passed (+${Math.round(DEADLINE_GRACE_MS / 1000)}s grace) while ${phase} on task ${task}; reports above stand, the rest did not run.`;
      console.log(line);
      console.log(`FIX: split the work into smaller calls, or raise --deadline.`);
      log(line);
      process.exit(7);
    };
    if (applying) {
      // Wait for a file application to finish, but never more than 30 s: a write that never
      // returns must not keep the call alive.
      const giveUp = Date.now() + 30_000;
      const wait = setInterval(() => { if (!applying || Date.now() > giveUp) { clearInterval(wait); finish(); } }, 500);
    } else {
      finish();
    }
  }, Math.max(0, callDeadlineAt - Date.now()) + DEADLINE_GRACE_MS).unref();
}

function writeActive(): void {
  if (!activeInfo) return;
  try {
    mkdirSync(ACTIVE_DIR, { recursive: true });
    if (!activePath) activePath = join(ACTIVE_DIR, `${process.pid}.json`);
    // Write then rename, so --status never reads a half-written file.
    writeFileSync(`${activePath}.tmp`, JSON.stringify(activeInfo));
    renameSync(`${activePath}.tmp`, activePath);
    lastActiveTouch = Date.now();
  } catch {
    // never fail a run over bookkeeping
  }
}

/**
 * Touch the registry file: with a phase (and task), update and rewrite it; without, bump the
 * mtime at most once every 5 s. Never throws: a registry write must not take a run down.
 */
function progress(phase?: RunPhase, task?: string): void {
  if (!activeInfo) return;
  try {
    if (phase !== undefined) activeInfo.phase = phase;
    if (task !== undefined) activeInfo.task = task;
    if (phase !== undefined || task !== undefined || Date.now() - lastActiveTouch >= 5000) writeActive();
    else if (activePath && existsSync(activePath)) utimesSync(activePath, new Date(), new Date());
  } catch {
    // ignore
  }
}

function removeActive(): void {
  if (activePath) rmSync(activePath, { force: true });
  activePath = null;
  activeInfo = null;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EPERM") return true;
    return false;
  }
  return true;
}

/** Read the live-run registry: one entry per live run, oldest first; drops the files of dead pids. */
function readActiveRuns(): { info: ActiveRun; path: string; mtimeMs: number }[] {
  const entries: { info: ActiveRun; path: string; mtimeMs: number }[] = [];
  try {
    for (const f of readdirSync(ACTIVE_DIR)) {
      if (!f.endsWith(".json")) continue;
      const path = join(ACTIVE_DIR, f);
      let info: ActiveRun;
      try {
        info = JSON.parse(readFileSync(path, "utf8")) as ActiveRun;
      } catch {
        continue;
      }
      if (typeof info.pid !== "number" || !pidAlive(info.pid)) {
        rmSync(path, { force: true });
        continue;
      }
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(path).mtimeMs;
      } catch {
        continue;
      }
      entries.push({ info, path, mtimeMs });
    }
  } catch {
    // no active dir yet: nothing is running
  }
  entries.sort((a, b) => (Date.parse(a.info.started) || 0) - (Date.parse(b.info.started) || 0));
  return entries;
}

function runLine(e: { info: ActiveRun; mtimeMs: number }): string {
  const i = e.info;
  const now = Date.now();
  const elapsed = Math.max(0, Math.round((now - (Date.parse(i.started) || now)) / 1000));
  const last = Math.max(0, Math.round((now - e.mtimeMs) / 1000));
  const deadline = i.deadline ? new Date(i.deadline).toTimeString().slice(0, 8) : "none";
  return `RUN: pid=${i.pid} ${i.mode} task=${i.task} phase=${i.phase} elapsed=${elapsed}s last-progress=${last}s ago deadline=${deadline} root=${i.root}${last > (i.phase === "gate" ? DEFAULT_GATE_TIMEOUT_S + 30 : 180) ? " STALLED?" : ""}`;
}

/** --status: one line per live run, oldest first; drops the files of dead pids. Always exits 0. */
function printStatus(): never {
  const entries = readActiveRuns();
  for (const e of entries) console.log(runLine(e));
  console.log(entries.length > 0 ? `STATUS: ${entries.length} run(s) live` : "STATUS: no live runs");
  process.exit(0);
}

/**
 * --wait: exit 0 once no matching run is live (re-checked for up to 5 s after the first empty
 * look, in case a run started a moment ago has not written its file yet), or exit 2 after
 * --max-seconds (default 540, so it ends inside a 600 s foreground Bash call) with one RUN line
 * per matching run still live. --root and --pid filter; the wait itself never registers.
 */
function printWait(flags: Record<string, string | boolean>, lists: Record<string, string[]>): never {
  const root = flags.root !== undefined ? resolve(String(flags.root)) : null;
  const pids = (lists.pid ?? []).map(Number);
  const matches = (e: { info: ActiveRun; mtimeMs: number }) =>
    (root === null || e.info.root === "" || resolve(e.info.root) === root) &&
    (pids.length === 0 || pids.includes(e.info.pid));
  const limitS = numberFlag(flags, "max-seconds", 540);
  const start = Date.now();
  const limitAt = start + limitS * 1000;
  const seen = new Set<number>();
  let entries = readActiveRuns().filter(matches);
  if (entries.length === 0) {
    // A run started a moment ago may not have written its file yet: look again for up to 5 s.
    const giveUpAt = start + 5000;
    while (entries.length === 0 && Date.now() < giveUpAt) {
      const waitMs = Math.min(2000, giveUpAt - Date.now());
      if (waitMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
      entries = readActiveRuns().filter(matches);
    }
  }
  while (entries.length > 0) {
    for (const e of entries) seen.add(e.info.pid);
    if (Date.now() >= limitAt) {
      const still = readActiveRuns().filter(matches);
      for (const e of still) console.log(runLine(e));
      console.log(`STATUS: still running — ${still.length} run(s) after ${Math.round((Date.now() - start) / 1000)}s; run --wait again, or end your turn: a background run's notice wakes you`);
      process.exit(2);
    }
    const waitMs = Math.min(2000, limitAt - Date.now());
    if (waitMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
    entries = readActiveRuns().filter(matches);
  }
  console.log(`WAIT: ${seen.size} run(s) ended after ${Math.round((Date.now() - start) / 1000)}s`);
  console.log("STATUS: no live runs");
  process.exit(0);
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
  if (isSecretFile(rel)) return "holds secrets, which a --cloud run may not send";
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
// Model server client: llama-swap's OpenAI-compatible /v1/chat/completions, streamed, with tools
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
  /** Prompt tokens the server processed (timings.prompt_n + timings.cache_n, else usage.prompt_tokens). */
  promptTokens?: number;
  /** Prompt tokens the server served from its cache (timings.cache_n, else usage.prompt_tokens_details.cached_tokens). */
  cachedTokens?: number;
  /** Prompt + completion tokens the server reported in usage, when it did (DeepSeek). */
  totalTokens?: number;
}

async function listModels(url: string): Promise<string[]> {
  const res = await fetch(`${url}/v1/models`, { headers: authHeaders(), signal: AbortSignal.timeout(5000) });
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
  thinkBudget?: number,
): Promise<ChatResult> {
  const started = Date.now();
  // Qwen4 (2026-12-06): the server's budget is a ceiling; each call asks for what it needs
  // (llama-server reads thinking_budget_tokens). Near-greedy sampling makes its thinking circle
  // until the budget runs out (E1 self-review: 86 s of thinking, 2 chars of answer at temp 0.1),
  // so a thinking call never goes below Qwen's lowest recommended temperature.
  const qwen4Think = think && !cloudKey && /qwen4/i.test(model);
  const headroom = qwen4Think ? (thinkBudget ?? QWEN4_THINK_HEADROOM) : thinkHeadroom(model);
  if (qwen4Think) {
    sampling = { ...sampling, thinking_budget_tokens: headroom };
    temperature = Math.max(temperature, 0.6);
  }
  const res = await fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({
      model, messages, max_tokens: think ? maxTokens + headroom : maxTokens, temperature, stream: true, ...sampling,
      // DeepSeek thinks unless told not to; llama-server takes Qwen's template switch.
      ...(cloudKey ? { thinking: { type: think ? "enabled" : "disabled" } }
        : think ? {} : { chat_template_kwargs: { enable_thinking: false } }),
      ...(tools && tools.length > 0 ? { tools } : {}),
    }),
    // The smaller of the request timeout and the time left to the call deadline (minimum 5 s):
    // a request must not outlive the call.
    signal: AbortSignal.timeout(Math.max(5000, Math.min(REQUEST_TIMEOUT_MS, deadlineLeftMs() ?? REQUEST_TIMEOUT_MS))),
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
  // Usage the server reports in a streamed chunk, if it does: llama-server's timings
  // (cache_n = prompt tokens served from cache, prompt_n = processed) or OpenAI-style usage.
  let timings: { cache_n?: number; prompt_n?: number } | null = null;
  let usage: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } | null = null;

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
          timings?: { cache_n?: number; prompt_n?: number };
          usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
        };
        const c = j.choices?.[0];
        if (j.timings) timings = j.timings; // the last chunk seen wins
        if (j.usage) usage = j.usage;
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
  // Neither timings nor usage: leave them undefined, the usage log drops the fields.
  const promptTokens = timings
    ? (timings.prompt_n ?? 0) + (timings.cache_n ?? 0)
    : usage?.prompt_tokens;
  const cachedTokens = timings ? timings.cache_n : usage?.prompt_tokens_details?.cached_tokens;
  const totalTokens = usage && (usage.prompt_tokens !== undefined || usage.completion_tokens !== undefined)
    ? (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0)
    : undefined;
  return {
    content, toolCalls, finishReason, elapsedMs: Date.now() - started,
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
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

// One failing test, as bun test ("(fail) name"), vitest ("FAIL file > name", "× name") and jest ("● a › b", "✕ name") print it.
const TEST_FAIL_LINE_RE = /^\s*(\(fail\)|FAIL\b|[×✕✗●])/;

/**
 * True when a test run's failures are all ones the run before the change had too, timings and
 * other numbers aside. With no failure line to compare, the whole outputs must match.
 */
function onlyOldTestFailures(before: string, after: string): boolean {
  const fails = (out: string) => out.split("\n").filter((l) => TEST_FAIL_LINE_RE.test(l)).map((l) => sansNumbers(l.trim()));
  const now = fails(after);
  if (now.length === 0) return sansNumbers(before) === sansNumbers(after);
  const old = new Set(fails(before));
  return now.every((l) => old.has(l));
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

// Agent mode: a bug hunt on the diff, not a contract check. 2026-11-07, 23 real fix tasks: the
// contract review argued against the task (E1, E2), while reviews of the same kind of diff on Haiku
// found real bugs in 4 changes: a flag set while its card was still open, the wrong field edited,
// a Ctrl+Z handler that caught every Ctrl+Z, held keys with no timeout, and a focus change that
// broke the other screen using the component.
const AGENT_REVIEW_SYSTEM = [
  "You review a diff an agent made for a task. Find bugs the change brings in. The task itself is right: never argue against what it asks for.",
  "",
  "Reply with exactly the single word OK when you see no real bug.",
  "Otherwise reply with a numbered list of at most 5 bugs. Each item: path:line, what goes wrong and when (the input or user action), in one or two sentences.",
  "",
  "Look for:",
  "- the wrong target: the change edits a different field, prop, handler or element than the one the task names;",
  "- state set at the wrong time: a flag, status or cache updated before the event it stands for, or never reset;",
  "- handlers that catch too much: a global key, click or focus handler that acts outside the case the task names, or stays on after it;",
  "- waits with no end: held input, a pending promise, a timer or listener with no timeout or cleanup;",
  "- other uses broken: the \"Other uses\" lines name places that use what changed; say which one the change breaks and how;",
  "- wrong arithmetic, index math, null or empty cases.",
  "Ignore style, naming, comments, missing tests and hypothetical improvements. Never rewrite the code.",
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
  system = REVIEW_SYSTEM,
): Promise<string | null> {
  const user = [
    `Task contract:\n${task}`,
    checks.length > 0 ? `Contract checks (already verified mechanically):\n${checks.map((c) => `- ${c}`).join("\n")}` : "",
    ...sections,
  ].filter(Boolean).join("\n\n");
  const messages: ChatMessage[] = [{ role: "system", content: system }, { role: "user", content: user }];
  if (transcriptTokens(messages) + REVIEW_MAX_TOKENS > opts.ctx) {
    throw new Error(`review prompt ~${transcriptTokens(messages)} tok does not fit the ${opts.ctx} tok context`);
  }
  const t0 = Date.now();
  // Haiku has no chat-completions endpoint on the user's login: one claude -p call instead.
  const text = (opts.url === HAIKU_URL
    ? (await haikuText(system, user, 2, opts.workDir, 120)).text
    : (await chat(messages, opts.model, REVIEW_MAX_TOKENS, REVIEW_TEMPERATURE, opts.url, undefined, {}, true, REVIEW_THINK_BUDGET)).content).trim();
  log(`  review: ${Math.round((Date.now() - t0) / 1000)}s, ${text.length} chars`);
  if (text === "" || /^(ok\b|no (real )?(defects?|issues?|problems?)|looks good|lgtm)/i.test(text)) return null;
  return truncate(text, MAX_REVIEW_CHARS);
}

// The reviewer of a green agent run only saw the diff, and 3 of 6 findings on 2026-12-04 were
// false (a `continue` said to skip a line running before it; a note said to appear in every round
// though it is built once for round 1). One read-only ask over the work copy re-reads the cited
// lines, so only findings that hold up reach the caller. --cloud/--haiku runs skip it.
const VERIFY_MIN_LEFT_S = 90;          // less time left than this: no verify pass
const VERIFY_FINDINGS_CHARS = 4000;    // a longer findings text would crowd out the reads
const VERIFY_ANSWER_TOKENS = 2000;     // one short line per finding
const VERIFY_READ_BUDGET = 10;
const VERIFY_MAX_TURNS = 10;
const VERIFY_CALL_MAX_S = 150;

/** The reviewer's findings split at the line-leading "1.", "2.", ... ; a finding keeps its continuation lines. */
function splitFindings(text: string): string[] {
  const items: string[] = [];
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    if (/^\s*\d+[.)](\s*:?\s*\S|$)/.test(line)) items.push(line);
    else if (items.length > 0 && line.trim() !== "") items[items.length - 1] += `\n${line}`;
  }
  return items;
}

/** "<n>: REAL - ..." / "<n>: FALSE - ..." answer lines as finding number -> real, later lines win. */
function parseVerifyVerdicts(answer: string): Map<number, boolean> {
  const verdicts = new Map<number, boolean>();
  for (const line of answer.split("\n")) {
    const m = /^\D{0,3}(\d+)\s*[:.)\-]?\s*\**\s*(REAL|FALSE)\b/i.exec(line);
    if (m) verdicts.set(Number(m[1]), m[2].toUpperCase() === "REAL");
  }
  return verdicts;
}

/** The same answer lines' short reasons, keyed by finding number. */
function verifyReasons(answer: string): Map<number, string> {
  const reasons = new Map<number, string>();
  for (const line of answer.split("\n")) {
    const m = /^\D{0,3}(\d+)\s*[:.)\-]?\s*\**\s*(?:REAL|FALSE)\b[^\S\n]*[-–—:]?[^\S\n]*(.*)$/i.exec(line);
    if (m) reasons.set(Number(m[1]), truncate(m[2].replace(/[*_]+$/g, "").trim(), 200));
  }
  return reasons;
}

/** The question that checks each diff-only finding against the code itself. */
function verifyFindingsQuestion(task: string, findings: string): string {
  return [
    "A reviewer read only the diff of a change and claims the numbered findings below. For each, open the cited file and lines in this project and decide: REAL if the code really has that bug, FALSE if the code does not do what the finding says (it misread the code, the line runs elsewhere, the case cannot happen, or it argues against the task). Answer exactly one line per finding: `<number>: REAL - <one short reason>` or `<number>: FALSE - <one short reason>`.",
    `Task of the change: ${truncate(task.replace(/\s+/g, " ").trim(), 2000)}`,
    "",
    "Findings:",
    truncate(findings, VERIFY_FINDINGS_CHARS),
  ].join("\n");
}

/** A small read-only ask over the work copy: a handful of greps and reads, one short answer. */
function verifyFindingsOpts(
  root: string, base: { url: string; model: string; ctx: number }, leftMs: number,
): AskOptions {
  return {
    root, url: base.url, model: base.model, ctx: base.ctx, maxTokens: VERIFY_ANSWER_TOKENS,
    readBudget: VERIFY_READ_BUDGET, maxTurns: VERIFY_MAX_TURNS,
    maxSeconds: Math.max(30, Math.min(VERIFY_CALL_MAX_S, Math.floor(leftMs / 1000))),
    maxReadChars: DEFAULT_MAX_READ_CHARS, maxFileBytes: DEFAULT_MAX_FILE_BYTES,
    toolTurnTokens: DEFAULT_TOOL_TURN_TOKENS, presencePenalty: DEFAULT_PRESENCE_PENALTY,
  };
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

/** Where else the names a change touched are used: "path:line: text" lines from files the change did not touch. */
function otherUses(root: string, changes: { path: string; before: string | null; after: string | null }[]): string[] {
  const codeRe = /\.(c|m)?[jt]sx?$/;
  const declRe = /^(export\s+)?(default\s+)?(async\s+)?(function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/;
  const changedPaths = new Set(changes.map((c) => c.path));
  const names: string[] = [];
  for (const c of changes) {
    if (names.length >= 8) break;
    if (c.before === null || c.after === null || c.before === c.after || !codeRe.test(c.path)) continue;
    const b = c.before.split("\n");
    const a = c.after.split("\n");
    const min = Math.min(a.length, b.length);
    let p = 0;
    while (p < min && a[p] === b[p]) p++;
    let s = 0;
    while (s < min - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
    let lo = p + 1;
    let hi = a.length - s;
    if (hi < lo) lo = hi = Math.max(1, Math.min(p + 1, a.length));
    const decls: { name: string; start: number }[] = [];
    a.forEach((line, i) => {
      const m = declRe.exec(line);
      if (m) decls.push({ name: m[5], start: i + 1 });
    });
    decls.forEach((d, i) => {
      const end = i + 1 < decls.length ? decls[i + 1].start - 1 : a.length;
      if (d.start <= hi && end >= lo && d.name.length >= 3 && !names.includes(d.name) && names.length < 8) names.push(d.name);
    });
  }
  if (names.length === 0) return [];

  const files = walkFiles(root, SKIP_DIRS).filter((f) => codeRe.test(f) && !changedPaths.has(f)).slice(0, 2000);
  const sources: { path: string; lines: string[] }[] = [];
  for (const f of files) {
    let text: string;
    try {
      text = readFileSync(join(root, f), "utf8");
    } catch {
      continue;
    }
    sources.push({ path: f, lines: text.split("\n") });
  }

  const out: string[] = [];
  for (const name of names) {
    if (out.length >= 20) break;
    const re = new RegExp(`(^|[^\\w$])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\w$]|$)`);
    let hits = 0;
    for (const src of sources) {
      if (hits >= 4 || out.length >= 20) break;
      for (let i = 0; i < src.lines.length; i++) {
        if (hits >= 4 || out.length >= 20) break;
        const line = src.lines[i];
        if (re.test(line)) {
          out.push(`${src.path}:${i + 1}: ${line.trim().slice(0, 160)}`);
          hits++;
        }
      }
    }
  }
  return out;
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
  applying = true;
  try {
    return await applyResponseInner(files, scope, baseline, allowShrink, root);
  } finally {
    applying = false;
  }
}

async function applyResponseInner(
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
  //     whole files when one is new. Measured 2026-09-30 on the previous 27B model: patch mode was exact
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
    progress("gate");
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
    // The call deadline is up: stop as the pass does when its attempts are used up.
    const dl = deadlineLeftMs();
    if (dl !== null && dl <= 0) {
      result.note = `call deadline (${callDeadlineS}s) reached`;
      log(`[${name}] stopping: the call deadline (${callDeadlineS}s) was reached before attempt ${attempt}`);
      break;
    }
    log(`[${name}] attempt ${attempt}/${totalAttempts}: requesting ${opts.model} (budget ${maxTokens})`);
    let response: ChatResult;
    try {
      response = await chat(messages, opts.model, maxTokens, GEN_TEMPERATURE, opts.url, undefined, {}, WRITE_THINK);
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
    progress("review");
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
        const fix = await chat(messages, opts.model, maxTokens, GEN_TEMPERATURE, opts.url, undefined, {}, WRITE_THINK);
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
    const rel = relative(root, abs) || ".";
    return isSecretFile(rel) ? `Error: "${rel}" holds secrets; this run may not read it.` : { abs, rel };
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

/** True when the question asks for file text itself ("quote X", "in full"): the script prints the lines the answer locates. */
function wantsText(question: string): boolean {
  return /\b(verbatim|in full(?! detail)|full contents?|whole file|entire file|word for word)\b|(?<!not |never |n't )\bquote\s+(the|it|them|each|every|lines?|[\w@.\/-]+\.\w+)\b/i.test(question);
}

const QUOTE_RULE = "Never type out code or file text. For each piece of text the question asks for, give its location as path:start-end, one per line with a few words saying what it is; the script prints those lines.";

/**
 * The numbered lines the answer cites, so the caller does not have to read the file. `path:line`
 * prints n lines either side (only when n > 0); `path:start-end` (hyphen or en dash) prints exactly
 * those lines (only when `ranges`). Paths are confined to root (like toolReadFile), de-duplicated,
 * capped at CITE_MAX_CITATIONS in answer order; binary files and files over CITE_MAX_FILE_BYTES are
 * skipped; ranges are clamped to the file and overlapping ones of a file print once. All excerpts
 * together stop at QUOTE_MAX_LINES lines and QUOTE_MAX_CHARS chars: the rest is named on one line.
 * Returns the text ("" when there is nothing to print) and the number of lines printed.
 */
async function citedExcerpts(root: string, answer: string, n: number, ranges: boolean): Promise<{ text: string; printed: number }> {
  const seen = new Set<string>();
  const cits: { path: string; a: number; b: number; range: boolean }[] = [];
  const refused: string[] = [];
  const dropped: string[] = [];
  for (const m of answer.matchAll(/([\w@.\/-]+\.\w+):(\d+)(?:[-\u2013](\d+))?/g)) {
    const path = m[1].replace(/^\.\/+/, "");
    const range = m[3] !== undefined && Number(m[3]) !== Number(m[2]);
    if (range ? !ranges : n <= 0) continue;
    const a = Math.min(Number(m[2]), Number(m[3] ?? m[2]));
    const b = Math.max(Number(m[2]), Number(m[3] ?? m[2]));
    const key = `${path}:${a}-${b}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const p = safePath(root, path);
    if (typeof p === "string") continue;
    if (!existsSync(p.abs) || !statSync(p.abs).isFile()) continue;
    if (statSync(p.abs).size > CITE_MAX_FILE_BYTES) continue;
    if (a < 1) continue;
    let real = p.rel;
    try { real = relative(root, realpathSync(p.abs)); } catch { /* keep rel */ }
    if ([p.rel, real].some((x) => SECRET_FILE_RE.test(x) || SECRET_DIR_RE.test(x))) {
      const msg = `${p.rel}: not printed (secret file)`;
      if (!refused.includes(msg)) refused.push(msg);
      continue;
    }
    if (cits.length >= CITE_MAX_CITATIONS) { dropped.push(range ? `${p.rel}:${a}-${b}` : `${p.rel}:${a}`); continue; }
    cits.push({ path: p.rel, a, b, range });
  }
  const files = new Map<string, string[] | null>();
  for (const c of cits) {
    if (files.has(c.path)) continue;
    const p = safePath(root, c.path);
    if (typeof p === "string" || (await looksBinary(p.abs))) { files.set(c.path, null); continue; }
    const lines = (await readFile(p.abs, "utf8")).split("\n");
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    files.set(c.path, lines);
  }
  // Blocks to print, in answer order: a range is clamped to the file, and a later range that touches an earlier one of the same file joins it.
  const blocks: { path: string; a: number; b: number; label: string }[] = [];
  for (const c of cits) {
    const lines = files.get(c.path);
    if (!lines || c.a > lines.length) continue;
    const ca = c.range ? c.a : Math.max(1, c.a - n);
    const b = Math.min(lines.length, c.range ? c.b : c.a + n);
    const hit = blocks.find((x) => x.path === c.path && ca <= x.b + 1 && b >= x.a - 1);
    if (hit) { hit.a = Math.min(hit.a, ca); hit.b = Math.max(hit.b, b); hit.label = ""; } else blocks.push({ path: c.path, a: ca, b, label: c.range ? "" : `${c.path}:${c.a}` });
  }
  const out: string[] = [];
  const left: string[] = [];
  let printed = 0;
  let chars = 0;
  let capHit = "";
  for (const x of blocks) {
    const lines = files.get(x.path)!;
    let last = x.a - 1;
    while (last < x.b && printed + (last - x.a + 1) < QUOTE_MAX_LINES) {
      const len = `${last + 1}\t${lines[last]}`.length + 1;
      if (chars + len > QUOTE_MAX_CHARS) break;
      chars += len;
      last++;
    }
    const got = last - x.a + 1;
    if (last < x.b && !capHit) capHit = printed + got >= QUOTE_MAX_LINES ? `cap ${QUOTE_MAX_LINES} lines` : `cap ${QUOTE_MAX_CHARS.toLocaleString("en-US")} chars`;
    if (got > 0) {
      out.push(`--- ${x.label || `${x.path}:${x.a}-${last}`} ---`);
      out.push(numberLines(lines, x.a, last, Infinity, true));
      printed += got;
    }
    if (last < x.b) left.push(`${x.path}:${last + 1}-${x.b}`);
  }
  const notPrinted = [...left, ...dropped];
  if (notPrinted.length > 0) {
    const cap = capHit || `cap ${CITE_MAX_CITATIONS} cites`;
    out.push(`NOT PRINTED (${cap}): ${notPrinted.join(", ")}. Read those ranges yourself (offset/limit).`);
  }
  out.push(...refused);
  return { text: out.join("\n"), printed };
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
       ...(glob ? ["-g", glob] : []), "-e", pattern, "--", p.rel]
    : ["grep", "-rnHIE", ...SKIP_DIRS.map((d) => `--exclude-dir=${d}`),
       ...(glob ? [`--include=${glob}`] : []), "-e", pattern, "--", p.rel];
  const proc = Bun.spawn(cmd, { cwd: state.root, stdout: "pipe", stderr: "pipe" });
  let killed = false;
  const killTimer = setTimeout(() => {
    killed = true;
    proc.kill("SIGKILL");
  }, 30_000);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  clearTimeout(killTimer);
  if (killed) return `grep stopped after 30 s: narrow the path or the pattern${stdout ? `\n${stdout.trim()}` : ""}`;
  if (code === 1) return `No matches for /${pattern}/ in ${p.rel}.`;
  if (code !== 0) return `Error: grep failed: ${stderr.trim().slice(0, 300) || `exit ${code}`}`;
  const lines = stdout.split("\n").filter((l) => l && !isSecretFile(l.slice(0, l.indexOf(":"))));
  if (lines.length === 0) return `No matches for /${pattern}/ in ${p.rel}.`;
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
  quoteRule?: boolean; // the question wants file text (or --cite-lines is on): the model gives path:start-end, the script prints it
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
  /** Prompt tokens the model server processed, summed over the run's calls, when it reported them. */
  promptTokens?: number;
  /** Prompt tokens served from the model server's cache, summed over the run's calls, when it reported them. */
  cachedTokens?: number;
  /** Prompt + completion tokens the model server reported, summed over the run's calls (DeepSeek). */
  totalTokens?: number;
  /** Tokens the backend (the claude CLI on Haiku) reported for the run, when it did. */
  backendTokens?: number;
  /** USD the backend (the claude CLI on Haiku) reported for the run, when it did. */
  backendUsd?: number;
}

/** The parts the model's NOT FOUND line names, or null when it has none ("NOT FOUND: none" is none). */
function notFoundParts(answer: string): string | null {
  const missing = /^\s*\**NOT FOUND:?\**:?\s*(.+)$/im.exec(answer)?.[1]?.trim();
  return missing && !/^(none|nothing|n\/a)\b/i.test(missing) ? missing : null;
}

// Static: no per-run value (root, budget, layout), so the llama.cpp prompt cache can reuse it
// across asks. The per-run sentences go at the start of the first user message (see runAsk).
function askSystemPrompt(quoteRule = false): string {
  return [
    "You are a senior engineer answering a question about a project.",
    "Tools: read_file, list_dir, grep, outline. list_dir, grep and outline cost no reads, but every turn counts.",
    "",
    "Rules:",
    "- Look before you answer. Never guess at code you have not seen.",
    "- grep first when you look for a symbol, string or pattern. Use a specific pattern and a path; a common word only returns counts. Search every directory that may hold the answer (database code, server functions and scripts too, not only the app source).",
    "- outline a big file to see what it declares and where. When the outline answers the question (a list of its functions, where something is declared), answer from it; do not read the file to confirm. Otherwise read only the ranges you need: a file under about 800 lines whole, a longer one in ranges of up to about 400 lines. Cite the line numbers read_file, grep and outline show.",
    `- Batch independent tool calls into one turn, at most ${MAX_TOOL_CALLS_PER_TURN} calls per turn: when you know you need several files or several parts of one file, ask for them all at once.`,
    "- Never repeat a call. Do not re-list a directory or re-read a file you already saw.",
    "- Around 60% of the read budget or of the turns, stop gathering and write the answer.",
    "- When you have nothing new to look up, answer. Do not search again for what you already found.",
    "- Cite path:line for each location you name. Do not quote code or file text unless the question asks for the text itself.",
    "- Lead with the answer, then stop: no preamble, no restating the question, no closing summary, no headings, no tables, no bold. One line per finding.",
    "- Length: an inventory is a bare list, one item per line, every item (a question that asks for every X gets every X). Anything else stays under about 150 words unless the question sets a length.",
    "- If part of the question is not answered by what you found, end with one line: NOT FOUND: <those parts>. Leave the line out when everything is answered.",
    ...(quoteRule ? [`- ${QUOTE_RULE}`] : []),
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
  const layout = projectLayout(opts.root);
  // The per-run sentences the static askSystemPrompt() no longer carries, at the start of the
  // first user message, before the question.
  const preamble = [
    `The project is at ${opts.root}. Budget: ${opts.readBudget} file reads and ${opts.maxTurns} turns.`,
    ...(layout ? ["", "Project layout (directory, file count, biggest subdirectories):", layout] : []),
  ].join("\n");
  const messages: ChatMessage[] = [
    { role: "system", content: askSystemPrompt(opts.quoteRule) },
    { role: "user", content: `${preamble}\n\n${question}` },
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
    if (r.promptTokens !== undefined) result.promptTokens = (result.promptTokens ?? 0) + r.promptTokens;
    if (r.cachedTokens !== undefined) result.cachedTokens = (result.cachedTokens ?? 0) + r.cachedTokens;
    if (r.totalTokens !== undefined) result.totalTokens = (result.totalTokens ?? 0) + r.totalTokens;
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
// web-app edit: green in round 1, 31 turns, 413 s, about 2.7x the time of write mode.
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
  /** The --agent-file paths: the file(s) the task text came from (mainAgent's advisor boundary check). */
  taskFiles?: string[];
}

// "taskFiles" is set by main() from the --agent-file paths, never read from a spec file.
const AGENT_KEYS = ["agent", "root", "model", "assert", "verify", "fix", "maxTurns", "maxSeconds", "review", "taskFiles"];
const DEFAULT_AGENT_TURNS = 60;
const DEFAULT_AGENT_RETRIES = 2;
// 2026-11-08, measured over 15 days: a third round on the local model went green 13 of 56 times
// and each failed run cost ~300 s of GPU. DeepSeek (--cloud) and Haiku (--haiku) are stronger and
// are the last stop before Claude, so they keep three rounds; the local model gets two.
const DEFAULT_AGENT_RETRIES_LOCAL = 1;
const SAME_FAILURES = "the same checks failed twice in a row"; // an agent round stop, see the round loop
// The whole run, all rounds and the review fix. Seen 2026-10-05 on a real project: green in 237 s,
// then a review-fix round ran on for 25+ min until the caller stopped it. Thinking-off E1 runs
// took 205-473 s. 480 s plus a last gate fits one foreground Bash call (10 min).
const DEFAULT_AGENT_SECONDS = 480;
const MIN_AGENT_ROUND_MS = 60_000; // less time left than this: no new round, no review
const SNAPSHOT_MAX_BYTES = 1_000_000;
const AGENT_REPLY_CHARS = 300;
const LINTABLE_RE = /\.(c|m)?[jt]sx?$/;
const TEST_FILE_RE = /(\.(test|spec)\.[^/]+|_test\.\w+|(^|\/)test_[^/]+\.py)$/;
const ASSERT_LINE_RE = /\b(expect|assert\w*)\s*\(|^\s*assert\b/;
const REMOVED_ASSERTS_MAX = 12;

/** The test command for the tests next to or importing the changed files, or null when there are none or no runner. */
function relatedTestCommand(root: string, changed: string[]): { cmd: string[]; files: string[] } | null {
  const TEST_RE = /\.(test|spec)\.(c|m)?[jt]sx?$/;
  const EXTS = ["ts", "tsx", "js", "jsx", "mts", "mjs"];
  const sources = changed.filter((p) => LINTABLE_RE.test(p));
  const found = new Set<string>();
  const add = (p: string) => {
    if (existsSync(join(root, p))) found.add(p);
  };
  const text = new Map<string, string>();
  const read = (p: string): string => {
    if (!text.has(p)) {
      try {
        text.set(p, readFileSync(join(root, p), "utf8"));
      } catch {
        text.set(p, "");
      }
    }
    return text.get(p)!;
  };

  // a. changed test files
  for (const p of sources) if (TEST_RE.test(p)) add(p);

  // b. tests next to a changed non-test file
  const nonTest = sources.filter((p) => !TEST_RE.test(p));
  for (const p of nonTest) {
    const slash = p.lastIndexOf("/");
    const prefix = slash < 0 ? "" : `${p.slice(0, slash)}/`;
    const name = p.slice(slash + 1).replace(LINTABLE_RE, "");
    for (const x of EXTS) {
      add(`${prefix}${name}.test.${x}`);
      add(`${prefix}${name}.spec.${x}`);
      add(`${prefix}__tests__/${name}.test.${x}`);
      add(`${prefix}__tests__/${name}.spec.${x}`);
    }
  }

  // c. test files elsewhere that import a changed non-test module
  const importers = nonTest
    .map((p) => {
      const base = p.slice(p.lastIndexOf("/") + 1);
      const name = base.replace(LINTABLE_RE, "");
      const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return { name, re: new RegExp(`["'][^"']*/${esc}(\\.(c|m)?[jt]sx?)?["']`) };
    })
    .filter((m) => m.name !== "index");
  if (importers.length > 0) {
    const testFiles = walkFiles(root, SKIP_DIRS).filter((p) => TEST_RE.test(p));
    for (const p of testFiles.slice(0, 400)) {
      const body = read(p);
      if (importers.some((m) => m.re.test(body))) found.add(p);
    }
  }

  const files = [...found].filter((p) => !read(p).includes("@playwright/test")).slice(0, 6);
  if (files.length === 0) return null;

  let pkg: { dependencies?: object; devDependencies?: object } = {};
  try {
    pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) ?? {};
  } catch {
    pkg = {};
  }
  const deps = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);

  if (deps.has("vitest")) return { cmd: ["bunx", "vitest", "run", ...files], files };
  if (deps.has("jest")) return { cmd: ["bunx", "jest", ...files], files };
  const bunLock = existsSync(join(root, "bun.lock")) || existsSync(join(root, "bun.lockb"));
  if (bunLock || files.some((p) => read(p).includes("bun:test"))) {
    return { cmd: ["bun", "test", ...files.map((f) => `./${f}`)], files };
  }
  return null;
}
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
// No Write: --bare drops it from --tools like Grep and Glob (probed 2026-10-10, Claude Code 2.1.296,
// scripted fake model: "No such tool available: Write"; without --bare it is offered). Edit with an
// empty old_string creates a new file (same probe). The prompt spells that call out: told only "Edit
// it with an empty old_string", the agent on E2 (2026-10-10) tried `cat > new.ts <<'EOF'` instead,
// which Claude Code refuses ("brace with quote character"), 118 times over two rounds and 448 s.
// 2026-10-16, probed on Claude Code 2.1.301 with a scripted model: `--bare` offers only Bash, Edit
// and Read whatever --tools says; `--restricted --strict-mcp-config` without --bare offers all six,
// loads no user settings, hooks or MCP servers, and --system-prompt replaces its 3.5K default.
// Cost: the three extra tool schemas, ~1.8K tokens per request, cached by the server after turn 1.
const AGENT_TOOLS = "Bash,Edit,Read,Write,Grep,Glob";
// includeGitInstructions:false drops a 570-char git reminder from the first message. disableAllHooks
// keeps the user's plugin SessionStart hooks (two rulesets, ~12K chars) out of every child turn: the
// children inherit ~/.claude through HOME. Every claude -p spawn passes this.
const AGENT_SETTINGS = JSON.stringify({ includeGitInstructions: false, disableAllHooks: true });
const NEW_FILE_HOW = "To create a new file, call Write with its absolute path and the whole content. Bash cannot write files.";
// git log/show pass the read-only check, and on E1 (2026-10-05) the agent spent ~15 of 54
// calls digging through history it did not need. Refused, it gets "Permission ... denied"
// and stops. Runners and builds only ever got "This command requires approval", which it
// read as worth another try: 30 of 122 turns went on `deno check` in a real web-app run
// (2026-10-05), 6 on `bun test` in another. Denied outright, like git. psql and supabase: 2026-10-20,
// SQL test tasks told to "run one" got "requires approval" and then read migrations for 60 replies.
const AGENT_DENIED = ["git", "deno", "bun", "bunx", "npx", "npm", "pnpm", "yarn", "node", "tsc", "eslint", "prettier",
  "vitest", "jest", "python", "python3", "pytest", "cargo", "psql", "supabase", "go", "make"].map((c) => `Bash(${c}:*)`).join(",");
// About 600-800 lines of code; the system prompt asks for ranges past ~400 lines anyway.
const AGENT_READ_MAX_TOKENS = 8000;
// The no-change reply that ends a run as green with nothing changed (see round()).
const NOTHING_TO_CHANGE = "NOTHING TO CHANGE";
// Static: no per-run value (root, turn count), so the llama.cpp prompt cache can reuse it across runs.
// The per-run sentences go at the start of each round's prompt (see round()).
const agentSystem = () => [
  "You work alone in the project in the working directory; nobody answers questions.",
  // 2026-10-16, 30 real runs: 63 Bash refusals were compound commands ("multiple operations"), 35 of them a `*` in a path.
  "Find code with Grep (a pattern, with a path or a glob) and Glob. Bash is for rg -n, find, ls, wc -l and head: one plain command per call, no ; or && or 2>/dev/null, no * in a path (give the directory), pipes only into head, tail, wc or sort. A compound command is refused.",
  "node_modules is off limits (listing or reading it is blocked). To see how a library is used, Grep this project for its import.",
  // 2026-10-10: a whole Read of a 2,600-line file put 25K tokens in the context; the next reply took 60 s of prefill.
  "Read a file whole only when it is under about 400 lines (wc -l tells you). For a longer one, Grep for the place first, then Read with offset and limit.",
  `Change an existing file with Edit. ${NEW_FILE_HOW} Never write files through Bash (cat >, echo >, tee, sed -i, node -e, python): it is refused.`,
  "A refused call is refused again every time you repeat it. After one refusal, do it another way.",
  // 2026-10-16: 24% of all replies in 30 runs were an identical call run again with the same (often empty) result.
  "A search that printed nothing found nothing: never run the same call twice. You already have its result.",
  // 2026-10-10, 5 Qwen transcripts: 3 ran git log/diff and one npx tsc under the old "builds, tests, installs or git".
  "Do not run git (log, diff, show), tsc, npx, psql, tests, builds or installs, even when the task says to: they are refused, and you do not need the history. A script runs the type check and the tests when you finish and sends you any errors.",
  // 2026-10-16: three runs on help pages spent 180 replies searching and never made an Edit; the greens made their first Edit by reply 60.
  // That rule, with the turn budget, now starts each round's prompt (roundPreamble in mainAgent).
  // 2026-11-04, 407 runs: ~10% of the agent's output was narration ("I'll start by reading...") and
  // final replies averaged 1,284 chars.
  `Write no text before or between tool calls: only call tools. Your final reply is one line per changed file, \`path: what changed\`, then one line naming anything you could not do; or only ${NOTHING_TO_CHANGE}: <why>.`,
  // 2026-10-08: no agent transcript so far had two tool calls in one reply; every read was a turn.
  // 2026-10-10: Qwen batched reads but spread 6 Edits over 3-5 turns, then spent 1-2 turns reading them back.
  "Make every call you can in one reply: several Reads or searches at once, and all the Edits you have planned, across files, at once.",
  // 2026-12-04, 694 Edits: 41% of old_string+new_string was unchanged context copied into both.
  "In an Edit, old_string is only the lines you change plus one nearby line that makes it unique; do not copy a whole function or block to change one line in it.",
  "An Edit that returns no error worked: do not Read, rg or sed the file just to check your edit; the script checks. When the script sends you errors, Read the code they point to before you change anything.",
  // 2026-10-16, cuZpow: a regex kept the words the test said it should drop; the agent dumped bytes with od and said the harness was stale.
  "The checks the script sends are right. When your change does not fix them, your change is wrong: compare the failing value with your rule.",
  "Never edit files about auth, migrations, RLS, security definer or entitlements, or *.server.* files.",
  // The core of the ponytail ladder (github.com/DietrichGebert/ponytail); --bare keeps the plugin's hooks out.
  "Read the code the change touches first, then make the smallest change that does the task.",
  "Before you write new code, use what exists: a helper in this project, then the standard library, then a dependency the project already has. Add no new dependency.",
  "Fix a bug at its root: find every caller of the function you change and fix the shared function once.",
  // 2026-11-07, 23 real fix tasks: one fix stole focus in another screen that used the same component;
  // one edited the other-names box when the task described the card-name field.
  "Before you change what a shared component, hook, handler or function does, Grep for its other uses and keep each of them working: a focus, key or global handler change reaches every screen that uses it.",
  "When the task describes a thing (a field, box, button, label) instead of naming it, find each candidate and edit the one whose name, label or placeholder matches the task's words; in your final reply name the identifier you edited.",
  "Add nothing the task does not ask for: no new abstraction, option or file for later. Never drop input checks, error handling or security code to make a diff smaller.",
].join("\n");

/**
 * Claude Code sends role:"system" messages inside `messages` (the date, reminders), and
 * the Qwen chat template refuses a system message after the first ("System message must
 * be at the beginning", HTTP 500). Each becomes a user turn in place, wrapped in
 * <system-reminder>, so the cached prompt prefix does not move.
 * Thinking per agentThinkFor (qwen4: on until the first Edit; other models: off). Fully on was
 * too slow on the old 27B: at an 86K context each reply streamed 140-470 KB of thinking and took 27-72 s
 * (llama-swap logs, 2026-10-05). The kwarg wins over a
 * `thinking` field in the request (probed on llama-server's /v1/messages).
 */
function relayMessages(body: string, think?: AgentThink, repeats?: Refused, pace?: Pace): { body: string; nudged: string[] } {
  let json: { messages?: { role?: string; content?: unknown }[]; chat_template_kwargs?: Record<string, unknown> };
  try {
    json = JSON.parse(body);
  } catch {
    return { body, nudged: [] };
  }
  const nudged: string[] = [];
  if (repeats && nudgeRepeats(json, repeats)) nudged.push("repeats");
  if (pace && nudgeNoEdit(json, pace)) nudged.push("no edit");
  // Haiku is Anthropic's own API: Claude Code's request is already right for it, only the notes go in.
  if (backend === "haiku") return { body: JSON.stringify(json), nudged };
  // "plan": thinking until the agent's first Edit, so the plan gets it and the edit turns,
  // at a large context, stay fast.
  const mode = think ?? agentThinkFor((json as { model?: unknown }).model);
  const edited = () => (json.messages ?? []).some((m) => m?.role === "assistant" && Array.isArray(m.content)
    && (m.content as { type?: string; name?: string }[]).some((b) => b?.type === "tool_use" && b.name === "Edit"));
  const thinking = mode === "on" || (mode === "plan" && !edited());
  json.chat_template_kwargs = { ...json.chat_template_kwargs, enable_thinking: thinking };
  if (!cloudKey && /qwen4/i.test(String((json as { model?: unknown }).model ?? ""))) fixEffort(json as Record<string, unknown>, thinking);
  // The server's sampling (temp 1.0, top-p 0.95) is Qwen's thinking-mode setting. A turn without
  // thinking gets Qwen's non-thinking setting instead (model card: temp 0.7, top-p 0.8, top-k 20).
  if (!thinking) Object.assign(json, { temperature: 0.7, top_p: 0.8, top_k: 20 });
  if (!thinking && AGENT_PRESENCE !== undefined && !cloudKey) Object.assign(json, { presence_penalty: AGENT_PRESENCE });
  // llama-server maps an Anthropic thinking budget to its per-request reasoning budget;
  // a turn at the server's own budget streamed up to 1.1 MB and took 106 s (2026-10-08).
  if (thinking) (json as Record<string, unknown>).thinking = { type: "enabled", budget_tokens: AGENT_THINK_BUDGET };
  if (cloudKey) {
    // DeepSeek ignores the budget and thinks unless told not to; thinking turns are billed output.
    delete json.chat_template_kwargs;
    (json as Record<string, unknown>).thinking = { type: thinking ? "enabled" : "disabled" };
  }
  if (Array.isArray(json.messages) && json.messages.some((m) => m?.role === "system")) {
    json.messages = json.messages.map((m) => {
      if (m?.role !== "system") return m;
      const text = typeof m.content === "string" ? m.content
        : Array.isArray(m.content)
          ? (m.content as { type?: string; text?: string }[]).filter((b) => b?.type === "text").map((b) => b.text ?? "").join("\n")
          : "";
      return { role: "user", content: [{ type: "text", text: `<system-reminder>\n${text}\n</system-reminder>` }] };
    });
  }
  return { body: JSON.stringify(json), nudged };
}

/**
 * Qwen4's chat template accepts only reasoning_effort xhigh | high | low | off, raises on
 * enable_thinking=false with any effort but "off", and llama-server passes Claude Code's
 * output_config.effort (low | medium | high | xhigh | max) through as reasoning_effort (2026-12-04/06).
 * Thinking off: no effort at all. Thinking on: medium -> high, max -> xhigh. Qwen4 models only:
 * The removed Flash-Next's template took medium.
 */
const EFFORT_MAP: Record<string, string> = { low: "low", medium: "high", high: "high", xhigh: "xhigh", max: "xhigh" };
function fixEffort(json: Record<string, unknown>, thinking: boolean): void {
  const oc = json.output_config as Record<string, unknown> | undefined;
  const kw = json.chat_template_kwargs as Record<string, unknown> | undefined;
  if (!thinking) {
    if (oc && typeof oc === "object") delete oc.effort;
    if (kw && typeof kw === "object") delete kw.reasoning_effort;
    delete json.reasoning_effort;
    return;
  }
  if (oc && typeof oc === "object" && typeof oc.effort === "string") oc.effort = EFFORT_MAP[oc.effort] ?? "high";
  if (kw && typeof kw.reasoning_effort === "string") kw.reasoning_effort = EFFORT_MAP[kw.reasoning_effort] ?? "high";
  if (typeof json.reasoning_effort === "string") json.reasoning_effort = EFFORT_MAP[json.reasoning_effort] ?? "high";
}

/** A relay on a free local port, between Claude Code and the model server. */
type AgentThink = "off" | "plan" | "on";
// Experiment switch, not for callers: DELEGATE_AGENT_THINK=off|plan|on overrides the per-model default.
const AGENT_THINK: AgentThink | undefined = (["off", "plan", "on"] as const).find((v) => v === process.env.DELEGATE_AGENT_THINK);
/**
 * Per-model default. Flash-Next (Avalon, 2026-12-03, E1/E4/E5): with thinking off it kept editing after the task was
 * done (E5 63 turns, E1 wrong after 61); with "plan" all right in 7-23 turns, n=2; "on" no better and E1 slower.
 * Qwen4-35B (2026-12-06, E1/E4/E5/E6/E2h): "off" looped on E1 (12-04); "plan" all right, 685 s in all; "on" all right,
 * 740 s (fewer E1 turns, slower E2h/E5). The 27B stayed off.
 */
function agentThinkFor(model: unknown): AgentThink {
  return /qwen4/i.test(String(model ?? "")) ? "plan" : "off";
}
// Experiment switch: DELEGATE_AGENT_PRESENCE=N sets presence_penalty on turns without thinking (model card: 1.5).
const AGENT_PRESENCE = ((v) => (Number.isFinite(v) && v >= -2 && v <= 2 ? v : undefined))(Number(process.env.DELEGATE_AGENT_PRESENCE || "x"));
const AGENT_THINK_BUDGET = Number(process.env.DELEGATE_AGENT_THINK_BUDGET) || 1024;

/** The transcript's tail: the same tool call `count` times in a row with the same result. */
interface Refused { count: number; error: string; refused: boolean }

/**
 * How many times in a row the transcript ends with the same tool call coming back with the same
 * result. `refused` when that result is an error. 2026-10-16, 30 real runs: 24% of all replies were
 * an identical call run again (a grep that printed nothing 118 times; a 13-grep cycle 8 times over);
 * three help-page runs spent 180 replies that way and never edited.
 */
function repeatedCalls(body: string): Refused {
  const none: Refused = { count: 0, error: "", refused: false };
  let messages: { role?: string; content?: unknown }[];
  try {
    messages = JSON.parse(body).messages ?? [];
  } catch {
    return none;
  }
  const calls = new Map<string, string>();
  const results: ({ call: string; text: string; error: boolean } | null)[] = []; // null: a new prompt
  for (const m of messages) {
    const blocks = Array.isArray(m?.content) ? (m.content as Record<string, unknown>[]) : [];
    const answers = blocks.filter((b) => b?.type === "tool_result");
    if (m?.role === "user" && answers.length === 0) results.push(null);
    for (const b of blocks) if (b?.type === "tool_use") calls.set(String(b.id), JSON.stringify([b.name, b.input]));
    for (const b of answers) {
      const text = typeof b.content === "string" ? b.content
        : Array.isArray(b.content) ? (b.content as { text?: string }[]).map((c) => c?.text ?? "").join(" ") : "";
      results.push({ call: calls.get(String(b.tool_use_id)) ?? "", text, error: b.is_error === true });
    }
  }
  const last = results.at(-1);
  if (!last) return none;
  let count = 0;
  for (let i = results.length - 1; i >= 0; i--) {
    const r = results[i];
    if (r === null || r.call !== last.call || r.text !== last.text) break;
    count++;
  }
  return { count, error: last.text.slice(0, 300), refused: last.error };
}

// At this many identical results in a row the model is told so, inside the last tool result.
const REPEAT_NUDGE_AT = 2;
/** Appends a note to the last tool result when the model keeps making the same call; true when it added one. */
function nudgeRepeats(json: { messages?: { role?: string; content?: unknown }[] }, rep: Refused): boolean {
  if (rep.count < REPEAT_NUDGE_AT) return false;
  appendToLastResult(json, `<system-reminder>You have made this same call ${rep.count} times and got the same result each time. Do not make it again: you have its answer. Make your Edits now with what you know, or finish and reply.</system-reminder>`);
  return true;
}

/** The run's limits and start, for the no-edit note. */
interface Pace { maxTurns: number; maxSeconds: number; started: number }
// 2026-10-20: all 6 failed agent runs of the day ended with no Edit at all: three on the 60-reply
// cap (20-90 Greps or Bash reads each), three on the 480 s limit. Green runs made their first Edit
// by reply 13 (median) and 39 (p90) of 87. The system prompt's "first Edit within 20 replies"
// sits 40K+ tokens back by then; a note in the newest result is read.
const NO_EDIT_NUDGE_AT = 0.5; // share of the replies or of the time used with no Edit yet
// 2026-11-04: rounds 2 and 3 resume the session, so an Edit in round 1 sat in the transcript and
// silenced the note for the whole run: 25 retry rounds made no Edit at all, 9 of them used all
// 60 replies. A resumed round is nudged at 12 replies of its own, before the 50% thresholds.
const NO_EDIT_NUDGE_RESUMED_AT = 12;
/**
 * The round's prompt: the latest user message with no tool_result and some text that is not a
 * <system-reminder> (Claude Code adds reminder blocks to tool-result turns and as turns of their own).
 */
function roundStart(messages: { role?: string; content?: unknown }[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "user") continue;
    const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }]
      : Array.isArray(m.content) ? (m.content as { type?: string; text?: string }[]) : [];
    if (blocks.some((b) => b?.type === "tool_result")) continue;
    if (!blocks.some((b) => b?.type === "text" && !(b.text ?? "").trimStart().startsWith("<system-reminder>"))) continue;
    return i;
  }
  return -1;
}
/** Appends a note to the last tool result once half the replies or half the time went by with no Edit or Write in this round; true when it added one. */
function nudgeNoEdit(json: { messages?: { role?: string; content?: unknown }[] }, pace: Pace): boolean {
  const messages = json.messages ?? [];
  const start = roundStart(messages);
  const replies = messages.slice(start + 1).filter((m) => m?.role === "assistant");
  const edited = replies.some((m) => Array.isArray(m.content)
    && (m.content as { type?: string; name?: string }[]).some((b) => b?.type === "tool_use" && (b.name === "Edit" || b.name === "Write")));
  const seconds = Math.round((Date.now() - pace.started) / 1000);
  const threshold = start > 0 ? NO_EDIT_NUDGE_RESUMED_AT : pace.maxTurns * NO_EDIT_NUDGE_AT;
  if (edited || (replies.length < threshold && seconds < pace.maxSeconds * NO_EDIT_NUDGE_AT)) return false;
  appendToLastResult(json, `<system-reminder>${replies.length} of ${pace.maxTurns} replies and ${seconds} of ${pace.maxSeconds} seconds are used, and you have made no Edit yet. Stop reading: make your Edits now with what you know. The script checks them and sends you any errors, so a wrong Edit costs one round; no Edit fails the whole task. If the files already do the task, reply ${NOTHING_TO_CHANGE}: <why>.</system-reminder>`);
  return true;
}

/**
 * The advisor brief for a transcript the relay is forwarding: the task (the first user message,
 * Claude Code's <system-reminder> blocks stripped) and the last 16 messages as one line per block.
 * An unparseable body is just the question.
 */
function briefFromMessages(body: string, question: string): string {
  let messages: { role?: string; content?: unknown }[];
  try {
    messages = (JSON.parse(body) as { messages?: { role?: string; content?: unknown }[] }).messages ?? [];
  } catch {
    return question;
  }
  const clip = (s: string, max: number): string => (s.length <= max ? s : s.slice(0, max));
  const blockText = (b: Record<string, unknown>): string =>
    typeof b.content === "string" ? b.content
      : Array.isArray(b.content) ? (b.content as { text?: string }[]).map((c) => c?.text ?? "").join(" ") : "";
  const userText = (m: { content?: unknown }): string => (typeof m.content === "string" ? m.content
    : Array.isArray(m.content) ? (m.content as { type?: string; text?: string }[]).filter((b) => b?.type === "text").map((b) => b.text ?? "").join("\n") : "")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
  // The task is the first user text that is not only reminders (Claude Code's date and context
  // notes come first, and the relay turns system messages into reminder-only user turns).
  const firstText = messages.filter((m) => m?.role === "user").map(userText).find((t) => t !== "") ?? "";
  const lines: string[] = [];
  for (const m of messages.slice(-16)) {
    const blocks = Array.isArray(m?.content) ? (m.content as Record<string, unknown>[]) : typeof m?.content === "string" ? [{ type: "text", text: m.content }] : [];
    for (const b of blocks) {
      if (b?.type === "tool_use") lines.push(`CALL ${String(b.name ?? "")} ${clip(JSON.stringify(b.input ?? ""), 300)}`);
      else if (b?.type === "tool_result") lines.push(`RESULT ${clip(blockText(b), 1_200)}`);
      else if (b?.type === "text") lines.push(`SAID ${clip(String(b.text ?? ""), 500)}`);
    }
  }
  return `TASK:\n${clip(firstText, 4_000)}\nRECENT STEPS:\n${lines.join("\n")}\nQUESTION:\n${question}`;
}

function appendToLastResult(json: { messages?: { role?: string; content?: unknown }[] }, note: string): void {
  const last = json.messages?.at(-1);
  if (!last || last.role !== "user" || !Array.isArray(last.content)) return;
  const results = (last.content as Record<string, unknown>[]).filter((b) => b?.type === "tool_result");
  const target = results.at(-1);
  if (!target) return;
  if (typeof target.content === "string") target.content = `${target.content}\n\n${note}`;
  else if (Array.isArray(target.content)) (target.content as unknown[]).push({ type: "text", text: note });
  else target.content = note;
}

function startRelay(upstream: string, limits?: { maxTurns: number; maxSeconds: number }): { url: string; stop: () => void; requests: () => number; refused: () => Refused; reads: () => string[] } {
  let requests = 0;
  const pace = limits && { ...limits, started: Date.now() };
  let refused: Refused = { count: 0, error: "", refused: false };
  const readPaths: string[] = [];
  const seenReads = new Set<string>();
  let lastBody = ""; // the last /v1/messages body as forwarded, so the agent's /advise brief carries the nudges the relay added
  const stuckAsked = new Set<string>(); // a stuck nudge asks the advisor once per kind per relay (one relay per round)
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      // The advisor endpoint, answered here and never forwarded: the agent's mcp__advisor__ask
      // tool (scripts/advisor-mcp.ts) posts {question} and gets advise()'s text back.
      if (url.pathname === "/advise" && req.method === "POST") {
        let question = "";
        try {
          const q = (await req.json()) as { question?: unknown };
          question = typeof q?.question === "string" ? q.question : "";
        } catch { /* an unparseable body: advise on the empty question */ }
        const advice = await advise("agent asked", briefFromMessages(lastBody, question));
        return Response.json({ text: advice || "The advisor is not available; continue on your own." });
      }
      requests++;
      progress("model"); // each forwarded model request is progress
      const headers = new Headers(req.headers);
      headers.delete("host");
      headers.delete("content-length");
      if (cloudKey) {
        headers.delete("x-api-key"); // the child's placeholder
        headers.set("authorization", `Bearer ${cloudKey}`);
      }
      let body: string | undefined;
      if (req.method !== "GET" && req.method !== "HEAD") {
        body = await req.text();
        if (url.pathname.startsWith("/v1/messages")) {
          refused = repeatedCalls(body);
          collectReadPaths(body, readPaths, seenReads);
          const original = body;
          const relayed = relayMessages(body, AGENT_THINK, refused, pace);
          body = relayed.body;
          lastBody = body;
          // A nudge that fired means the agent looks stuck: ask the advisor once per kind and
          // put its answer in the same tool result as the nudge, before forwarding. advise()
          // returns "" without a network call when no key or budget stands behind it.
          for (const kind of relayed.nudged) {
            if (stuckAsked.has(kind)) continue;
            stuckAsked.add(kind);
            const advice = await advise(`stuck: ${kind}`, briefFromMessages(original, `The agent seems stuck (${kind}). What should it do next?`));
            if (advice) {
              try {
                const j = JSON.parse(body) as { messages?: { role?: string; content?: unknown }[] };
                appendToLastResult(j, `Advice from a senior engineer:\n${advice}`);
                body = JSON.stringify(j);
                lastBody = body;
              } catch { /* the advice is dropped with an unparseable body; the request goes on */ }
            }
          }
          if (requests === 1) {
            try {
              const j = JSON.parse(body) as { system?: unknown; tools?: unknown[] };
              log(`  request 1: system ${JSON.stringify(j.system ?? "").length} chars, ${j.tools?.length ?? 0} tools (${JSON.stringify(j.tools ?? []).length} chars)`);
            } catch { /* logged for measurement only */ }
          }
        }
      }
      try {
        // DeepSeek serves the Anthropic API under /anthropic.
        const res = await fetch(upstream + (cloudKey ? "/anthropic" : "") + url.pathname + url.search, { method: req.method, headers, body, signal: AbortSignal.timeout(RELAY_REQUEST_MS) });
        // fetch has decoded the body, so the length and encoding headers no longer hold.
        const out = new Headers(res.headers);
        out.delete("content-encoding");
        out.delete("content-length");
        if (res.body) {
          // One branch to the client, untouched; the other is read in the background for the
          // usage log (input_tokens / cache_read_input_tokens in message_start events).
          const [client, tap] = res.body.tee();
          void readRelayUsage(tap);
          return new Response(client, { status: res.status, headers: out });
        }
        return new Response(res.body, { status: res.status, headers: out });
      } catch (e) {
        if (e instanceof Error && e.name === "TimeoutError") {
          log(`relay: upstream request timed out after ${RELAY_REQUEST_MS / 1000}s`);
          return Response.json({ type: "error", error: { type: "api_error", message: "upstream request timed out" } }, { status: 504 });
        }
        return Response.json({ type: "error", error: { type: "api_error", message: `relay: ${(e as Error).message}` } }, { status: 502 });
      }
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true), requests: () => requests, refused: () => refused, reads: () => readPaths.slice(0, 40) };
}

/** Collects the file paths the agent opened with Read or searched with Grep from the request's tool_use blocks. */
function collectReadPaths(body: string, out: string[], seen: Set<string>): void {
  let json: { messages?: { role?: string; content?: unknown }[] };
  try {
    json = JSON.parse(body);
  } catch {
    return;
  }
  for (const m of json.messages ?? []) {
    const blocks = Array.isArray(m?.content) ? (m.content as { type?: string; name?: string; input?: Record<string, unknown> }[]) : [];
    for (const b of blocks) {
      if (b?.type !== "tool_use") continue;
      const input = b.input ?? {};
      let p: string | undefined;
      if (b.name === "Read") p = typeof input.file_path === "string" ? input.file_path : undefined;
      else if (b.name === "Grep") p = typeof input.path === "string" ? input.path : undefined;
      if (p && !seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
  }
}

/**
 * Reads the relayed Anthropic stream in the background and sums the usage the model reports:
 * input_tokens and cache_read_input_tokens, from message_start events only (message_delta's
 * usage carries output_tokens, and counting it would double the prompt total). Never throws:
 * the client's copy of the stream is a separate tee branch, and a bookkeeping reader must not
 * take the relay down.
 */
async function readRelayUsage(stream: ReadableStream<Uint8Array>): Promise<void> {
  try {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      // A message_start event carries the prompt usage once:
      // "type":"message_start","message":{...,"usage":{"input_tokens":12,"cache_read_input_tokens":5}}
      // message_delta's usage carries output_tokens, so it is not counted.
      const re = /"type":"message_start"[^{}]*(?:\{[^{}]*\})*"usage":\{[^{}]*"input_tokens":(\d+)(?:[^{}]*"cache_read_input_tokens":(\d+))?[^{}]*\}/g;
      for (const m of buf.matchAll(re)) {
        relayPromptTokens += Number(m[1]) + (m[2] ? Number(m[2]) : 0);
        if (m[2]) relayCachedTokens += Number(m[2]);
      }
      // Keep only the tail: an event never spans more than a few KB, and the run can stream MBs.
      const cut = buf.lastIndexOf('"type":"message_start"');
      if (cut > 0 && buf.length > 65536) buf = buf.slice(cut);
    }
  } catch {
    // bookkeeping only: a decode or read error never affects the relay
  }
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
 * Seen 2026-10-05 on a real project: the caller's own edits made during the run were counted as the
 * agent's, the review called them defects, and the fix round was told to undo them.
 * What git ignores (node_modules, .env, build output) is symlinked, so the gate runs as in
 * the project. ponytail: writes through those links still reach the project (as before).
 */
async function makeWorkCopy(root: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "delegate-agent-"));
  for (const rel of projectFiles(root)) {
    if (isSecretFile(rel)) continue;
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await copyFile(join(root, rel), join(dir, rel)).catch(() => {}); // tracked but deleted, or a link to a dir
  }
  for (const rel of leftOutEntries(root)) await linkEntry(root, dir, rel);
  return dir;
}

/**
 * Links root/rel into the work copy. On --cloud a git-ignored directory that holds a secret file
 * (a `config/` with its `.env`) is rebuilt instead, linking everything in it but the secrets.
 * ponytail: node_modules, dist and the other SKIP_DIRS are linked whole without a look inside.
 */
async function linkEntry(root: string, dir: string, rel: string): Promise<void> {
  if (isSecretFile(rel)) return;
  const src = join(root, rel);
  const isDir = statSync(src, { throwIfNoEntry: false })?.isDirectory() ?? false;
  if (cloudKey && isDir && !SKIP_DIRS.includes(rel.split("/").pop()!)
      && walkFiles(src, SKIP_DIRS).some((f) => isSecretFile(`${rel}/${f}`))) {
    await mkdir(join(dir, rel), { recursive: true });
    for (const name of readdirSync(src)) await linkEntry(root, dir, `${rel}/${name}`);
    return;
  }
  await mkdir(dirname(join(dir, rel)), { recursive: true });
  await symlink(src, join(dir, rel)).catch(() => {});
}

/**
 * Puts the agent's changes into the project. A file that changed in the project during the
 * run is left as it is and returned: the caller's edit wins.
 */
async function applyChanges(root: string, changes: ProjectChange[]): Promise<ProjectChange[]> {
  applying = true;
  try {
    return await applyChangesInner(root, changes);
  } finally {
    applying = false;
  }
}

async function applyChangesInner(root: string, changes: ProjectChange[]): Promise<ProjectChange[]> {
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
// A claude child that sends the relay nothing for this long is stuck, not slow: on 2026-10-09
// six runs started from another agent harness sent no request at all and sat out 200-480 s each.
const STALL_MS = (Number(process.env.DELEGATE_STALL_SECONDS) || 90) * 1000;
// The same call refused this many times in a row ends the round; the next round is told why.
// E2 (2026-10-10): one heredoc refused 118 times over two rounds; a real run (2026-10-05): `deno check` 30 times.
const REFUSED_REPEAT_STOP = 5;
const REFUSED_NOTE = "it repeated a refused call";
// The same call with the same (not refused) result this many times in a row ends the round too.
// 2026-10-16: 24% of 1,713 real replies were such repeats; the nudge at REPEAT_NUDGE_AT comes first.
const REPEAT_STOP = 6;
const REPEAT_NOTE = "it repeated the same call";

interface AgentRun {
  /** False when the run never got going (no CLI, server errors): nothing to check. */
  ran: boolean;
  sessionId: string | null;
  reply: string;
  turns: number;
  outOfTurns: boolean;
  note: string;
  elapsedMs: number;
  /** Tokens the claude CLI reported for this round, when it did. */
  backendTokens?: number;
  /** USD the claude CLI reported for this round, when it did. */
  backendUsd?: number;
}

// A file the task names that is longer than this gets its line count in the prompt. 2026-10-10, E4:
// told to read only files under ~400 lines whole, the agent still read a 3,925-line file whole in
// turn 1 (it cannot see sizes); 2026-10-09 the same read cost a 60 s prefill.
const LONG_FILE_LINES = 400;

/** A line naming the files in the task that are too long to read whole, or "". */
function longFilesNote(task: string, files: Map<string, string>): string {
  const long = [...new Set(task.match(/[\w@./-]+\.\w+/g) ?? [])].flatMap((p) => {
    const n = files.get(p.replace(/^\.\//, ""))?.split("\n").length ?? 0;
    return n > LONG_FILE_LINES ? [`${p} (${n} lines)`] : [];
  });
  return long.length === 0 ? ""
    : `\n\nLong files: ${long.join(", ")}. Do not Read these whole: rg -n for the places first, then Read with offset and limit.`;
}

/** One `claude -p` run (or a resume of the session) against the relay. */
async function runClaude(
  prompt: string,
  sessionId: string | null,
  o: {
    root: string; relayUrl: string; model: string; ctx: number; maxTurns: number; timeoutMs: number;
    requests: () => number; refused: () => Refused;
  },
): Promise<AgentRun> {
  const started = Date.now();
  const done = (r: Omit<AgentRun, "elapsedMs">): AgentRun => ({ ...r, elapsedMs: Date.now() - started });
  const bin = process.env.DELEGATE_CLAUDE_BIN || Bun.which("claude");
  if (!bin) return done({ ran: false, sessionId, reply: "", turns: 0, outOfTurns: false, note: "cannot find the claude CLI on PATH" });
  const cmd = [
    bin, "-p", "--restricted", "--strict-mcp-config", "--disable-slash-commands", "--settings", AGENT_SETTINGS, "--model", o.model,
    "--tools", AGENT_TOOLS, "--disallowedTools", AGENT_DENIED, "--permission-mode", "acceptEdits",
    "--system-prompt", agentSystem(), "--max-turns", String(o.maxTurns), "--output-format", "json",
    // The advisor tool: a local run with a DeepSeek key can call mcp__advisor__ask itself when it
    // is stuck; the child's server (scripts/advisor-mcp.ts) posts to the relay's /advise.
    ...(backend === "local" && adviceKey() && !adviceBlocked
      ? ["--mcp-config", JSON.stringify({ mcpServers: { advisor: { command: process.execPath, args: [join(dirname(process.argv[1] ?? ""), "advisor-mcp.ts")], env: { DELEGATE_ADVISOR_URL: o.relayUrl } } } }), "--allowedTools", "mcp__advisor__ask"]
      : []),
    // A new session gets its id from us, so a round stopped mid-way can still be resumed.
    ...(sessionId ? ["--resume", sessionId] : ["--session-id", (sessionId = crypto.randomUUID())]),
    // The prompt last, after "--": a round-2 prompt starting "--- no change ---" or "--- repeated
    // call ---" was read as an unknown option, and claude exited 1 before any request
    // (3 runs on 2026-10-20 ended "agent run failed" that way, from 2026-10-16 on).
    "--", prompt,
  ];
  // A clean environment: the caller's own CLAUDE_* and ANTHROPIC_* settings (a desktop
  // session's entrypoint, OAuth, hooks) must not reach the child.
  const env: Record<string, string> = {
    HOME: process.env.HOME ?? homedir(), PATH: process.env.PATH ?? "", LANG: process.env.LANG ?? "C.UTF-8", TERM: "dumb",
    // Haiku: no key, so the child signs in with the user's own Claude login (OAuth), through the relay.
    ANTHROPIC_BASE_URL: o.relayUrl, ...(backend === "haiku" ? {} : { ANTHROPIC_API_KEY: "local" }),
    DELEGATE_CHILD: "1", // the user's delegate-nudge hook stays quiet in the child
    ANTHROPIC_DEFAULT_HAIKU_MODEL: o.model, ANTHROPIC_DEFAULT_SONNET_MODEL: o.model, ANTHROPIC_DEFAULT_OPUS_MODEL: o.model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(o.ctx),
    // Without --bare these keep the project's CLAUDE.md, memory, bundled skills, background
    // requests and the adaptive `thinking` field (the relay sets thinking itself) out of the child.
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1",
    CLAUDE_CODE_DISABLE_THINKING: "1", CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false", CLAUDE_CODE_DISABLE_CRON: "1",
    DISABLE_AUTOUPDATER: "1",
    // A Read over this many tokens is refused with "use offset and limit" (default 25,000). 2026-10-10: a
    // whole 2,600-line Read put 25K tokens in the context and the next reply took 60 s of prefill;
    // 2026-10-16: 20 whole Reads over 400 lines in 30 runs, 17 of files the task did not name.
    CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS: String(AGENT_READ_MAX_TOKENS),
    CLAUDE_CODE_ATTRIBUTION_HEADER: "0",
  };
  let proc: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">>;
  try {
    proc = Bun.spawn(cmd, { cwd: o.root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (e) {
    return done({ ran: false, sessionId, reply: "", turns: 0, outOfTurns: false, note: `cannot run "${bin}": ${(e as Error).message}` });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watch: ReturnType<typeof setInterval> | undefined;
  const timedOut = new Promise<null>((r) => { timer = setTimeout(() => r(null), o.timeoutMs); });
  const sent = o.requests();
  const stuck = new Promise<"stalled" | "refused">((r) => {
    watch = setInterval(() => {
      if (o.requests() === sent && Date.now() - started >= STALL_MS) r("stalled");
      else if (o.requests() !== sent && o.refused().count >= (o.refused().refused ? REFUSED_REPEAT_STOP : REPEAT_STOP)) r("refused");
    }, 1000);
  });
  const finished = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  const res = await Promise.race([finished, timedOut, stuck]);
  clearTimeout(timer);
  clearInterval(watch);
  if (res === null || res === "stalled" || res === "refused") {
    proc.kill("SIGKILL");
    // A killed child prints no num_turns; the requests it sent stand in (the usage log showed turns=0 after 480 s).
    if (res === null) return done({ ran: true, sessionId, reply: "", turns: o.requests() - sent, outOfTurns: false, note: TIME_UP });
    if (res === "refused") {
      const { count, error, refused } = o.refused();
      return done({
        ran: true, sessionId, reply: "", turns: o.requests() - sent, outOfTurns: false,
        note: refused ? `${REFUSED_NOTE} ${count} times: ${error}` : `${REPEAT_NOTE} ${count} times with the same result: ${error || "(no output)"}`,
      });
    }
    const [out, err] = await Promise.race([finished, Bun.sleep(2000).then(() => ["", ""])]);
    const why = (err.trim() || out.trim()).slice(-400);
    return done({
      ran: false, sessionId, reply: "", turns: 0, outOfTurns: false,
      note: `"${bin}" sent no request to the model in ${STALL_MS / 1000}s, so it was stopped${why ? `. Its output: ${why}` : " (it printed nothing)"}`,
    });
  }
  const [stdout, stderr, code] = res;
  let d: {
    session_id?: string; result?: string; num_turns?: number; is_error?: boolean; subtype?: string; terminal_reason?: string;
    total_cost_usd?: number; usage?: { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; output_tokens?: number };
  };
  try {
    d = JSON.parse(stdout.trim());
  } catch {
    const why = (stderr.trim() || stdout.trim()).split("\n").filter((l) => !l.includes("unrecognized_model")).join(" ").slice(0, 400);
    return done({ ran: false, sessionId, reply: "", turns: 0, outOfTurns: false, note: `claude exited ${code} without a result: ${why || "(no output)"}` });
  }
  const outOfTurns = d.subtype === "error_max_turns";
  const failed = d.is_error === true && !outOfTurns;
  const u = d.usage;
  const backendTokens = u
    ? (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0)
    : undefined;
  return done({
    ran: !failed || (d.num_turns ?? 0) > 1,
    sessionId: d.session_id ?? sessionId,
    reply: (d.result ?? "").trim(),
    turns: d.num_turns ?? 0,
    outOfTurns,
    note: failed ? `the run ended with ${d.terminal_reason ?? d.subtype ?? "an error"}: ${(d.result ?? "").slice(0, 300)}` : "",
    ...(backendTokens !== undefined ? { backendTokens } : {}),
    ...(d.total_cost_usd !== undefined ? { backendUsd: d.total_cost_usd } : {}),
  });
}

// ---------------------------------------------------------------------------
// Handoff: a failed local agent run saves what it found so the next --cloud or
// --haiku run on the same root starts from the scouting instead of from zero.
// ---------------------------------------------------------------------------

const HANDOFF_MAX_AGE_MS = 30 * 60 * 1000; // 30 minutes

/** The handoff file for a resolved root, next to the usage log: handoff/<sha1[:16]>.json. */
function handoffPath(root: string): string {
  return join(dirname(USAGE_LOG), "handoff", `${sha1Hex(root).slice(0, 16)}.json`);
}

/** A synchronous SHA-1 hex digest of a string (for the handoff file name only). */
function sha1Hex(s: string): string {
  return createHash("sha1").update(s).digest("hex");
}

interface Handoff {
  ts: string;
  root: string;
  task: string;
  changed: { path: string; added: number; removed: number }[];
  diff: string;
  reads: string[];
  reply: string;
  errors: string;
  note: string;
}

/** Writes the handoff file. Never throws. */
function saveHandoff(h: Handoff): void {
  try {
    const p = handoffPath(h.root);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(h));
  } catch (e) {
    log(`[handoff] could not save: ${(e as Error).message}`);
  }
}

/** Deletes the handoff file for a root. Never throws. */
function deleteHandoff(root: string): void {
  try {
    rmSync(handoffPath(root), { force: true });
  } catch (e) {
    log(`[handoff] could not delete: ${(e as Error).message}`);
  }
}

/** The distinct words of a task: lowercase, split on non-alphanumerics, drop words of 3 letters or less. */
function taskWords(task: string): Set<string> {
  return new Set(task.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3));
}

/** True when the saved task and the new task share enough words (at least 30% of the new task's distinct words appear in the saved task). */
function tasksMatch(savedTask: string, newTask: string): boolean {
  const saved = taskWords(savedTask);
  const fresh = taskWords(newTask);
  if (fresh.size === 0) return false;
  let shared = 0;
  for (const w of fresh) if (saved.has(w)) shared++;
  return shared / fresh.size >= 0.30;
}

/** Loads and validates the handoff file for a root. Returns null when absent, stale, or not matching. */
function loadHandoff(root: string, task: string): Handoff | null {
  try {
    const p = handoffPath(root);
    if (!existsSync(p)) return null;
    const h = JSON.parse(readFileSync(p, "utf8")) as Handoff;
    const age = Date.now() - new Date(h.ts).getTime();
    if (age > HANDOFF_MAX_AGE_MS) {
      // Stale: may be deleted when seen.
      try { rmSync(p, { force: true }); } catch { /* ignore */ }
      return null;
    }
    if (!tasksMatch(h.task, task)) return null;
    return h;
  } catch {
    return null;
  }
}

/** Builds the notes block to append to the task when a usable handoff is found. */
function handoffNotes(h: Handoff): string {
  const parts: string[] = [
    "\n\nNotes from an earlier attempt at this task by a smaller model. It failed, and none of its edits were applied: the project is as it was. Use these as leads, check them against the code, and do not trust its conclusions.\n",
  ];
  if (h.reads.length > 0) parts.push(`Files it read:\n${h.reads.join("\n")}\n`);
  if (h.changed.length > 0) parts.push(`Files it changed (not applied):\n${h.changed.map((c) => `${c.path} (+${c.added}/-${c.removed})`).join("\n")}\n`);
  if (h.diff) parts.push(`Its diff (not applied):\n\`\`\`diff\n${h.diff}\n\`\`\`\n`);
  if (h.note || h.errors) parts.push(`Why it failed:\n${[h.note, h.errors].filter(Boolean).join("\n")}\n`);
  if (h.reply) parts.push(`Its last message:\n${h.reply}\n`);
  return parts.join("");
}

/** Runs one agent task and prints its report. True when green. */
async function mainAgent(
  spec: AgentSpec,
  flags: Record<string, string | boolean>,
  base: { root: string; url: string; model: string | null; ctx: number },
  lockWait: number,
): Promise<boolean> {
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
  const noHandoff = flags["no-handoff"] === true;
  // Handoff: a --cloud or --haiku run on the same root as a recent failed local run gets the
  // local run's scouting (files read, changes, errors) appended to its round-1 task.
  let handoff: Handoff | null = null;
  if (!noHandoff && (backend === "cloud" || backend === "haiku")) {
    handoff = loadHandoff(root, task);
    if (handoff) {
      const d = new Date(handoff.ts);
      const hh = String(d.getHours()).padStart(2, "0");
      const mm = String(d.getMinutes()).padStart(2, "0");
      console.log(`NOTE: gave this run what the failed local run at ${hh}:${mm} found (${handoff.reads.length} files read, ${handoff.changed.length} changed).`);
    }
  }
  const maxTurns = numberFlag(flags, "max-turns", spec.maxTurns ?? DEFAULT_AGENT_TURNS);
  // The flag always wins; otherwise the local model gets two rounds, --cloud/--haiku three.
  const maxRetries = numberFlag(flags, "max-retries", backend === "local" ? DEFAULT_AGENT_RETRIES_LOCAL : DEFAULT_AGENT_RETRIES);
  let maxSeconds = numberFlag(flags, "max-seconds", spec.maxSeconds ?? DEFAULT_AGENT_SECONDS);
  const gateTimeoutMs = numberFlag(flags, "gate-timeout", DEFAULT_GATE_TIMEOUT_S) * 1000;
  // On by default since 2026-11-07 (--no-review, or "review": false, turns it off), report only.
  // The old contract review argued against the task (E1, E2) and was off; callers then piped every
  // green diff to a second review themselves, which found real bugs in 4 of 23 real changes.
  // AGENT_REVIEW_SYSTEM hunts bugs instead, and gets the other uses of what changed.
  const reviewOn = spec.review !== false && !flags["no-review"];
  const pass: PassSpec = { task, scope: [], verify: spec.verify, fix: spec.fix };
  // Without a verify gate or a tsconfig there is nothing to run; the report says so.
  const gated = spec.verify !== undefined || existsSync(join(root, "tsconfig.json"));
  let gate = gated ? gateLabel(pass, root) : "none";
  // 2026-11-07: a caller ran the suite by hand after every green run. With no --verify, the tests
  // next to or importing the changed files run as part of the gate (--no-tests skips them).
  const testsOn = spec.verify === undefined && !flags["no-tests"];
  let testsRan = false;
  const testsBefore = new Map<string, string | null>(); // command -> its output when it failed on the project as it was

  const { wait, url, model } = await takeModel(base, "agent", lockWait, flags["no-overflow"] === true, task);
  if (reserveSecondRun) {
    // A single foreground run: the wait for the GPU counts. A local run ends by second 420 of the
    // call, so a second run has about 150 s; a run that already left the local model ends by 570.
    const sinceStart = (Date.now() - PROCESS_STARTED) / 1000;
    const end = backend === "local" ? LOCAL_END_S : FALLBACK_CALL_S;
    maxSeconds = Math.min(maxSeconds, Math.max(MIN_RESERVED_RUN_S, Math.floor(end - sinceStart)));
  }
  relayPromptTokens = 0;
  relayCachedTokens = 0;
  const workDir = await mkdtemp(join(tmpdir(), "delegate-loop-"));
  const started = Date.now();
  const left = () => {
    const l = started + maxSeconds * 1000 - Date.now();
    const dl = deadlineLeftMs();
    return dl === null ? l : Math.min(l, dl);
  };
  let timedOut = false;
  const timeUp = (what: string) => {
    timedOut = true;
    const dl = deadlineLeftMs();
    if (dl !== null && dl <= started + maxSeconds * 1000 - Date.now()) {
      return `the call deadline (${callDeadlineS}s) ${what} (raise --deadline, or split the batch)`;
    }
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
  let reviewVerified = ""; // ", verified: kept K of N", when the verify pass dropped at least one finding and kept others
  let reviewAllDropped = 0; // findings dropped when the verify pass dropped every one of them (the report says only "OK")
  let reviewDropped: number | null = null; // findings the verify pass dropped; set whenever that pass ran, for the usage log
  let changes: ProjectChange[] = [];
  let outcome: AssertOutcome = { total: asserts.length, matched: 0, failures: [] };
  let known: string[] = [];
  let leftOut = { count: 0, files: [] as string[] };
  let outOfTurns = false; // the last round ended on the turn limit
  let nothingToChange = false; // the agent said the files already do the task
  let backendTokens = 0;
  let backendUsd = 0;
  const relay = startRelay(url, { maxTurns, maxSeconds });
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
    // 2026-11-05/06: round 3 turned green in 1 of 18 runs after two identical failing rounds,
    // and 27% of consecutive retries repeated identical gate output (each round up to 160 s).
    let prevFailureSig = "";
    // The per-run sentences the static agentSystem() no longer carries: the same text at the
    // start of every round's prompt, so the rest of the prompt is cacheable across runs.
    const roundPreamble =
      `The project root is ${work}. Every tool needs absolute paths: put that root, exactly, in front of each relative path.\n` +
      `You have ${maxTurns} replies in this round. Read what the task names, then edit: make your first Edit within your first ${Math.max(5, Math.round(maxTurns / 3))} replies. A task with several points: as soon as you have read what a point touches, fix it with Edit, then look at the next one. Do not research everything first, and do not re-check a fact you already saw.`;
    let prompt = known.length === 0 ? task
      : `${task}\n\nBefore your change, the checks already fail with these errors. Fix the ones this task is about and leave the rest:\n\n${truncate(known.join("\n\n"), KNOWN_ERRORS_CHARS)}`;
    if (handoff) prompt += handoffNotes(handoff);
    prompt += longFilesNote(task, baseline);
    // Round 1 only: the advisor tool is in this child's argv (runClaude) exactly when advice is
    // possible, so the sentence naming it goes in under the same condition.
    const advisorNote = backend === "local" && adviceKey() && !adviceBlocked
      ? " If you are stuck (an error you cannot explain, or the same fix failed twice), call mcp__advisor__ask with the exact error and what you tried."
      : "";
    prompt = `${roundPreamble}${advisorNote}\n\n${prompt}`;
    const ro = { root: work, relayUrl: relay.url, model, ctx: base.ctx, maxTurns, requests: relay.requests, refused: relay.refused };
    let adviceExtra = 0; // advice was given: the run may take one round more than maxRetries allows

    /** Runs the agent once and checks the whole result. Empty failures means green. */
    const round = async (): Promise<string[] | null> => {
      const run = await runClaude(prompt, session, { ...ro, timeoutMs: left() });
      session = run.sessionId;
      turns += run.turns;
      if (run.backendTokens !== undefined) backendTokens += run.backendTokens;
      if (run.backendUsd !== undefined) backendUsd += run.backendUsd;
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
      // 2026-10-16: three help-page runs spent 180 replies each confirming a page that may already
      // have been right, with no way to say so. Now a reply that says so ends the run green with
      // nothing changed; the caller reads the reason in the AGENT line and judges.
      if (changes.length === 0 && run.reply.includes(NOTHING_TO_CHANGE)) {
        nothingToChange = true;
        return [];
      }
      const failures: string[] = [];
      // Told only when the round is not green anyway: a loop after the work was done costs nothing.
      const refusedLoop = run.note.startsWith(REFUSED_NOTE)
        ? `--- refused call ---\nThe round was stopped: you ${run.note.slice(3)}\nIt is refused every time. Do it another way. ${NEW_FILE_HOW}`
        : run.note.startsWith(REPEAT_NOTE)
        ? `--- repeated call ---\nThe round was stopped: you ${run.note.slice(3)}\nYou had its answer the first time. Never run the same call twice.`
        : "";
      const offLimits = changes.filter((c) => boundaryReason(work, resolveWithinRoot(work, c.path)) !== null);
      if (offLimits.length > 0) {
        await restoreChanges(work, offLimits);
        changes = changes.filter((c) => !offLimits.includes(c));
        log(`  reverted off-limits edits: ${offLimits.map((c) => c.path).join(", ")}`);
        failures.push(`--- off limits ---\nYour edits to ${offLimits.map((c) => c.path).join(", ")} were reverted: those files may not be changed. Do the task without them.`);
      }
      if (changes.length === 0) {
        // 2026-10-16: the old text ("Do the task: change the files with Edit") plus the fix-round
        // suffix about reading errors got 0 Edits in 6 of 6 no-change rounds of the failed runs.
        failures.push(`--- no change ---\nNo file has changed after ${run.turns} replies. Stop searching and checking: you have read enough. ` +
          `Your first call now must be Edit (or Write for a new file), making the changes for the points you have already confirmed, all in one reply. ` +
          `A point the files already satisfy needs no edit. If every point is already satisfied, reply with one line: ${NOTHING_TO_CHANGE}: <why>.`);
        return refusedLoop ? [refusedLoop, ...failures] : failures;
      }
      log(`  changed: ${changes.map((c) => c.path).join(", ")}`);
      const scope = changes.filter((c) => c.after !== null).map((c) => c.path);
      const lintable = scope.filter((p) => LINTABLE_RE.test(p));
      if (gated) {
        progress("gate");
        await autoFix(work, pass, scope, lintable, gateTimeoutMs);
        const gateRun = newGateErrors(known, await runGate(work, pass, lintable, false, gateTimeoutMs), new Set(scope));
        failures.push(...gateRun.failures);
        leftOut = { count: gateRun.leftOut, files: gateRun.leftOutFiles };
      }
      const tests = testsOn ? relatedTestCommand(work, scope) : null;
      if (tests) {
        if (!testsRan) gate = gate === "none" ? "tests" : `${gate}+tests`;
        testsRan = true;
        log(`  running ${tests.cmd.join(" ")}`);
        const r = await runCommand(tests.cmd, work, gateTimeoutMs);
        if (!r.ok) {
          // A test that already failed on the project as it was is the caller's, not the agent's.
          // ponytail: all or nothing per command; per-test baselines if old failures hide new ones.
          const key = tests.cmd.join(" ");
          if (!testsBefore.has(key)) {
            let failedBefore: string | null = null;
            if (!changes.some((c) => c.before === null && tests.files.includes(c.path))) {
              // The project as it was, in the copy (tests may write files): the old versions back for
              // one run, then the agent's, with their mtimes, so its Edit tool sees no outside change.
              const put = async (old: boolean) => {
                for (const c of changes) {
                  const abs = join(work, c.path);
                  const body = old ? c.before : c.after;
                  if (body === null) await rm(abs, { force: true });
                  else {
                    await mkdir(dirname(abs), { recursive: true });
                    await writeFile(abs, body);
                  }
                }
              };
              const mtimes = new Map(changes.filter((c) => c.after !== null).map((c) => [c.path, statSync(join(work, c.path)).mtime]));
              await put(true);
              try {
                const b = await runCommand(tests.cmd, work, gateTimeoutMs);
                if (!b.ok) failedBefore = b.output;
              } finally {
                await put(false);
                for (const [p, t] of mtimes) utimesSync(join(work, p), t, t);
              }
            }
            testsBefore.set(key, failedBefore);
          }
          const before = testsBefore.get(key) ?? null;
          if (before !== null && onlyOldTestFailures(before, r.output)) {
            const w = `the related tests (${tests.files.join(", ")}) already failed before the run in the same way, so they were not counted; run them yourself`;
            if (!warnings.includes(w)) warnings.push(w);
          } else {
            failures.push(`--- ${key} ---\n${truncate(r.output.split(resolve(work) + sep).join(""), MAX_ERROR_CHARS)}`);
          }
        }
      }
      outcome = await checkAsserts(work, asserts, scope);
      if (outcome.failures.length > 0) failures.push(`--- contract checks ---\n${outcome.failures.join("\n")}`);
      return refusedLoop && failures.length > 0 ? [refusedLoop, ...failures] : failures;
    };

    // The advisor may only see what --cloud may not: the task text or one of its files naming a
    // boundary word (the same CLOUD_BOUNDARY check main() makes) blocks every DeepSeek call here.
    // The task files' contents, not just their paths: --cloud refuses on the task text, which for
    // an --agent-file task is the file's text (main() reads it into the spec).
    const adviceTaskTexts: string[] = [];
    for (const f of spec.taskFiles ?? []) {
      try { adviceTaskTexts.push(await readFile(f, "utf8")); } catch { /* main() already refused a file it cannot read */ }
    }
    // Per run, not per process: a batch's next task starts unblocked and with its own ADVICE_MAX_PER_RUN.
    adviceBlocked = CLOUD_BOUNDARY.test([task, ...adviceTaskTexts, flags.agent ?? ""].join("\n"));
    adviceCalls = 0; adviceMs = 0; adviceIn = 0; adviceOut = 0;
    const roundLimit = () => {
      // Advice was given: one round more than maxRetries allows, for as long as the advisor can
      // still be asked again (ADVICE_MAX_PER_RUN) and the run can still afford advice + a round.
      const extra = adviceExtra > 0 && adviceCalls < ADVICE_MAX_PER_RUN && left() >= 2 * MIN_AGENT_ROUND_MS ? 1 : 0;
      return 1 + maxRetries + extra;
    };
    for (let attempt = 1; !note && attempt <= roundLimit(); attempt++) {
      if (attempt > 1 && left() < MIN_AGENT_ROUND_MS) {
        warnings.push(timeUp(`left no time for round ${attempt}`));
        break;
      }
      attempts = attempt;
      if (cloudKey && attempt === 2 && ro.model === CLOUD_FLASH_MODEL) {
        ro.model = CLOUD_PRO_MODEL;
        log(`[agent] round 2 moves to ${CLOUD_PRO_MODEL}`);
      }
      log(`[agent] round ${attempt}/${roundLimit()}: ${session ? `resuming ${session}` : "new session"}`);
      const failures = await round();
      if (failures === null) break;
      if (failures.length === 0) {
        green = true;
        break;
      }
      lastErrors = failures.join("\n\n");
      log(`  round ${attempt} failed verification:\n${truncate(lastErrors, 1200)}`);
      const sig = lastErrors.replace(/\d+/g, "N").trim();
      // 2026-11-05/06: a third round went green in 1 of 18 runs, and 27% of retries repeated the
      // same gate output; a round costs up to 160 s.
      if (sig === prevFailureSig && attempt < 1 + maxRetries) {
        note = SAME_FAILURES;
        const w = `WARNING: round ${attempt} failed with the same errors as round ${attempt - 1}; stopped instead of retrying.`;
        console.log(w);
        log(w);
        break;
      }
      prevFailureSig = sig;
      // The advisor: a local round that failed the checks asks DeepSeek for short guidance before
      // the next round, instead of the run failing over to the caller. Under 120 s left (90 s of
      // advice + MIN_AGENT_ROUND_MS for the round that uses it) there is no time for it, and a
      // round that changed nothing needs no advice on its diff: it keeps the "make your first
      // Edit now" prompt.
      let adviceNote = "";
      if (backend === "local" && changes.length > 0 && attempt < roundLimit() && left() >= 2 * MIN_AGENT_ROUND_MS) {
        const diffParts: string[] = [];
        for (const c of changes) {
          if (c.after === null) diffParts.push(`--- a/${c.path}\n+++ /dev/null`);
          else diffParts.push(await unifiedDiff(workDir, c.path, c.before, c.after));
        }
        const advice = await advise("gate failure",
          `TASK:\n${task}\n\nCHANGED FILES (diff):\n${truncate(diffParts.join("\n"), 12_000)}\n\nCHECK ERRORS:\n${truncate(lastErrors, 6_000)}`);
        if (advice) {
          adviceExtra = 1;
          adviceNote = `\n\nAdvice from a senior engineer who read your diff and the errors:\n${advice}\nUse it if it fits what you see in the code.`;
        }
      }
      // 2026-10-10, E1: told only "fix these", the agent guessed a test's slice index three rounds
      // running (2 turns each, no Read) instead of reading the order it was testing.
      // A no-change round gets its own text (above), not the error-reading one: 2026-10-16, told to
      // "read the code each error points to" after changing nothing, three runs searched on for 120 more replies.
      prompt = `${roundPreamble}\n\n${failures.some((f) => f.startsWith("--- no change ---")) && !failures.some((f) => f.startsWith("--- off limits ---"))
        ? truncate(lastErrors, MAX_ERROR_CHARS)
        : `The checks on your changes failed:\n\n${truncate(lastErrors, MAX_ERROR_CHARS)}\n\nRead the code each error points to, find the cause, then fix it with Edit. Do not guess values. Change nothing else.`}${adviceNote}`;
    }

    /** One more round on a green result; one that does not come back green is rolled back. */
    const extraRound = async (what: string, text: string, reject?: (before: ProjectChange[]) => string | null): Promise<boolean> => {
      log(`[agent] ${what}`);
      const verified = await snap();
      const verifiedChanges = changes;
      const verifiedOutcome = outcome;
      const verifiedReply = reply;
      attempts++;
      prompt = `${roundPreamble}\n\n${text}`;
      const failures = await round();
      const refused = failures !== null && failures.length === 0 ? reject?.(verifiedChanges) ?? null : null;
      if (failures !== null && failures.length === 0 && !refused) return true;
      if (refused) warnings.push(refused);
      await restoreChanges(work, changesBetween(verified, await snap()));
      changes = verifiedChanges;
      outcome = verifiedOutcome;
      // 2026-11-07: the rolled-back round's reply ("all three files are back to their original
      // state") was printed as AGENT while the verified changes were applied.
      reply = verifiedReply;
      if (!refused) warnings.push(`the extra round (${what}) did not come back green and was rolled back; the files and the AGENT line are from the round before it`);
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
    // 2026-11-07, real GPU: told "Done when step(10, 1) is 0", this round decided the task never
    // asked for wrapping and reverted every file. An assert whose new subject the task itself
    // names is not asked about, and a round that undoes a file the task names is rolled back.
    const flatTask = task.replace(/\s+/g, "");
    const changedAsserts = (green ? removedAsserts(changes).items : []).filter((r) => {
      const subject = /\b(?:expect|assert\w*)\s*\((.+?)\)\s*[.,;)]/.exec(r.now ?? "")?.[1]?.replace(/\s+/g, "") ?? "";
      return !(subject.length >= 4 && flatTask.includes(subject));
    });
    const undoesNamedFile = (before: ProjectChange[]): string | null => {
      const now = new Map(changes.map((c) => [c.path, c]));
      const named = (p: string) => task.includes(p) || new RegExp(`(^|[^\\w.-])${basename(p).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(task);
      const undone = before.filter((c) => !TEST_FILE_RE.test(c.path) && !now.has(c.path) && named(c.path));
      return undone.length > 0
        ? `the old-assert round put back ${undone.map((c) => c.path).join(", ")}, which the task names, so it was rolled back; check the REMOVED ASSERTS lines against the task yourself`
        : null;
    };
    if (changedAsserts.length > 0 && left() >= MIN_AGENT_ROUND_MS) {
      await extraRound(`asking about ${changedAsserts.length} changed old assert(s)`, [
        "Your change rewrote these existing test asserts (the old one, then the closest new one):",
        "",
        ...changedAsserts.flatMap((r) => [`${r.path}: ${r.text}`, ...(r.now ? [`  now: ${r.now}`] : [])]),
        "",
        "For each, find the words in the task that ask for that change in behaviour. Where the task asks for it, leave it.",
        "A \"Done when\" line, an example value (\"f(1) is 2\"), or a name of the function or file the assert checks all ask for the change: leave those.",
        "Only where no task words ask for it, the old behaviour must stay: put it back in the code with Edit, and put the old assert back.",
        "Change nothing else. Then reply with one line per assert: kept, quoting the task words, or restored.",
      ].join("\n"), undoesNamedFile);
    }

    // --- Self-review of the green result. Its findings go to the caller; nothing is changed.
    //     Its fixes made things worse every time they were looked at: on E1 (2026-10-05) it
    //     "fixed" correct code and its tests; on E2 (2026-10-08) both fixes rewrote a deliberate
    //     choice, one claiming code was missing that was in the diff.
    if (green && reviewOn && changes.length === 0) {
      review = "skipped";
    } else if (green && reviewOn && left() < MIN_AGENT_ROUND_MS) {
      review = "no-time";
      warnings.push(timeUp("left no time for the self-review"));
    } else if (green && reviewOn) {
      progress("review");
      log(`[agent] self-review`);
      const sections: string[] = [];
      for (const c of changes) {
        sections.push(c.after === null
          ? `--- ${c.path}: deleted ---`
          : `--- ${c.path}: unified diff of the change (+ added, - removed) ---\n${await unifiedDiff(workDir, c.path, c.before, c.after, REVIEW_DIFF_CONTEXT)}`);
      }
      const ropts: RunOptions = {
        root: work, url, model, ctx: base.ctx, maxRetries, maxTokens: DEFAULT_MAX_TOKENS,
        review: true, gateTimeoutMs, workDir,
      };
      try {
        const uses = otherUses(work, changes);
        if (uses.length > 0) sections.push(`--- Other uses of the changed declarations (files the change did not touch) ---\n${uses.join("\n")}`);
        const findings = await reviewFiles(task, asserts.map(describeAssertion), sections, ropts, AGENT_REVIEW_SYSTEM);
        review = findings === null ? "OK" : "found";
        if (findings !== null) {
          log(`  review found:\n${findings}`);
          reviewNotes = findings;
          // Diff-only findings are often false: one read-only ask over the work copy checks each
          // cited line, and only the FALSE ones are dropped. Unclear answers keep everything.
          if (backend === "local" && left() >= VERIFY_MIN_LEFT_S * 1000) {
            const items = splitFindings(findings);
            // Nothing numbered to check: no ask, and the pass did not run.
            if (items.length > 0) {
              log(`  review verify: one read-only ask over the work copy, ${items.length} finding(s)`);
              try {
                const raced = await Promise.race([
                  runAsk(verifyFindingsQuestion(task, findings), verifyFindingsOpts(work, { url, model, ctx: base.ctx }, left())),
                  // The hard backstop does not interrupt an await, so the report is raced here;
                  // the losing ask ends on its own maxSeconds or the server.
                  new Promise<null>((resolve) => { setTimeout(() => resolve(null), VERIFY_CALL_MAX_S * 1000); }),
                ]);
                reviewDropped = 0; // the pass ran; anything short of a usable verdict keeps all findings
                const answer = raced === null ? null : raced.answer;
                const verdicts = answer === null ? new Map<number, boolean>() : parseVerifyVerdicts(answer);
                if (raced === null) log(`  review verify: timed out after ${VERIFY_CALL_MAX_S}s; keeping all findings`);
                else if (answer === null) log(`  review verify: the ask got no answer (${raced.note || "no reason given"}); keeping all findings`);
                else if (verdicts.size === 0) log(`  review verify: the answer has no "<n>: REAL|FALSE" line; keeping all findings. Its answer: ${truncate(answer.replace(/\s+/g, " ").trim(), 300)}`);
                else {
                  const reasons = verifyReasons(answer);
                  const kept: string[] = [];
                  let dropped = 0;
                  items.forEach((item, i) => {
                    if (verdicts.get(i + 1) === false) {
                      dropped++;
                      log(`  review verify dropped finding ${i + 1}: ${reasons.get(i + 1) || "no reason given"} (was: ${truncate(item.replace(/\s+/g, " ").trim(), 200)})`);
                    } else kept.push(item); // REAL, or no verdict: unclear keeps the finding
                  });
                  reviewDropped = dropped;
                  if (dropped > 0) {
                    if (kept.length === 0) {
                      review = "OK";
                      reviewAllDropped = dropped;
                      reviewNotes = "";
                    } else {
                      reviewNotes = kept.join("\n"); // kept findings keep their text and numbers
                      reviewVerified = `, verified: kept ${kept.length} of ${items.length}`;
                    }
                  }
                }
              } catch (e) {
                // The findings stand as they were; a failed verify pass must not turn the
                // review itself into an error.
                reviewDropped = 0;
                log(`  review verify failed: ${(e as Error).message}; keeping all findings`);
              }
            }
          }
        }
      } catch (e) {
        log(`  review request failed: ${(e as Error).message}`);
        review = "error";
      }
    }
    // Into the project only now, so the caller's edits during the run were never touched.
    // 2026-10-16: a failed run used to apply its unverified edits too; the caller then read a
    // 9K-char git diff and reverted them by hand. Now a failed run leaves the project as it was
    // and keeps the copy, named in the report, for the caller to look at.
    if (green) {
      progress("applying");
      conflicts = await applyChanges(root, changes);
    }
  } finally {
    relay.stop();
  }
  const keptCopy = !green && changes.length > 0;
  if (conflicts.length === 0 && !keptCopy) await rm(work, { recursive: true, force: true });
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
  // Build the handoff diff and changed list before workDir is deleted.
  let handoffDiff = "";
  let handoffChanged: { path: string; added: number; removed: number }[] = [];
  if (!green && !noHandoff && backend === "local") {
    const diffParts: string[] = [];
    for (const c of changes) {
      if (c.after === null) {
        diffParts.push(`--- a/${c.path}\n+++ /dev/null`);
        handoffChanged.push({ path: c.path, added: 0, removed: countLines(c.before ?? "") });
      } else {
        const d = await unifiedDiff(workDir, c.path, c.before, c.after);
        diffParts.push(d);
        const { added, removed } = c.before === null ? { added: countLines(c.after), removed: 0 } : diffCounts(d);
        handoffChanged.push({ path: c.path, added, removed });
      }
    }
    handoffDiff = diffParts.join("\n").slice(0, 8000);
  }
  await rm(workDir, { recursive: true, force: true });
  const elapsed = Math.round((Date.now() - started) / 1000);
  const asserted = outcome.total > 0 ? `${outcome.matched}/${outcome.total}` : "n/a";
  const attemptsPart = attempts > 1 ? ` attempts=${attempts}` : "";
  const assertsPart = asserted !== "n/a" ? ` asserts=${asserted}` : "";
  console.log(
    `SUMMARY: status=${green ? "green" : "failed"} files=${green ? files.join(",") || "none" : "none"} gate=${gate}` +
    `${attemptsPart}${assertsPart} review=${review} turns=${turns} elapsed=${elapsed}s` + (note ? ` note="${note}"` : ""),
  );
  if (reply) console.log(`AGENT: ${truncate(reply.replace(/\s*\n\s*/g, " | "), AGENT_REPLY_CHARS)}`);
  if (keptCopy) console.log(`NOT APPLIED: the project is unchanged. The agent's unverified versions of ${files.join(", ")} are in ${work}/ (delete it when done).`);
  if (outOfTurns) warnings.push(`the agent used all ${maxTurns} turns in its last round; its work may be unfinished (raise --max-turns or narrow the task)`);
  for (const w of warnings) console.log(`WARNING: ${w}`);
  const removed = removedAsserts(changes);
  if (removed.items.length > 0) {
    const lines = removed.items.flatMap((r) => [`  ${r.path}: ${r.text}`, ...(r.now ? [`    now: ${r.now}`] : [])]);
    if (removed.reshaped > 0) lines.push(`  (${removed.reshaped} more asserts reshaped with the same values; not listed)`);
    console.log(`REMOVED ASSERTS (old checks whose values changed; check the task asked for each):\n${lines.join("\n")}`);
  }
  if (green && !gated && !testsRan && printedStaticWarnings.add("no-gate-ran")) console.log(`WARNING: no gate ran (no tsconfig.json in root and no "verify"); only the asserts and the review checked the work.`);
  if (leftOut.count > 0) {
    console.log(`WARNING: the gate already failed before the run; ${leftOut.count} of those error(s) remain in files the agent did not change` +
      `${leftOut.files.length > 0 ? `: ${leftOut.files.join(", ")}` : ""} (not counted against it).`);
  }
  if (reviewAllDropped > 0) {
    console.log(`REVIEW: OK (the verify pass dropped ${reviewAllDropped} finding(s) as not matching the code)`);
  } else if (reviewNotes) {
    console.log(`REVIEW: pass=agent found${reviewVerified} (not applied; Read each cited line and fix the real ones, or re-run with the finding as the task):\n${reviewNotes.split("\n").map((l) => `  ${l}`).join("\n")}`);
  }
  for (const c of conflicts) {
    console.log(`CONFLICT: ${c.path} changed in the project during the run, so the agent's change was not applied. ` +
      (c.after === null ? "The agent deleted it." : `Its version: ${join(work, c.path)}`));
  }
  const waited = waitNote(wait);
  if (waited) console.log(waited);
  const logNote = logPath ? ` Log: ${logPath}` : "";
  if (green && nothingToChange) {
    console.log(`STATUS: green — no file changed: the agent says the files already do the task (${NOTHING_TO_CHANGE} in the AGENT line). Check its reason against the task; re-run naming what is missing if it is wrong. ${elapsed}s.`);
  } else if (green) {
    console.log(`STATUS: green — the agent's changes verified in ${elapsed}s.`);
  } else {
    const reason = note || (timedOut ? `time limit (${maxSeconds}s) reached` : `retries exhausted (${attempts} rounds)`);
    console.log(`STATUS: failed — ${reason}. ${elapsed}s.${logNote}`);
    lastAgentFailure = note || (timedOut ? "time limit" : "retries exhausted");
    lastAgentErrors = lastErrors;
    const fix = !note && timedOut
      ? "Split the task, or raise --max-seconds (past ~540 s the Bash call moves to the background). The project is unchanged; the NOT APPLIED line names the agent's files."
      : note === "agent run failed"
      ? "The agent never got going; the error below says why (no claude CLI on PATH, a claude CLI that never called the model, or the model server refused the requests: check llama-swap)."
      : note && note !== SAME_FAILURES ? failureFix(note)
      : "Read the errors. Name the files and functions in the task, or use write mode with a contract and a scope. The project is unchanged; the NOT APPLIED line names the agent's files.";
    let detail = `FIX: ${fix}`;
    if (lastErrors) {
      if (lastErrors.length > REPORT_ERROR_CHARS) log(`\n--- last errors (whole) ---\n${truncate(lastErrors, MAX_ERROR_CHARS)}`);
      detail += `\n\n--- last errors ---\n${lastErrors.length > REPORT_ERROR_CHARS ? `${lastErrors.slice(0, REPORT_ERROR_CHARS)}\n...[${lastErrors.length - REPORT_ERROR_CHARS} more chars in the log]` : lastErrors}`;
    }
    // A second run may follow (runAgent): its report is the one the caller needs, so this one's
    // FIX and errors wait, and print only when no second run happens.
    if (holdFailureDetail) {
      heldFailureDetail = detail;
      log(`held back (a second run may follow):\n${detail}`);
    } else {
      console.log(detail);
    }
  }
  recordUsage({
    mode: "agent", root, status: green ? "green" : "failed", attempts, turns, elapsed,
    files: changes.map((c) => `${c.path}:${c.after === null ? "deleted" : countLines(c.after)}`),
    ...(relayPromptTokens > 0 ? { promptTok: relayPromptTokens, cachedTok: relayCachedTokens } : {}),
    ...(green ? {} : { note: note || (timedOut ? "time limit" : "retries exhausted") }),
    ...(wait.holder ? { waited: wait.waitedS } : {}),
    review, gate,
    ...(reviewDropped !== null ? { reviewDropped } : {}),
    ...(backendTokens > 0 ? { backendTokens, backendUsd } : {}),
    task: task.replace(/\s+/g, " ").slice(0, 200), taskChars: task.length,
  });
  // Handoff cleanup: a green run deletes the handoff file for this root.
  if (green && !noHandoff) deleteHandoff(root);
  // Handoff save: a failed local run saves what it found for the next --cloud or --haiku run.
  // A run that read, changed and said nothing found nothing worth handing on.
  if (!green && !noHandoff && backend === "local" && (relay.reads().length > 0 || handoffChanged.length > 0 || reply.trim() !== "")) {
    saveHandoff({
      ts: new Date().toISOString(),
      root,
      task: task.slice(0, 2000),
      changed: handoffChanged,
      diff: handoffDiff,
      reads: relay.reads().map((p) => p.startsWith(work + sep) ? p.slice(work.length + 1) : p).slice(0, 40),
      reply: reply.slice(0, 2000),
      errors: lastErrors.slice(0, 4000),
      note: note || (timedOut ? "time limit" : "retries exhausted"),
    });
  }
  // A batch keeps the lock for its next task, so asks queued meanwhile do not take the GPU
  // between fix tasks; process exit releases it after the last one.
  if (agentBatch <= 1) releaseLock();
  return green;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

// allow-dirty-gate does nothing since 2026-10-08 (a failing gate is the baseline); still accepted.
const BOOLEAN_FLAGS = new Set(["help", "diff", "no-review", "review", "allow-dirty-gate", "stdin", "cloud", "haiku", "no-overflow", "no-handoff", "no-fallback", "stats", "no-tests", "verbose", "status", "wait"]);
const VALUE_FLAGS = new Set([
  "root", "model", "url", "max-retries", "max-tokens", "ctx", "log", "lock-wait", "gate-timeout", "ask", "agent", "read-budget", "max-turns",
  "max-seconds", "from", "max-read-chars", "max-file-bytes", "tool-turn-tokens", "presence-penalty", "baseline", "cite-lines", "deadline",
]);

const LIST_FLAGS = new Set(["verify", "agent-file", "ask", "image", "pid"]); // may be given more than once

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
Built for one server: llama-swap at ${FALLBACK_URL} serving ${FALLBACK_MODEL} with a
${FALLBACK_CTX}-token context and one request slot. Nothing needs configuring for it.

Usage:
  delegate-loop.ts <spec.json> [options]            write mode (spec has task/scope or passes)
                                                    or ask mode (spec has "ask")
  delegate-loop.ts --ask "question" --root DIR      ask mode without a spec file
  delegate-loop.ts --agent "task" --root DIR        agent mode without a spec file

Options:
  --root DIR           Target project root (overrides spec.root)
  --model NAME         Model id (else spec.model, DELEGATE_MODEL, the config file, or ${FALLBACK_MODEL})
  --url URL            Server base URL (else DELEGATE_URL, the config file, or ${FALLBACK_URL})
  --max-tokens N       Generation budget per model call (default: ${DEFAULT_MAX_TOKENS}). In write mode a floor: a
                       full-mode pass raises it to fit re-emitting its files, truncation doubles it (max ${MAX_TOKEN_CEILING})
  --ctx N              Context ceiling in tokens, checked before every model call (else DELEGATE_CTX, the
                       config file, or ${FALLBACK_CTX})
  --log FILE           Write progress to FILE instead of the default log file; stdout is always the report only
  --verbose            Progress on stderr, no log file (the old default); --log wins if both are given
  --lock-wait N        Seconds to wait while another run uses the server (default: ${DEFAULT_LOCK_WAIT_ASK_S} for an ask
                       or look, ${DEFAULT_LOCK_WAIT_S} for an agent run). An ask or agent run then moves on, and at once
                       when ${OVERFLOW_QUEUE_ASK}+ runs wait ahead (an ask) or ${OVERFLOW_QUEUE}+ (an agent run): to DeepSeek
                       when it may take the task, else to Haiku 5.5. A NOTE says so
  --deadline N         Seconds for the whole call: a background run always ends by it and its caller
                       is always woken. Default: 1200 s per --agent-file/--agent task + 480 s per --ask,
                       minimum 600; write mode 2400 s; look mode 600 s. A batch skips the tasks it
                       cannot start in time; a call stuck past the deadline (+60 s grace) is killed
                       and exits 7
  --no-overflow        Never move on: wait --lock-wait seconds, then exit 3; with --cloud, keep exits 4, 5 and 6
  --cloud              Run on DeepSeek instead (${CLOUD_FLASH_MODEL} for asks and first agent rounds, ${CLOUD_PRO_MODEL} for agent retries and write). Key in
                       ${CLOUD_KEY_PATH} or DEEPSEEK_API_KEY. Once this week's spend reaches $${(CLOUD_WEEK_USD * (1 - ADVICE_RESERVE_SHARE)).toFixed(2)}
                       full runs stop: the last ${Math.round(100 * ADVICE_RESERVE_SHARE)}% is kept for the advisor, which coaches a stuck local run
                       (ADVISOR lines); at the full $${CLOUD_WEEK_USD} (DELEGATE_CLOUD_WEEK_USD) even advice stops. Or once today's spend reaches
                       half of what the week had left when the day began (at least $${CLOUD_DAY_MIN_USD}; DELEGATE_CLOUD_DAY_USD fixes it),
                       or for a boundary task, an ask or agent run goes to Haiku 5.5
                       instead (write: exit 5 or 6). Secret files (.env, *.pem, *.key, ...) are never sent
  --haiku              Run an ask or agent task on ${HAIKU_MODEL} with your Claude login (Pro usage, no money)
  --status             One line per live run (pid, mode, task, phase, elapsed, last progress, deadline,
                       root), then the count; drops the files of dead runs. No other arguments needed
  --wait               Exit 0 once no live run remains (re-checked for up to 5 s after the first
                       empty look, in case a run started a moment ago has not written its file yet),
                       or exit 2 after --max-seconds (default 540) with one RUN line per run still
                       live. --root and --pid filter; the wait itself is not registered. No other
                       arguments needed
  --pid N              With --wait: only those pids (repeatable)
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
  --ask QUESTION       The question (or put "ask" in the spec). "-" reads it from stdin (< file)
                       Repeat it for several questions: one run each, in order, one report each,
                       then a BATCH line (not with --stdin or "-")
  --read-budget N      Max read_file calls (default: ${DEFAULT_READ_BUDGET}); list_dir and grep are free
  --max-turns N        Max model turns (default: ${DEFAULT_MAX_TURNS})
  --max-seconds N      After N seconds the model must answer with what it has (default: ${DEFAULT_ASK_SECONDS}),
                       so an ask fits one foreground Bash call
  --max-read-chars N   Per-file char cap before head/tail truncation (default: ${DEFAULT_MAX_READ_CHARS})
  --max-file-bytes N   Refuse to read files larger than this (default: ${DEFAULT_MAX_FILE_BYTES})
  --tool-turn-tokens N Budget of a turn that may call tools (default: ${DEFAULT_TOOL_TURN_TOKENS}); an answer that
                       outgrows it is asked for again with --max-tokens
  --presence-penalty N Sampling presence penalty (default: ${DEFAULT_PRESENCE_PENALTY}); guards against repetition loops
  --cite-lines N       ask mode: print N lines around each path:line the answer cites (max 8 citations)
  --stdin              Attach stdin to the question, e.g. tail -500 x.log | delegate-loop.ts --ask "..." --stdin
Look mode (screenshots, on DELEGATE_VISION_MODEL / "visionModel", else the text model; busy or --cloud: Haiku):
  --image FILE         A PNG/JPEG/WebP screenshot (repeatable); --ask says what the screens must show.
                       Prints PASS, FAIL or UNSURE per image, LOOK counts and LOOK YOURSELF (FAIL, UNSURE).
  --baseline DIR       Skip images identical to the same-named file in DIR (UNCHANGED)
Agent mode:
  --agent TASK         The task (or put "agent" in the spec, with optional assert, verify, fix,
                       maxTurns, maxSeconds, review). "-" reads it from stdin (< file)
  --agent-file FILE    The task from a file. Repeat it for several tasks: one run each, in order,
                       each on the project as the earlier runs left it; a BATCH line sums them up.
                       --agent-file and --ask may be combined: tasks run first, then questions
  --verify "CMD ARGS"  A gate command, split on spaces, program found on PATH; repeat for more.
                       Replaces tsc+eslint, so add --verify "bunx tsc --noEmit" to keep tsc
  --max-turns N        Agent turns per round (default: ${DEFAULT_AGENT_TURNS})
  --max-retries N      Rounds after the first that get the failed checks back (default: 1 on the local model, 2 on --cloud/--haiku)
  --max-seconds N      Time for the whole run (default: ${DEFAULT_AGENT_SECONDS}); the agent works in a copy of
                       the project, and its changes reach the project at the end
  --no-review          Skip the review of the green diff. On by default: a bug hunt (wrong target,
                       state set too early, handlers that catch too much, waits with no end, other
                       uses of what changed), report only, 15-60 s a run
  --no-tests           Do not run the test files next to or importing the changed files (run by
                       default when there is no --verify: vitest, jest or bun test, found from package.json)
  --gate-timeout N     as in write mode. A gate that already fails is no reason to stop:
                       those errors are shown to the agent, and only new ones, or ones in files it
                       changed, count
  --no-handoff         Skip the failed-run handoff: a failed local run does not save its notes,
                       and a --cloud/--haiku run does not read them
  --no-fallback        A failed local agent run or ask stops there. By default it runs once more
                       in the same call on DeepSeek (else Haiku), an agent run with what the local
                       run found; the last STATUS line is the result, and the failed run's FIX and
                       errors print only when no second run follows. A single agent run with no
                       --max-seconds ends by second 420 of the call, GPU wait included, to leave
                       the second run time. --no-overflow turns this off too
  --stats              Print what the second runs did over the last 14 days, from the usage log

Settings, first match wins: flag > environment > config file > built-in. Overrides
exist only to point somewhere else: --url/DELEGATE_URL, --model/DELEGATE_MODEL (a
spec's "model" sits between the two), --ctx/DELEGATE_CTX, or {"url", "model", "ctx"}
in ${CONFIG_PATH} (DELEGATE_CONFIG moves it).
With no model set, ${FALLBACK_MODEL} is used, or the only model served when that one is
not listed. DELEGATE_USAGE_LOG and DELEGATE_LOCK_DIR move the usage log
(${USAGE_LOG}) and the lock directory.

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
into user turns (the Qwen template refuses them). It gets Read, Edit (which also creates files) and look-only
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
Full mode: the model re-emits each file whole in <<<FILE>>> blocks. Measured, patch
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
3 server/model unavailable, 4 bad spec or setup, 5 the --cloud budget is used up
or the call deadline passed.`;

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
  took?: string; // when the lock was taken (after the queue wait); the ETA counts from here
  batch?: number; // tasks in the holder's --agent-file batch, when more than one
  expect?: number; // seconds it is expected to hold the GPU (older scripts leave it out)
  caller?: string; // first 8 chars of CLAUDE_CODE_SESSION_ID
}

interface LockWait {
  waitedS: number;
  /** The run this one waited for, or null when the lock was free. */
  holder: LockHolder | null;
}

let heldLock: string | null = null;
let agentBatch = 1; // --agent-file tasks in this process; a batch holds the lock until its last task
let queueTicket: string | null = null;
let lockBeat: ReturnType<typeof setInterval> | undefined;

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

/** Seconds a lock or ticket is expected to hold the GPU; one without `expect` (an older script) counts by mode. */
function expectOf(h: Partial<LockHolder>): number {
  if (typeof h.expect === "number" && h.expect >= 0) return h.expect;
  return h.mode === "write" ? EXPECT_S.write : h.mode === "agent" ? EXPECT_S.agent * (h.batch || 1) : EXPECT_S.ask;
}

/** Seconds until a run queued behind `holder` and `ahead` could start: what the holder has left (at least 30) plus every ticket ahead. */
function etaAhead(holder: Partial<LockHolder> | null, ahead: Partial<LockHolder>[], nowMs: number): number {
  const since = holder?.started || holder?.took ? Date.parse(holder.took ?? holder.started!) : NaN;
  const left = holder ? Math.max(30, expectOf(holder) - (Number.isFinite(since) ? (nowMs - since) / 1000 : 0)) : 0;
  return left + ahead.reduce((sum, t) => sum + expectOf(t), 0);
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

/** The lock, in arrival order. With `overflow`, null instead of a wait past waitS or behind OVERFLOW_QUEUE runs. */
async function acquireLock(url: string, mode: string, root: string, waitS: number, overflow?: false, look?: boolean): Promise<LockWait>;
async function acquireLock(url: string, mode: string, root: string, waitS: number, overflow: boolean, look?: boolean): Promise<LockWait | null>;
async function acquireLock(url: string, mode: string, root: string, waitS: number, overflow = false, look = false): Promise<LockWait | null> {
  const path = lockPath(url);
  // An --agent-file batch keeps the lock from its first task to its last (see mainAgent's end).
  if (heldLock === path && readHolder(path)?.pid === process.pid) return { waitedS: 0, holder: null };
  const queueDir = `${path}.queue`;
  try {
    mkdirSync(queueDir, { recursive: true });
  } catch (e) {
    die(`cannot create the run lock directory ${queueDir} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}). Point DELEGATE_LOCK_DIR at a writable directory`, 4);
  }
  const started = Date.now();
  const session = process.env.CLAUDE_CODE_SESSION_ID;
  const expect = mode === "agent" ? EXPECT_S.agent * agentBatch : mode === "write" ? EXPECT_S.write : look ? EXPECT_S.look : EXPECT_S.ask;
  const info = JSON.stringify({
    pid: process.pid, mode, root, started: new Date(started).toISOString(), expect, ...(session ? { caller: session.slice(0, 8) } : {}),
    ...(agentBatch > 1 ? { batch: agentBatch } : {}),
  });
  // Waiters take the lock in arrival order. Without a queue, a run started the moment
  // the lock frees (a script looping over asks) wins every race and starves the rest.
  // Agent and write runs queue ahead of asks and looks (the leading digit sorts first):
  // 2026-11-07, a caller's 8 review subagents' asks queued between its fix tasks and pushed them to Haiku.
  const ticket = `${mode === "agent" || mode === "write" ? 0 : 1}${String(started).padStart(15, "0")}-${process.pid}`;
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
        writeFileSync(path, JSON.stringify({ ...JSON.parse(info), took: new Date().toISOString() }), { flag: "wx" });
        heldLock = path;
        rmSync(ticketPath, { force: true });
        queueTicket = null;
        lockBeat = setInterval(() => {
          try {
            utimesSync(path, new Date(), new Date());
          } catch {
            // lock removed under us; nothing to keep alive
          }
        }, LOCK_HEARTBEAT_MS);
        lockBeat.unref();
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
      progress("waiting for GPU");
      log(
        `waiting: another delegate-loop run (${describeHolder(holder)}) is using the model. ` +
        `The server answers one request at a time, so this run starts when that one ends (--lock-wait ${waitS}s; ` +
        `the default is ${DEFAULT_LOCK_WAIT_ASK_S}s for an ask, ${DEFAULT_LOCK_WAIT_S}s for an agent run).`,
      );
    }
    if (ahead.length > 0 && ahead.length !== queuedBehind) {
      progress("waiting for GPU");
      log(`waiting: ${ahead.length} earlier run(s) are queued for the model ahead of this one.`);
      waitingOn ??= holder;
    }
    queuedBehind = ahead.length;
    // An ask behind an agent batch would wait out the whole batch: it moves on at once.
    const behindBatch = mode !== "agent" && mode !== "write" && (holder?.batch ?? 0) > 1;
    const queueMax = mode === "ask" ? OVERFLOW_QUEUE_ASK : OVERFLOW_QUEUE;
    if (overflow) {
      // The ETA only adds an earlier exit: a wait that cannot fit waitS is not worth starting.
      const who = holder ?? waitingOn;
      const eta = etaAhead(holder, ahead.map((n) => readHolder(join(queueDir, n)) ?? {}), Date.now());
      const waited = (Date.now() - started) / 1000;
      if (behindBatch || (!look && ahead.length >= queueMax) || waited >= waitS || waited + eta > waitS) {
        rmSync(ticketPath, { force: true });
        queueTicket = null;
        lastQueue = { waitedS: Math.round(waited), ahead: ahead.length, holder: who };
        overflowStats = { eta: Math.round(eta), ahead: ahead.length + (holder ? 1 : 0), ...(who ? { holderMode: who.mode } : {}) };
        return null;
      }
    }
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

/** What the queue looked like when acquireLock gave up, for leaveLocal's note. */
let lastQueue: { waitedS: number; ahead: number; holder: LockHolder | null } = { waitedS: 0, ahead: 0, holder: null };
/** The ETA and queue behind an overflow from the lock, for the usage line. */
let overflowStats: { eta: number; ahead: number; holderMode?: string } | null = null;

/**
 * One agent task. 2026-11-11: 42 local agent runs failed in 14 days, and each cost the caller a
 * turn to send the same task to --cloud or --haiku (10 of 12 such re-runs went green, median 46 s).
 * A failed local run now runs once more in the same call on DeepSeek (else Haiku), with the
 * failed run's handoff. Not when the gate itself cannot run: no model fixes that.
 */
async function runAgent(
  spec: AgentSpec,
  flags: Record<string, string | boolean>,
  base: { root: string; url: string; model: string | null; ctx: number },
  lockWait: number,
): Promise<boolean> {
  const mayRunAgain = backend === "local" && secondRunAllowed(flags);
  // A single foreground run with no limit of its own ends by second 420 of the call, GPU wait
  // included, not 480 s after it started: that leaves a second run about 150 s (Haiku and DeepSeek
  // green runs: 46 s median, 127 s p90). Over 14 days 12 local runs went green past 420 s and 13
  // failed there; the 13 now get a real second run.
  const ownLimit = flags["max-seconds"] !== undefined || spec.maxSeconds !== undefined;
  reserveSecondRun = mayRunAgain && agentBatch <= 1 && !ownLimit;
  holdFailureDetail = mayRunAgain;
  heldFailureDetail = "";
  const ok = await mainAgent(spec, flags, base, lockWait);
  reserveSecondRun = false;
  holdFailureDetail = false;
  if (backend === "local") {
    if (ok) noteLocalServerOk(base.model ?? FALLBACK_MODEL);
    else if (isServerFailure(lastAgentFailure, lastAgentErrors)) noteLocalServerFailure(base.model ?? FALLBACK_MODEL);
  }
  if (ok) return true;
  const stop = (note = ""): boolean => {
    if (heldFailureDetail) console.log(heldFailureDetail);
    if (note) console.log(note);
    return false;
  };
  // Not again when it already ran elsewhere (overflow), or the gate itself cannot run.
  if (!mayRunAgain || backend !== "local" || lastAgentFailure === "gate cannot run") return stop();
  const seconds = secondRunSeconds(numberFlag(flags, "max-seconds", spec.maxSeconds ?? DEFAULT_AGENT_SECONDS));
  if (seconds === 0) return stop(NO_TIME_NOTE);
  console.log("\n=== second run: the local run above failed; this report is the result ===");
  await leaveLocal(`the local run failed (${lastAgentFailure}), so the same task ran again in this call, ${seconds}s limit`, spec.agent);
  try {
    return await mainAgent(spec, { ...flags, "max-seconds": String(seconds) }, base, lockWait);
  } finally {
    backToLocal(); // the next task of a batch starts on the local model again
  }
}

const NO_TIME_NOTE = `\nNOTE: under ${MIN_AGENT_ROUND_MS / 1000}s left in this call, so it did not run again on DeepSeek or Haiku. Re-run it with --cloud.`;

function secondRunAllowed(flags: Record<string, string | boolean>): boolean {
  return flags["no-fallback"] !== true && flags["no-overflow"] !== true && !process.env.DELEGATE_NO_FALLBACK;
}

/** Seconds a second run may take, 0 when under a minute is left of the foreground call. */
function secondRunSeconds(maxSeconds: number): number {
  // A batch, or a run given more time than a foreground call has, runs in the background: no call limit.
  const background = agentBatch > 1 || maxSeconds > FALLBACK_CALL_S;
  const seconds = background ? maxSeconds : Math.min(maxSeconds, Math.floor(FALLBACK_CALL_S - (Date.now() - PROCESS_STARTED) / 1000));
  return seconds * 1000 < MIN_AGENT_ROUND_MS ? 0 : seconds;
}

/**
 * One question. A local ask that ends with no answer (5 in 14 days, 360 s median: server errors,
 * no answer after its turns) runs once more in the same call on DeepSeek (else Haiku).
 */
async function runAskTask(
  spec: AskSpec,
  flags: Record<string, string | boolean>,
  base: { root: string; url: string; model: string | null; ctx: number },
  lockWait: number,
): Promise<boolean> {
  const mayRunAgain = backend === "local" && secondRunAllowed(flags);
  const ok = await mainAsk(spec, flags, base, lockWait);
  if (ok || !mayRunAgain || backend !== "local") return ok;
  const seconds = secondRunSeconds(numberFlag(flags, "max-seconds", spec.maxSeconds ?? DEFAULT_ASK_SECONDS));
  if (seconds === 0) {
    console.log(NO_TIME_NOTE);
    return false;
  }
  console.log("\n=== second run: the local ask above failed; this answer is the result ===");
  // The boundary check sees the piped input too, as it does when a busy GPU moves an ask on.
  await leaveLocal(`the local ask failed, so the same question ran again in this call, ${seconds}s limit`, `${spec.ask}\n${stdinText ?? ""}`);
  try {
    return await mainAsk(spec, { ...flags, "max-seconds": String(seconds) }, base, lockWait);
  } finally {
    backToLocal();
  }
}

/** After a second run: the DeepSeek key must go too, or the next local request would carry it and take the /anthropic path. */
function backToLocal(): void {
  backend = "local";
  overflowNote = "";
  cloudKey = null;
}

/** --stats: what the second runs did, from the usage log. */
function printSecondRunStats(): void {
  const days = 14;
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  let rows: Record<string, unknown>[] = [];
  try {
    rows = readFileSync(USAGE_LOG, "utf8").split("\n").filter((l) => l.startsWith("{")).flatMap((l) => {
      try { return [JSON.parse(l) as Record<string, unknown>]; } catch { return []; }
    });
  } catch { /* no log yet */ }
  rows = rows.filter((r) => typeof r.ts === "string" && r.ts >= since);
  console.log(`Second runs, last ${days} days (${USAGE_LOG}):`);
  for (const mode of ["agent", "ask"]) {
    const m = rows.filter((r) => r.mode === mode);
    const local = m.filter((r) => !r.cloud && !r.haiku);
    const failed = local.filter((r) => r.status === "failed").length;
    const second = m.filter((r) => typeof r.overflow === "string" && /^the local (run|ask) failed/.test(r.overflow));
    const good = second.filter((r) => r.status === "green" || r.status === "answered").length;
    const secs = second.map((r) => Number(r.elapsed) || 0).sort((a, b) => a - b);
    console.log(`${mode}: ${local.length} local run(s), ${failed} failed; ${second.length} second run(s), ${good} ${mode === "agent" ? "green" : "answered"}`
      + (second.length > 0 ? ` (${Math.round((100 * good) / second.length)}%), ${secs[Math.floor(secs.length / 2)]}s median` : ""));
  }
}

/** Static warnings (same text every time) already printed in this process: an --agent-file batch runs several tasks in one process. */
const printedStaticWarnings = new Set<string>();

/**
 * The local model is too busy: the run goes to DeepSeek when it may (a key, the week's budget left,
 * no boundary word in the task), else to Haiku. Says so once on stdout.
 */
async function leaveLocal(why: string, taskText: string, noCloud = false): Promise<void> {
  let skip = "";
  const hit = taskText.match(CLOUD_BOUNDARY);
  if (noCloud) {
    skip = "DeepSeek cannot see images";
  } else if (hit) {
    skip = `the task mentions "${hit[0]}", which never goes to DeepSeek`;
  } else {
    try {
      await cloudGate(true);
      backend = "cloud";
    } catch (e) {
      skip = (e as Error).message.replace(/\. Do the task yourself.*$/, "");
    }
  }
  if (backend !== "cloud") backend = "haiku";
  overflowNote = `${why}; ran on ${backend === "cloud" ? "DeepSeek" : `Haiku 5.5 (${skip})`}`;
  console.log(`NOTE: ${overflowNote}.`);
  log(`overflow: ${overflowNote}`);
}

/**
 * The lock only covers delegate runs. 2026-11-06: opencode sent 5-8 minute requests straight to
 * llama-swap, so an ask took a free lock and then sat 661 s behind them until its request timed out.
 * With the lock held, a slot still processing is someone else's. Waits up to waitS seconds for it
 * to finish: null once idle (or no /slots endpoint), else the seconds waited.
 */
async function waitForIdleSlot(url: string, model: string, waitS: number): Promise<number | null> {
  const started = Date.now();
  for (;;) {
    let busy = false;
    for (const path of [`/upstream/${encodeURIComponent(model)}/slots`, "/slots"]) {
      try {
        const res = await fetch(`${url}${path}`, { signal: AbortSignal.timeout(3000) });
        if (!res.ok) continue;
        const slots = (await res.json()) as { is_processing?: boolean }[];
        busy = Array.isArray(slots) && slots.some((s) => s.is_processing === true);
        break;
      } catch { /* not llama-server: nothing to check */ }
    }
    if (!busy) return null;
    const waited = Math.round((Date.now() - started) / 1000);
    if (waited >= waitS) return waited;
    if (waited === 0) log("model server busy with a request outside the delegate queue; waiting");
    await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
  }
}

/** Lock and model for one ask or agent run: the local model, or the next backend once it is too busy. */
async function takeModel(
  base: { root: string; url: string; model: string | null; ctx: number },
  mode: "ask" | "agent", lockWait: number, noOverflow: boolean, taskText: string, noCloud = false, look = false,
): Promise<{ wait: LockWait; url: string; model: string }> {
  const cool = backend === "local" && !noOverflow ? localCooldown(base.model ?? FALLBACK_MODEL) : null;
  if (cool) {
    const at = new Date(cool.until).toTimeString().slice(0, 5);
    await leaveLocal(`the local model (${base.model ?? FALLBACK_MODEL}) failed ${cool.fails} times in the last ${LOCAL_TRIP_WINDOW_MS / 60_000} min, so it is skipped until ${at}`, taskText, noCloud);
  }
  if (backend === "local") {
    const wait = await acquireLock(base.url, mode, base.root, lockWait, !noOverflow, look);
    if (wait) {
      const model = await checkServer(base.url, base.model, base.ctx);
      // --no-overflow keeps the old behaviour: the request queues on the server behind the other program.
      const foreignS = noOverflow ? null : await waitForIdleSlot(base.url, model, lockWait - wait.waitedS);
      if (foreignS === null) return { wait, url: base.url, model };
      releaseLock();
      await leaveLocal(`the local model was busy with a request from another program, outside the delegate queue; waited ${wait.waitedS + foreignS}s`, taskText, noCloud);
    } else {
      const q = lastQueue;
      await leaveLocal(`the local model was busy (${q.holder ? `${q.holder.mode} on ${q.holder.root}` : "in use"}${q.ahead > 0 ? `, ${q.ahead} run(s) queued ahead` : ""}; waited ${q.waitedS}s)`, taskText, noCloud);
    }
  }
  // Neither holds the GPU lock: DeepSeek and Anthropic serve runs side by side.
  // ponytail: parallel DeepSeek runs each pass the budget check before any of them is billed, so a
  // burst can overshoot the week's $2.30 by about $0.07 a run; a lock around the gate only if it matters.
  const free: LockWait = { waitedS: 0, holder: null };
  if (backend === "haiku") return { wait: free, url: HAIKU_URL, model: HAIKU_MODEL };
  const model = base.url === CLOUD_URL && base.model ? base.model : CLOUD_FLASH_MODEL;
  return { wait: free, url: CLOUD_URL, model: await checkServer(CLOUD_URL, model, base.ctx) };
}

function releaseLock() {
  if (lockBeat) clearInterval(lockBeat);
  lockBeat = undefined;
  if (queueTicket) rmSync(queueTicket, { force: true });
  queueTicket = null;
  if (heldLock && readHolder(heldLock)?.pid === process.pid) rmSync(heldLock, { force: true });
  heldLock = null;
}

process.on("exit", () => {
  releaseLock();
  removeActive(); // every exit removes the registry file, signals included
});
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
  process.on(signal, () => process.exit(code));
}

function waitNote(w: LockWait): string | null {
  if (!w.holder) return null;
  return `NOTE: waited ${w.waitedS}s for another delegate-loop run (${describeHolder(w.holder)}).`;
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
  if (note === "model server request failed") return "The error below is the server's reply; check llama-swap.";
  if (note.startsWith("errors only outside scope: ")) {
    return `The change broke ${note.slice("errors only outside scope: ".length)}, which the pass may not edit. Add those files to "scope" (and say in the task what changes there), or tell the task to keep the API they use.`;
  }
  if (note.startsWith("same errors") || note === SAME_FAILURES) {
    return "The model could not fix these errors. Read them: say in the task exactly what the fix is (a name, a type, an import), or add the file they point at to scope. Re-run at most twice.";
  }
  return "Usually an ambiguous contract, or an assert on text the task did not dictate verbatim. Read the errors, tighten that part of the task, re-run (at most twice).";
}

function fileTag(f: FileReport): string {
  return `${f.path}:${f.lines}L(${f.isNew ? "new" : `+${f.added}/-${f.removed}`})`;
}

/**
 * Reaches the server and settles the model: the configured one, else the built-in
 * ${FALLBACK_MODEL} when the server lists it, else the only model served. Called after the
 * run lock is held, so a waiting run never touches the server another run is using.
 */
async function checkServer(url: string, model: string | null, ctx: number): Promise<string> {
  let available: string[];
  try {
    available = await listModels(url);
  } catch (e) {
    die(`cannot reach the model server at ${url} (${(e as Error).message}). Is llama-swap running? If it listens elsewhere, pass --url, set DELEGATE_URL, or put "url" in ${CONFIG_PATH}`, 3);
  }
  const how = `pass --model, set DELEGATE_MODEL, or put "model" in ${CONFIG_PATH}`;
  let source = "";
  if (model === null) {
    if (available!.includes(FALLBACK_MODEL)) {
      model = FALLBACK_MODEL;
      source = " (built-in)";
    } else if (available!.length === 1) {
      model = available![0]!;
      source = ` (the only one served; the built-in ${FALLBACK_MODEL} is not)`;
    } else if (available!.length === 0) {
      die(`the server at ${url} lists no models; ${how}`, 3);
    } else {
      die(`the server at ${url} serves ${available!.length} models and none is configured: ${available!.join(", ")}. Pick one: ${how}`, 3);
    }
  } else if (!available!.includes(model)) {
    die(`model "${model}" is not served at ${url}. Available: ${available!.join(", ") || "(none)"}`, 3);
  }
  log(`model ${model}${source} at ${url}, context ceiling ${ctx} tok`);
  return model;
}

interface BalanceSnap { ts: string; usd: number }

/** Spend in the window: every drop between two balance snapshots. A top-up is a rise and counts as nothing. */
function windowSpend(snaps: BalanceSnap[], now: number, windowMs = 7 * 86_400_000): number {
  let spent = 0;
  for (let i = 1; i < snaps.length; i++) {
    if (now - Date.parse(snaps[i].ts) <= windowMs) spent += Math.max(0, snaps[i - 1].usd - snaps[i].usd);
  }
  return spent;
}

/**
 * --cloud: takes the key, snapshots the balance and refuses (exit 5) once this week's spend reaches
 * the week's share of $10, or once today's spend reaches the day's share. Snapshots are taken when a
 * run starts, so a run's cost shows at the next one; DeepSeek's balance can lag a little anyway.
 */
async function cloudGate(soft = false): Promise<string> {
  // soft: a run leaving the local model asks whether DeepSeek can take it; a refusal throws instead of exiting.
  const stop = (msg: string, code: number): never => {
    cloudKey = null;
    if (soft) throw new Error(msg);
    return die(msg, code);
  };
  const key = (process.env.DEEPSEEK_API_KEY || (existsSync(CLOUD_KEY_PATH) ? readFileSync(CLOUD_KEY_PATH, "utf8") : "")).trim();
  if (!key) stop(`--cloud needs a DeepSeek API key in ${CLOUD_KEY_PATH} (chmod 600) or DEEPSEEK_API_KEY. Do the task yourself`, 4);
  cloudKey = key;
  let usd: number;
  try {
    const res = await fetch(`${CLOUD_URL}/user/balance`, { headers: authHeaders(), signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const j = (await res.json()) as { balance_infos?: { currency?: string; total_balance?: string }[] };
    const info = j.balance_infos?.find((b) => b.currency === "USD") ?? j.balance_infos?.[0];
    usd = Number(info?.total_balance) / (info?.currency === "CNY" ? CNY_PER_USD : 1);
    if (!Number.isFinite(usd)) throw new Error("no balance in the reply");
  } catch (e) {
    return stop(`cannot reach DeepSeek at ${CLOUD_URL} (${(e as Error).message}). Do the task yourself`, 3);
  }
  const snaps: BalanceSnap[] = existsSync(CLOUD_LEDGER)
    ? readFileSync(CLOUD_LEDGER, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l) as BalanceSnap]; } catch { return []; } })
    : [];
  const snap = { ts: new Date().toISOString(), usd };
  snaps.push(snap);
  mkdirSync(dirname(CLOUD_LEDGER), { recursive: true });
  appendFileSync(CLOUD_LEDGER, JSON.stringify(snap) + "\n");
  const spent = windowSpend(snaps, Date.now());
  const today = windowSpend(snaps, Date.now(), 86_400_000);
  const status = `DeepSeek balance $${usd.toFixed(2)}; $${spent.toFixed(2)} of this week's $${CLOUD_WEEK_USD.toFixed(2)} spent`;
  if (usd < CLOUD_MIN_BALANCE_USD || spent >= CLOUD_WEEK_USD) {
    stop(`${status}, so the cloud budget is used up. Do the task yourself, and no more --cloud runs this week`, 5);
  }
  const dayCap = cloudDayCap(spent, today);
  if (today >= dayCap) {
    stop(`DeepSeek balance $${usd.toFixed(2)}; $${today.toFixed(2)} of today's $${dayCap.toFixed(2)} spent, so the cloud budget for today is used up. Do the task yourself, and no more --cloud runs today`, 5);
  }
  // The advisor's share of the week is kept: a full DeepSeek run stops at the reserve line, while
  // advice (advise()) still runs up to the full CLOUD_WEEK_USD and the day cap.
  if (spent >= CLOUD_WEEK_USD * (1 - ADVICE_RESERVE_SHARE)) {
    stop(`${status}; the $${(CLOUD_WEEK_USD - spent).toFixed(2)} left this week is kept for advice, so no full DeepSeek run is left. Do the task yourself`, 5);
  }
  console.log(`NOTE: ${status}.`);
  return status;
}

// --- The advisor: DeepSeek coaches a stuck local run instead of the run failing over. -----------
/** The caller sets it when the task or one of its files touches a boundary --cloud refuses. */
let adviceBlocked = false;
let adviceCalls = 0; // per process (an --agent-file batch shares one): a run asks at most ADVICE_MAX_PER_RUN times
let adviceMs = 0;
let adviceIn = 0;
let adviceOut = 0;
const ADVICE_SYSTEM =
  "You advise a coding agent (a smaller local model) that is stuck on a task. Reply with concrete guidance only: the likely cause, the file and symbol to look at, and the fix approach, in at most 200 words. Do not write whole files. If the agent is on the wrong track, say so plainly.";

/** The key --cloud uses, without setting the global cloudKey (the local run's relay must stay local). */
const adviceKey = () => (process.env.DEEPSEEK_API_KEY || (existsSync(CLOUD_KEY_PATH) ? readFileSync(CLOUD_KEY_PATH, "utf8") : "")).trim();

/** Reads the weekly ledger and snapshots the balance into it; "" means DeepSeek may be called, else the reason not to. */
async function adviceBudget(): Promise<string> {
  let usd: number;
  try {
    const res = await fetch(`${CLOUD_URL}/user/balance`, { headers: { Authorization: `Bearer ${adviceKey()}` }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const j = (await res.json()) as { balance_infos?: { currency?: string; total_balance?: string }[] };
    const info = j.balance_infos?.find((b) => b.currency === "USD") ?? j.balance_infos?.[0];
    usd = Number(info?.total_balance) / (info?.currency === "CNY" ? CNY_PER_USD : 1);
    if (!Number.isFinite(usd)) throw new Error("no balance in the reply");
  } catch (e) {
    return `cannot reach DeepSeek at ${CLOUD_URL} (${(e as Error).message})`;
  }
  const snaps: BalanceSnap[] = existsSync(CLOUD_LEDGER)
    ? readFileSync(CLOUD_LEDGER, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l) as BalanceSnap]; } catch { return []; } })
    : [];
  const snap = { ts: new Date().toISOString(), usd };
  snaps.push(snap);
  mkdirSync(dirname(CLOUD_LEDGER), { recursive: true });
  appendFileSync(CLOUD_LEDGER, JSON.stringify(snap) + "\n");
  const spent = windowSpend(snaps, Date.now());
  const today = windowSpend(snaps, Date.now(), 86_400_000);
  if (usd < CLOUD_MIN_BALANCE_USD) return `DeepSeek balance $${usd.toFixed(2)} is under the $${CLOUD_MIN_BALANCE_USD.toFixed(2)} floor`;
  if (spent >= CLOUD_WEEK_USD) return `$${spent.toFixed(2)} of this week's $${CLOUD_WEEK_USD.toFixed(2)} spent: the week's budget is used up`;
  const dayCap = cloudDayCap(spent, today);
  if (today >= dayCap) return `$${today.toFixed(2)} of today's $${dayCap.toFixed(2)} spent: today's cloud budget is used up`;
  return "";
}

/**
 * Short guidance from DeepSeek for a stuck local run: the same endpoint, key and weekly ledger as
 * --cloud, but it never sets cloudKey. Returns "" (and logs why) when the run is not local, no key
 * is available, the task touches a boundary (adviceBlocked), this run already asked
 * ADVICE_MAX_PER_RUN times, or the budget says no; else the reply text.
 */
async function advise(kind: string, brief: string): Promise<string> {
  const skip = (why: string): string => { log(`[advisor] skipped (${kind}): ${why}`); return ""; };
  if (backend !== "local") return skip("the run is not on the local model");
  if (!adviceKey()) return skip(`no DeepSeek key in ${CLOUD_KEY_PATH} or DEEPSEEK_API_KEY`);
  if (adviceBlocked) return skip("the task touches a boundary that never goes to DeepSeek");
  if (adviceCalls >= ADVICE_MAX_PER_RUN) return skip(`this run already asked ${ADVICE_MAX_PER_RUN} times`);
  const budget = await adviceBudget();
  if (budget) return skip(budget);
  const startedAt = Date.now();
  adviceCalls++; // a call that goes out counts, its error or its empty text alike
  try {
    // The same endpoint and headers the relay uses for cloud runs (relayMessages sets thinking
    // disabled for local runs only; the advisor always thinks).
    const res = await fetch(`${CLOUD_URL}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${adviceKey()}`, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: CLOUD_PRO_MODEL, max_tokens: 4000, thinking: { type: "enabled" },
        system: ADVICE_SYSTEM,
        messages: [{ role: "user", content: brief.length <= 24_000 ? brief : `${brief.slice(0, 12_000)}\n[...middle truncated, ${brief.length - 24_000} chars...]\n${brief.slice(-12_000)}` }],
      }),
      signal: AbortSignal.timeout(90_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const j = (await res.json()) as { content?: { type?: string; text?: string }[]; usage?: { input_tokens?: number; output_tokens?: number } };
    const text = (j.content ?? []).filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n").trim();
    const secs = Math.round((Date.now() - startedAt) / 1000);
    adviceMs += Date.now() - startedAt;
    adviceIn += j.usage?.input_tokens ?? 0;
    adviceOut += j.usage?.output_tokens ?? 0;
    log(`[advisor] ${kind}: ${text.length} chars in ${secs}s`);
    console.log(`ADVISOR: ${kind}, ${secs}s`);
    return text;
  } catch (e) {
    const secs = Math.round((Date.now() - startedAt) / 1000);
    adviceMs += Date.now() - startedAt;
    log(`[advisor] ${kind} failed after ${secs}s: ${(e as Error).message}`);
    return "";
  }
}

interface UserConfig { url?: string; model?: string; ctx?: number; visionModel?: string }

/** ${CONFIG_PATH}: {"url", "model", "ctx", "visionModel"}, all optional. A typo is refused, like a spec key. */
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
    if (k === "url" || k === "model" || k === "visionModel") {
      if (typeof v !== "string" || !v) die(`"${k}" in ${CONFIG_PATH} must be a non-empty string`, 4);
      out[k] = v;
    } else if (k === "ctx") {
      if (typeof v !== "number" || !(v > 0)) die(`"ctx" in ${CONFIG_PATH} must be a positive number`, 4);
      out.ctx = v;
    } else {
      die(`unknown key "${k}" in ${CONFIG_PATH}; the keys are url, model, ctx, visionModel`, 4);
    }
  }
  return out;
}

function numberFlag(flags: Record<string, string | boolean>, name: string, fallback: number): number {
  const v = flags[name] === undefined ? fallback : Number(flags[name]);
  if (!Number.isFinite(v) || v < 0) die(`--${name} must be a number`, 4);
  return v;
}

/**
 * Split a --verify command line into words, shell-like: whitespace separates words; single quotes
 * keep everything literally until the next single quote; double quotes keep everything until the
 * next double quote, with backslash escaping `"` and `\` inside them; a backslash outside quotes
 * escapes the next character; quotes in the middle of a word join with it (`a"b c"d` is one word
 * `ab cd`). No other shell features ($vars, globs, pipes).
 */
function splitCommand(cmd: string): string[] {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let i = 0;
  const n = cmd.length;
  while (i < n) {
    const c = cmd[i];
    if (c === " " || c === "\t") {
      if (inWord) {
        words.push(word);
        word = "";
        inWord = false;
      }
      i++;
    } else if (c === "'") {
      const end = cmd.indexOf("'", i + 1);
      if (end === -1) die(`--verify: unclosed single quote in "${cmd}"`, 4);
      word += cmd.slice(i + 1, end);
      inWord = true;
      i = end + 1;
    } else if (c === '"') {
      let j = i + 1;
      let quoted = "";
      while (j < n) {
        const d = cmd[j];
        if (d === "\\" && j + 1 < n && (cmd[j + 1] === '"' || cmd[j + 1] === "\\")) {
          quoted += cmd[j + 1];
          j += 2;
        } else if (d === '"') {
          break;
        } else {
          quoted += d;
          j++;
        }
      }
      if (j >= n) die(`--verify: unclosed double quote in "${cmd}"`, 4);
      word += quoted;
      inWord = true;
      i = j + 1;
    } else if (c === "\\") {
      if (i + 1 >= n) die(`--verify: trailing backslash in "${cmd}"`, 4);
      word += cmd[i + 1];
      inWord = true;
      i += 2;
    } else {
      word += c;
      inWord = true;
      i++;
    }
  }
  if (inWord) words.push(word);
  return words;
}

/** A --verify command line as argv, its program resolved on PATH (a gate runs absolute paths). */
function verifyArgv(cmd: string): string[] {
  const argv = splitCommand(cmd);
  if (argv.length === 0) die(`--verify needs a command`, 4);
  const bin = argv[0].includes("/") ? argv[0] : Bun.which(argv[0]);
  if (!bin) die(`--verify: "${argv[0]}" is not on PATH`, 4);
  return [bin, ...argv.slice(1)];
}

async function main() {
  const { flags, positional, lists } = parseArgs(process.argv.slice(2));
  const taskFiles = lists["agent-file"] ?? [];
  // Several --ask: one run each, one Bash call and one caller turn for all. 2026-10-20: 39 of 97
  // asks in the usage log started within 60 s of the one before, each a turn that re-sent the
  // caller's whole context.
  const asks = lists.ask ?? [];
  if (asks.length > 0) flags.ask = asks[0];
  if (asks.length > 1 && (flags.stdin || asks.includes("-"))) die(`several --ask questions cannot read stdin (--stdin or --ask -); give each question in full`, 4);
  if ((lists.image ?? []).length > 0 && asks.length !== 1) die(`--image needs exactly one --ask: what the screens must show`, 4);
  if (flags.stats) {
    printSecondRunStats();
    process.exit(0);
  }
  if (flags.status) printStatus(); // no other arguments, no --root needed
  if (flags.wait) printWait(flags, lists); // no task, no registration; --root/--pid filter
  if (flags.help || (positional.length === 0 && !flags.ask && !flags.agent && taskFiles.length === 0)) {
    console.log(HELP);
    process.exit(flags.help ? 0 : 4);
  }
  if (positional.length > 0 && (flags.ask !== undefined || flags.agent !== undefined || taskFiles.length > 0)) {
    die(`give one of a spec file, --ask, --agent or --agent-file`, 4);
  }
  if (flags.agent !== undefined && (flags.ask !== undefined || taskFiles.length > 0)) {
    die(`--agent cannot be combined with --ask or --agent-file`, 4);
  }
  // The call deadline: computed once, right after the flags are parsed. A background run must
  // always end and its caller always be woken, so every run gets one, with a default when
  // --deadline is not given: 1200 s per --agent-file/--agent task + 480 s per --ask (minimum 600),
  // 2400 s for write mode, 600 s for look mode.
  const mode0 = taskFiles.length + asks.length > 1 ? "batch" : (lists.image ?? []).length > 0 ? "look" : flags.ask !== undefined ? "ask" : flags.agent !== undefined || taskFiles.length > 0 ? "agent" : "write";
  if (flags.deadline !== undefined) {
    const n = numberFlag(flags, "deadline", 0);
    if (n < 1) die(`--deadline must be at least 1 second`, 4);
    callDeadlineS = n;
  } else {
    callDeadlineS = mode0 === "write" ? 2400 : mode0 === "look" ? 600 : Math.max(600, 1200 * (taskFiles.length || (flags.agent !== undefined ? 1 : 0)) + 480 * asks.length);
  }
  callDeadlineAt = Date.now() + callDeadlineS * 1000;
  // Registry: one file per running process, under the usage log's directory, so tests that point
  // DELEGATE_USAGE_LOG at a temp file get a private active dir. Removed on every exit.
  activeInfo = {
    pid: process.pid,
    mode: mode0,
    root: String(flags.root ?? ""),
    started: new Date().toISOString(),
    log: null,
    tasks: taskFiles.length + asks.length || 1,
    deadline: new Date(callDeadlineAt).toISOString(),
    task: "1/1",
    phase: "start",
  };
  writeActive();
  armDeadlineBackstop();
  if (taskFiles.length > 0 && flags.ask !== undefined && flags.stdin) {
    die(`--stdin with --ask is a single question and cannot be combined with --agent-file tasks`, 4);
  }
  // Progress always has a file: --log if given, else one per run under the usage log's
  // directory. --verbose keeps the old behaviour (progress on stderr, no file) unless --log wins.
  if (flags.log) useLogFile(String(flags.log));
  else if (flags.verbose !== true) {
    try { useLogFile(defaultLogPath()); } catch { /* an unwritable state dir: progress stays on stderr */ }
  }
  activeInfo.log = logPath;
  // --agent-file: the task from a file, once or several times. 2026-10-16: a worktree session's
  // hook refused two long inline tasks as "cannot be shown not to be git", and a caller wrote its
  // own loop script to run 22 help-page tasks one after another, one Bash call and one turn each.
  const tasks: string[] = [];
  for (const f of taskFiles) {
    if (!existsSync(f)) die(`--agent-file: "${f}" does not exist`, 4);
    const text = (await readFile(f, "utf8")).trim();
    if (!text) die(`--agent-file: "${f}" is empty`, 4);
    tasks.push(text);
  }
  if (tasks.length === 1 && asks.length === 0) flags.agent = tasks[0];
  // `--ask -` / `--agent -` read the text from stdin, so a quoted heredoc keeps $ and
  // backticks. Seen 2026-10-05: "$orderId" in a double-quoted --ask was expanded away by
  // the shell, and the model reported the route file "not located".
  for (const k of ["ask", "agent"] as const) {
    if (flags[k] !== "-") continue;
    if (flags.stdin) die(`--${k} - reads the text from stdin, so --stdin cannot pipe input too`, 4);
    flags[k] = (await Bun.stdin.text()).trim();
    if (!flags[k]) die(`--${k} -: stdin was empty`, 4);
  }
  if (lists.verify && !flags.agent && tasks.length === 0) die(`--verify goes with --agent or --agent-file; a spec file has "verify"`, 4);

  const combined = taskFiles.length > 0 && asks.length > 0;
  const spec: TaskSpec & Partial<AskSpec> & Partial<AgentSpec> = combined ? { agent: tasks[0], taskFiles, ...(lists.verify ? { verify: lists.verify.map(verifyArgv) } : {}) }
    : flags.ask ? { ask: String(flags.ask) }
    : flags.agent ? { agent: String(flags.agent), ...(lists.verify ? { verify: lists.verify.map(verifyArgv) } : {}) }
    : tasks.length > 1 ? { agent: tasks[0], taskFiles, ...(lists.verify ? { verify: lists.verify.map(verifyArgv) } : {}) }
    : loadSpec(positional[0]);
  const root = resolve(String(flags.root ?? spec.root ?? process.cwd()));
  if (!existsSync(root)) die(`root "${root}" does not exist`, 4);
  activeInfo.root = root;
  const config = loadConfig();
  // Look mode, before the cloud handling: DeepSeek cannot see images, so --cloud means Haiku here.
  if ((lists.image ?? []).length > 0) {
    if (flags.stdin) die(`--image cannot read --stdin`, 4);
    if (flags.cloud === true && flags.haiku === true) die(`give --cloud or --haiku, not both`, 4);
    if (flags.cloud === true || flags.haiku === true) backend = "haiku";
    if (flags.cloud === true) {
      overflowNote = "--cloud with images; DeepSeek cannot see images; ran on Haiku 5.5";
      console.log(`NOTE: ${overflowNote}.`);
    }
    const lookUrl = String(flags.url ?? process.env.DELEGATE_URL ?? config.url ?? FALLBACK_URL).replace(/\/+$/, "");
    await mainLook(lists.image!, String(spec.ask), flags, { root, url: lookUrl, ctx: FALLBACK_CTX }, numberFlag(flags, "lock-wait", DEFAULT_LOCK_WAIT_ASK_S));
  }
  const writeMode = spec.ask === undefined && spec.agent === undefined;
  // Haiku takes over when DeepSeek cannot (asks and agent tasks only; --no-overflow keeps the old exits).
  const haikuOk = !writeMode && flags["no-overflow"] !== true;
  const toHaiku = (why: string) => {
    backend = "haiku";
    overflowNote = `${why}; ran on Haiku 5.5`;
    console.log(`NOTE: ${overflowNote}.`);
  };
  if (flags.haiku === true) {
    if (flags.cloud === true) die(`give --cloud or --haiku, not both`, 4);
    if (writeMode) die(`--haiku runs asks and agent tasks only; make this an agent task`, 4);
    backend = "haiku";
  }
  if (flags.cloud === true) {
    const hit = [...asks, ...tasks, flags.agent ?? "", positional.length > 0 ? JSON.stringify(spec) : ""].join("\n").match(CLOUD_BOUNDARY);
    if (hit && haikuOk) {
      toHaiku(`--cloud refused: the task mentions "${hit[0]}", which never goes to DeepSeek`);
    } else if (hit) {
      die(`--cloud refused: the task mentions "${hit[0]}". Auth, payments, migrations, RLS, security, secrets and personal data never go to DeepSeek. Run it on the local model (no --cloud) or do it yourself`, 6);
    } else if (haikuOk) {
      try {
        await cloudGate(true);
        backend = "cloud";
      } catch (e) {
        toHaiku(`DeepSeek cannot take it (${(e as Error).message.replace(/\. Do the task yourself.*$/, "")})`);
      }
    } else {
      await cloudGate();
      backend = "cloud";
    }
  }
  const cloud = backend === "cloud";
  const url = cloud ? CLOUD_URL : backend === "haiku" ? HAIKU_URL : String(flags.url ?? process.env.DELEGATE_URL ?? config.url ?? FALLBACK_URL).replace(/\/+$/, "");
  const modelSetting: string | null = backend === "haiku" ? HAIKU_MODEL : flags.model !== undefined ? String(flags.model)
    : cloud ? (spec.ask !== undefined || spec.agent !== undefined ? CLOUD_FLASH_MODEL : CLOUD_PRO_MODEL)
    : spec.model ?? process.env.DELEGATE_MODEL ?? config.model ?? null;
  const ctxSetting: number | null = flags.ctx !== undefined ? numberFlag(flags, "ctx", 0)
    : process.env.DELEGATE_CTX ? Number(process.env.DELEGATE_CTX)
    : config.ctx ?? null;
  if (ctxSetting !== null && !(ctxSetting > 0)) die(`the context ceiling must be a positive number, got "${flags.ctx ?? process.env.DELEGATE_CTX}"`, 4);
  const ctx = ctxSetting ?? FALLBACK_CTX;
  const lockWait = numberFlag(flags, "lock-wait", DEFAULT_LOCK_WAIT_S);
  const askLockWait = numberFlag(flags, "lock-wait", DEFAULT_LOCK_WAIT_ASK_S);

  if (spec.ask !== undefined && spec.agent !== undefined) die(`a spec has "ask" or "agent", not both`, 4);
  if (combined) {
    // --agent-file and --ask together: the agent batch runs first, then the asks, in the same
    // process. The lock is held from the first task to the last ask so the asks run on the local
    // model in sequence rather than overflowing.
    let greens = 0;
    agentBatch = tasks.length + asks.length;
    for (let i = 0; i < tasks.length; i++) {
      console.log(`=== task ${i + 1}/${tasks.length} ===`);
      if (deadlineLeftMs() !== null && deadlineLeftMs()! <= 0) {
        console.log(`STATUS: skipped — call deadline ${callDeadlineS}s reached before this task started.`);
        continue;
      }
      progress("model", `${i + 1}/${tasks.length}`);
      const ok = await runAgent({ ...(spec as AgentSpec), agent: tasks[i] }, flags, { root, url, model: modelSetting, ctx }, lockWait);
      if (ok) greens++;
    }
    console.log(`\nBATCH: ${greens}/${tasks.length} task(s) green${greens < tasks.length ? "; each failed task's report above says why, and left the project unchanged" : ""}.`);
    let answered = 0;
    for (let i = 0; i < asks.length; i++) {
      console.log(`=== question ${i + 1}/${asks.length} ===`);
      if (deadlineLeftMs() !== null && deadlineLeftMs()! <= 0) {
        console.log(`STATUS: skipped — call deadline ${callDeadlineS}s reached before this task started.`);
        continue;
      }
      if (await runAskTask({ ask: asks[i] }, flags, { root, url, model: modelSetting, ctx }, askLockWait)) answered++;
      if (i < asks.length - 1) console.log("");
    }
    console.log(`BATCH: ${answered}/${asks.length} question(s) answered.`);
    process.exit(greens === tasks.length && answered === asks.length ? 0 : 2);
  }
  if (spec.ask !== undefined) {
    const questions = asks.length > 1 ? asks : [spec.ask];
    let answered = 0;
    for (let i = 0; i < questions.length; i++) {
      if (questions.length > 1) console.log(`=== question ${i + 1}/${questions.length} ===`);
      if (deadlineLeftMs() !== null && deadlineLeftMs()! <= 0) {
        console.log(`STATUS: skipped — call deadline ${callDeadlineS}s reached before this task started.`);
        continue;
      }
      if (await runAskTask({ ...(spec as AskSpec), ask: questions[i] }, flags, { root, url, model: modelSetting, ctx }, askLockWait)) answered++;
      if (questions.length > 1) console.log("");
    }
    if (questions.length > 1) console.log(`BATCH: ${answered}/${questions.length} question(s) answered.`);
    process.exit(answered === questions.length ? 0 : 2);
  }
  if (spec.agent !== undefined && tasks.length > 1) {
    // Several --agent-file tasks: one run each, in order, each starting from the project as the
    // runs before it left it. One Bash call and one turn for the caller instead of one per task.
    let greens = 0;
    agentBatch = tasks.length;
    for (let i = 0; i < tasks.length; i++) {
      console.log(`=== task ${i + 1}/${tasks.length} ===`);
      if (deadlineLeftMs() !== null && deadlineLeftMs()! <= 0) {
        console.log(`STATUS: skipped — call deadline ${callDeadlineS}s reached before this task started.`);
        continue;
      }
      progress("model", `${i + 1}/${tasks.length}`);
      const ok = await runAgent({ ...(spec as AgentSpec), agent: tasks[i] }, flags, { root, url, model: modelSetting, ctx }, lockWait);
      if (ok) greens++;
    }
    console.log(`\nBATCH: ${greens}/${tasks.length} task(s) green${greens < tasks.length ? "; each failed task's report above says why, and left the project unchanged" : ""}.`);
    process.exit(greens === tasks.length ? 0 : 2);
  }
  if (spec.agent !== undefined) {
    const ok = await runAgent(spec as AgentSpec, flags, { root, url, model: modelSetting, ctx }, lockWait);
    process.exit(ok ? 0 : 2);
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
  const model = await checkServer(url, modelSetting, ctx);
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
    // Progress went to a file, so a green report does not repeat the path.
    const logNote = logPath ? ` Log: ${logPath}` : "";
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

/**
 * An ask on Haiku: `claude -p` with read-only tools in the project itself, on the user's Claude login.
 * The login has no chat-completions endpoint, so runAsk's own loop cannot drive it.
 */
async function runAskClaude(question: string, opts: AskOptions): Promise<AskResult> {
  const started = Date.now();
  const r: AskResult = {
    answer: null, turns: 0, truncated: false, note: "", elapsedMs: 0, discarded: 0, toolsEnded: false, repeats: 0,
    stalled: false, continued: false, forced: null, contextTokens: 0,
    state: { root: opts.root, readBudget: opts.readBudget, maxReadChars: opts.maxReadChars, maxFileBytes: opts.maxFileBytes, reads: 0, greps: 0, lists: 0, budgetExhausted: false },
  };
  const bin = process.env.DELEGATE_CLAUDE_BIN || Bun.which("claude");
  if (!bin) return { ...r, note: "cannot find the claude CLI on PATH" };
  const system = [
    "You answer a question about the project in the working directory. Read, Grep and Glob only; you change nothing.",
    "Look before you answer. Never guess at code you have not seen. Cite path:line for each location you name. Do not quote code or file text unless the question asks for the text itself.",
    "Write no text before or between tool calls. Lead with the answer, then stop: no preamble, no restating the question, no closing summary, no headings, no tables, no bold. One line per finding.",
    "Length: an inventory is a bare list, one item per line, every item (a question that asks for every X gets every X). Anything else stays under about 150 words unless the question sets a length.",
    "If you could not find part of what was asked, end with one line: NOT FOUND: <the parts>.",
    ...(opts.quoteRule ? [QUOTE_RULE] : []),
  ].join("\n");
  const env: Record<string, string> = {
    HOME: process.env.HOME ?? homedir(), PATH: process.env.PATH ?? "", LANG: process.env.LANG ?? "C.UTF-8", TERM: "dumb",
    DELEGATE_CHILD: "1", CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS: String(AGENT_READ_MAX_TOKENS),
    ...(process.env.DELEGATE_HAIKU_URL ? { ANTHROPIC_BASE_URL: HAIKU_URL } : {}),
  };
  const cmd = [
    bin, "-p", "--strict-mcp-config", "--disable-slash-commands", "--settings", AGENT_SETTINGS, "--model", opts.model, "--tools", "Read,Grep,Glob",
    "--system-prompt", system, "--max-turns", String(opts.maxTurns), "--output-format", "json",
  ];
  let proc: ReturnType<typeof Bun.spawn<Blob, "pipe", "pipe">>;
  try {
    // The question goes on stdin: a large --stdin input in argv hit the kernel's argument limit (E2BIG, 2 of 248 asks).
    proc = Bun.spawn(cmd, { cwd: opts.root, env, stdin: new Blob([question]), stdout: "pipe", stderr: "pipe" });
  } catch (e) {
    return { ...r, note: `cannot run "${bin}": ${(e as Error).message}` };
  }
  const timer = setTimeout(() => proc.kill("SIGKILL"), opts.maxSeconds * 1000);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  r.elapsedMs = Date.now() - started;
  let d: {
    result?: string; num_turns?: number; is_error?: boolean; subtype?: string;
    total_cost_usd?: number; usage?: { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; output_tokens?: number };
  };
  try {
    d = JSON.parse(out.trim());
  } catch {
    return { ...r, note: `claude exited ${proc.exitCode} without a result: ${(err.trim() || out.trim()).slice(0, 300) || "(no output)"}` };
  }
  r.turns = d.num_turns ?? 0;
  if (d.subtype === "error_max_turns") r.forced = "turns";
  if (d.is_error && d.subtype !== "error_max_turns") return { ...r, note: `the run ended with ${d.subtype ?? "an error"}: ${(d.result ?? "").slice(0, 300)}` };
  if (!(d.result ?? "").trim()) return { ...r, note: "Haiku gave no answer" };
  r.answer = d.result!.trim();
  const u = d.usage;
  if (u) r.backendTokens = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0);
  if (d.total_cost_usd !== undefined) r.backendUsd = d.total_cost_usd;
  return r;
}

async function mainAsk(
  spec: AskSpec,
  flags: Record<string, string | boolean>,
  base: { root: string; url: string; model: string | null; ctx: number },
  lockWait: number,
): Promise<boolean> {
  validateAsk(spec);
  const limits = {
    maxTokens: numberFlag(flags, "max-tokens", spec.maxTokens ?? ASK_DEFAULT_MAX_TOKENS),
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
    let input = (stdinText ??= await Bun.stdin.text());
    if (input.length > MAX_STDIN_CHARS) {
      const head = Math.floor(MAX_STDIN_CHARS * 0.6);
      input = `${input.slice(0, head)}\n\n...[truncated: input was ${input.length} chars]...\n\n${input.slice(-(MAX_STDIN_CHARS - head))}`;
    }
    question += `\n\nInput:\n\`\`\`\n${input.trimEnd()}\n\`\`\``;
  }
  const { wait, url, model } = await takeModel(base, "ask", lockWait, flags["no-overflow"] === true, question);
  const citeLines = numberFlag(flags, "cite-lines", 0);
  const quoted = wantsText(spec.ask) || citeLines > 0;
  const opts: AskOptions = { ...base, url, model, ...limits, quoteRule: quoted };

  const r = backend === "haiku" ? await runAskClaude(question, opts) : await runAsk(question, opts);
  if (backend === "local") {
    if (r.answer !== null) noteLocalServerOk(base.model ?? FALLBACK_MODEL);
    else if (isServerFailure(r.note)) noteLocalServerFailure(base.model ?? FALLBACK_MODEL);
  }
  // Haiku has no token cap (14% of its answers ran past 8000 chars): cut at the last newline under maxTokens*4 chars.
  if (backend === "haiku" && r.answer !== null && r.answer.length > opts.maxTokens * 4) {
    const head = r.answer.slice(0, opts.maxTokens * 4);
    const nl = head.lastIndexOf("\n");
    const nf = notFoundParts(r.answer) ? r.answer.match(/^\s*\**NOT FOUND:?\**:?\s*.+$/gim) : null;
    r.answer = (nl > 0 ? head.slice(0, nl) : head).trimEnd();
    if (nf && !notFoundParts(r.answer)) r.answer += `\n${nf.map((x) => x.trim()).join("\n")}`; // the cut must not hide what was not found
    r.truncated = true;
  }
  // Long answer from the local model or DeepSeek: one shortening pass, unless the caller asked for
  // quoted text or set --max-tokens itself (both mean it wants the long form).
  let condensedFrom = 0;
  const timeLeftS = opts.maxSeconds - r.elapsedMs / 1000;
  // Not a cut-off answer: the cut-off WARNING below must describe the text that is printed.
  if (backend !== "haiku" && r.answer !== null && r.answer.length > ASK_CONDENSE_CHARS && !quoted && !r.truncated
    && flags["max-tokens"] === undefined && spec.maxTokens === undefined && timeLeftS > 60) {
    const short = await condenseAnswer(spec.ask, r.answer, url, model);
    if (short) {
      condensedFrom = r.answer.length;
      r.answer = short;
    }
  }
  const s = r.state;
  const elapsed = Math.round(r.elapsedMs / 1000);
  const logNote = logPath ? ` Log: ${logPath}` : "";
  const extras = [
    r.repeats > 0 ? `${r.repeats} repeated call(s) skipped` : "",
    r.discarded > 0 ? `${r.discarded} turn(s) thrown away` : "",
    r.stalled ? "tool use ended on repeats" : "",
    r.continued ? "continued once after NOT FOUND" : "",
    r.forced === "turns" ? "answered at the turn limit" : r.forced === "time" ? "answered at the time limit" : r.forced === "context" ? "answered at the context limit" : "",
  ].filter(Boolean).map((x) => `, ${x}`).join("");
  const counts = `${r.turns} turn(s), ${s.reads} file(s) read of ${opts.readBudget}, ${s.greps} grep(s), ${s.lists} list(s)${extras}, ${elapsed}s`;
  const note = waitNote(wait);
  let quotedLines = 0;
  if (r.answer !== null) {
    // Quote mode: the script prints the cited lines itself (below). A code block the model
    // typed anyway is a second copy (seen on the first real run), so drop it when lines printed.
    const ex = quoted ? await citedExcerpts(opts.root, r.answer, Math.min(citeLines, CITE_LINES_MAX), true) : null;
    quotedLines = ex?.printed ?? 0;
    const shown = quotedLines > 0 ? r.answer.replace(/^```[^\n]*\n[\s\S]*?^```[ \t]*\n?/gm, "") : r.answer;
    // "NOT FOUND: none" is the model saying it found everything: no news, no tokens.
    console.log(shown.replace(/\n*^\s*\**NOT FOUND:?\**:?\s*(none|nothing|n\/a)\b.*$/gim, "").trimEnd());
    console.log("");
    if (s.budgetExhausted) {
      console.log(`WARNING: read budget exhausted at ${opts.readBudget} file(s); the answer covers only the files read. Re-run with --read-budget ${opts.readBudget * 2} or narrow the question.`);
    }
    if (r.truncated) {
      console.log(`WARNING: the answer was cut off at ${opts.maxTokens} tokens; re-ask with --max-tokens ${Math.max(8000, opts.maxTokens * 2)} for the long form, or narrow the question.`);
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
    // --cite-lines: print the lines the answer cites so the caller need not read the file.
    // The excerpt is not part of answerChars below: that is what the model wrote.
    if (ex?.text) {
      console.log(ex.text);
      console.log("");
    }
    if (note) console.log(note);
    console.log(`STATUS: answered — ${counts}.`);
  } else {
    if (note) console.log(note);
    console.log(`STATUS: failed — ${r.note}. ${counts}.${logNote}`);
  }
  recordUsage({
    mode: "ask", root: opts.root, status: r.answer !== null ? "answered" : "failed",
    ...(r.answer === null ? { note: r.note } : {}), // 2026-11-04: all 8 failed asks in the log had no reason
    turns: r.turns, reads: s.reads, greps: s.greps, elapsed,
    // Answer size is what the caller pays in its own tokens; context size is what the model paid.
    ...(r.answer !== null ? { answerChars: r.answer.length } : {}),
    ...(condensedFrom > 0 ? { condensedFrom } : {}),
    ctxTok: r.contextTokens,
    ...(r.promptTokens !== undefined ? { promptTok: r.promptTokens, cachedTok: r.cachedTokens ?? 0 } : {}),
    ...(r.discarded > 0 ? { discarded: r.discarded } : {}),
    ...(r.repeats > 0 ? { repeats: r.repeats } : {}),
    ...(r.stalled ? { stalled: true } : {}),
    ...(r.continued ? { continued: true } : {}),
    ...(r.forced ? { forced: r.forced } : {}),
    ...(r.truncated ? { truncated: true } : {}),
    ...(r.answer !== null && notFoundParts(r.answer) ? { notFound: true } : {}),
    ...(wait.holder ? { waited: wait.waitedS } : {}),
    ...(quotedLines > 0 ? { quoted: quotedLines } : {}),
    maxTurns: opts.maxTurns,
    ...(r.totalTokens !== undefined ? { backendTokens: r.totalTokens } : {}),
    ...(r.backendTokens !== undefined ? { backendTokens: r.backendTokens } : {}),
    ...(r.backendUsd !== undefined ? { backendUsd: r.backendUsd } : {}),
    question: spec.ask.trim().replace(/\s+/g, " ").slice(0, 200), questionChars: spec.ask.trim().length,
  });
  if (agentBatch <= 1) releaseLock(); // the next question of a batch takes its own turn on the model
  return r.answer !== null;
}

const CONDENSE_SYSTEM = `You shorten an answer for a reader who pays for every word.
Keep every fact the question needs: every file path and path:line reference, every name, number and command, and any NOT FOUND line, word for word.
Drop the restated question, background, hedges, repetition and the prose around lists. Keep a list a list. No tables, no headings.
Reply with the shortened answer only, under 200 words.`;

const PATH_REF = /[\w.\/-]+\.[A-Za-z0-9]{1,6}:\d+(?:-\d+)?/g;
const PATH_BARE = /(?:[\w.-]+\/)+[\w.-]+\.[A-Za-z0-9]{1,6}\b/g; // a path with a folder, cited without a line

/**
 * One shortening pass over a long ask answer, on the model that wrote it. Returns null (keep the
 * original) when the pass fails, is not clearly shorter, or drops a path:line or NOT FOUND line.
 */
async function condenseAnswer(question: string, answer: string, url: string, model: string): Promise<string | null> {
  try {
    const res = await chat([
      { role: "system", content: CONDENSE_SYSTEM },
      { role: "user", content: `Question:\n${question.slice(0, 2000)}\n\nAnswer to shorten:\n${answer}` },
    ], model, ASK_CONDENSE_TOKENS, 0.2, url, undefined, {}, false);
    const out = res.content.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
    if (res.finishReason === "length" || !out || out.length > answer.length * 0.8) return null;
    const refs = new Set([...(answer.match(PATH_REF) ?? []), ...(answer.match(PATH_BARE) ?? [])]);
    if ([...refs].some((ref) => !out.includes(ref))) return null;
    if (notFoundParts(answer) && !notFoundParts(out)) return null;
    log(`ask: answer shortened ${answer.length} -> ${out.length} chars`);
    return out;
  } catch (e) {
    log(`ask: shortening failed (${(e as Error).message}); kept the original answer`);
    return null;
  }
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
// ---------------------------------------------------------------------------
// Look mode: screenshots checked by the local model's vision entry
// ---------------------------------------------------------------------------
// 2026-11-05/06: subagents Read 1,721 screenshots in two days; the 40 that did visual checks cost 44%
// of Claude's spend, and every image rides in their context on each later turn. The local model with
// its vision projector found every real defect in a calibration set (see reference.md); since 2026-12-03
// that is the text model itself (qwen4-35b 3/3 in 25-31 s 2026-12-06; the removed flash-next 3/3, the 27B 2/3). The caller looks only at
// FAIL and UNSURE images itself.

// DELEGATE_VISION_MODEL, else "visionModel" in config.json, else the text model (DELEGATE_MODEL, "model",
// qwen4-35b). Read once: a config edited mid-run cannot abort a look half way.
let visionModelMemo: string | undefined;
function visionModel(): string {
  if (visionModelMemo === undefined) {
    const c = loadConfig();
    visionModelMemo = process.env.DELEGATE_VISION_MODEL || c.visionModel || process.env.DELEGATE_MODEL || c.model || FALLBACK_MODEL;
  }
  return visionModelMemo;
}
const LOOK_SECONDS = 420;          // the whole call, like an ask
const LOOK_REQUEST_MS = 240_000;   // one image
const TALL_RATIO = 1.6;            // taller than this x width: split into tiles, or small text is lost
const MAX_TILES = 8;
const LOOK_THINK = process.env.DELEGATE_LOOK_THINK !== "off"; // see the calibration note in reference.md

const LOOK_SYSTEM = `You check screenshots of an app for a developer who will not look at them.
Check exactly what the request asks, and also report obvious breakage: text cut off or overlapping, elements drawn on top of each other, broken or collapsed layout, error messages or stack traces, empty areas where content belongs, dev-tool overlays covering content.
Judge only what is visible. Do not report taste (colors, contrast, spacing, font choices) unless the request asks for it.
A screenshot shows one viewport: content running past the bottom or right edge of the image is scrolled out of view, so do not report that. Do report anything inside the page that covers or clips other content: floating toolbars, buttons, badges, dev overlays or panels drawn over text, and words truncated by their container.
Answer in exactly this form and nothing else. The first line is one word: PASS, FAIL or UNSURE. For FAIL and UNSURE, then one line per problem: - <what is wrong> (<where on screen>)
A PASS is the single word PASS.
FAIL: at least one problem you can see clearly. UNSURE: you cannot tell (text too small or blurry, or a check needs something the image does not show); say which check in a line. PASS: every check holds and nothing is broken.`;

type LookVerdict = "PASS" | "FAIL" | "UNSURE" | "UNCHANGED" | "NOT CHECKED";
interface LookResult { image: string; verdict: LookVerdict; lines: string[] }

function magick(args: string[]): { ok: boolean; out: string; err: string; code: number } {
  const bin = Bun.which("magick");
  if (!bin) return { ok: false, out: "", err: "magick not found", code: -1 };
  const r = Bun.spawnSync([bin, ...args], { stdout: "pipe", stderr: "pipe" });
  return { ok: r.exitCode === 0, out: r.stdout.toString(), err: r.stderr.toString(), code: r.exitCode ?? -1 };
}

/** True when the image matches the same-named file in the baseline folder (anti-aliasing noise ignored). */
function unchangedSince(image: string, baselineDir: string): boolean {
  const base = join(baselineDir, basename(image));
  if (!existsSync(base)) return false;
  // `compare -metric AE` prints the count of differing pixels to stderr; exit 1 = different, 2 = error.
  const r = magick(["compare", "-metric", "AE", "-fuzz", "1%", image, base, "null:"]);
  return r.code === 0 && Number.parseFloat(r.err) === 0;
}

/** The image as one or more PNG files, top to bottom: a tall page becomes overlapping tiles. */
function lookTiles(image: string, tmp: string): string[] {
  const id = magick(["identify", "-format", "%w %h", `${image}[0]`]);
  const [w, h] = id.out.trim().split(" ").map(Number);
  if (!id.ok || !(w > 0) || !(h > w * TALL_RATIO)) return [image];
  const tileH = Math.round(w * 0.9);
  const step = Math.round(tileH * 0.85);
  const tiles: string[] = [];
  for (let y = 0; y < h && tiles.length < MAX_TILES; y += step) {
    const out = join(tmp, `${basename(image, extname(image))}-${tiles.length + 1}.png`);
    if (!magick([`${image}[0]`, "-crop", `${w}x${tileH}+0+${y}`, "+repage", out]).ok) return [image];
    tiles.push(out);
    if (y + tileH >= h) break;
  }
  return tiles;
}

function parseVerdict(text: string): { verdict: LookVerdict; lines: string[] } {
  const lines = text.replace(/<think>[\s\S]*?<\/think>/g, "").trim().split("\n").map((l) => l.trim()).filter(Boolean);
  // 2026-11-06 calibration: the model sometimes echoed the format ("line 1: PASS") or put the first
  // problem on the verdict line ("FAIL - The Import button ... - The title ...").
  const m = (lines[0] ?? "").replace(/[*_`]/g, "").replace(/^line\s*1\s*:\s*/i, "").match(/^(PASS|FAIL|UNSURE)\b[\s:.\-–—]*(.*)$/i);
  if (!m) return { verdict: "UNSURE", lines: [`- the model did not give a verdict; its answer: ${truncate(lines.join(" "), 300)}`] };
  const verdict = m[1].toUpperCase() as "PASS" | "FAIL" | "UNSURE";
  const inline = m[2].trim() ? m[2].split(/\s+-\s+/).map((p) => p.trim()).filter(Boolean) : [];
  const rest = [...inline, ...lines.slice(1)].map((l) => (l.startsWith("-") ? l : `- ${l}`))
    // 2026-11-06 calibration: "PASS" then "- No issues found." is a pass, not a problem line.
    .filter((l) => !/^-\s*(no (other |visible |obvious )?(issues|problems|defects|breakage)( (were )?found)?|none|nothing( to report)?)\.?$/i.test(l));
  // A PASS that still lists problems is not a pass.
  return { verdict: verdict === "PASS" && rest.length > 0 ? "UNSURE" : verdict, lines: rest };
}

function lookPrompt(question: string, image: string, tiles: string[]): string {
  return `Image: ${basename(image)}${tiles.length > 1 ? ` (a tall page, shown as ${tiles.length} overlapping parts, top to bottom)` : ""}\n\nCheck: ${question}`;
}

async function lookLocal(question: string, image: string, tiles: string[], url: string, model: string): Promise<string> {
  const content: unknown[] = tiles.map((t) => ({ type: "image_url", image_url: { url: `data:image/png;base64,${Buffer.from(readFileSync(t)).toString("base64")}` } }));
  content.push({ type: "text", text: lookPrompt(question, image, tiles) });
  const body = JSON.stringify({
    model, max_tokens: LOOK_THINK ? 6000 : 1200, temperature: LOOK_THINK ? 0.6 : 0.2, top_p: LOOK_THINK ? 0.95 : 0.8, top_k: 20, stream: false,
    chat_template_kwargs: { enable_thinking: LOOK_THINK },
    messages: [{ role: "system", content: LOOK_SYSTEM }, { role: "user", content }],
  });
  // One retry: a server that crashed is restarted by llama-swap on the next request.
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(`${url}/v1/chat/completions`, {
        method: "POST", headers: { "content-type": "application/json", ...authHeaders() }, body, signal: AbortSignal.timeout(LOOK_REQUEST_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${truncate(await res.text(), 200)}`);
      const d = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      return d.choices?.[0]?.message?.content ?? "";
    } catch (e) {
      if (attempt >= 2) throw e;
      log(`look: ${(e as Error).message}; retrying once`);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

async function lookHaiku(question: string, image: string, tiles: string[], seconds: number): Promise<{ text: string; tokens?: number; usd?: number }> {
  const prompt = `Use the Read tool on ${tiles.length > 1 ? "each of these image files, in order" : "this image file"}:\n${tiles.join("\n")}\n\n${lookPrompt(question, image, tiles)}`;
  return haikuText(LOOK_SYSTEM, prompt, tiles.length + 3, dirname(tiles[0]), seconds);
}

/** One `claude -p` call on Haiku 5.5 with only Read, on the user's login; its final text and what it cost. */
async function haikuText(system: string, prompt: string, maxTurns: number, cwd: string, seconds: number): Promise<{ text: string; tokens?: number; usd?: number }> {
  const bin = process.env.DELEGATE_CLAUDE_BIN || Bun.which("claude");
  if (!bin) throw new Error("the claude CLI is not on PATH");
  const proc = Bun.spawn([bin, "-p", "--strict-mcp-config", "--disable-slash-commands", "--settings", AGENT_SETTINGS, "--model", HAIKU_MODEL, "--tools", "Read",
    "--system-prompt", system, "--max-turns", String(maxTurns), "--output-format", "json"], {
    cwd, stdin: new Blob([prompt]), stdout: "pipe", stderr: "pipe",
    env: {
      HOME: homedir(), PATH: process.env.PATH ?? "", LANG: process.env.LANG ?? "C.UTF-8", TERM: "dumb", DELEGATE_CHILD: "1",
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
      ...(process.env.DELEGATE_HAIKU_URL ? { ANTHROPIC_BASE_URL: HAIKU_URL } : {}),
    },
  });
  const kill = setTimeout(() => proc.kill("SIGKILL"), seconds * 1000);
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  clearTimeout(kill);
  const d = JSON.parse(out || "{}") as {
    result?: string; is_error?: boolean;
    total_cost_usd?: number; usage?: { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; output_tokens?: number };
  };
  if (d.is_error || !d.result) throw new Error(`Haiku gave no answer (exit ${proc.exitCode})`);
  const u = d.usage;
  return {
    text: d.result,
    ...(u ? { tokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0) } : {}),
    ...(d.total_cost_usd !== undefined ? { usd: d.total_cost_usd } : {}),
  };
}

/** Check each screenshot against the question; print a verdict each and one LOOK summary. Exits. */
async function mainLook(images: string[], question: string, flags: Record<string, string | boolean>, base: { root: string; url: string; ctx: number }, lockWait: number): Promise<never> {
  const started = Date.now();
  const maxSeconds = numberFlag(flags, "max-seconds", LOOK_SECONDS);
  const baselineDir = typeof flags.baseline === "string" ? resolve(flags.baseline) : null;
  for (const img of images) {
    if (!/\.(png|jpe?g|webp)$/i.test(img)) die(`--image takes PNG, JPEG or WebP files: ${img}`, 4);
    if (!existsSync(img)) die(`no such image: ${img}`, 4);
  }
  if (baselineDir && !existsSync(baselineDir)) die(`no such baseline folder: ${baselineDir}`, 4);
  if (!Bun.which("magick")) console.log("WARNING: ImageMagick (magick) is not installed: tall pages are not split and --baseline compares nothing.");
  const tmp = mkdtempSync(join(tmpdir(), "delegate-look-"));
  const results: LookResult[] = [];
  const todo: string[] = [];
  for (const img of images.map((i) => resolve(i))) {
    if (baselineDir && unchangedSince(img, baselineDir)) results.push({ image: img, verdict: "UNCHANGED", lines: [] });
    else todo.push(img);
  }
  let wait: LockWait = { waitedS: 0, holder: null };
  let url = base.url;
  let model = visionModel();
  if (todo.length > 0 && backend === "local") {
    const got = await takeModel({ root: base.root, url: base.url, model: visionModel(), ctx: base.ctx }, "ask", lockWait, flags["no-overflow"] === true, question, true, true);
    ({ wait, url, model } = got);
  }
  let backendTokens = 0;
  let backendUsd = 0;
  for (const img of todo) {
    const left = maxSeconds - (Date.now() - started) / 1000;
    if (left < 20) { results.push({ image: img, verdict: "NOT CHECKED", lines: ["- out of time; run it again for this image"] }); continue; }
    const tiles = lookTiles(img, tmp);
    try {
      if (backend === "haiku") {
        const got = await lookHaiku(question, img, tiles, Math.min(left, 180));
        if (got.tokens !== undefined) backendTokens += got.tokens;
        if (got.usd !== undefined) backendUsd += got.usd;
        results.push({ image: img, ...parseVerdict(got.text) });
      } else {
        results.push({ image: img, ...parseVerdict(await lookLocal(question, img, tiles, url, model)) });
        noteLocalServerOk(visionModel());
      }
    } catch (e) {
      // The local vision entry failed (after lookLocal's own retry): count it toward the cooldown and
      // check this image and the rest on Haiku in the same call, instead of handing back NOT CHECKED.
      if (backend === "local" && secondRunAllowed(flags)) {
        noteLocalServerFailure(visionModel());
        releaseLock();
        await leaveLocal(`the local vision model failed (${truncate((e as Error).message.replace(/\s+/g, " ").trim(), 120)})`, question, true);
        try {
          const got = await lookHaiku(question, img, tiles, Math.max(20, Math.min(left, 180)));
          if (got.tokens !== undefined) backendTokens += got.tokens;
          if (got.usd !== undefined) backendUsd += got.usd;
          results.push({ image: img, ...parseVerdict(got.text) });
          continue;
        } catch (e2) {
          e = e2;
        }
      } else if (backend === "local") {
        noteLocalServerFailure(visionModel());
      }
      results.push({ image: img, verdict: "NOT CHECKED", lines: [`- ${(e as Error).message}`] });
    }
  }
  releaseLock();
  rmSync(tmp, { recursive: true, force: true });

  const note = waitNote(wait);
  if (note) console.log(note);
  for (const [i, r] of results.entries()) {
    if (r.verdict === "PASS" || r.verdict === "UNCHANGED") continue; // counted in the LOOK line
    console.log(`=== image ${i + 1}/${results.length}: ${r.image} ===`);
    console.log(r.verdict);
    for (const l of r.lines) console.log(l);
  }
  const count = (v: LookVerdict) => results.filter((r) => r.verdict === v).length;
  const lookAt = results.filter((r) => r.verdict === "FAIL" || r.verdict === "UNSURE" || r.verdict === "NOT CHECKED").map((r) => r.image);
  const elapsed = Math.round((Date.now() - started) / 1000);
  console.log("");
  console.log(`LOOK: ${results.length} image(s): ${count("PASS")} PASS, ${count("FAIL")} FAIL, ${count("UNSURE")} UNSURE, ${count("UNCHANGED")} unchanged, ${count("NOT CHECKED")} not checked.`);
  if (lookAt.length > 0) console.log(`LOOK YOURSELF: ${lookAt.join(" ")}`);
  console.log(`STATUS: ${count("NOT CHECKED") === 0 ? "answered" : "failed"} — ${todo.length} image(s) checked on ${backend === "haiku" ? "Haiku 5.5" : model} in ${elapsed}s.`);
  recordUsage({
    mode: "look", root: base.root, status: count("NOT CHECKED") === 0 ? "answered" : "failed", images: results.length,
    pass: count("PASS"), fail: count("FAIL"), unsure: count("UNSURE"), unchanged: count("UNCHANGED"), notChecked: count("NOT CHECKED"),
    elapsed, ...(wait.holder ? { waited: wait.waitedS } : {}),
    ...(backendTokens > 0 ? { backendTokens, backendUsd } : {}),
    question: question.replace(/\s+/g, " ").slice(0, 200), questionChars: question.length,
  });
  process.exit(count("NOT CHECKED") === 0 ? 0 : 2);
}

function recordUsage(entry: Record<string, unknown>) {
  try {
    mkdirSync(dirname(USAGE_LOG), { recursive: true });
    const session = process.env.CLAUDE_CODE_SESSION_ID;
    appendFileSync(USAGE_LOG, JSON.stringify({
      ts: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), ...(cloudKey ? { cloud: true } : {}),
      ...(backend === "haiku" ? { haiku: true } : {}), ...(overflowNote ? { overflow: overflowNote, ...overflowStats } : {}),
      ...entry, ...(adviceCalls > 0 ? { advice: adviceCalls, adviceMs, adviceIn, adviceOut } : {}),
    ...(session ? { caller: session.slice(0, 8) } : {}),
    }) + "\n");
  } catch {
    // never fail a run over bookkeeping
  }
}

// An unexpected throw must still end in a STATUS line: the caller reads only the report.
main().catch((e) => die(`internal error: ${(e as Error)?.message ?? e}`, 1));
