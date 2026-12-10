#!/usr/bin/env bash
# Deterministic tests for scripts/delegate-loop.ts against a scripted mock server.
# No local model needed. Run: test/run.sh
# scripts/advisor-mcp.ts is also tested here: its stdio JSON-RPC, and the relay's /advise behind it.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
LOOP="$ROOT/scripts/delegate-loop.ts"
TSC="$ROOT/node_modules/.bin/tsc"
PORT=${MOCK_PORT:-18081}
URL="http://127.0.0.1:$PORT"
TMP=$(mktemp -d)
export TMPDIR="$TMP/tmp"; mkdir -p "$TMPDIR" # agent work copies land here, so a test can see them go
export DELEGATE_USAGE_LOG="$TMP/usage.jsonl"   # keep test runs out of ~/.claude/delegate-usage.jsonl
export DELEGATE_LOCK_DIR="$TMP/locks"          # and never wait on, or block, a real run
export DELEGATE_MODEL="qwen3.8-27b-delegate"   # the mock serves two ids; pick one the way a user would
export DELEGATE_CONFIG="$TMP/no-config.json"   # ignore the user's real config file
unset DELEGATE_URL DELEGATE_CTX DEEPSEEK_API_KEY DELEGATE_HAIKU_URL
export DELEGATE_CLAUDE_BIN=/bin/false             # a run that falls through to Haiku never reaches the real claude
export DELEGATE_NO_FALLBACK=1                     # a failed local agent run stops there; the fallback scenario unsets it
SERVER=""
PASS=0
FAIL=0
trap 'stop_mock; [ -n "${KEEP_TMP:-}" ] && echo "kept $TMP" || rm -rf "$TMP"' EXIT

# --- helpers -----------------------------------------------------------------

fixture() { # $1 dir. A TS project with a 36-line src/cart.ts to edit.
  mkdir -p "$1/src"
  ln -sfn "$ROOT/node_modules" "$1/node_modules"
  cat > "$1/tsconfig.json" <<'JSON'
{ "compilerOptions": { "target": "ESNext", "module": "ESNext", "moduleResolution": "bundler", "strict": true, "noEmit": true, "skipLibCheck": true, "types": ["bun"] }, "include": ["src/**/*.ts"] }
JSON
  cat > "$1/src/cart.ts" <<'TS'
/** A shopping cart line. */
export interface CartLine {
  sku: string;
  qty: number;
  unitCents: number;
}

/** Simple in-memory cart. */
export class Cart {
  private lines: CartLine[] = [];

  add(line: CartLine): void {
    const existing = this.lines.find((l) => l.sku === line.sku);
    if (existing) {
      existing.qty += line.qty;
      return;
    }
    this.lines.push({ ...line });
  }

  remove(sku: string): boolean {
    const before = this.lines.length;
    this.lines = this.lines.filter((l) => l.sku !== sku);
    return this.lines.length < before;
  }

  get count(): number {
    return this.lines.reduce((n, l) => n + l.qty, 0);
  }

  /** Total as a display string, e.g. "$10.50". */
  totalLabel(): string {
    const cents = this.lines.reduce((n, l) => n + l.qty * l.unitCents, 0);
    return "$" + (cents / 100).toFixed(2);
  }
}
TS
}

money_spec() { # $1 dir, $2 extra pass fields (JSON fragment, may be empty)
  cat > "$1/spec.json" <<JSON
{
  "root": "$1",
  "verify": [["$TSC", "--noEmit"]],
  "task": "Create src/money.ts exporting formatCents(cents: number): string. 1050 -> \"\$10.50\". Negative input puts the minus before the dollar sign: -1050 -> \"-\$10.50\".",
  "scope": ["src/money.ts"],
  "assert": ["export function formatCents(cents: number): string", { "text": "export default", "absent": true }]
  $2
}
JSON
}

GOOD_MONEY='<<<FILE src/money.ts>>>
export function formatCents(cents: number): string {
  const abs = Math.abs(Math.round(cents));
  const body = "$" + Math.floor(abs / 100) + "." + String(abs % 100).padStart(2, "0");
  return cents < 0 ? "-" + body : body;
}
<<<END>>>'

NAIVE_MONEY='<<<FILE src/money.ts>>>
export function formatCents(cents: number): string {
  return "$" + (cents / 100).toFixed(2);
}
<<<END>>>'

BROKEN_MONEY='<<<FILE src/money.ts>>>
export function formatCents(cents: number): string {
  const x: number = "not a number";
  return "$" + x;
}
<<<END>>>'

start_mock() { # $1 replies dir, $2 requests log
  : > "$2"
  "$HERE/mock-llama.ts" "$1" "$PORT" "$2" >/dev/null 2>&1 &
  SERVER=$!
  for _ in $(seq 1 50); do
    curl -sf "$URL/v1/models" >/dev/null 2>&1 && return 0
    sleep 0.1
  done
  echo "mock server did not start on $PORT"
  exit 1
}

stop_mock() {
  if [ -n "$SERVER" ]; then kill "$SERVER" 2>/dev/null; wait "$SERVER" 2>/dev/null; SERVER=""; fi
}

ok()   { PASS=$((PASS + 1)); echo "    ok   $1"; }
fail() { FAIL=$((FAIL + 1)); echo "    FAIL $1"; }
expect_grep()     { if grep -qE -- "$2" "$3"; then ok "$1"; else fail "$1  (wanted /$2/ in $(basename "$3"))"; fi; }
expect_not_grep() { if grep -qE -- "$2" "$3"; then fail "$1  (found /$2/ in $(basename "$3"))"; else ok "$1"; fi; }
expect_eq()       { if [ "$2" = "$3" ]; then ok "$1"; else fail "$1  (got '$2', wanted '$3')"; fi; }

run_loop() { # $1 dir, rest: extra flags. Report -> $1/report.txt, exit code -> $1/exit
  local d=$1; shift
  "$LOOP" "$d/spec.json" --url "$URL" --log "$d/run.log" "$@" > "$d/report.txt" 2> "$d/stderr.txt"
  echo $? > "$d/exit"
}

run_ask() { # $1 dir, rest: flags including --ask. Report -> $1/report.txt, exit code -> $1/exit
  local d=$1; shift
  "$LOOP" --root "$d" --url "$URL" --log "$d/run.log" "$@" > "$d/report.txt" 2> "$d/stderr.txt"
  echo $? > "$d/exit"
}

scenario() { echo; echo "== $1"; rm -f "$TMP/local-health.json"; } # server failures from one scenario must not cool down the next

# --- scenarios ---------------------------------------------------------------

scenario "green first try, review OK"
D="$TMP/s1"; fixture "$D"; money_spec "$D" ""
mkdir -p "$D/replies"; printf '%s\n' "$GOOD_MONEY" > "$D/replies/1.txt"; printf 'OK\n' > "$D/replies/2.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D"; stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "SUMMARY green, 2/2 asserts, review OK" 'status=green files=src/money\.ts:5L\(new\) gate=tsc attempts=1 asserts=2/2 review=OK' "$D/report.txt"
expect_grep "STATUS green, no log path" '^STATUS: green — 1/1 pass\(es\) verified in [0-9]+s\.$' "$D/report.txt"
expect_eq   "exactly 2 model calls (generate + review)" "$(wc -l < "$D/requests.jsonl")" 2
expect_grep "contract checks are in the first prompt" 'Contract checks \(run automatically on your output\)' "$D/requests.jsonl"
expect_grep "review prompt carries the numbered file" '   1\| export function formatCents' "$D/requests.jsonl"
expect_eq   "write keeps thinking, with THINK_HEADROOM on the budget" "$(sed -n 1p "$D/requests.jsonl" | python3 -c 'import json,sys; r=json.load(sys.stdin); print(r["max_tokens"], r["thinking"])')" "12096 None"
expect_eq   "review keeps thinking, with THINK_HEADROOM on the budget" "$(sed -n 2p "$D/requests.jsonl" | python3 -c 'import json,sys; r=json.load(sys.stdin); print(r["max_tokens"], r["thinking"])')" "5596 None"
expect_eq   "stderr is empty with --log" "$(wc -c < "$D/stderr.txt")" 0

scenario "review finds a defect, fix passes"
D="$TMP/s2"; fixture "$D"; money_spec "$D" ""
mkdir -p "$D/replies"
printf '%s\n' "$NAIVE_MONEY" > "$D/replies/1.txt"
printf '1. src/money.ts line 2: negative input yields "$-10.50"; the contract requires "-$10.50".\n' > "$D/replies/2.txt"
printf '%s\n' "$GOOD_MONEY" > "$D/replies/3.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D"; stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "review=fixed, attempts=2" 'status=green .* attempts=2 asserts=2/2 review=fixed' "$D/report.txt"
expect_grep "REVIEW block says found and fixed" '^REVIEW: pass=src/money\.ts found and fixed:' "$D/report.txt"
expect_grep "fixed file is on disk" 'Math\.abs' "$D/src/money.ts"
expect_grep "fix request quotes the findings" 'A code review of your output found these defects' "$D/requests.jsonl"

scenario "review finds a defect, fix breaks the gate, verified version kept"
D="$TMP/s3"; fixture "$D"; money_spec "$D" ""
mkdir -p "$D/replies"
printf '%s\n' "$GOOD_MONEY" > "$D/replies/1.txt"
printf '1. src/money.ts line 3: bogus complaint.\n' > "$D/replies/2.txt"
printf '%s\n' "$BROKEN_MONEY" > "$D/replies/3.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D"; stop_mock
expect_eq   "exit code 0 (still green)" "$(cat "$D/exit")" 0
expect_grep "review=kept-verified" 'status=green .* review=kept-verified' "$D/report.txt"
expect_grep "REVIEW block explains the rollback" '^REVIEW: pass=src/money\.ts found; fix failed the gate, so the verified version was kept:' "$D/report.txt"
expect_grep "verified file restored" 'Math\.abs' "$D/src/money.ts"
expect_not_grep "broken fix not on disk" 'not a number' "$D/src/money.ts"

scenario "--no-review skips the review call"
D="$TMP/s4"; fixture "$D"; money_spec "$D" ""
mkdir -p "$D/replies"; printf '%s\n' "$GOOD_MONEY" > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D" --no-review; stop_mock
expect_grep "review=off" 'review=off' "$D/report.txt"
expect_eq   "exactly 1 model call" "$(wc -l < "$D/requests.jsonl")" 1

scenario "truncated reply bumps the budget without spending a retry"
D="$TMP/s5"; fixture "$D"; money_spec "$D" ', "maxTokens": 4000'
mkdir -p "$D/replies"
printf '<<<FILE src/money.ts>>>\nexport function formatCents(cents: number): string {\n' > "$D/replies/1.length.txt"
printf '%s\n' "$GOOD_MONEY" > "$D/replies/2.txt"; printf 'OK\n' > "$D/replies/3.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D"; stop_mock
expect_grep "green, one round not printed" 'status=green .* asserts=2/2 review=OK' "$D/report.txt"
expect_grep "log shows the bump" 'raising budget to 8000 \(bump 1/4, not a retry\)' "$D/run.log"
expect_eq   "truncated reply not kept in the transcript (2nd request has 2 messages)" "$(sed -n 2p "$D/requests.jsonl" | python3 -c 'import json,sys; print(len(json.load(sys.stdin)["messages"]))')" 2

scenario "failed contract check is fed back, second attempt passes"
D="$TMP/s6"; fixture "$D"; money_spec "$D" ""
mkdir -p "$D/replies"
printf '<<<FILE src/money.ts>>>\nexport function formatMoney(cents: number): string {\n  return "$" + (cents / 100).toFixed(2);\n}\n<<<END>>>\n' > "$D/replies/1.txt"
printf '%s\n' "$GOOD_MONEY" > "$D/replies/2.txt"; printf 'OK\n' > "$D/replies/3.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D"; stop_mock
expect_grep "green on attempt 2" 'status=green .* attempts=2 asserts=2/2 review=OK' "$D/report.txt"
expect_grep "retry prompt names the missing text" 'REQUIRED: src/money\.ts must contain this text verbatim and does not:' "$D/requests.jsonl"

scenario "edit pass: shrink guard rejects a gutted re-emit, survivors asserted"
D="$TMP/s7"; fixture "$D"
cat > "$D/spec.json" <<JSON
{
  "root": "$D",
  "verify": [["$TSC", "--noEmit"]],
  "task": "Edit src/cart.ts: import formatCents from ./money and use it in totalLabel(). Change nothing else.",
  "scope": ["src/cart.ts"],
  "patch": false,
  "assert": [
    "import { formatCents } from \"./money\"",
    { "text": "toFixed(2)", "absent": true },
    "export interface CartLine",
    "remove(sku: string): boolean",
    "get count(): number"
  ]
}
JSON
printf '%s\n' "$GOOD_MONEY" | sed -n '2,6p' > "$D/src/money.ts"
mkdir -p "$D/replies"
printf '<<<FILE src/cart.ts>>>\nimport { formatCents } from "./money";\nexport class Cart { totalLabel(): string { return formatCents(0); } }\n<<<END>>>\n' > "$D/replies/1.txt"
{ printf '<<<FILE src/cart.ts>>>\nimport { formatCents } from "./money";\n'; sed 's|return "\$" + (cents / 100).toFixed(2);|return formatCents(cents);|' "$D/src/cart.ts"; printf '<<<END>>>\n'; } > "$D/replies/2.txt"
printf 'OK\n' > "$D/replies/3.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D"; stop_mock
expect_grep "green on attempt 2 with edit counts" 'status=green files=src/cart\.ts:37L\(\+2/-1\) gate=tsc attempts=2 asserts=5/5 review=OK' "$D/report.txt"
expect_grep "log shows the shrink rejection" 'rejected as truncated re-emit: src/cart\.ts: 36 lines -> 2 lines' "$D/run.log"
expect_grep "shrink feedback sent to the model" 'You dropped most of the file' "$D/requests.jsonl"
expect_grep "original members survived" 'remove\(sku: string\): boolean' "$D/src/cart.ts"
expect_grep "an explicit patch: false wins over the default" '^\[src/cart\.ts\] mode: full \("patch": false in the spec\)$' "$D/run.log"

scenario "two passes, second uses the first's output as context, pre-flight skipped; each pass picks its mode"
D="$TMP/s8"; fixture "$D"
cat > "$D/spec.json" <<JSON
{
  "root": "$D",
  "verify": [["$TSC", "--noEmit"]],
  "review": false,
  "passes": [
    { "name": "money", "task": "Create src/money.ts", "scope": ["src/money.ts"], "assert": ["export function formatCents"] },
    { "name": "cart", "task": "Use it", "scope": ["src/cart.ts"], "context": ["src/money.ts"], "assert": ["import { formatCents } from \"./money\""] }
  ]
}
JSON
mkdir -p "$D/replies"
printf '%s\n' "$GOOD_MONEY" > "$D/replies/1.txt"
cat > "$D/replies/2.txt" <<'REPLY'
<<<EDIT src/cart.ts>>>
<<<SEARCH>>>
/** A shopping cart line. */
<<<REPLACE>>>
import { formatCents } from "./money";
/** A shopping cart line. */
<<<END>>>
<<<EDIT src/cart.ts>>>
<<<SEARCH>>>
    return "$" + (cents / 100).toFixed(2);
<<<REPLACE>>>
    return formatCents(cents);
<<<END>>>
REPLY
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D"; stop_mock
expect_grep "pass 1 is full mode: its file is new" '^\[money\] mode: full \(src/money\.ts is new\)$' "$D/run.log"
expect_grep "pass 2 is patch mode: its file exists" '^\[cart\] mode: patch \(all 1 scope file\(s\) exist\)$' "$D/run.log"
expect_grep "pass 2 was asked for EDIT blocks" 'change it with EDIT blocks' <(sed -n 2p "$D/requests.jsonl")
expect_grep "the usage log records patch mode" '"mode":"write","root":"'"$D"'",.*"patch":true' "$DELEGATE_USAGE_LOG"
expect_grep "pass 1 green" '^SUMMARY: pass=money status=green' "$D/report.txt"
expect_grep "pass 2 green" '^SUMMARY: pass=cart status=green files=src/cart\.ts:37L\(\+2/-1\)' "$D/report.txt"
expect_grep "STATUS 2/2" '^STATUS: green — 2/2 pass' "$D/report.txt"
expect_grep "second pass saw the first pass's file" 'Read-only context: src/money\.ts' "$D/requests.jsonl"
expect_grep "pre-flight skipped on pass 2" '\[cart\] gate pre-flight skipped' "$D/run.log"

scenario "retries exhausted -> failed, errors in the report"
D="$TMP/s9"; fixture "$D"; money_spec "$D" ""
mkdir -p "$D/replies"; for i in 1 2 3; do printf '%s\n' "$BROKEN_MONEY" > "$D/replies/$i.txt"; done
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D" --max-retries 2; stop_mock
expect_eq   "exit code 2" "$(cat "$D/exit")" 2
expect_grep "SUMMARY failed, review skipped" 'status=failed .* attempts=3 .* review=skipped' "$D/report.txt"
expect_grep "STATUS failed with reason" '^STATUS: failed — retries exhausted \(3 attempts\)\. 0/1 pass' "$D/report.txt"
expect_grep "tsc errors follow" "not assignable to type 'number'" "$D/report.txt"

scenario "boundary path refused before any model call"
D="$TMP/s10"; fixture "$D"
cat > "$D/spec.json" <<JSON
{ "root": "$D", "verify": [["$TSC", "--noEmit"]], "task": "x", "scope": ["src/auth.ts"] }
JSON
mkdir -p "$D/replies"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D"; stop_mock
expect_eq   "exit code 2" "$(cat "$D/exit")" 2
expect_grep "note boundary violation" 'note="boundary violation"' "$D/report.txt"
expect_eq   "no model call was made" "$(wc -l < "$D/requests.jsonl")" 0

scenario "gate already failing elsewhere -> the baseline: green, with a WARNING naming what is left"
D="$TMP/s11"; fixture "$D"; money_spec "$D" ""
printf 'const broken: number = "x";\n' > "$D/src/broken.ts"
mkdir -p "$D/replies"; printf '%s\n' "$GOOD_MONEY" > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D" --no-review; stop_mock
expect_grep "green on attempt 1" '^SUMMARY: pass=src/money\.ts status=green ' "$D/report.txt"
expect_grep "WARNING names the old error's file" '^WARNING: pass=src/money\.ts: the gate already failed before the pass; 1 of those error\(s\) remain outside its scope: src/broken\.ts \(not counted against it\)\.$' "$D/report.txt"

scenario "bad spec: old 'pattern' key is rejected with a clear message"
D="$TMP/s12"; fixture "$D"
cat > "$D/spec.json" <<JSON
{ "root": "$D", "verify": [["$TSC", "--noEmit"]], "task": "x", "scope": ["src/a.ts"], "assert": [{ "pattern": "x" }] }
JSON
run_loop "$D"
expect_eq   "exit code 4" "$(cat "$D/exit")" 4
expect_grep "STATUS aborted" '^STATUS: aborted — spec assert\[0\]: "pattern" is no longer accepted' "$D/report.txt"

scenario "unknown flag is rejected"
D="$TMP/s13"; fixture "$D"; money_spec "$D" ""
run_loop "$D" --think
expect_eq   "exit code 4" "$(cat "$D/exit")" 4
expect_grep "names the flag" 'unknown option --think' "$D/stderr.txt"

scenario "--diff prints a unified diff after the report"
D="$TMP/s14"; fixture "$D"; money_spec "$D" ""
mkdir -p "$D/replies"; printf '%s\n' "$GOOD_MONEY" > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D" --no-review --diff; stop_mock
expect_grep "report comes first" '^SUMMARY: .* status=green' "$D/report.txt"
expect_grep "diff header present" '^--- diff ---$' "$D/report.txt"
expect_grep "new file diff labels" '^\+\+\+ b/src/money\.ts$' "$D/report.txt"
expect_grep "diff body has the code" '^\+export function formatCents' "$D/report.txt"

scenario "fix: formatters run after each write, before the gate; a format-only miss is green on attempt 1"
D="$TMP/fix1"; fixture "$D"; mkdir -p "$D/replies"
cat > "$D/spec.json" <<JSON
{ "root": "$D", "task": "Create src/money.ts exporting formatCents.", "scope": ["src/money.ts"],
  "verify": [["/usr/bin/python3", "-c", "import os,sys; p='src/money.ts'; sys.exit(os.path.exists(p) and 'BADFMT' in open(p).read())"]],
  "fix": [["/usr/bin/sed", "-i", "s/BADFMT/goodfmt/", "src/money.ts"], ["/no/such/formatter"]],
  "assert": ["export function formatCents(cents: number): string"] }
JSON
printf '%s\n' "$GOOD_MONEY" | sed 's#^export function#// BADFMT\nexport function#' > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D" --no-review; stop_mock
expect_grep "green on attempt 1" 'status=green ' "$D/report.txt"
expect_grep "the log names the file the fix changed" '^  fix changed: src/money\.ts$' "$D/run.log"
expect_grep "a fix that cannot run is logged, not fatal" '^  fix: cannot run "/no/such/formatter"' "$D/run.log"
expect_grep "the formatted text is on disk" '^// goodfmt$' "$D/src/money.ts"
expect_eq   "one model request" "$(wc -l < "$D/requests.jsonl")" 1

scenario "fix: a bad fix value is refused before any call"
D="$TMP/fix2"; fixture "$D"; money_spec "$D" ', "fix": ["sed -i x"]'
run_loop "$D"
expect_eq   "exit code 4" "$(cat "$D/exit")" 4
expect_grep "names the key and the shape" '"fix" must be an array of argv arrays' "$D/report.txt" 

scenario "report: failing gate output loses the root prefix and is capped; the log keeps it whole"
D="$TMP/rep1"; fixture "$D"; mkdir -p "$D/replies"
cat > "$D/spec.json" <<JSON
{ "root": "$D", "task": "Create src/money.ts exporting formatCents.", "scope": ["src/money.ts"],
  "verify": [["/usr/bin/python3", "-c", "import os,sys; print(os.getcwd() + '/src/money.ts:1:1 bad thing'); print('x' * 5000); sys.exit(os.path.exists('src/money.ts'))"]] }
JSON
printf '%s\n' "$GOOD_MONEY" > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D" --no-review --max-retries 0; stop_mock
expect_eq   "exit code 2" "$(cat "$D/exit")" 2
expect_grep "the error line is relative to root" '^src/money\.ts:1:1 bad thing$' "$D/report.txt"
expect_not_grep "no absolute root in the report's errors" "^$D/src" "$D/report.txt"
expect_grep "the report's errors are capped and point at the log" '^\.\.\.\[[0-9]+ more chars in the log\]$' "$D/report.txt"
expect_eq   "the report stays short" "$([ "$(wc -c < "$D/report.txt")" -lt 3200 ] && echo short)" short
expect_grep "the log has the whole errors" '^--- last errors \(whole\) ---$' "$D/run.log"
expect_grep "STATUS failed keeps the log path" '^STATUS: failed — .* Log: ' "$D/report.txt"
expect_grep "a FIX line says what to do" '^FIX: Usually an ambiguous contract' "$D/report.txt"

scenario "gate: a TypeScript root without an eslint config gets tsc alone"
D="$TMP/tsconly"; fixture "$D"; mkdir -p "$D/replies"
cat > "$D/spec.json" <<JSON
{ "root": "$D", "task": "Create src/money.ts exporting formatCents.", "scope": ["src/money.ts"],
  "assert": ["export function formatCents(cents: number): string"] }
JSON
printf '%s\n' "$BROKEN_MONEY" > "$D/replies/1.txt"; printf '%s\n' "$GOOD_MONEY" > "$D/replies/2.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D" --no-review; stop_mock
expect_grep "green on attempt 2, gate=tsc" 'status=green .* gate=tsc attempts=2 ' "$D/report.txt"
expect_grep "tsc errors were fed back" "Type 'string' is not assignable to type 'number'" "$D/requests.jsonl"
expect_not_grep "eslint never ran" 'eslint' "$D/run.log"

# --- agent mode: a fake claude CLI (test/fake-claude.ts) plays the agent -------------

agent_bin() { # $1 dir: a claude stand-in with FAKE_DIR baked in (the child gets a clean env)
  mkdir -p "$1/rounds"
  printf '#!/bin/sh\nFAKE_DIR=%s exec %s "$@"\n' "$1/rounds" "$HERE/fake-claude.ts" > "$1/claude"
  chmod +x "$1/claude"
  printf '%s\n' "$GOOD_MONEY" | sed '1d;$d' > "$1/good.ts"
  printf '%s\n' "$BROKEN_MONEY" | sed '1d;$d' > "$1/broken.ts"
}

agent_round() { # $1 rounds dir, $2 N, $3 reply text, rest: path=contentfile to write, -path to delete, sleep=S, silent (no request)
  python3 - "$@" <<'PY'
import json, sys
d, n, result = sys.argv[1], sys.argv[2], sys.argv[3]
r = {"write": {}, "delete": [], "result": result}
for a in sys.argv[4:]:
    if a.startswith("sleep="):
        r["sleep"] = float(a[6:])
    elif a == "silent":
        r["silent"] = True
    elif a.startswith("refused="):
        r["refused"] = int(a[8:])
    elif a.startswith("repeat="):
        r["repeat"] = int(a[7:])
    elif a.startswith("reads="):
        r["reads"] = int(a[6:])
    elif a.startswith("edited="):
        r["edited"] = int(a[7:]) == 1
    elif a == "round2":
        r["round2"] = True
    elif a.startswith("-"):
        r["delete"].append(a[1:])
    else:
        p, f = a.split("=", 1)
        r["write"][p] = open(f).read()
json.dump(r, open(f"{d}/{n}.json", "w"))
PY
}

agent_spec() { # $1 dir, $2 extra JSON fields (may be empty)
  cat > "$1/spec.json" <<JSON
{ "root": "$1/proj", "agent": "Create src/money.ts exporting formatCents.",
  "assert": ["export function formatCents(cents: number): string"] ${2:-} }
JSON
}

scenario "agent: one green round, clean child env, and the relay turns system messages into user turns and thinking off"
D="$TMP/ag1"; mkdir -p "$D/replies"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 $'src/money.ts\nnothing skipped' "src/money.ts=$D/good.ts"
printf 'OK\n' > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"
CLAUDE_CODE_ENTRYPOINT=claude-desktop DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --review; stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "SUMMARY: new file, tsc gate, asserts, review, turns" '^SUMMARY: status=green files=src/money\.ts:5L\(new\) gate=tsc asserts=1/1 review=OK turns=3 elapsed=[0-9]+s$' "$D/report.txt"
expect_grep "the agent's reply on one line" '^AGENT: src/money\.ts \| nothing skipped$' "$D/report.txt"
expect_grep "STATUS green" "^STATUS: green — the agent's changes verified in [0-9]+s\.$" "$D/report.txt"
expect_grep "claude runs restricted without settings or slash commands, with Bash, Edit, Read, Write, Grep, Glob, no git or runners" '"--restricted","--strict-mcp-config","--disable-slash-commands","--settings","{\\"includeGitInstructions\\":false,\\"disableAllHooks\\":true}","--model","qwen3\.8-27b-delegate","--tools","Bash,Edit,Read,Write,Grep,Glob","--disallowedTools","Bash\(git:\*\),Bash\(deno:\*\),Bash\(bun:\*\),[^"]*Bash\(make:\*\)","--permission-mode","acceptEdits"' "$D/rounds/runs.jsonl"
expect_grep "turn cap" '"--max-turns","60"' "$D/rounds/runs.jsonl"
expect_not_grep "no Bash allowlist: Claude Code's own read-only check decides" '"--allowedTools"' "$D/rounds/runs.jsonl"
expect_grep "the agent is told its root, a copy of the project" 'The project root is /[^"]*/delegate-agent-[^"/]*\. Every tool needs absolute paths' "$D/rounds/runs.jsonl"
expect_grep "the turn budget is in the prompt, not the system prompt" 'You have 60 replies in this round\. Read what the task names, then edit: make your first Edit within your first 20 replies' "$D/rounds/runs.jsonl"
expect_grep "the system prompt is static: no root, no turn count" '"--system-prompt","You work alone in the project in the working directory; nobody answers questions\.\\nFind code with Grep' "$D/rounds/runs.jsonl"
expect_grep "the new file reached the project" 'Math\.abs' "$D/proj/src/money.ts"
expect_eq   "the work copy is removed" "$(ls -d "$TMPDIR"/delegate-agent-* 2>/dev/null | wc -l)" 0
expect_not_grep "a first round is a new session" '"--resume"' "$D/rounds/runs.jsonl"
expect_not_grep "the caller's CLAUDE_* settings do not leak" 'CLAUDE_CODE_ENTRYPOINT' "$D/rounds/runs.jsonl"
expect_grep "the child caps a whole-file Read" 'CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS' "$D/rounds/runs.jsonl"
expect_grep "the child talks to the local relay" '"base":"http://127\.0\.0\.1:[0-9]+"' "$D/rounds/runs.jsonl"
expect_not_grep "not straight to the server" "\"base\":\"$URL\"" "$D/rounds/runs.jsonl"
expect_grep "the relay made the system message a user turn" '"anthropic":true,"messages":\[\{"role":"user","content":"hi"\},\{"role":"user","content":\[\{"type":"text","text":"<system-reminder>\\nToday'"'"'s date is X\.\\n</system-reminder>"\}\]\}\],"thinking":false' "$D/requests.jsonl"
expect_grep "the review saw the new file's diff" 'unified diff of the change' "$D/requests.jsonl"
expect_grep "usage log has an agent line" '"mode":"agent","root":"'"$D/proj"'","status":"green","attempts":1,"turns":3' "$DELEGATE_USAGE_LOG"
expect_grep "usage log carries the review, gate and task size" '"review":"[A-Za-z-]+","gate":"[a-z+]+"' "$DELEGATE_USAGE_LOG"
expect_grep "usage log carries the task size" '"taskChars":[0-9]+' "$DELEGATE_USAGE_LOG"

scenario "agent: on qwen4 the relay turns thinking on before the first Edit (plan); DELEGATE_AGENT_THINK=off overrides"
for arm in plan off; do
  D="$TMP/agthink-$arm"; mkdir -p "$D/replies"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
  agent_round "$D/rounds" 1 $'src/money.ts\nnothing skipped' "src/money.ts=$D/good.ts"
  printf 'OK\n' > "$D/replies/1.txt"
  MOCK_MODELS="qwen4-35b" start_mock "$D/replies" "$D/requests.jsonl"
  if [ "$arm" = off ]; then DELEGATE_AGENT_THINK=off DELEGATE_MODEL=qwen4-35b DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D"
  else ( unset DELEGATE_AGENT_THINK; DELEGATE_MODEL=qwen4-35b DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" ); fi
  stop_mock
  expect_eq "$arm: exit code 0" "$(cat "$D/exit")" 0
done
expect_grep "plan: the relayed turn thinks" '"anthropic":true,.*"thinking":true' "$TMP/agthink-plan/requests.jsonl"
expect_grep "off: the relayed turn does not think" '"anthropic":true,.*"thinking":false' "$TMP/agthink-off/requests.jsonl"

scenario "agent: on qwen4 the effort Claude Code sends is mapped (medium -> high) on thinking turns and dropped on others; the review gets a small thinking budget"
for arm in plan off; do
  D="$TMP/q4think-$arm"; mkdir -p "$D/replies"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
  agent_round "$D/rounds" 1 $'src/money.ts\nnothing skipped' "src/money.ts=$D/good.ts"
  printf 'OK\n' > "$D/replies/1.txt"; printf 'medium\n' > "$D/rounds/effort"
  MOCK_MODELS="qwen4-35b" start_mock "$D/replies" "$D/requests.jsonl"
  if [ "$arm" = off ]; then DELEGATE_AGENT_THINK=off DELEGATE_MODEL=qwen4-35b DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D"
  else ( unset DELEGATE_AGENT_THINK; DELEGATE_MODEL=qwen4-35b DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" ); fi
  stop_mock
  expect_eq "$arm: exit code 0" "$(cat "$D/exit")" 0
done
expect_grep "plan: the thinking turn carries effort high, not medium" '"anthropic":true,.*"thinking":true.*"effort":"high"' "$TMP/q4think-plan/requests.jsonl"
expect_grep "off: the relayed turn does not think" '"anthropic":true,.*"thinking":false' "$TMP/q4think-off/requests.jsonl"
expect_not_grep "off: and carries no effort" '"anthropic":true,.*"effort"' "$TMP/q4think-off/requests.jsonl"
expect_grep "the review asks for a 2048-token thinking budget at temperature 0.6" '"temperature":0\.6,.*"thinking_budget":2048' "$TMP/q4think-plan/requests.jsonl"

scenario "agent: the usage line carries the caller's session id when it is set"
D="$TMP/ag1c"; mkdir -p "$D/replies"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts"
start_mock "$D/replies" "$D/requests.jsonl"
CLAUDE_CODE_SESSION_ID=abcdef1234 DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review; stop_mock
expect_grep "the usage line carries the first 8 chars of the session id" '"caller":"abcdef12"' "$DELEGATE_USAGE_LOG"

scenario "agent: a long file the task names gets its line count in the prompt"
D="$TMP/ag1b"; mkdir -p "$D/replies"; fixture "$D/proj"; agent_bin "$D"
agent_spec "$D" ', "agent": "Create src/money.ts exporting formatCents; see src/big.ts and ./src/small.ts."'
seq 1 500 | sed 's/.*/export const v& = &;/' > "$D/proj/src/big.ts"
printf 'export const s = 1;\n' > "$D/proj/src/small.ts"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts"
start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review; stop_mock
expect_grep "the long file and its lines are named" 'Long files: src/big\.ts \(501 lines\)\. Do not Read these whole' "$D/rounds/runs.jsonl"
expect_not_grep "a short file is not" 'small\.ts \(' "$D/rounds/runs.jsonl"

scenario "agent: failed checks go back into the session; off-limits edits are reverted"
D="$TMP/ag2"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "first try" "src/money.ts=$D/broken.ts" "src/auth/session.ts=$D/good.ts"
agent_round "$D/rounds" 2 "fixed" "src/money.ts=$D/good.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review --max-retries 2; stop_mock
expect_grep "green on round 2" '^SUMMARY: status=green files=src/money\.ts:5L\(new\) gate=tsc attempts=2 asserts=1/1 review=off turns=6 ' "$D/report.txt"
expect_grep "round 2 resumes the session" '"--resume","fake-session"' "$D/rounds/runs.jsonl"
expect_grep "round 2 gets the tsc error" "The checks on your changes failed:.*Type 'string' is not assignable to type 'number'" "$D/rounds/runs.jsonl"
expect_grep "and is told the off-limits edit was reverted" 'Your edits to src/auth/session\.ts were reverted' "$D/rounds/runs.jsonl"
expect_eq   "the off-limits file is gone" "$([ -e "$D/proj/src/auth/session.ts" ] && echo there || echo gone)" gone
expect_grep "the log names the revert" 'reverted off-limits edits: src/auth/session\.ts' "$D/run.log"

scenario "agent: no change after every round fails with a FIX line"
D="$TMP/ag3"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review --max-retries 1; stop_mock
expect_eq   "exit code 2" "$(cat "$D/exit")" 2
expect_grep "SUMMARY failed, no files" '^SUMMARY: status=failed files=none gate=tsc attempts=2 ' "$D/report.txt"
expect_grep "STATUS names the cause" '^STATUS: failed — retries exhausted \(2 rounds\)\. [0-9]+s\. Log: ' "$D/report.txt"
expect_grep "FIX says what to do" '^FIX: Read the errors\. Name the files and functions in the task' "$D/report.txt"
expect_grep "the last error says nothing changed" '^No file has changed after' "$D/report.txt"
D="$TMP/ag3s"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review --max-retries 2; stop_mock
expect_grep "the same failure twice stops before round 3" '^WARNING: round 2 failed with the same errors as round 1; stopped instead of retrying\.$' "$D/report.txt"
expect_grep "after 2 rounds, not 3" '^SUMMARY: status=failed files=none gate=tsc attempts=2 ' "$D/report.txt"
expect_grep "STATUS names the early stop" '^STATUS: failed — the same checks failed twice in a row\. ' "$D/report.txt"
expect_grep "FIX is the agent one" '^FIX: Read the errors\. Name the files and functions in the task' "$D/report.txt"

scenario "agent: a local run that fails every round stops after two rounds without --max-retries"
D="$TMP/ag3t"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "first try" "src/money.ts=$D/broken.ts"
agent_round "$D/rounds" 2 "still broken" "src/money.ts=$D/broken.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review; stop_mock
expect_eq   "exit code 2" "$(cat "$D/exit")" 2
expect_grep "the local default is two rounds, not three" '^SUMMARY: status=failed files=none gate=tsc attempts=2 ' "$D/report.txt"
expect_grep "the usage line says two attempts" '"mode":"agent","root":"'"$D/proj"'","status":"failed","attempts":2' "$DELEGATE_USAGE_LOG"
expect_grep "STATUS names the cause" '^STATUS: failed — retries exhausted \(2 rounds\)\. [0-9]+s\. Log: ' "$D/report.txt"

scenario "agent: a claude CLI that cannot run is a failed run, not a crash"
D="$TMP/ag4"; fixture "$D/proj"; agent_spec "$D"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN=/no/such/claude run_loop "$D"; stop_mock
expect_eq   "exit code 2" "$(cat "$D/exit")" 2
expect_grep "STATUS: agent run failed" '^STATUS: failed — agent run failed\.' "$D/report.txt"
expect_grep "FIX says it never got going" '^FIX: The agent never got going' "$D/report.txt"
expect_grep "the error names the binary" 'cannot run "/no/such/claude"' "$D/report.txt"
expect_eq   "a missing CLI is not a server failure: no cooldown entry" "$(cat "$TMP/local-health.json" 2>/dev/null)" ""

scenario "agent: a claude CLI that reports a server 5xx counts toward the local cooldown"
D="$TMP/ag4b"; fixture "$D/proj"; agent_spec "$D"
printf '#!/bin/sh\necho "API Error: 500 upstream command exited prematurely" >&2\nexit 1\n' > "$D/claude5xx"; chmod +x "$D/claude5xx"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude5xx" run_loop "$D"; stop_mock
expect_grep "STATUS: agent run failed" '^STATUS: failed — agent run failed\.' "$D/report.txt"
expect_grep "the failure is counted for the text entry" '"qwen3\.8-27b-delegate":\[[0-9]+\]' "$TMP/local-health.json"

scenario "agent: review findings are reported, not applied"
D="$TMP/ag5"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts"
mkdir -p "$D/replies"; printf '1. src/money.ts:2 rounds the wrong way.\n' > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --review; stop_mock
expect_grep "green, review=found, one round" '^SUMMARY: status=green files=src/money\.ts:5L\(new\) gate=tsc asserts=1/1 review=found ' "$D/report.txt"
expect_grep "REVIEW block says it was not applied" '^REVIEW: pass=agent found \(not applied; Read each cited line and fix the real ones, or re-run with the finding as the task\):$' "$D/report.txt"
expect_grep "with the finding" '^  1\. src/money\.ts:2 rounds the wrong way\.$' "$D/report.txt"
expect_eq   "the agent ran once" "$(wc -l < "$D/rounds/runs.jsonl")" 1

scenario "agent: the verify pass drops the FALSE finding, keeps the REAL one"
D="$TMP/ag5v"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts"
mkdir -p "$D/replies"
printf '1. src/money.ts:2 rounds the wrong way.\n2. src/money.ts:4 drops the minus sign.\n' > "$D/replies/1.txt"
printf '1: FALSE - line 2 runs before the continue above it\n2: REAL - Math.floor drops the sign for negatives\n' > "$D/replies/2.txt"
start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --review; stop_mock
expect_grep "green, review still found" '^SUMMARY: status=green files=src/money\.ts:5L\(new\) gate=tsc asserts=1/1 review=found ' "$D/report.txt"
expect_grep "the REVIEW header says one of two survived" '^REVIEW: pass=agent found, verified: kept 1 of 2 \(not applied; Read each cited line and fix the real ones, or re-run with the finding as the task\):$' "$D/report.txt"
expect_grep "the REAL finding is reported" '^  2\. src/money\.ts:4 drops the minus sign\.$' "$D/report.txt"
expect_not_grep "the FALSE finding is dropped" 'rounds the wrong way' "$D/report.txt"
expect_grep "the verify ask goes to the work copy with the findings" 'A reviewer read only the diff of a change.*Findings' "$D/requests.jsonl"
expect_grep "the verify ask is rooted at the work copy, not the project" "The project is at [^\"]*$TMP/tmp/delegate-agent-[^\"]*" "$D/requests.jsonl"
expect_grep "the log names the dropped finding and its reason" 'review verify dropped finding 1: line 2 runs before the continue above it' "$D/run.log"
expect_grep "the usage line carries the drop count" '"review":"found","gate":"tsc","reviewDropped":1' "$DELEGATE_USAGE_LOG"

scenario "agent: every finding FALSE: review=OK, the report only says the verify pass dropped them"
D="$TMP/ag5w"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts"
mkdir -p "$D/replies"
printf '1. src/money.ts:2 rounds the wrong way.\n2. src/money.ts:4 drops the minus sign.\n' > "$D/replies/1.txt"
printf '1: FALSE - line 2 runs before the continue above it\n2: FALSE - Math.abs already guards the sign\n' > "$D/replies/2.txt"
start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --review; stop_mock
expect_grep "green, review=OK" '^SUMMARY: status=green files=src/money\.ts:5L\(new\) gate=tsc asserts=1/1 review=OK ' "$D/report.txt"
expect_grep "the one REVIEW line" '^REVIEW: OK \(the verify pass dropped 2 finding\(s\) as not matching the code\)$' "$D/report.txt"
expect_not_grep "no findings block" 'pass=agent found' "$D/report.txt"
expect_grep "the usage line carries the drop count" '"review":"OK","gate":"tsc","reviewDropped":2' "$DELEGATE_USAGE_LOG"

scenario "agent: a verify answer with no verdict lines keeps every finding"
D="$TMP/ag5x"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts"
mkdir -p "$D/replies"
printf '1. src/money.ts:2 rounds the wrong way.\n2. src/money.ts:4 drops the minus sign.\n' > "$D/replies/1.txt"
printf 'I could not decide.\n' > "$D/replies/2.txt"
start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --review; stop_mock
expect_grep "green, review=found" '^SUMMARY: status=green files=src/money\.ts:5L\(new\) gate=tsc asserts=1/1 review=found ' "$D/report.txt"
expect_grep "both findings are reported, as before" '^  1\. src/money\.ts:2 rounds the wrong way\.$' "$D/report.txt"
expect_grep "and the second one too" '^  2\. src/money\.ts:4 drops the minus sign\.$' "$D/report.txt"
expect_not_grep "no verified suffix without verdicts" 'verified: kept' "$D/report.txt"
expect_grep "the log says why" 'review verify: the answer has no .* line; keeping all findings' "$D/run.log"
expect_grep "the usage line says nothing was dropped" '"review":"found","gate":"tsc","reviewDropped":0' "$DELEGATE_USAGE_LOG"

scenario "agent: review on by default sees other uses; related tests run, an old failure is not counted; an older ask ticket does not hold it up"
D="$TMP/ag5t"; fixture "$D/proj"; agent_bin "$D"; mkdir -p "$D/replies" "$DELEGATE_LOCK_DIR"
cat > "$D/spec.json" <<JSON
{ "root": "$D/proj", "agent": "In src/cart.ts make remove compare the other way round." }
JSON
printf 'import { Cart } from "./cart";\nexport const shared = new Cart();\n' > "$D/proj/src/use.ts"
printf 'import { test, expect } from "bun:test";\nimport { Cart } from "./cart";\ntest("old failure", () => expect(new Cart().remove("a")).toBe(true));\n' > "$D/proj/src/cart.test.ts"
sed 's/return this.lines.length < before;/return before > this.lines.length;/' "$D/proj/src/cart.ts" > "$D/cart2.ts"
agent_round "$D/rounds" 1 "src/cart.ts: remove compares the other way" "src/cart.ts=$D/cart2.ts"
printf 'OK\n' > "$D/replies/1.txt"
LOCKF="$DELEGATE_LOCK_DIR/127.0.0.1_$PORT.lock"
bash -c 'exec -a delegate-loop-holder sleep 30' & HOLDER=$!
sleep 0.2
mkdir -p "$LOCKF.queue"; touch "$LOCKF.queue/1000000000000001-$HOLDER"
start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D"; stop_mock
kill "$HOLDER" 2>/dev/null; wait "$HOLDER" 2>/dev/null; rm -rf "$LOCKF" "$LOCKF.queue"
expect_grep "green, tests in the gate, review on without --review" '^SUMMARY: status=green files=src/cart\.ts:[0-9]+L\(\+1/-1\) gate=tsc\+tests review=OK ' "$D/report.txt"
expect_not_grep "a green agent SUMMARY has no pass=agent" 'pass=agent' "$D/report.txt"
expect_grep "the related test ran" 'running bun test \./src/cart\.test\.ts' "$D/run.log"
expect_grep "the old test failure is named, not counted" '^WARNING: the related tests \(src/cart\.test\.ts\) already failed before the run' "$D/report.txt"
expect_grep "the review hunts bugs" 'Find bugs the change brings in' "$D/requests.jsonl"
expect_grep "the review sees the other uses of Cart" 'Other uses of the changed declarations[^"]*src/use\.ts:1: import' "$D/requests.jsonl"
expect_not_grep "an ask ticket queued earlier does not go ahead of an agent run" 'earlier run\(s\) are queued' "$D/run.log"

scenario "agent: a test the change breaks counts, even next to a test that failed before"
D="$TMP/ag5u"; fixture "$D/proj"; agent_bin "$D"; mkdir -p "$D/replies"
cat > "$D/spec.json" <<JSON
{ "root": "$D/proj", "agent": "In src/cart.ts make remove always return true." }
JSON
printf 'import { test, expect } from "bun:test";\nimport { Cart } from "./cart";\ntest("old failure", () => expect(1).toBe(2));\ntest("remove on an empty cart", () => expect(new Cart().remove("a")).toBe(false));\n' > "$D/proj/src/cart.test.ts"
sed 's/return this.lines.length < before;/return true;/' "$D/proj/src/cart.ts" > "$D/cart2.ts"
agent_round "$D/rounds" 1 "src/cart.ts: remove returns true" "src/cart.ts=$D/cart2.ts"
start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --max-retries 0 --no-review; stop_mock
expect_grep "the run fails on the new test failure" '^STATUS: failed' "$D/report.txt"
expect_grep "the new failure is in the errors" 'remove on an empty cart' "$D/report.txt"
expect_not_grep "no 'failed before' warning" 'already failed before the run in the same way' "$D/report.txt"

scenario "agent: green but out of turns gets one round to finish; the warning stays only if that round runs out too"
D="$TMP/ag5b"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "" "src/money.ts=$D/good.ts"
python3 - "$D/rounds/1.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1])); r.update(subtype="error_max_turns", is_error=True, turns=60); json.dump(r, open(sys.argv[1], "w"))
PY
agent_round "$D/rounds" 2 "src/money.ts | nothing left"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review; stop_mock
expect_grep "green after the finishing round" '^SUMMARY: status=green .* attempts=2 ' "$D/report.txt"
expect_grep "the agent was told to finish" 'You used all your turns before you said you were done\.' "$D/rounds/runs.jsonl"
expect_not_grep "no out-of-turns warning once it finished" 'used all 60 turns' "$D/report.txt"
expect_grep "its last reply is the AGENT line" '^AGENT: src/money\.ts \| nothing left$' "$D/report.txt"

scenario "agent: old test asserts whose values changed are listed with the new form; reshaped ones are only counted"
D="$TMP/ag7"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
DECL='declare function expect(x: unknown): { toBe(y: unknown): void; toEqual(y: unknown): void };\ndeclare function tile(a: string, lang?: string): string;\n'
printf "$DECL"'expect(1).toBe(1);\nexpect(2).toBe(2);\nexpect(tile("a")).toBe("x");\nexpect(tile("b")).toBe("y");\nexpect(tile("c", "long")).toBe("z");\n' > "$D/proj/src/money.test.ts"
printf "$DECL"'expect(1).toBe(1);\nexpect(2).toBe(3);\nexpect(tile("a")).toEqual("x");\nexpect(tile("b", "en")).toBe("y");\nexpect(\n  tile("c", "long"),\n).toBe("z");\n' > "$D/new.test.ts"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts" "src/money.test.ts=$D/new.test.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review; stop_mock
expect_grep "green" '^SUMMARY: status=green ' "$D/report.txt"
expect_grep "REMOVED ASSERTS header" '^REMOVED ASSERTS \(old checks whose values changed; check the task asked for each\):$' "$D/report.txt"
expect_grep "the changed assert, old text" '^  src/money\.test\.ts: expect\(2\)\.toBe\(2\);$' "$D/report.txt"
expect_grep "and its new form" '^    now: expect\(2\)\.toBe\(3\);$' "$D/report.txt"
expect_grep "reshaped asserts are counted" '^  \(3 more asserts reshaped with the same values; not listed\)$' "$D/report.txt"
expect_not_grep "a kept assert is not listed" 'expect\(1\)\.toBe\(1\)' "$D/report.txt"
expect_not_grep "toBe to toEqual is not listed" 'tile\("a"\)' "$D/report.txt"
expect_not_grep "an added argument is not listed" 'tile\("b"' "$D/report.txt"
expect_not_grep "a split assert with the same values is not listed" 'tile\("c"' "$D/report.txt"

expect_grep "the agent is asked about the changed assert, old and now" 'Your change rewrote these existing test asserts.*src/money\.test\.ts: expect\(2\)\.toBe\(2\);\\n  now: expect\(2\)\.toBe\(3\);.*find the words in the task' "$D/rounds/runs.jsonl"
expect_grep "that check is a round" '^SUMMARY: status=green .* attempts=2 ' "$D/report.txt"

scenario "agent: the assert check can put the old behaviour back, and a check that breaks the gate is rolled back"
D="$TMP/ag7c"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
printf 'declare function expect(x: unknown): { toBe(y: unknown): void };\nexpect(2).toBe(2);\n' > "$D/proj/src/money.test.ts"
printf 'declare function expect(x: unknown): { toBe(y: unknown): void };\nexpect(2).toBe(3);\n' > "$D/new.test.ts"
cp "$D/proj/src/money.test.ts" "$D/old.test.ts"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts" "src/money.test.ts=$D/new.test.ts"
agent_round "$D/rounds" 2 "restored" "src/money.test.ts=$D/old.test.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review; stop_mock
expect_grep "green after the check" '^SUMMARY: status=green files=src/money\.ts:5L\(new\) .* attempts=2 ' "$D/report.txt"
expect_not_grep "nothing left to list" 'REMOVED ASSERTS' "$D/report.txt"
expect_grep "the old assert is back in the project" 'toBe\(2\)' "$D/proj/src/money.test.ts"
D="$TMP/ag7d"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
printf 'declare function expect(x: unknown): { toBe(y: unknown): void };\nexpect(2).toBe(2);\n' > "$D/proj/src/money.test.ts"
printf 'declare function expect(x: unknown): { toBe(y: unknown): void };\nexpect(2).toBe(3);\n' > "$D/new.test.ts"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts" "src/money.test.ts=$D/new.test.ts"
agent_round "$D/rounds" 2 "broke it" "src/money.ts=$D/broken.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review; stop_mock
expect_grep "still green" '^SUMMARY: status=green ' "$D/report.txt"
expect_grep "the verified code is back" 'Math\.abs' "$D/proj/src/money.ts"
expect_grep "and the changed assert is still listed" '^  src/money\.test\.ts: expect\(2\)\.toBe\(2\);$' "$D/report.txt"

scenario "agent: an assert check that puts back a file the task names is rolled back"
D="$TMP/ag7e"; fixture "$D/proj"; agent_bin "$D"
cat > "$D/spec.json" <<JSON
{ "root": "$D/proj", "agent": "In src/cart.ts make remove always return true, and add src/money.ts." }
JSON
printf 'declare function expect(x: unknown): { toBe(y: unknown): void };\ndeclare const gone: boolean;\nexpect(gone).toBe(false);\n' > "$D/proj/src/cart.test.ts"
printf 'declare function expect(x: unknown): { toBe(y: unknown): void };\ndeclare const gone: boolean;\nexpect(gone).toBe(true);\n' > "$D/new.test.ts"
cp "$D/proj/src/cart.test.ts" "$D/old.test.ts"; cp "$D/proj/src/cart.ts" "$D/old-cart.ts"
sed 's/return this.lines.length < before;/return true;/' "$D/proj/src/cart.ts" > "$D/cart2.ts"
agent_round "$D/rounds" 1 "done" "src/cart.ts=$D/cart2.ts" "src/cart.test.ts=$D/new.test.ts" "src/money.ts=$D/good.ts"
agent_round "$D/rounds" 2 "restored: the task never asks" "src/cart.ts=$D/old-cart.ts" "src/cart.test.ts=$D/old.test.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review --no-tests; stop_mock
expect_grep "green, the task's change kept" '^SUMMARY: status=green .*src/cart\.ts.* attempts=2 ' "$D/report.txt"
expect_grep "the task's change is in the project" 'return true;' "$D/proj/src/cart.ts"
expect_grep "the warning says why" "^WARNING: the old-assert round put back src/cart\.ts, which the task names, so it was rolled back" "$D/report.txt"
expect_grep "the AGENT line is round 1's" '^AGENT: done$' "$D/report.txt"
expect_grep "the check names Done-when lines" 'A \\"Done when\\" line' "$D/rounds/runs.jsonl"

scenario "agent: an assert whose new subject the task names is not asked about"
D="$TMP/ag7f"; fixture "$D/proj"; agent_bin "$D"
cat > "$D/spec.json" <<JSON
{ "root": "$D/proj", "agent": "Create src/money.ts. Done when tile(\"a\") is y." }
JSON
printf 'declare function expect(x: unknown): { toBe(y: unknown): void };\ndeclare function tile(a: string): string;\nexpect(tile("a")).toBe("x");\n' > "$D/proj/src/money.test.ts"
printf 'declare function expect(x: unknown): { toBe(y: unknown): void };\ndeclare function tile(a: string): string;\nexpect(tile("a")).toBe("y");\n' > "$D/new.test.ts"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts" "src/money.test.ts=$D/new.test.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review --no-tests; stop_mock
expect_grep "green in one round, no assert check" '^SUMMARY: status=green ' "$D/report.txt"
expect_grep "still listed for the caller" '^  src/money\.test\.ts: expect\(tile\("a"\)\)\.toBe\("x"\);$' "$D/report.txt"

scenario "agent: when every removed assert was only reshaped, the report says nothing about asserts"
D="$TMP/ag7b"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
DECL='declare function expect(x: unknown): { toBe(y: unknown): void; toEqual(y: unknown): void; toContain(y: unknown): void };\n'
printf "$DECL"'expect(1).toBe(1);\nexpect("a").toBe("b");\nexpect("k").toContain("x");\n' > "$D/proj/src/money.test.ts"
printf "$DECL"'expect(1).toEqual(1);\nexpect("a").toEqual("b");\nexpect("k").toBe("a x");\n' > "$D/new.test.ts"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts" "src/money.test.ts=$D/new.test.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review; stop_mock
expect_grep "green" '^SUMMARY: status=green ' "$D/report.txt"
expect_not_grep "no REMOVED ASSERTS output" 'REMOVED ASSERTS|reshaped' "$D/report.txt"

scenario "agent: edits the caller makes during the run are not the agent's, and win over the agent's"
D="$TMP/ag8"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
printf 'export const a = 1;\n' > "$D/proj/src/other.ts"; printf 'export const a = 2;\n' > "$D/other.ts"
printf 'export const money = "mine";\n' > "$D/mine.ts"; printf 'export const b = 1;\n' > "$D/proj/src/shared.ts"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts" "src/shared.ts=$D/other.ts" "$D/proj/src/other.ts=$D/other.ts" "$D/proj/src/shared.ts=$D/mine.ts"
mkdir -p "$D/replies"; printf 'OK\n' > "$D/replies/1.txt"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --review; stop_mock
expect_grep "green, only the agent's files listed" '^SUMMARY: status=green files=src/money\.ts:5L\(new\),src/shared\.ts:1L\(\+1/-1\) ' "$D/report.txt"
expect_not_grep "the review never saw the caller's edit" 'other\.ts' "$D/requests.jsonl"
expect_grep "the caller's edit stays" 'a = 2' "$D/proj/src/other.ts"
expect_grep "the agent's new file landed" 'Math\.abs' "$D/proj/src/money.ts"
expect_grep "a file both changed keeps the caller's version" '"mine"' "$D/proj/src/shared.ts"
expect_grep "and is named in a CONFLICT line" '^CONFLICT: src/shared\.ts changed in the project during the run, so the agent.s change was not applied\. Its version: /.*/delegate-agent-[^/]*/src/shared\.ts$' "$D/report.txt"
expect_grep "the agent's version is kept there" 'a = 2' "$(sed -n 's/^CONFLICT: .* Its version: //p' "$D/report.txt")"

scenario "agent: the time limit stops a long round, and skips rounds and review it has no time for"
D="$TMP/ag9"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "slow" sleep=30
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --max-seconds 2; stop_mock
expect_grep "failed after one round" '^SUMMARY: status=failed files=none gate=tsc .* elapsed=[0-9]s$' "$D/report.txt"
expect_grep "STATUS names the time limit" '^STATUS: failed — time limit \(2s\) reached\. ' "$D/report.txt"
expect_grep "FIX says split or raise it" '^FIX: Split the task, or raise --max-seconds' "$D/report.txt"
expect_grep "WARNING names the limit" '^WARNING: the 2s time limit stopped the agent mid-round' "$D/report.txt"
expect_grep "and no time for round 2" '^WARNING: the 2s time limit left no time for round 2' "$D/report.txt"
D="$TMP/ag10"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --max-seconds 30 --review; stop_mock
expect_grep "green, review=no-time" '^SUMMARY: status=green .* review=no-time ' "$D/report.txt"
expect_grep "WARNING about the review" '^WARNING: the 30s time limit left no time for the self-review' "$D/report.txt"

scenario "agent: a claude child that never calls the model is stopped early, with the reason"
D="$TMP/ag9b"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "stuck" sleep=50 silent
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_STALL_SECONDS=2 DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --max-seconds 60; stop_mock
expect_grep "failed in seconds, not at the time limit" '^SUMMARY: status=failed files=none .* elapsed=([0-9]|[12][0-9])s( |$)' "$D/report.txt"
expect_grep "STATUS says the agent never ran" '^STATUS: failed — agent run failed\. ' "$D/report.txt"
expect_grep "the error says it sent no request" 'sent no request to the model in 2s, so it was stopped' "$D/report.txt"
expect_grep "FIX names a stuck CLI" '^FIX: The agent never got going; .*a claude CLI that never called the model' "$D/report.txt"

scenario "agent: the same refused call five times ends the round; the next round resumes the session and is told"
D="$TMP/ag9c"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "looping" sleep=50 refused=5
agent_round "$D/rounds" 2 "done" "src/money.ts=$D/good.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review --max-seconds 120; stop_mock
expect_grep "green in round 2, well before the fake's 50 s" '^SUMMARY: status=green .* attempts=2 .* elapsed=([0-9]|[12][0-9])s$' "$D/report.txt"
expect_grep "round 1 is a new session with an id we chose" '"--session-id","[0-9a-f-]{36}"' "$D/rounds/runs.jsonl"
expect_grep "round 2 resumes it" '"--resume","[0-9a-f-]{36}"' "$D/rounds/runs.jsonl"
expect_grep "and is told about the refused call" 'refused call ---\\nThe round was stopped: you repeated a refused call 5 times: Contains brace' "$D/rounds/runs.jsonl"
D="$TMP/ag9d"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "looping" sleep=50 refused=4
agent_round "$D/rounds" 2 "done" "src/money.ts=$D/good.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review --max-seconds 8; stop_mock
expect_grep "four refusals are not a loop: the round runs to the time limit" '^STATUS: failed — time limit \(8s\) reached' "$D/report.txt"

scenario "agent: the same call with the same result six times ends the round; from the second time the result carries a note"
D="$TMP/ag9e"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "looping" sleep=50 repeat=6
agent_round "$D/rounds" 2 "done" "src/money.ts=$D/good.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review --max-seconds 120; stop_mock
expect_grep "green in round 2, well before the fake's 50 s" '^SUMMARY: status=green .* attempts=2 .* elapsed=([0-9]|[12][0-9])s$' "$D/report.txt"
expect_grep "the prompt goes last, after --, so a round-2 prompt starting with --- is not an option" '"--","The project root is [^"]*--- repeated call ---' "$D/rounds/runs.jsonl"
expect_grep "round 2 is told about the repeated call" 'repeated call ---\\nThe round was stopped: you repeated the same call 6 times with the same result: \(Bash completed with no output\)' "$D/rounds/runs.jsonl"
expect_grep "the relay put a note into the last result" 'You have made this same call 6 times and got the same result each time\. Do not make it again' "$D/requests.jsonl"
D="$TMP/ag9f"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "looping" sleep=50 repeat=5
agent_round "$D/rounds" 2 "done" "src/money.ts=$D/good.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review --max-seconds 8; stop_mock
expect_grep "five repeats are not yet a loop: the round runs to the time limit" '^STATUS: failed — time limit \(8s\) reached' "$D/report.txt"
expect_grep "but the note went in from the second repeat on" 'You have made this same call 5 times' "$D/requests.jsonl"

scenario "agent: half the replies gone with no Edit puts a note into the last result; fewer do not"
D="$TMP/ag9n"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "done" reads=3 "src/money.ts=$D/good.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review --max-turns 6; stop_mock
expect_grep "3 of 6 replies with no Edit: the note" '3 of 6 replies and [0-9]+ of 480 seconds are used, and you have made no Edit yet\. Stop reading' "$D/requests.jsonl"
D="$TMP/ag9o"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "done" reads=2 "src/money.ts=$D/good.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review --max-turns 6; stop_mock
expect_not_grep "2 of 6 replies: no note yet" 'you have made no Edit yet' "$D/requests.jsonl"
expect_grep "a timed-out round logs its requests as turns and the time limit as the reason" '"status":"failed","attempts":1,"turns":1,.*"note":"time limit"' "$DELEGATE_USAGE_LOG"

scenario "agent: an Edit in an earlier round does not silence the note; a resumed round is nudged at 12 replies of its own"
D="$TMP/ag9p"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "done" edited=1 round2 reads=12 "src/money.ts=$D/good.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review --max-turns 60; stop_mock
expect_grep "the Edit sat before the round-2 prompt" '"name":"Edit"' "$D/requests.jsonl"
expect_grep "12 of this round's replies, no Edit in it: the note" '12 of 60 replies and [0-9]+ of 480 seconds are used, and you have made no Edit yet\. Stop reading' "$D/requests.jsonl"
expect_eq "the note went in once" "$(grep -c 'you have made no Edit yet' "$D/requests.jsonl")" 1

scenario "agent: --agent-file runs several tasks in order, each on the project the earlier ones left, and sums them up"
D="$TMP/ag9i"; fixture "$D/proj"; agent_bin "$D"
printf 'Create src/money.ts exporting formatCents.' > "$D/t1.txt"
printf 'Create src/other.ts.' > "$D/t2.txt"
printf 'export const other = 1;\n' > "$D/other.ts"
agent_round "$D/rounds" 1 "money done" "src/money.ts=$D/good.ts"
agent_round "$D/rounds" 2 "other done" "src/other.ts=$D/other.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
(cd "$D/proj" && DELEGATE_CLAUDE_BIN="$D/claude" "$LOOP" --root "$D/proj" --url "$URL" --agent-file "$D/t1.txt" --agent-file "$D/t2.txt" --no-review --log "$D/run.log" > "$D/report.txt" 2>&1; echo $? > "$D/exit"); stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "task 1 header" '^=== task 1/2 ===$' "$D/report.txt"
expect_grep "task 2 header" '^=== task 2/2 ===$' "$D/report.txt"
expect_eq   "two SUMMARY lines" "$(grep -c '^SUMMARY: status=green' "$D/report.txt")" 2
expect_grep "the batch line" '^BATCH: 2/2 task\(s\) green\.$' "$D/report.txt"
expect_grep "task 2 saw task 1's file in its copy" 'Math\.abs' "$D/proj/src/money.ts"
expect_grep "task 2's file reached the project" 'export const other' "$D/proj/src/other.ts"
expect_grep "the second run was a new session with task 2" '"--session-id".*' "$D/rounds/runs.jsonl"
expect_eq   "two claude runs" "$(wc -l < "$D/rounds/runs.jsonl")" 2
expect_grep "the second run got the second task" '"--","The project root is [^"]*Create src/other\.ts\."' "$D/rounds/runs.jsonl"

scenario "agent: --agent-file and --ask combined: tasks run first, then questions"
D="$TMP/ag9j"; fixture "$D/proj"; agent_bin "$D"
printf 'Create src/money.ts exporting formatCents.' > "$D/t1.txt"
agent_round "$D/rounds" 1 "money done" "src/money.ts=$D/good.ts"
mkdir -p "$D/replies"; printf 'The answer to the question.\n' > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"
(cd "$D/proj" && DELEGATE_CLAUDE_BIN="$D/claude" "$LOOP" --root "$D/proj" --url "$URL" --agent-file "$D/t1.txt" --ask "What did the task do?" --no-review --log "$D/run.log" > "$D/report.txt" 2>&1; echo $? > "$D/exit"); stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "task header" '^=== task 1/1 ===$' "$D/report.txt"
expect_grep "question header" '^=== question 1/1 ===$' "$D/report.txt"
expect_eq   "task header before question header" "$(grep -m1 -e '^=== task 1/1 ===$' -e '^=== question 1/1 ===$' "$D/report.txt")" "=== task 1/1 ==="
expect_grep "task BATCH line" '^BATCH: 1/1 task\(s\) green\.$' "$D/report.txt"
expect_grep "question BATCH line" '^BATCH: 1/1 question\(s\) answered\.$' "$D/report.txt"
expect_grep "the answer" '^The answer to the question\.$' "$D/report.txt"

scenario "agent: NOTHING TO CHANGE with no edit ends the run green with no files, no review"
D="$TMP/ag9g"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "NOTHING TO CHANGE: formatCents already exists in src/money.ts with that signature."
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --review; stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "SUMMARY green, no files, review skipped, one round" '^SUMMARY: status=green files=none gate=tsc asserts=0/1 review=skipped turns=3 ' "$D/report.txt"
expect_grep "the reason is in the AGENT line" '^AGENT: NOTHING TO CHANGE: formatCents already exists' "$D/report.txt"
expect_grep "STATUS says to check the reason" '^STATUS: green — no file changed: the agent says the files already do the task' "$D/report.txt"
expect_not_grep "no review request went out" 'unified diff of the change' "$D/requests.jsonl"
expect_grep "the system prompt offers that reply" 'one line per changed file, `path: what changed`, then one line naming anything you could not do; or only NOTHING TO CHANGE: <why>' "$D/rounds/runs.jsonl"
expect_grep "and gives the turn budget in the prompt" 'You have 60 replies in this round\. Read what the task names, then edit: make your first Edit within your first 20 replies' "$D/rounds/runs.jsonl"

scenario "agent: a failed run leaves the project unchanged and keeps the agent's files in the copy"
D="$TMP/ag9h"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"; rm -rf "$TMPDIR"/delegate-agent-*
agent_round "$D/rounds" 1 "first try" "src/money.ts=$D/broken.ts"
agent_round "$D/rounds" 2 "still broken" "src/money.ts=$D/broken.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review --max-retries 1; stop_mock
expect_eq   "exit code 2" "$(cat "$D/exit")" 2
expect_grep "SUMMARY failed, files=none" '^SUMMARY: status=failed files=none gate=tsc attempts=2 ' "$D/report.txt"
expect_eq   "the broken file never reached the project" "$([ -e "$D/proj/src/money.ts" ] && echo there || echo absent)" absent
expect_grep "NOT APPLIED names the copy" '^NOT APPLIED: the project is unchanged\. The agent'"'"'s unverified versions of src/money\.ts:[0-9]+L\(new\) are in /[^ ]*/delegate-agent-[^/ ]*/ \(delete it when done\)\.$' "$D/report.txt"
expect_eq   "the copy is kept" "$(ls -d "$TMPDIR"/delegate-agent-* 2>/dev/null | wc -l)" 1
rm -rf "$TMPDIR"/delegate-agent-*
expect_grep "FIX says the project is unchanged" '^FIX: .*The project is unchanged; the NOT APPLIED line names the agent'"'"'s files\.$' "$D/report.txt"

scenario "agent: a gate that already fails is the baseline: old errors elsewhere do not count, and the agent sees them"
D="$TMP/ag11"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
printf 'export const broken: number = "x";\n' > "$D/proj/src/broken.ts"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review; stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "green in one round" '^SUMMARY: status=green files=src/money\.ts:5L\(new\) gate=tsc ' "$D/report.txt"
expect_grep "the agent is shown the old errors with the task" "Before your change, the checks already fail with these errors\..*src/broken\.ts\([0-9]+,[0-9]+\): error TS2322" "$D/rounds/runs.jsonl"
expect_grep "WARNING names what is left" '^WARNING: the gate already failed before the run; 1 of those error\(s\) remain in files the agent did not change: src/broken\.ts \(not counted against it\)\.$' "$D/report.txt"
D="$TMP/ag12"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
printf 'export const broken: number = "x";\n' > "$D/proj/src/broken.ts"
printf '// touched\nexport const broken: number = "x";\n' > "$D/touched.ts"; printf 'export const broken: number = 1;\n' > "$D/fixed.ts"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts" "src/broken.ts=$D/touched.ts"
agent_round "$D/rounds" 2 "fixed" "src/broken.ts=$D/fixed.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review; stop_mock
expect_grep "an old error in a file the agent changed counts" '^SUMMARY: status=green .* attempts=2 ' "$D/report.txt"
expect_grep "round 2 got it" "The checks on your changes failed:.*src/broken\.ts\(2,14\): error TS2322" "$D/rounds/runs.jsonl"
expect_not_grep "nothing left over" '^WARNING: the gate already failed' "$D/report.txt"
D="$TMP/ag13"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D" ', "verify": [["/nonexistent/bin/tool"]]'
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D"; stop_mock
expect_grep "a gate that cannot run still stops the run" '^STATUS: failed — gate cannot run\. ' "$D/report.txt"
expect_grep "FIX names the causes" '^FIX: `cannot run`: fix the verify path' "$D/report.txt"
expect_eq   "the agent never ran" "$([ -e "$D/rounds/runs.jsonl" ] && echo ran || echo none)" none

scenario "agent and ask: '-' reads the text from stdin, \$ and backticks intact; --verify builds the gate"
D="$TMP/ag14"; fixture "$D/proj"; agent_bin "$D"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" "$LOOP" --agent - --root "$D/proj" --url "$URL" --log "$D/run.log" --no-review \
  --verify "true" --verify "$TSC --noEmit" > "$D/report.txt" 2> "$D/stderr.txt" <<'EOF'
Fix `orders_.$orderId.tsx` for $HOME users.
EOF
echo $? > "$D/exit"; stop_mock
expect_eq   "agent: exit code 0" "$(cat "$D/exit")" 0
expect_grep "agent: the task kept \$ and backticks" 'Fix `orders_\.\$orderId\.tsx` for \$HOME users\.' "$D/rounds/runs.jsonl"
expect_grep "agent: the gate is the --verify commands" '^SUMMARY: status=green .* gate=true\+tsc ' "$D/report.txt"
D="$TMP/ag15"; fixture "$D"; mkdir -p "$D/replies"; printf 'It is set in src/cart.ts:30.\n' > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"
run_ask "$D" --ask - <<'EOF'
Where is `$total` set?
EOF
stop_mock
expect_eq   "ask: exit code 0" "$(cat "$D/exit")" 0
expect_grep "ask: the question kept \$ and backticks" 'Where is `\$total` set\?' "$D/requests.jsonl"
run_ask "$D" --ask - --stdin < /dev/null
expect_eq   "ask: '-' with --stdin is refused" "$(cat "$D/exit")" 4
run_ask "$D" --ask "q" --verify "true"
expect_grep "--verify without --agent is refused" '--verify goes with --agent' "$D/stderr.txt"

scenario "agent: an unknown spec key is refused before any call"
D="$TMP/ag6"; fixture "$D/proj"; agent_spec "$D" ', "scope": ["src/x.ts"]'
run_loop "$D"
expect_eq   "exit code 4" "$(cat "$D/exit")" 4
expect_grep "names the key" 'agent spec: unknown key "scope"' "$D/report.txt"

scenario "ask: grep, read, answer"
D="$TMP/s15"; fixture "$D"; mkdir -p "$D/replies"
printf '[{"name":"grep","arguments":{"pattern":"totalLabel","path":"src"}}]\n' > "$D/replies/1.tool.json"
printf '[{"name":"read_file","arguments":{"path":"src/cart.ts"}},{"name":"list_dir","arguments":{"path":"."}}]\n' > "$D/replies/2.tool.json"
printf 'totalLabel() formats the cart total as dollars. See src/cart.ts:32-35.\n' > "$D/replies/3.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "Where is totalLabel defined and what does it return?"; stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "answer is printed first" '^totalLabel\(\) formats the cart total as dollars\. See src/cart\.ts:32-35\.$' "$D/report.txt"
expect_grep "STATUS answered with counts" '^STATUS: answered — 3 turn\(s\), 1 file\(s\) read of 60, 1 grep\(s\), 1 list\(s\), [0-9]+s\.$' "$D/report.txt"
expect_not_grep "no WARNING" '^WARNING' "$D/report.txt"
expect_grep "first request offers 4 tools, small tool-turn budget, presence penalty, thinking off" '^\{"model":"qwen3.8-27b-delegate","max_tokens":1000,"temperature":0\.1,"presence_penalty":1,"thinking":false,"messages":\[.*\],"tools":4\}$' "$D/requests.jsonl"
expect_grep "ask system prompt says no tables" 'no tables' "$D/requests.jsonl"
expect_grep "grep result reached the model as a tool message" '"role":"tool","tool_call_id":"mock_1_0","content":"src/cart\.ts:32:  totalLabel\(\): string \{' "$D/requests.jsonl"
expect_grep "read_file result carries the file, line-numbered" '"role":"tool","tool_call_id":"mock_2_0","content":"1\\t/\*\* A shopping cart line\. \*/\\n2\\texport interface CartLine \{' "$D/requests.jsonl"
expect_grep "list_dir follows symlinks and puts dirs first" '"role":"tool","tool_call_id":"mock_2_1","content":"DIR   node_modules\\nDIR   replies\\nDIR   src\\nFILE  ' "$D/requests.jsonl"
expect_grep "usage log has an ask line" '"mode":"ask","root":"'"$D"'","status":"answered","turns":3,"reads":1,"greps":1' "$DELEGATE_USAGE_LOG"
expect_grep "usage log carries the question length" '"questionChars":[0-9]+' "$DELEGATE_USAGE_LOG"
expect_grep "usage log carries the model's prompt and cache tokens" '"promptTok":12,"cachedTok":5' "$DELEGATE_USAGE_LOG"

scenario "ask: --cite-lines prints the cited lines; off by default"
D="$TMP/s15c"; fixture "$D"; mkdir -p "$D/replies"
printf 'totalLabel() formats the cart total as dollars. See src/cart.ts:32.\n' > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"
run_ask "$D" --ask "Where is totalLabel defined?" --cite-lines 3
stop_mock
expect_eq "exit code 0" "$(cat "$D/exit")" 0
expect_grep "cited header is printed" '^--- src/cart\.ts:32 ---$' "$D/report.txt"
expect_grep "cited source line is printed" '^32[[:blank:]]+totalLabel\(\): string \{$' "$D/report.txt"
expect_grep "the answer still comes before the excerpt" '^totalLabel\(\) formats the cart total as dollars\. See src/cart\.ts:32\.$' "$D/report.txt"
start_mock "$D/replies" "$D/requests.jsonl"
run_ask "$D" --ask "Where is totalLabel defined?"
stop_mock
expect_not_grep "without the flag no excerpt is printed" '^--- ' "$D/report.txt"

scenario "ask without --log: progress goes to a runs/ file, not stderr"
D="$TMP/s15b"; fixture "$D"; mkdir -p "$D/replies"
printf 'Just one line.\n' > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"
"$LOOP" --root "$D" --url "$URL" --ask "q" > "$D/report.txt" 2> "$D/stderr.txt"
echo $? > "$D/exit"
stop_mock
expect_eq "exit code 0" "$(cat "$D/exit")" 0
expect_eq "a run log was left in runs/" "$(ls "$TMP"/runs/*.log 2>/dev/null | wc -l)" 1
expect_not_grep "stderr has no progress line" '^(  |\[)' "$D/stderr.txt"
expect_grep "report still on stdout" '^STATUS: answered' "$D/report.txt"

scenario "ask: read budget exhausted -> WARNING, read_file withdrawn"
D="$TMP/s16"; fixture "$D"; mkdir -p "$D/replies"
printf '[{"name":"read_file","arguments":{"path":"src/cart.ts"}}]\n' > "$D/replies/1.tool.json"
printf '[{"name":"read_file","arguments":{"path":"tsconfig.json"}},{"name":"read_file","arguments":{"path":"src/cart.ts"}}]\n' > "$D/replies/2.tool.json"
printf 'Partial answer.\n' > "$D/replies/3.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "q" --read-budget 1; stop_mock
expect_grep "WARNING about the budget" '^WARNING: read budget exhausted at 1 file\(s\); .* Re-run with --read-budget 2' "$D/report.txt"
expect_grep "STATUS counts 1 read of 1" '^STATUS: answered — 3 turn\(s\), 1 file\(s\) read of 1,' "$D/report.txt"
expect_grep "second read got the budget error" '"content":"Error: read budget exhausted \(1 files\)\.' "$D/requests.jsonl"
expect_grep "re-read gets a short note, not the file again" '"tool_call_id":"mock_2_1","content":"Already done in an earlier turn: that read_file result is above' "$D/requests.jsonl"
expect_grep "third request offers only 3 tools" '"tools":3\}$' "$D/requests.jsonl"

scenario "ask: paths outside root and binaries are refused"
D="$TMP/s17"; fixture "$D"; mkdir -p "$D/replies"; printf 'PK\0\0binary' > "$D/blob.zip"
printf '[{"name":"read_file","arguments":{"path":"../../etc/passwd"}},{"name":"list_dir","arguments":{"path":"/etc"}},{"name":"grep","arguments":{"pattern":"root","path":"/"}},{"name":"read_file","arguments":{"path":"blob.zip"}}]\n' > "$D/replies/1.tool.json"
printf 'Nothing to see.\n' > "$D/replies/2.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "q"; stop_mock
expect_eq   "three escapes refused" "$(grep -o 'Error: path \\"[^"]*\\" is outside the project root' "$D/requests.jsonl" | wc -l)" 3
expect_grep "binary refused" 'Error: refusing to read \\"blob\.zip\\": extension \.zip is binary' "$D/requests.jsonl"
expect_grep "still answered" '^STATUS: answered — 2 turn\(s\), 0 file\(s\) read' "$D/report.txt"

scenario "ask: last turn withdraws tools and asks for the answer"
D="$TMP/s18"; fixture "$D"; mkdir -p "$D/replies"
printf '[{"name":"grep","arguments":{"pattern":"Cart"}}]\n' > "$D/replies/1.tool.json"
printf 'Cart is a class in src/cart.ts.\n' > "$D/replies/2.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "q" --max-turns 2; stop_mock
expect_grep "STATUS answered in 2 turns" '^STATUS: answered — 2 turn\(s\), 0 file\(s\) read of 60, 1 grep\(s\)' "$D/report.txt"
expect_grep "last-turn nudge keeps the tools (same prompt prefix)" '"content":"This is your last turn\. Answer now with what you have\. Do not call tools\. End with a NOT FOUND: line naming any part you did not get to\."\}\],"tools":4\}$' "$D/requests.jsonl"
expect_grep "STATUS says it answered at the turn limit" '^STATUS: answered — .*, answered at the turn limit, ' "$D/report.txt"
expect_eq   "no WARNING without a NOT FOUND line" "$(grep -c '^WARNING' "$D/report.txt")" 0
expect_grep "usage log records the forced answer and the question" '"forced":"turns",.*"maxTurns":2,"question":"q"' "$DELEGATE_USAGE_LOG"
expect_grep "the first user message states the turn limit" 'Budget: 60 file reads and 2 turns\.' "$D/requests.jsonl"

scenario "ask: past --max-seconds, tools are withdrawn and it must answer"
D="$TMP/s18t"; fixture "$D"; mkdir -p "$D/replies"
printf '[{"name":"grep","arguments":{"pattern":"Cart"}}]\n' > "$D/replies/1.tool.json"
printf 'Cart is a class in src/cart.ts.\n' > "$D/replies/2.txt"
export MOCK_DELAY_MS=1200; start_mock "$D/replies" "$D/requests.jsonl"; unset MOCK_DELAY_MS
run_ask "$D" --ask "q" --max-seconds 1; stop_mock
expect_grep "answered in 2 turns" '^STATUS: answered — 2 turn\(s\)' "$D/report.txt"
expect_grep "time-up nudge keeps the tools" '"content":"Time is up\. Answer now with what you have\. Do not call tools\. End with a NOT FOUND: line naming any part you did not get to\."\}\],"tools":4\}$' "$D/requests.jsonl"
expect_grep "STATUS says it answered at the time limit" '^STATUS: answered — .*, answered at the time limit, ' "$D/report.txt"
expect_grep "usage log records it" '"forced":"time"' "$DELEGATE_USAGE_LOG"

scenario "ask: outline lists declarations, the prompt carries the layout, NOT FOUND becomes a WARNING"
D="$TMP/s18o"; fixture "$D"; mkdir -p "$D/replies" "$D/db"
printf 'create or replace function public.next_number() returns int as $$ select 1 $$;\n' > "$D/db/schema.sql"
printf '[{"name":"outline","arguments":{"path":"src/cart.ts"}},{"name":"outline","arguments":{"path":"src"}}]\n' > "$D/replies/1.tool.json"
printf 'Cart is at src/cart.ts:9.\nNOT FOUND: where the cart is saved\n' > "$D/replies/2.txt"
# --max-turns 3: turn 2 is past half the turns, so this answer is final (with budget left it would be sent back once)
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "q" --max-turns 3; stop_mock
expect_grep "outline finds the interface and class with line numbers" '"content":"2\\texport interface CartLine \{\\n9\\texport class Cart \{' "$D/requests.jsonl"
expect_grep "outline of a directory is an error" '"content":"Error: \\"src\\" is not a file\. outline takes one file' "$D/requests.jsonl"
expect_grep "the first user message has the layout" 'Project layout \(directory, file count, biggest subdirectories\):\\n([^"]*\\n)?db/ 1\\n' "$D/requests.jsonl"
expect_grep "and the root files" '\\nroot files: [^"]*tsconfig\.json' "$D/requests.jsonl"
expect_grep "NOT FOUND becomes a WARNING" '^WARNING: not found: where the cart is saved\. Re-ask only that part' "$D/report.txt"

scenario "ask: a NOT FOUND line that says none is no WARNING"
D="$TMP/s18n"; fixture "$D"; mkdir -p "$D/replies"
printf 'Cart is at src/cart.ts:9.\nNOT FOUND: none — every part is covered above.\n' > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "q"; stop_mock
expect_eq   "no WARNING" "$(grep -c '^WARNING' "$D/report.txt")" 0
expect_eq   "and the line is left out of the answer" "$(grep -c 'NOT FOUND' "$D/report.txt")" 0
expect_grep "the answer is kept" '^Cart is at src/cart\.ts:9\.$' "$D/report.txt"

scenario "ask: an answer with a NOT FOUND line and budget left is sent back once"
D="$TMP/s18k"; fixture "$D"; mkdir -p "$D/replies"
printf '[{"name":"grep","arguments":{"pattern":"totalLabel","path":"src"}}]\n' > "$D/replies/1.tool.json"
printf 'totalLabel() is in src/cart.ts.\nNOT FOUND: the total\n' > "$D/replies/2.txt"
printf '[{"name":"read_file","arguments":{"path":"src/cart.ts"}}]\n' > "$D/replies/3.tool.json"
printf 'totalLabel() sums qty * unitCents and formats dollars, src/cart.ts:32-35.\n' > "$D/replies/4.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "q"; stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "the second answer is printed" '^totalLabel\(\) sums qty \* unitCents and formats dollars' "$D/report.txt"
expect_not_grep "the first answer is not" '^(NOT FOUND|totalLabel\(\) is in)' "$D/report.txt"
expect_not_grep "no WARNING" '^WARNING' "$D/report.txt"
expect_grep "the model got the continuation message with real numbers and the part" 'You still have 30 turns and 60 file reads\. Before you answer, look up what your NOT FOUND line names: the total\.' "$D/requests.jsonl"
expect_grep "the first answer stayed in the transcript" '"role":"assistant","content":"totalLabel\(\) is in src/cart\.ts\.\\nNOT FOUND: the total"' "$D/requests.jsonl"
expect_grep "STATUS mentions it" '^STATUS: answered — 4 turn\(s\), 1 file\(s\) read of 60, .*continued once after NOT FOUND' "$D/report.txt"
expect_grep "usage log records it" '"continued":true' "$DELEGATE_USAGE_LOG"

scenario "ask: a late NOT FOUND answer is not sent back"
D="$TMP/s18l"; fixture "$D"; mkdir -p "$D/replies"
printf '[{"name":"grep","arguments":{"pattern":"totalLabel","path":"src"}}]\n' > "$D/replies/1.tool.json"
printf 'totalLabel() is in src/cart.ts.\nNOT FOUND: the total\n' > "$D/replies/2.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "q" --max-turns 3; stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "the WARNING path handles it" '^WARNING: not found: the total\. Re-ask only that part' "$D/report.txt"
expect_not_grep "no continuation message" 'You still have' "$D/requests.jsonl"
expect_not_grep "STATUS does not mention one" 'continued once' "$D/report.txt"

scenario "ask: a tool call on the answer turn is asked again with no tools"
D="$TMP/s18c"; fixture "$D"; mkdir -p "$D/replies"
printf '[{"name":"grep","arguments":{"pattern":"Cart"}}]\n' > "$D/replies/1.tool.json"
printf 'Cart is a class in src/cart.ts.\n' > "$D/replies/2.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "q" --max-turns 1; stop_mock
expect_grep "answered" '^STATUS: answered — 1 turn\(s\), 0 file\(s\) read' "$D/report.txt"
expect_grep "first request offered the tools" '"tools":4\}$' <(sed -n 1p "$D/requests.jsonl")
expect_grep "the second offered none" '"tools":0\}$' <(sed -n 2p "$D/requests.jsonl")
expect_eq   "the grep never ran" "$(grep -c '"role":"tool"' "$D/requests.jsonl")" 0

scenario "ask: spec-file form with --stdin attaches the input"
D="$TMP/s19"; fixture "$D"; mkdir -p "$D/replies"
cat > "$D/spec.json" <<JSON
{ "root": "$D", "ask": "Which error blocks the build?", "maxTurns": 3, "readBudget": 2 }
JSON
printf 'The TS2322 error in src/x.ts blocks it.\n' > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"
printf 'error TS2322: boom\nwarning: meh\n' | run_loop "$D" --stdin
stop_mock
expect_grep "answer printed" '^The TS2322 error in src/x\.ts blocks it\.$' "$D/report.txt"
expect_grep "STATUS uses the spec's read budget" '^STATUS: answered — 1 turn\(s\), 0 file\(s\) read of 2,' "$D/report.txt"
expect_grep "stdin reached the model inside the question" 'Which error blocks the build\?\\n\\nInput:\\n```\\nerror TS2322: boom\\nwarning: meh\\n```' "$D/requests.jsonl"

scenario "ask: no answer -> failed, exit 2"
D="$TMP/s20"; fixture "$D"; mkdir -p "$D/replies"; : > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "q" --max-turns 1; stop_mock
expect_eq   "exit code 2" "$(cat "$D/exit")" 2
expect_grep "STATUS failed" '^STATUS: failed — no answer after 1 turn\(s\)\. 1 turn\(s\), 0 file\(s\) read' "$D/report.txt"

scenario "ask: several --ask run one after another, one report each, then a BATCH line"
D="$TMP/s20b"; fixture "$D"; mkdir -p "$D/replies"
printf 'The first answer.\n' > "$D/replies/1.txt"; : > "$D/replies/2.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "first q" --ask "second q" --max-turns 1; stop_mock
expect_eq   "one unanswered question: exit code 2" "$(cat "$D/exit")" 2
expect_grep "a header per question" '^=== question 2/2 ===$' "$D/report.txt"
expect_grep "the first answer" '^The first answer\.$' "$D/report.txt"
expect_grep "the BATCH line counts the answers" '^BATCH: 1/2 question\(s\) answered\.$' "$D/report.txt"
expect_grep "each question went to the model" 'second q' "$D/requests.jsonl"
run_ask "$D" --ask "first q" --ask - < /dev/null
expect_eq   "several --ask with '-' is refused" "$(cat "$D/exit")" 4

scenario "ask: spec file and --ask together are rejected"
D="$TMP/s21"; fixture "$D"; money_spec "$D" ""
run_loop "$D" --ask "q"
expect_eq   "exit code 4" "$(cat "$D/exit")" 4
expect_grep "clear message" 'give one of a spec file, --ask, --agent or --agent-file' "$D/stderr.txt"

scenario "ask: a runaway turn is thrown away and retried once; each distinct call runs once"
D="$TMP/s22"; fixture "$D"; mkdir -p "$D/replies"
python3 -c 'import json; print(json.dumps([{"name":"read_file","arguments":{"path":"src/cart.ts"}}]*12 + [{"name":"read_file","raw":"{\"path\": \"src/ca"}]))' > "$D/replies/1.tool.length.json"
printf '[{"name":"read_file","arguments":{"path":"src/cart.ts"}},{"name":"read_file","arguments":{"path":"./src/cart.ts"}},{"name":"grep","arguments":{"pattern":"Cart"}}]\n' > "$D/replies/2.tool.json"
printf '[{"name":"read_file","arguments":{"path":"src/cart.ts"}},{"name":"grep","arguments":{"pattern":"Cart","path":"."}}]\n' > "$D/replies/3.tool.json"
printf 'Cart is declared in src/cart.ts:9.\n' > "$D/replies/4.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "Where is Cart?"; stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "log says why the turn was thrown away" 'threw the turn away: it made 13 tool calls, over the limit of 10 per turn\. Retrying once\.' "$D/run.log"
expect_grep "the retry tells the model why" '"content":"Your last reply was thrown away because it made 13 tool calls, over the limit of 10 per turn\.' "$D/requests.jsonl"
expect_not_grep "the half-written call never reached the server" 'src/ca[^r]' "$D/requests.jsonl"
expect_eq   "the duplicate in one turn was dropped (2 of 3 calls kept)" "$(sed -n 3p "$D/requests.jsonl" | python3 -c 'import json,sys; m=json.load(sys.stdin)["messages"]; print(len([x for x in m if x.get("tool_calls")][0]["tool_calls"]))')" 2
expect_grep "a repeat from an earlier turn gets a note" '"content":"Already done in an earlier turn: that read_file result is above and has not changed\. Do not repeat this call\. If you have nothing new to look up, answer now in plain text\."' "$D/requests.jsonl"
expect_grep "a grep spelled with path . counts as the same grep" '"content":"Already done in an earlier turn: that grep result is above' "$D/requests.jsonl"
expect_eq   "the file is in the final prompt exactly once" "$(tail -1 "$D/requests.jsonl" | grep -o 'A shopping cart line' | wc -l)" 1
expect_grep "STATUS counts repeats and thrown-away turns" '^STATUS: answered — 3 turn\(s\), 1 file\(s\) read of 60, 1 grep\(s\), 0 list\(s\), 3 repeated call\(s\) skipped, 1 turn\(s\) thrown away, [0-9]+s\.' "$D/report.txt"
expect_not_grep "one bad turn is no WARNING" '^WARNING' "$D/report.txt"
expect_grep "usage log records both" '"discarded":1,"repeats":3' "$DELEGATE_USAGE_LOG"

scenario "ask: a second bad turn ends tool use and forces the answer"
D="$TMP/s23"; fixture "$D"; mkdir -p "$D/replies"
printf '[{"name":"read_file","raw":"{\\"path\\": \\"src"}]\n' > "$D/replies/1.tool.json"
python3 -c 'import json; print(json.dumps([{"name":"grep","arguments":{"pattern":"p%d" % i}} for i in range(11)]))' > "$D/replies/2.tool.json"
printf 'Cart is in src/cart.ts.\n' > "$D/replies/3.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "q"; stop_mock
expect_grep "first bad turn: malformed call" 'threw the turn away: it held a half-written or malformed tool call\. Retrying once\.' "$D/run.log"
expect_grep "second bad turn ends tool use" 'threw the retry away too: it made 11 tool calls, over the limit of 10 per turn\. Tool use has ended\.' "$D/run.log"
expect_grep "forced answer keeps the tools" '"content":"Your tool calls kept failing, so tool use has ended\. Answer now with what you have\. Do not call tools\. End with a NOT FOUND: line naming any part you did not get to\."\}\],"tools":4\}$' "$D/requests.jsonl"
expect_eq   "the answer turn gets the full budget" "$(tail -1 "$D/requests.jsonl" | python3 -c 'import json,sys; print(json.load(sys.stdin)["max_tokens"])')" 2000
expect_eq   "no grep ran" "$(grep -c '"role":"tool"' "$D/requests.jsonl")" 0
expect_grep "WARNING says tool use ended early" '^WARNING: the model.s tool calls broke twice in a row' "$D/report.txt"
expect_grep "STATUS" '^STATUS: answered — 2 turn\(s\), 0 file\(s\) read of 60, 0 grep\(s\), 0 list\(s\), 2 turn\(s\) thrown away, [0-9]+s\.' "$D/report.txt"

scenario "ask: an answer longer than the tool-turn budget is asked for again with the full budget"
D="$TMP/s24"; fixture "$D"; mkdir -p "$D/replies"
printf 'The answer begins and then' > "$D/replies/1.length.txt"
printf 'The full answer.\n' > "$D/replies/2.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "q"; stop_mock
expect_grep "full answer printed" '^The full answer\.$' "$D/report.txt"
expect_not_grep "no cut-off WARNING" '^WARNING' "$D/report.txt"
expect_eq   "second request has the full budget" "$(sed -n 2p "$D/requests.jsonl" | python3 -c 'import json,sys; print(json.load(sys.stdin)["max_tokens"])')" 2000
expect_grep "STATUS: one turn, nothing thrown away" '^STATUS: answered — 1 turn\(s\), 0 file\(s\) read of 60, 0 grep\(s\), 0 list\(s\), [0-9]+s\.' "$D/report.txt"

scenario "ask: a read that would overflow the context is refused and not counted"
D="$TMP/s25"; fixture "$D"; mkdir -p "$D/replies"
python3 -c 'print("// filler line for the context test\n" * 1000)' > "$D/src/big.ts"
printf '[{"name":"read_file","arguments":{"path":"src/big.ts"}}]\n' > "$D/replies/1.tool.json"
printf 'Too big to read.\n' > "$D/replies/2.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "q" --ctx 12000 --max-tokens 2000; stop_mock
expect_grep "the model is told how much room is left" 'Error: \\"src/big\.ts\\" is 3[0-9]{4} chars, but only about [0-9]+ chars of context are left\.' "$D/requests.jsonl"
expect_grep "the read was not counted" '^STATUS: answered — 2 turn\(s\), 0 file\(s\) read of 60,' "$D/report.txt"

scenario "ask: a long read names the omitted lines; start_line/end_line read them"
D="$TMP/s25b"; fixture "$D"; mkdir -p "$D/replies"
python3 -c 'print("\n".join(f"// filler line {i}" for i in range(1, 1001)))' > "$D/src/big.ts"
printf '[{"name":"read_file","arguments":{"path":"src/big.ts"}}]\n' > "$D/replies/1.tool.json"
printf '[{"name":"read_file","arguments":{"path":"src/big.ts","start_line":500,"end_line":502}},{"name":"read_file","arguments":{"path":"src/big.ts","start_line":"990"}},{"name":"read_file","arguments":{"path":"src/big.ts","start_line":2000}}]\n' > "$D/replies/2.tool.json"
printf '[{"name":"read_file","arguments":{"path":"src/big.ts","start_line":10}}]\n' > "$D/replies/3.tool.json"
printf 'Line 500 is filler. See src/big.ts:500.\n' > "$D/replies/4.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "q" --max-read-chars 2000; stop_mock
expect_grep "head is numbered from 1" '"tool_call_id":"mock_1_0","content":"1\\t// filler line 1\\n2\\t' "$D/requests.jsonl"
expect_grep "the omitted range is named with how to read it" '\.\.\.\[lines [0-9]+-[0-9]+ of 1000 omitted; read them with start_line [0-9]+ and end_line [0-9]+, a part at a time, or grep\]\.\.\.\\n[0-9]+\\t// filler line' "$D/requests.jsonl"
expect_grep "the tail ends on the last line" '"tool_call_id":"mock_1_0","content":"[^"]*\\n1000\\t// filler line 1000"' "$D/requests.jsonl"
expect_grep "a range returns exactly those lines" '"tool_call_id":"mock_2_0","content":"500\\t// filler line 500\\n501\\t// filler line 501\\n502\\t// filler line 502"' "$D/requests.jsonl"
expect_grep "a string start_line reads to the end" '"tool_call_id":"mock_2_1","content":"990\\t// filler line 990\\n[^"]*1000\\t// filler line 1000"' "$D/requests.jsonl"
expect_grep "a start past the end is an error" '"tool_call_id":"mock_2_2","content":"Error: \\"src/big\.ts\\" has only 1000 lines\."' "$D/requests.jsonl"
expect_grep "a range too big for the cap stops and says where to go on" '"tool_call_id":"mock_3_0","content":"10\\t// filler line 10\\n[^"]*\.\.\.\[stopped at line [0-9]+ to fit 2000 chars; read on with start_line [0-9]+\]"' "$D/requests.jsonl"
expect_grep "every read but the error counted" '^STATUS: answered — 4 turn\(s\), 4 file\(s\) read of 60,' "$D/report.txt"

scenario "ask: a prompt over the context ceiling is never sent"
D="$TMP/s26"; fixture "$D"; mkdir -p "$D/replies"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "q" --ctx 1000 --max-tokens 900; stop_mock
expect_eq   "exit code 2" "$(cat "$D/exit")" 2
expect_grep "STATUS names the ceiling" '^STATUS: failed — prompt ~[0-9]+ tok \+ answer budget 900 tok exceeds the 1000 tok context ceiling\.' "$D/report.txt"
expect_eq   "no request was sent" "$(wc -l < "$D/requests.jsonl")" 0

scenario "write: retries that outgrow the context drop the oldest attempt"
D="$TMP/s27"; fixture "$D"; money_spec "$D" ', "maxTokens": 3000'
mkdir -p "$D/replies"
printf '%s\n' "$BROKEN_MONEY" > "$D/replies/1.txt"; printf '%s\n' "$BROKEN_MONEY" > "$D/replies/2.txt"; printf '%s\n' "$GOOD_MONEY" > "$D/replies/3.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D" --no-review --ctx 3650; stop_mock
expect_grep "green on attempt 3" 'status=green .* attempts=3 asserts=2/2 review=off' "$D/report.txt"
expect_grep "log says an attempt was dropped" 'dropped the 1 oldest attempt\(s\) from the transcript to fit the 3650 tok context' "$D/run.log"
expect_eq   "second request kept everything (4 messages)" "$(sed -n 2p "$D/requests.jsonl" | python3 -c 'import json,sys; print(len(json.load(sys.stdin)["messages"]))')" 4
expect_eq   "third request dropped attempt 1 (4 messages, not 6)" "$(sed -n 3p "$D/requests.jsonl" | python3 -c 'import json,sys; print(len(json.load(sys.stdin)["messages"]))')" 4

last_msg() { # $1 requests.jsonl, $2 request number -> that request's last message content
  sed -n "${2}p" "$1" | python3 -c 'import json,sys; print(json.load(sys.stdin)["messages"][-1]["content"])'
}

scenario "write: a retry shows the numbered lines around each gate error, at Qwen's thinking temperature"
D="$TMP/s27a"; fixture "$D"; money_spec "$D" ''
mkdir -p "$D/replies"
printf '%s\n' "$BROKEN_MONEY" > "$D/replies/1.txt"; printf '%s\n' "$GOOD_MONEY" > "$D/replies/2.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D" --no-review; stop_mock
last_msg "$D/requests.jsonl" 2 > "$D/msg2.txt"
expect_grep "green on attempt 2" 'status=green .* attempts=2' "$D/report.txt"
expect_grep "retry names the file as it is now" '^--- src/money\.ts, as it is now with your edits ---$' "$D/msg2.txt"
expect_grep "retry shows the error line, numbered" '^     2\|   const x: number = "not a number";$' "$D/msg2.txt"
expect_grep "attempt 1 at temperature 1" '"temperature":1,' <(sed -n 1p "$D/requests.jsonl")
expect_grep "attempt 2 at temperature 1" '"temperature":1,' <(sed -n 2p "$D/requests.jsonl")

scenario "write: a missed assert names the closest line"
D="$TMP/s27b"; fixture "$D"; money_spec "$D" ''
mkdir -p "$D/replies"
printf '%s\n' '<<<FILE src/money.ts>>>
export function formatCents(value: number): string {
  return "$" + (value / 100).toFixed(2);
}
<<<END>>>' > "$D/replies/1.txt"; printf '%s\n' "$GOOD_MONEY" > "$D/replies/2.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D" --no-review; stop_mock
last_msg "$D/requests.jsonl" 2 > "$D/msg2.txt"
expect_grep "the closest line is shown" '^  The closest line is src/money\.ts:1:$' "$D/msg2.txt"
expect_grep "with its text" '^  export function formatCents\(value: number\): string \{$' "$D/msg2.txt"

scenario "write: the same errors three attempts in a row end the pass early"
D="$TMP/s27c"; fixture "$D"; money_spec "$D" ''
mkdir -p "$D/replies"
for i in 1 2 3 4 5; do printf '%s\n' "$BROKEN_MONEY" > "$D/replies/$i.txt"; done
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D" --no-review --max-retries 4; stop_mock
expect_grep "STATUS names the repeat" '^STATUS: failed — same errors 3 attempts in a row\.' "$D/report.txt"
expect_grep "FIX says what to do" '^FIX: The model could not fix these errors\.' "$D/report.txt"
expect_eq   "3 requests, not 5" "$(wc -l < "$D/requests.jsonl")" 3
expect_grep "the usage log says why each attempt went back" '"kinds":\["gate","gate","gate"\]' "$DELEGATE_USAGE_LOG"

scenario "write: errors only in files outside scope, twice, end the pass with a FIX naming them"
D="$TMP/s27d"; fixture "$D"; mkdir -p "$D/replies"
printf 'import { Cart } from "./cart";\nexport const n: number = new Cart().count;\n' > "$D/src/uses-cart.ts"
cat > "$D/spec.json" <<JSON
{ "root": "$D", "verify": [["$TSC", "--noEmit"]], "task": "Remove the count getter from Cart.", "scope": ["src/cart.ts"] }
JSON
for i in 1 2 3; do printf '%s\n' '<<<EDIT src/cart.ts>>>
<<<SEARCH>>>
  get count(): number {
    return this.lines.reduce((n, l) => n + l.qty, 0);
  }
<<<REPLACE>>>
<<<END>>>' > "$D/replies/$i.txt"; done
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D" --no-review --max-retries 3; stop_mock
last_msg "$D/requests.jsonl" 2 > "$D/msg2.txt"
expect_grep "the retry labels the caller read-only" '^--- src/uses-cart\.ts: outside your scope, read-only\.' "$D/msg2.txt"
expect_grep "STATUS names the file" '^STATUS: failed — errors only outside scope: src/uses-cart\.ts\.' "$D/report.txt"
expect_grep "FIX says to add it to scope" '^FIX: The change broke src/uses-cart\.ts, which the pass may not edit\. Add those files to "scope"' "$D/report.txt"
expect_eq   "2 requests" "$(wc -l < "$D/requests.jsonl")" 2

scenario "write: after a big file the task is repeated where the reply starts"
D="$TMP/s27e"; fixture "$D"; mkdir -p "$D/replies"
for i in $(seq 1 2500); do echo "// filler line $i"; done > "$D/src/big.ts"
cat > "$D/spec.json" <<JSON
{ "root": "$D", "verify": [["$TSC", "--noEmit"]], "task": "Change filler line 2500 to say the end.", "scope": ["src/big.ts"] }
JSON
printf '%s\n' '<<<EDIT src/big.ts>>>
<<<SEARCH>>>
// filler line 2500
<<<REPLACE>>>
// the end
<<<END>>>' > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D" --no-review; stop_mock
last_msg "$D/requests.jsonl" 1 > "$D/msg1.txt"
expect_grep "green" 'status=green .* attempts=1' "$D/report.txt"
expect_eq   "the prompt ends with the task again" "$(tail -2 "$D/msg1.txt" | tr '\n' '|')" "Now make the change. The task again:|Change filler line 2500 to say the end.|"

scenario "write: a later pass may start on a gate an earlier pass broke (code first, then its callers or tests)"
D="$TMP/s27f"; fixture "$D"; mkdir -p "$D/replies"
printf 'import { Cart } from "./cart";\nexport const n: number = new Cart().count;\n' > "$D/src/uses-cart.ts"
cat > "$D/spec.json" <<JSON
{ "root": "$D", "passes": [
  { "name": "code", "task": "Remove the count getter from Cart.", "scope": ["src/cart.ts"], "verify": [["/usr/bin/true"]] },
  { "name": "caller", "task": "Replace new Cart().count with 0.", "scope": ["src/uses-cart.ts"], "verify": [["$TSC", "--noEmit"]] } ] }
JSON
printf '%s\n' '<<<EDIT src/cart.ts>>>
<<<SEARCH>>>
  get count(): number {
    return this.lines.reduce((n, l) => n + l.qty, 0);
  }
<<<REPLACE>>>
<<<END>>>' > "$D/replies/1.txt"
printf '%s\n' '<<<EDIT src/uses-cart.ts>>>
<<<SEARCH>>>
export const n: number = new Cart().count;
<<<REPLACE>>>
export const n: number = 0;
<<<END>>>' > "$D/replies/2.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D" --no-review; stop_mock
expect_grep "both passes green" '^STATUS: green — 2/2 pass\(es\)' "$D/report.txt"
expect_grep "the log says why pass 2 went ahead" '\[caller\] gate pre-flight \(tsc\): FAILING' "$D/run.log"
expect_grep "and that it continued" 'continuing, since this pass may be what fixes it' "$D/run.log"

scenario "write: a later pass whose gate cannot run is still refused"
D="$TMP/s27g"; fixture "$D"; mkdir -p "$D/replies"
cat > "$D/spec.json" <<JSON
{ "root": "$D", "passes": [
  { "name": "code", "task": "Remove the count getter from Cart.", "scope": ["src/cart.ts"], "verify": [["/usr/bin/true"]] },
  { "name": "other", "task": "x", "scope": ["src/cart.ts"], "verify": [["/nonexistent/tool"]] } ] }
JSON
cp "$TMP/s27f/replies/1.txt" "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D" --no-review; stop_mock
expect_grep "pass 2 refused at pre-flight" 'pass=other status=failed .* note="gate cannot run"' "$D/report.txt"
expect_eq   "only pass 1 called the model" "$(wc -l < "$D/requests.jsonl")" 1

scenario "write: --from starts at the named pass"
D="$TMP/s27h"; fixture "$D"; mkdir -p "$D/replies"
cp "$TMP/s27f/spec.json" "$D/spec.json"; sed -i "s|$TMP/s27f|$D|" "$D/spec.json"
printf 'import { Cart } from "./cart";\nexport const n: number = new Cart().count;\n' > "$D/src/uses-cart.ts"
cp "$TMP/s27f/replies/2.txt" "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D" --no-review --from caller; stop_mock
expect_grep "only the named pass ran, green" '^STATUS: green — 1/1 pass\(es\)' "$D/report.txt"
expect_grep "it was the caller pass" '^SUMMARY: pass=caller status=green' "$D/report.txt"
run_loop "$D" --from nope
expect_eq   "an unknown pass is exit 4" "$(cat "$D/exit")" 4
expect_grep "STATUS names the passes" '^STATUS: aborted — --from "nope" names no pass; passes: 1=code, 2=caller$' "$D/report.txt"

scenario "lock: a second run waits for the first and says why"
D="$TMP/s28"; fixture "$D"; mkdir -p "$D/replies"
printf 'First answer.\n' > "$D/replies/1.txt"; printf 'Second answer.\n' > "$D/replies/2.txt"
export MOCK_DELAY_MS=2500; start_mock "$D/replies" "$D/requests.jsonl"; unset MOCK_DELAY_MS
"$LOOP" --root "$D" --url "$URL" --log "$D/first.log" --ask "first" > "$D/first.txt" 2>&1 &
FIRST=$!
for _ in $(seq 1 50); do ls "$DELEGATE_LOCK_DIR"/*.lock >/dev/null 2>&1 && break; sleep 0.1; done
run_ask "$D" --ask "second"
wait "$FIRST"; stop_mock
expect_grep "first run answered" '^First answer\.$' "$D/first.txt"
expect_grep "second run logged who it waited for" '^waiting: another delegate-loop run \(pid [0-9]+, ask on .*/s28, started [^)]+\) is using the model\.' "$D/run.log"
expect_grep "second run answered after the first" '^Second answer\.$' "$D/report.txt"
expect_grep "second report has a NOTE" '^NOTE: waited [0-9]+s for another delegate-loop run \(pid [0-9]+, ask on [^)]*\)\.$' "$D/report.txt"
expect_eq   "both runs released the lock" "$(find "$DELEGATE_LOCK_DIR" -type f | wc -l)" 0
expect_grep "usage log records the wait" '"waited":[0-9]+' "$DELEGATE_USAGE_LOG"

scenario "status: --status lists a live run, drops dead files, empty when none"
D="$TMP/s28s"; fixture "$D"; mkdir -p "$D/replies"
printf 'Slow answer.\n' > "$D/replies/1.txt"
ACTIVE="$TMP/active"   # dirname(DELEGATE_USAGE_LOG)/active, where the registry lives
export MOCK_DELAY_MS=2500; start_mock "$D/replies" "$D/requests.jsonl"; unset MOCK_DELAY_MS
"$LOOP" --root "$D" --url "$URL" --log "$D/first.log" --ask "first" > "$D/first.txt" 2>&1 &
FIRST=$!
for _ in $(seq 1 50); do ls "$ACTIVE"/*.json >/dev/null 2>&1 && break; sleep 0.1; done
"$LOOP" --status > "$D/status1.txt" 2>&1; echo $? > "$D/exit"
expect_grep "the live run is listed" "^RUN: pid=$FIRST ask task=1/1 phase=[^ ]+ elapsed=[0-9]+s last-progress=[0-9]+s ago deadline=[0-9:]+ root=$D$" "$D/status1.txt"
expect_grep "one live run" '^STATUS: 1 run\(s\) live$' "$D/status1.txt"
expect_eq   "--status exits 0" "$(cat "$D/exit")" 0
wait "$FIRST"; stop_mock
"$LOOP" --status > "$D/status2.txt" 2>&1
expect_grep "no live runs once it ends" '^STATUS: no live runs$' "$D/status2.txt"
expect_not_grep "no RUN line remains" '^RUN: ' "$D/status2.txt"
expect_eq   "the active dir has no file left" "$(find "$ACTIVE" -type f 2>/dev/null | wc -l)" 0
sh -c 'exit 0' & DEAD=$!; wait "$DEAD"
mkdir -p "$ACTIVE"
printf '{"pid":%d,"mode":"ask","root":"/gone","started":"2020-01-01T00:00:00.000Z","log":null,"tasks":1,"deadline":null,"task":"1/1","phase":"model"}' "$DEAD" > "$ACTIVE/$DEAD.json"
"$LOOP" --status > "$D/status3.txt" 2>&1
expect_grep "a stale file of a dead pid is removed" '^STATUS: no live runs$' "$D/status3.txt"
expect_eq   "and its file is gone" "$(find "$ACTIVE" -type f 2>/dev/null | wc -l)" 0

scenario "wait: --wait returns when the run ends, times out at --max-seconds, and is empty for a foreign root"
D="$TMP/s28w"; fixture "$D"; mkdir -p "$D/replies"
printf 'Slow answer.\n' > "$D/replies/1.txt"
ACTIVE="$TMP/active"   # dirname(DELEGATE_USAGE_LOG)/active, where the registry lives
export MOCK_DELAY_MS=2500; start_mock "$D/replies" "$D/requests.jsonl"; unset MOCK_DELAY_MS
"$LOOP" --root "$D" --url "$URL" --log "$D/first.log" --ask "first" > "$D/first.txt" 2>&1 &
FIRST=$!
for _ in $(seq 1 50); do ls "$ACTIVE"/*.json >/dev/null 2>&1 && break; sleep 0.1; done
# a. the run ends while --wait is waiting: exit 0
"$LOOP" --wait --root "$D" > "$D/wait1.txt" 2>&1; echo $? > "$D/exit"
wait "$FIRST"
expect_eq   "--wait exits 0 once the run ends" "$(cat "$D/exit")" 0
expect_grep "the WAIT line counts the run it saw" '^WAIT: 1 run\(s\) ended after [0-9]+s$' "$D/wait1.txt"
expect_grep "no live runs" '^STATUS: no live runs$' "$D/wait1.txt"
# b. while a run is still going: exit 2 with its RUN line and the still-running STATUS
"$LOOP" --root "$D" --url "$URL" --log "$D/second.log" --ask "second" > "$D/second.txt" 2>&1 &
SECOND=$!
for _ in $(seq 1 50); do ls "$ACTIVE"/*.json >/dev/null 2>&1 && break; sleep 0.1; done
"$LOOP" --wait --root "$D" --max-seconds 1 > "$D/wait2.txt" 2>&1; echo $? > "$D/exit"
expect_eq   "--wait exits 2 at the time limit" "$(cat "$D/exit")" 2
expect_grep "the still-live run is listed" '^RUN: pid='$SECOND' ask task=1/1 phase=[^ ]+ elapsed=[0-9]+s last-progress=[0-9]+s ago deadline=[0-9:]+ root='$D'$' "$D/wait2.txt"
expect_grep "the STATUS says it is still running" '^STATUS: still running — 1 run\(s\) after [0-9]+s; run --wait again, or end your turn: a background run'"'"'s notice wakes you$' "$D/wait2.txt"
wait "$SECOND"
expect_eq   "the active dir has no file left" "$(find "$ACTIVE" -type f 2>/dev/null | wc -l)" 0
# c. nothing running under a foreign root: exit 0, zero runs
"$LOOP" --wait --root /nonexistent > "$D/wait3.txt" 2>&1; echo $? > "$D/exit"
expect_eq   "--wait exits 0 when nothing matches" "$(cat "$D/exit")" 0
expect_grep "no run was seen" '^WAIT: 0 run\(s\) ended after [0-9]+s$' "$D/wait3.txt"
expect_grep "no live runs" '^STATUS: no live runs$' "$D/wait3.txt"
stop_mock

scenario "lock: a stale lock is cleared; a live one with --lock-wait 0 aborts"
D="$TMP/s29"; fixture "$D"; mkdir -p "$D/replies" "$DELEGATE_LOCK_DIR"
printf 'Answer.\n' > "$D/replies/1.txt"
LOCKF="$DELEGATE_LOCK_DIR/127.0.0.1_$PORT.lock"
sh -c 'exit 0' & DEAD=$!; wait "$DEAD"
printf '{"pid":%d,"mode":"ask","root":"/gone","started":"then"}' "$DEAD" > "$LOCKF"
touch -d '2 minutes ago' "$LOCKF"   # its heartbeat stopped, so it may be cleared
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "q"
expect_grep "stale lock removed" 'removing a stale run lock \(pid [0-9]+ is gone\)' "$D/run.log"
expect_grep "then the run answered" '^STATUS: answered' "$D/report.txt"
bash -c 'exec -a delegate-loop-holder sleep 30' & HOLDER=$!
sleep 0.2
printf '{"pid":%d,"mode":"write","root":"/busy","started":"now"}' "$HOLDER" > "$LOCKF"
D2="$TMP/s29b"; fixture "$D2"
run_ask "$D2" --ask "q" --lock-wait 0 --no-overflow
stop_mock; kill "$HOLDER" 2>/dev/null; wait "$HOLDER" 2>/dev/null; rm -f "$LOCKF"
expect_eq   "exit code 3" "$(cat "$D2/exit")" 3
expect_grep "STATUS names the holder" '^STATUS: aborted — another delegate-loop run \(pid [0-9]+, write on /busy, started now\) still holds the model after 0s of waiting\.' "$D2/report.txt"
expect_eq   "no request was sent while blocked" "$(wc -l < "$D/requests.jsonl")" 1

scenario "overflow: a busy local model sends an ask to Haiku when DeepSeek has no key; 3 queued ahead overflow at once"
D="$TMP/s29o"; fixture "$D"; agent_bin "$D"; mkdir -p "$DELEGATE_LOCK_DIR"
agent_round "$D/rounds" 1 "Haiku says src/cart.ts:9."
agent_round "$D/rounds" 2 "Second Haiku answer."
LOCKF="$DELEGATE_LOCK_DIR/127.0.0.1_$PORT.lock"
bash -c 'exec -a delegate-loop-holder sleep 30' & HOLDER=$!
sleep 0.2
printf '{"pid":%d,"mode":"agent","root":"/busy","started":"now"}' "$HOLDER" > "$LOCKF"
DELEGATE_CLAUDE_BIN="$D/claude" run_ask "$D" --ask "q" --lock-wait 0
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "the NOTE says why and where it ran" '^NOTE: the local model was busy \(agent on /busy; waited 0s\); ran on Haiku 5\.5 \(--cloud needs a DeepSeek API key' "$D/report.txt"
expect_grep "Haiku's answer is the report" '^Haiku says src/cart\.ts:9\.$' "$D/report.txt"
expect_grep "STATUS answered" '^STATUS: answered' "$D/report.txt"
expect_grep "the child is Haiku with read-only tools" '"--model","claude-haiku-5-5","--tools","Read,Grep,Glob"' "$D/rounds/runs.jsonl"
expect_not_grep "no API key: the child uses the user's own login" '"ANTHROPIC_API_KEY"' "$D/rounds/runs.jsonl"
expect_grep "the usage log says Haiku and why" '"haiku":true,"overflow":"the local model was busy' "$DELEGATE_USAGE_LOG"
mkdir -p "$LOCKF.queue"; touch "$LOCKF.queue/000000000000001-$HOLDER" "$LOCKF.queue/000000000000002-$HOLDER" "$LOCKF.queue/000000000000003-$HOLDER"
D2="$TMP/s29q"; fixture "$D2"
DELEGATE_CLAUDE_BIN="$D/claude" run_ask "$D2" --ask "q"
kill "$HOLDER" 2>/dev/null; wait "$HOLDER" 2>/dev/null; rm -rf "$LOCKF" "$LOCKF.queue"
expect_grep "three runs queued ahead: no wait" '^NOTE: the local model was busy \(agent on /busy, 3 run\(s\) queued ahead; waited 0s\)' "$D2/report.txt"
mkdir -p "$LOCKF.queue"; touch "$LOCKF.queue/000000000000001-$HOLDER" "$LOCKF.queue/000000000000002-$HOLDER"
bash -c 'exec -a delegate-loop-holder sleep 30' & HOLDER=$!
sleep 0.2
printf '{"pid":%d,"mode":"agent","root":"/busy","started":"now"}' "$HOLDER" > "$LOCKF"
D4="$TMP/s29w"; fixture "$D4"
DELEGATE_CLAUDE_BIN="$D/claude" run_ask "$D4" --ask "q" --lock-wait 1
kill "$HOLDER" 2>/dev/null; wait "$HOLDER" 2>/dev/null; rm -rf "$LOCKF" "$LOCKF.queue"
expect_grep "two runs queued ahead: the ETA (agent holder plus 2 tickets) is over the wait, so the ask moves on at once" '^NOTE: the local model was busy \(agent on /busy, 2 run\(s\) queued ahead; waited 0s\)' "$D4/report.txt"
agent_round "$D/rounds" 3 "Third Haiku answer."
bash -c 'exec -a delegate-loop-holder sleep 30' & HOLDER=$!
sleep 0.2
printf '{"pid":%d,"mode":"agent","root":"/busy","started":"now","batch":3}' "$HOLDER" > "$LOCKF"
D3="$TMP/s29b"; fixture "$D3"
DELEGATE_CLAUDE_BIN="$D/claude" run_ask "$D3" --ask "q"
kill "$HOLDER" 2>/dev/null; wait "$HOLDER" 2>/dev/null; rm -rf "$LOCKF" "$LOCKF.queue"
expect_grep "an ask behind an agent batch moves on at once" '^NOTE: the local model was busy \(agent on /busy; waited 0s\)' "$D3/report.txt"
expect_grep "and it answered" '^Second Haiku answer\.$' "$D2/report.txt"

scenario "patch: a missed SEARCH is fed back with the real lines; fuzzy indentation; review sees a diff"
D="$TMP/s30"; fixture "$D"
printf '%s\n' "$GOOD_MONEY" | sed -n '2,6p' > "$D/src/money.ts"
cat > "$D/spec.json" <<JSON
{
  "root": "$D",
  "verify": [["$TSC", "--noEmit"]],
  "patch": true,
  "task": "Edit src/cart.ts: import formatCents from ./money and use it in totalLabel(). Change nothing else.",
  "scope": ["src/cart.ts"],
  "assert": [
    "import { formatCents } from \"./money\"",
    { "text": "toFixed(2)", "absent": true },
    "export interface CartLine",
    "remove(sku: string): boolean",
    "get count(): number"
  ]
}
JSON
mkdir -p "$D/replies"
cat > "$D/replies/1.txt" <<'REPLY'
<<<EDIT src/cart.ts>>>
<<<SEARCH>>>
/** A shopping cart line. */
<<<REPLACE>>>
import { formatCents } from "./money";

/** A shopping cart line. */
<<<END>>>
<<<EDIT src/cart.ts>>>
<<<SEARCH>>>
    const cents = this.lines.reduce((n, l) => n + l.qty * l.unitCents, 0);
    return "$" + (cents / 100).toFixed(3);
<<<REPLACE>>>
    const cents = this.lines.reduce((n, l) => n + l.qty * l.unitCents, 0);
    return formatCents(cents);
<<<END>>>
REPLY
cat > "$D/replies/2.txt" <<'REPLY'
<<<EDIT src/cart.ts>>>
<<<SEARCH>>>
/** A shopping cart line. */
<<<REPLACE>>>
import { formatCents } from "./money";

/** A shopping cart line. */
<<<END>>>
<<<EDIT src/cart.ts>>>
<<<SEARCH>>>
  const cents = this.lines.reduce((n, l) => n + l.qty * l.unitCents, 0);
  return "$" + (cents / 100).toFixed(2);
<<<REPLACE>>>
  const cents = this.lines.reduce((n, l) => n + l.qty * l.unitCents, 0);
  return formatCents(cents);
<<<END>>>
REPLY
printf 'OK\n' > "$D/replies/3.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D"; stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "green on attempt 2 with edit counts" 'status=green files=src/cart\.ts:38L\(\+3/-1\) gate=tsc attempts=2 asserts=5/5 review=OK' "$D/report.txt"
expect_grep "log: nothing written on the miss" '1 edit error\(s\); nothing was written' "$D/run.log"
expect_grep "the miss shows the real lines, numbered after the earlier block" 'EDIT 2 on src/cart\.ts: SEARCH was not found\. Its first line occurs, but the lines after it differ\. The current file there:\\n +34\| +totalLabel' "$D/requests.jsonl"
expect_grep "the patch prompt asks for EDIT blocks" 'change it with EDIT blocks' "$D/requests.jsonl"
expect_grep "indentation was repaired" '^    return formatCents\(cents\);$' "$D/src/cart.ts"
expect_grep "import landed on line 1" '^import \{ formatCents \} from "\./money";$' "$D/src/cart.ts"
expect_grep "review is shown a diff" 'unified diff of the change' "$D/requests.jsonl"
expect_not_grep "review is not shown the untouched middle" 'this\.lines\.filter' <(sed -n 3p "$D/requests.jsonl")

scenario "patch: a whole-file block and an ambiguous SEARCH are refused; an empty REPLACE deletes cleanly"
D="$TMP/s31"; fixture "$D"
cat > "$D/spec.json" <<JSON
{
  "root": "$D",
  "verify": [["$TSC", "--noEmit"]],
  "patch": true,
  "task": "Delete the count getter from src/cart.ts. Change nothing else.",
  "scope": ["src/cart.ts"],
  "assert": [{ "text": "get count(): number", "absent": true }, "remove(sku: string): boolean"]
}
JSON
mkdir -p "$D/replies"
{ printf '<<<FILE src/cart.ts>>>\n'; cat "$D/src/cart.ts"; printf '<<<END>>>\n'; } > "$D/replies/1.txt"
printf '<<<EDIT src/cart.ts>>>\n<<<SEARCH>>>\n  }\n<<<REPLACE>>>\n<<<END>>>\n' > "$D/replies/2.txt"
cat > "$D/replies/3.txt" <<'REPLY'
<<<EDIT src/cart.ts>>>
<<<SEARCH>>>
  get count(): number {
    return this.lines.reduce((n, l) => n + l.qty, 0);
  }

<<<REPLACE>>>
<<<END>>>
REPLY
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D" --no-review; stop_mock
expect_grep "green on attempt 3, 4 lines removed" 'status=green files=src/cart\.ts:32L\(\+0/-4\) gate=tsc attempts=3 asserts=2/2' "$D/report.txt"
expect_grep "whole-file block refused" 'src/cart\.ts already exists, so change it with EDIT blocks\. Do not re-emit the whole file\.' "$D/requests.jsonl"
expect_grep "ambiguous SEARCH refused" 'EDIT 1 on src/cart\.ts: SEARCH matches 5 or more places \(lines [0-9, ]+\)\. Add neighbouring lines so it matches exactly one\.' "$D/requests.jsonl"
expect_eq   "no double blank line left behind" "$(python3 -c 'import sys; print("\n\n\n" in open(sys.argv[1]).read())' "$D/src/cart.ts")" False

scenario "lock: waiting runs get the model in arrival order"
D="$TMP/s32"; fixture "$D"; mkdir -p "$D/replies" "$DELEGATE_LOCK_DIR"
printf 'Answer one.\n' > "$D/replies/1.txt"; printf 'Answer two.\n' > "$D/replies/2.txt"
LOCKF="$DELEGATE_LOCK_DIR/127.0.0.1_$PORT.lock"
bash -c 'exec -a delegate-loop-holder sleep 30' & HOLDER=$!
sleep 0.2
printf '{"pid":%d,"mode":"write","root":"/busy","started":"now","expect":1}' "$HOLDER" > "$LOCKF"
start_mock "$D/replies" "$D/requests.jsonl"
"$LOOP" --root "$D" --url "$URL" --log "$D/a.log" --ask "a" > "$D/a.txt" 2>&1 & A=$!
sleep 1.5
"$LOOP" --root "$D" --url "$URL" --log "$D/b.log" --ask "b" > "$D/b.txt" 2>&1 & B=$!
sleep 1.0
# Freed between the first run's poll and the second's, so a plain race would let the second win.
kill "$HOLDER" 2>/dev/null; wait "$HOLDER" 2>/dev/null; rm -f "$LOCKF"
wait "$A"; wait "$B"; stop_mock
expect_grep "the run that queued first went first" '^Answer one\.$' "$D/a.txt"
expect_grep "the later run went second" '^Answer two\.$' "$D/b.txt"
expect_grep "the later run said it was queued behind" '^waiting: 1 earlier run\(s\) are queued for the model ahead of this one\.$' "$D/b.log"
expect_eq   "queue and lock are empty afterwards" "$(find "$DELEGATE_LOCK_DIR" -type f | wc -l)" 0

scenario "ask: two turns in a row of only repeated calls end tool use"
D="$TMP/s33"; fixture "$D"; mkdir -p "$D/replies"
printf '[{"name":"grep","arguments":{"pattern":"Cart"}}]\n' > "$D/replies/1.tool.json"
printf '[{"name":"grep","arguments":{"pattern":"Cart"}}]\n' > "$D/replies/2.tool.json"
printf '[{"name":"grep","arguments":{"pattern":"Cart","path":"."}}]\n' > "$D/replies/3.tool.json"
printf 'Cart is declared in src/cart.ts:9.\n' > "$D/replies/4.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "Where is Cart?"; stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "log says tool use ended" '2 turns in a row only repeated earlier calls\. Tool use has ended\.' "$D/run.log"
expect_grep "the answer turn says why, tools kept" '"content":"Your last 2 turns only repeated calls you had already made, so there is nothing new to find\. Answer now with what you have\. Do not call tools\. End with a NOT FOUND: line naming any part you did not get to\."\}\],"tools":4\}$' "$D/requests.jsonl"
expect_grep "STATUS says tool use ended on repeats" '^STATUS: answered — 4 turn\(s\), 0 file\(s\) read of 60, 1 grep\(s\), 0 list\(s\), 2 repeated call\(s\) skipped, tool use ended on repeats, [0-9]+s\.' "$D/report.txt"
expect_not_grep "a stall is not a WARNING" '^WARNING' "$D/report.txt"
expect_grep "usage log records the stall" '"repeats":2,"stalled":true' "$DELEGATE_USAGE_LOG"

scenario "ask: a repeat next to a new call is not a stall; the model is told the turns left at 60%"
D="$TMP/s34"; fixture "$D"; mkdir -p "$D/replies"
printf '[{"name":"grep","arguments":{"pattern":"Cart"}}]\n' > "$D/replies/1.tool.json"
printf '[{"name":"grep","arguments":{"pattern":"Cart"}},{"name":"grep","arguments":{"pattern":"sku"}}]\n' > "$D/replies/2.tool.json"
printf '[{"name":"grep","arguments":{"pattern":"Cart"}},{"name":"grep","arguments":{"pattern":"qty"}}]\n' > "$D/replies/3.tool.json"
printf '[{"name":"grep","arguments":{"pattern":"unitCents"}}]\n' > "$D/replies/4.tool.json"
printf 'Done.\n' > "$D/replies/5.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "q" --max-turns 6; stop_mock
expect_grep "answered on turn 5 with tools still on" '^STATUS: answered — 5 turn\(s\), 0 file\(s\) read of 60, 4 grep\(s\), 0 list\(s\), 2 repeated call\(s\) skipped, [0-9]+s\.' "$D/report.txt"
expect_not_grep "no stall" 'tool use ended on repeats' "$D/report.txt"
expect_not_grep "an answer the model chose to give is no WARNING" '^WARNING' "$D/report.txt"
expect_grep "turn 5 of 6 carries the nudge, tools still offered" '"content":"Turn 5 of 6\. 1 turn\(s\) are left after this one, and the last one allows no tools\. Make only the calls you still need, then answer\."\}\],"tools":4\}$' "$D/requests.jsonl"
expect_eq   "the nudge was sent once" "$(tail -1 "$D/requests.jsonl" | grep -o 'Turn [0-9]* of 6' | wc -l)" 1

scenario "bad spec: a misspelt key, an assert on a file outside scope, an unknown ask key"
D="$TMP/s35"; fixture "$D"
cat > "$D/spec.json" <<JSON
{ "root": "$D", "verify": [["$TSC", "--noEmit"]], "task": "t", "scope": ["src/money.ts"], "asserts": ["export function formatCents"] }
JSON
run_loop "$D"
expect_eq   "misspelt key: exit code 4" "$(cat "$D/exit")" 4
expect_grep "misspelt key: names the key and the fix" '^STATUS: aborted — spec: unknown key "asserts"\. Did you mean "assert"\? Allowed keys: ' "$D/report.txt"
cat > "$D/spec.json" <<JSON
{ "root": "$D", "verify": [["$TSC", "--noEmit"]], "passes": [ { "task": "t", "scope": ["src/money.ts", "src/index.ts"],
  "assert": [ { "text": "export function formatCents", "file": "./src/money.ts" }, { "text": "x", "file": "src/mony.ts" } ] } ] }
JSON
run_loop "$D"
expect_eq   "assert file outside scope: exit code 4" "$(cat "$D/exit")" 4
expect_grep "assert file outside scope: says which" '^STATUS: aborted — passes\[0\] assert\[1\]: "file" is "src/mony\.ts", which is not in this pass.s "scope" \(src/money\.ts, src/index\.ts\)' "$D/report.txt"
cat > "$D/spec.json" <<JSON
{ "root": "$D", "ask": "q", "read_budget": 40 }
JSON
run_loop "$D"
expect_eq   "unknown ask key: exit code 4" "$(cat "$D/exit")" 4
expect_grep "unknown ask key: names the fix" '^STATUS: aborted — ask spec: unknown key "read_budget"\. Did you mean "readBudget"\?' "$D/report.txt"

scenario "a context file that does not exist fails the pass before any model call"
D="$TMP/s36"; fixture "$D"; money_spec "$D" ', "context": ["src/cart.ts", "src/typos.ts"]'
mkdir -p "$D/replies"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D"; stop_mock
expect_eq   "exit code 2" "$(cat "$D/exit")" 2
expect_grep "SUMMARY carries the note" 'status=failed files=none gate=tsc attempts=0 .* note="context file not found"' "$D/report.txt"
expect_grep "the report names the file" '^  src/typos\.ts$' "$D/report.txt"
expect_eq   "no model call" "$(wc -l < "$D/requests.jsonl")" 0
expect_grep "usage log records why it failed" '"status":"failed".*"note":"context file not found"' "$DELEGATE_USAGE_LOG"

scenario "gate: a command that cannot start, and one that hangs, end in a report"
D="$TMP/s37"; fixture "$D"; money_spec "$D" ""
python3 - "$D/spec.json" '["/nonexistent/bin/pytest", "-q"]' <<'PY'
import json, sys
spec = json.load(open(sys.argv[1])); spec["verify"] = [json.loads(sys.argv[2])]; json.dump(spec, open(sys.argv[1], "w"))
PY
mkdir -p "$D/replies"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D"
expect_eq   "cannot start: exit code 2, not a crash" "$(cat "$D/exit")" 2
expect_grep "cannot start: STATUS line is there" '^STATUS: failed — gate cannot run\.' "$D/report.txt"
expect_grep "cannot start: the report says which program" 'cannot run "/nonexistent/bin/pytest": ' "$D/report.txt"
python3 - "$D/spec.json" '["/usr/bin/sleep", "20"]' <<'PY'
import json, sys
spec = json.load(open(sys.argv[1])); spec["verify"] = [json.loads(sys.argv[2])]; json.dump(spec, open(sys.argv[1], "w"))
PY
START=$(date +%s); run_loop "$D" --gate-timeout 1; stop_mock
expect_eq   "hang: exit code 2" "$(cat "$D/exit")" 2
expect_grep "hang: the report says it was killed" 'timed out after 1s and was killed\.' "$D/report.txt"
expect_eq   "hang: the run did not wait for the command" "$([ $(( $(date +%s) - START )) -lt 10 ] && echo fast || echo slow)" fast
expect_eq   "no model call in either run" "$(wc -l < "$D/requests.jsonl")" 0

scenario "ask: a grep with too many matches comes back as per-file counts"
D="$TMP/s38"; fixture "$D"; mkdir -p "$D/replies" "$D/src/wide"
for i in 1 2 3 4 5 6; do python3 -c 'print("\n".join(f"needle line {n}" for n in range(1, 51)))' > "$D/src/wide/n$i.ts"; done
printf '[{"name":"grep","arguments":{"pattern":"needle","path":"src/wide"}}]\n' > "$D/replies/1.tool.json"
printf '[{"name":"grep","arguments":{"pattern":"needle line 7$","path":"src/wide/n1.ts"}}]\n' > "$D/replies/2.tool.json"
printf 'Counted.\n' > "$D/replies/3.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "q"; stop_mock
expect_grep "the broad grep is summarised, not listed" '"role":"tool","tool_call_id":"mock_1_0","content":"(240\+|300) matches for /needle/ in 6 files: too many to list\. Matches per file, most first' "$D/requests.jsonl"
expect_grep "the summary names a file with its count" 'src/wide/n1\.ts: (40\+|50)' "$D/requests.jsonl"
expect_not_grep "no raw line from the broad grep reached the model" 'src/wide/n1\.ts:3:needle line 3' "$D/requests.jsonl"
expect_grep "a narrow grep still returns lines" '"content":"src/wide/n1\.ts:7:needle line 7' "$D/requests.jsonl"
expect_grep "STATUS counts both greps" '^STATUS: answered — 3 turn\(s\), 0 file\(s\) read of 60, 2 grep\(s\), 0 list\(s\),' "$D/report.txt"
expect_grep "usage log records answer size and context size" '"mode":"ask","root":"'"$D"'","status":"answered","turns":3,"reads":0,"greps":2,"elapsed":[0-9]+,"answerChars":8,"ctxTok":[0-9]+,' "$DELEGATE_USAGE_LOG"

scenario "settings: the server's /props is ignored for the built-in ctx; the model comes from the environment"
D="$TMP/s39"; fixture "$D"; mkdir -p "$D/replies"
printf 'Fine.\n' > "$D/replies/1.txt"
export MOCK_MODELS="qwen3.8-27b-delegate,qwen4-35b"; start_mock "$D/replies" "$D/requests.jsonl"; unset MOCK_MODELS
run_ask "$D" --ask "q"; stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "the log shows the built-in ceiling, not the 98304 the mock reports" '^model qwen3\.8-27b-delegate at http://127\.0\.0\.1:[0-9]+, context ceiling 524288 tok$' "$D/run.log"
expect_grep "DELEGATE_MODEL beats the built-in qwen4-35b" '"model":"qwen3.8-27b-delegate"' "$D/requests.jsonl"

scenario "settings: the config file supplies url, model and ctx when no flag or env does"
D="$TMP/s40"; fixture "$D"; mkdir -p "$D/replies"
printf '{ "url": "%s", "model": "qwen3.8-27b-chat", "ctx": 20000 }\n' "$URL" > "$D/config.json"
printf 'From config.\n' > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"
( unset DELEGATE_MODEL; DELEGATE_CONFIG="$D/config.json" "$LOOP" --ask "q" --root "$D" --log "$D/run.log" > "$D/report.txt" 2> "$D/stderr.txt"; echo $? > "$D/exit" )
stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "answered through the configured url" '^From config\.$' "$D/report.txt"
expect_grep "the configured model was sent" '"model":"qwen3.8-27b-chat"' "$D/requests.jsonl"
expect_grep "the configured ctx is the ceiling" '^model qwen3\.8-27b-chat at .*, context ceiling 20000 tok$' "$D/run.log"

scenario "settings: several served models and none configured -> abort that names them"
D="$TMP/s41"; fixture "$D"; mkdir -p "$D/replies"
start_mock "$D/replies" "$D/requests.jsonl"
( unset DELEGATE_MODEL; "$LOOP" --ask "q" --root "$D" --url "$URL" --log "$D/run.log" > "$D/report.txt" 2> "$D/stderr.txt"; echo $? > "$D/exit" )
stop_mock
expect_eq   "exit code 3" "$(cat "$D/exit")" 3
expect_grep "STATUS names both models and every way to pick one" '^STATUS: aborted — the server at .* serves 2 models and none is configured: qwen3.8-27b-delegate, qwen3.8-27b-chat\. Pick one: pass --model, set DELEGATE_MODEL, or put "model" in ' "$D/report.txt"
expect_eq   "no request was sent" "$(wc -l < "$D/requests.jsonl")" 0

scenario "settings: a model that is not served, and an unknown config key, are refused"
D="$TMP/s42"; fixture "$D"; mkdir -p "$D/replies"
start_mock "$D/replies" "$D/requests.jsonl"
run_ask "$D" --ask "q" --model nope
expect_eq   "not served: exit code 3" "$(cat "$D/exit")" 3
expect_grep "not served: STATUS lists what is" '^STATUS: aborted — model "nope" is not served at .*\. Available: qwen3.8-27b-delegate, qwen3.8-27b-chat$' "$D/report.txt"
printf '{ "modle": "x" }\n' > "$D/config.json"
( DELEGATE_CONFIG="$D/config.json" "$LOOP" --ask "q" --root "$D" --url "$URL" > "$D/report.txt" 2> "$D/stderr.txt"; echo $? > "$D/exit" )
stop_mock
expect_eq   "bad key: exit code 4" "$(cat "$D/exit")" 4
expect_grep "bad key: STATUS names the key and the file" '^STATUS: aborted — unknown key "modle" in .*config\.json; the keys are url, model, ctx, visionModel$' "$D/report.txt"
expect_eq   "no request was sent" "$(wc -l < "$D/requests.jsonl")" 0

scenario "defaults: with nothing configured, qwen4-35b, a 524288-token ceiling, 60 reads, short answers"
D="$TMP/s43"; fixture "$D"; mkdir -p "$D/replies"
printf 'Defaults.\n' > "$D/replies/1.txt"
export MOCK_MODELS="some-vision-model,qwen4-35b"; start_mock "$D/replies" "$D/requests.jsonl"; unset MOCK_MODELS
( unset DELEGATE_MODEL; run_ask "$D" --ask "q" --max-tokens 100000 )
D2="$TMP/s43b"; fixture "$D2"
( unset DELEGATE_MODEL; run_ask "$D2" --ask "q" --max-tokens 560000 )
stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "the built-in model was sent, not the first one listed" '"model":"qwen4-35b"' "$D/requests.jsonl"
expect_grep "the log names the built-in model and ceiling" '^model qwen4-35b \(built-in\) at http://127\.0\.0\.1:[0-9]+, context ceiling 524288 tok$' "$D/run.log"
expect_grep "a 100000-token answer budget fits the built-in ceiling" '^STATUS: answered — 1 turn\(s\), 0 file\(s\) read of 60,' "$D/report.txt"
expect_grep "the first user message states 60 reads" 'Budget: 60 file reads and 32 turns\.' "$D/requests.jsonl"
expect_grep "the system prompt asks for a short answer" 'Length: an inventory is a bare list, one item per line, every item' "$D/requests.jsonl"
expect_eq   "560000 does not fit: exit code 2" "$(cat "$D2/exit")" 2
expect_grep "560000 does not fit: STATUS names the built-in ceiling" '^STATUS: failed — prompt ~[0-9]+ tok \+ answer budget 560000 tok exceeds the 524288 tok context ceiling\.' "$D2/report.txt"
expect_eq   "560000 does not fit: nothing was sent" "$(wc -l < "$D/requests.jsonl")" 1

scenario "defaults: without qwen4-35b, the only model served is used"
D="$TMP/s44"; fixture "$D"; mkdir -p "$D/replies"
printf 'Only one.\n' > "$D/replies/1.txt"
export MOCK_MODELS="some-other-model"; start_mock "$D/replies" "$D/requests.jsonl"; unset MOCK_MODELS
( unset DELEGATE_MODEL; run_ask "$D" --ask "q" ); stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "that model was sent" '"model":"some-other-model"' "$D/requests.jsonl"
expect_grep "the log says why" '^model some-other-model \(the only one served; the built-in qwen4-35b is not\) at ' "$D/run.log"

scenario "defaults: with no url set, the run targets 127.0.0.1:8081 (seen without any network call)"
D="$TMP/s45"; fixture "$D"
"$LOOP" --help > "$D/help.txt"
expect_grep "--help names the built-in server and model" '^Built for one server: llama-swap at http://127\.0\.0\.1:8081 serving qwen4-35b with a$' "$D/help.txt"
expect_grep "--help names the built-in ctx" '^524288-token context and one request slot\.' "$D/help.txt"
expect_grep "--help gives the new read budget" '--read-budget N +Max read_file calls \(default: 60\)' "$D/help.txt"
# The lock file is named after the url's host and is taken before the server is contacted.
# A plain file where the lock directory should be stops the run right there.
: > "$D/not-a-dir"
( unset DELEGATE_MODEL; DELEGATE_LOCK_DIR="$D/not-a-dir" "$LOOP" --ask "q" --root "$D" > "$D/report.txt" 2> "$D/stderr.txt"; echo $? > "$D/exit" )
expect_eq   "exit code 4" "$(cat "$D/exit")" 4
expect_grep "the lock is named for 127.0.0.1:8081" '^STATUS: aborted — cannot create the run lock directory .*/not-a-dir/127\.0\.0\.1_8081\.lock\.queue \(ENOTDIR\)\.' "$D/report.txt"

big_file() { # $1 path, $2 line count. Unique 80-char lines, so the file is exactly $2 * 80 chars.
  python3 -c 'import sys; sys.stdout.write("".join("%06d %s\n" % (i, "x" * 72) for i in range(int(sys.argv[1]))))' "$2" > "$1"
}
autosize_spec() { # $1 dir, $2 extra fields (JSON fragment, may be empty)
  cat > "$1/spec.json" <<JSON
{ "root": "$1", "verify": [["/usr/bin/true"]], "review": false, "scope": ["big.txt"],
  "task": "Append the line END to big.txt. Change nothing else." $2 }
JSON
}
reemit_big() { # $1 dir: reply 1 re-emits big.txt with END appended
  { printf '<<<FILE big.txt>>>\n'; cat "$1/big.txt"; printf 'END\n<<<END>>>\n'; } > "$1/replies/1.txt"
}
budget_sent() { # $1 dir, $2 request number: max_tokens minus THINK_HEADROOM (4096)
  sed -n "${2}p" "$1/requests.jsonl" | python3 -c 'import json,sys; print(json.load(sys.stdin)["max_tokens"] - 4096)'
}

scenario "write: a full-file pass sizes its first budget to re-emit the existing file"
D="$TMP/s46"; mkdir -p "$D/replies"; big_file "$D/big.txt" 500; autosize_spec "$D" ', "patch": false'; reemit_big "$D"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D"; stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "green on the first attempt" 'status=green files=big\.txt:501L\(\+1/-0\) gate=true ' "$D/report.txt"
expect_eq   "budget = ceil(40000 / 3.2 * 1.25) + 3000" "$(budget_sent "$D" 1)" 18625
expect_grep "the log names the raise" 'budget auto-sized 8000 -> 18625 tok to re-emit 40000 chars of existing scope$' "$D/run.log"

scenario "write: auto-size keeps a higher maxTokens and stops at 65536"
D="$TMP/s47"; mkdir -p "$D/replies"; big_file "$D/big.txt" 500; autosize_spec "$D" ', "patch": false, "maxTokens": 20000'; reemit_big "$D"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D"; stop_mock
expect_eq   "a maxTokens above the auto size is kept" "$(budget_sent "$D" 1)" 20000
expect_not_grep "and nothing is logged as auto-sized" 'auto-sized' "$D/run.log"
D="$TMP/s47b"; mkdir -p "$D/replies"; big_file "$D/big.txt" 2500; autosize_spec "$D" ', "patch": false'; reemit_big "$D"
# --ctx 147456: the prompt (~63k tok) plus the 65536 cap must fit; this tests the cap, not the 112k default
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D" --ctx 147456; stop_mock
expect_eq   "200000 chars: exit code 0" "$(cat "$D/exit")" 0
expect_eq   "ceil(200000 / 3.2 * 1.25) + 3000 = 81125 is capped at 65536" "$(budget_sent "$D" 1)" 65536
expect_grep "the log says it was capped" 'budget auto-sized 8000 -> 65536 tok to re-emit 200000 chars of existing scope \(capped at 65536\)$' "$D/run.log"
D="$TMP/s47c"; mkdir -p "$D/replies"; big_file "$D/big.txt" 10; autosize_spec "$D" ', "patch": false, "maxTokens": 70000'; reemit_big "$D"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D"; stop_mock
expect_eq   "a maxTokens over the ceiling is never lowered" "$(budget_sent "$D" 1)" 70000

scenario "write: an auto-sized budget must fit the context; patch passes are not auto-sized"
D="$TMP/s48"; mkdir -p "$D/replies"; big_file "$D/big.txt" 500; autosize_spec "$D" ', "patch": false'
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D" --ctx 25000; stop_mock
expect_eq   "exit code 2" "$(cat "$D/exit")" 2
expect_grep "SUMMARY carries the note" 'status=failed files=none gate=true attempts=0 .* note="prompt exceeds context ceiling"' "$D/report.txt"
expect_grep "the log shows the auto-sized budget did not fit" 'refusing: prompt ~[0-9]+ tok \+ budget 18625 tok exceeds the 25000 tok context ceiling\. Trim "context", split the scope across passes, or use patch mode\.$' "$D/run.log"
expect_eq   "no model call" "$(wc -l < "$D/requests.jsonl")" 0
D="$TMP/s48b"; mkdir -p "$D/replies"; big_file "$D/big.txt" 500; autosize_spec "$D" ""
LAST=$(tail -1 "$D/big.txt")
printf '<<<EDIT big.txt>>>\n<<<SEARCH>>>\n%s\n<<<REPLACE>>>\n%s\nEND\n<<<END>>>\n' "$LAST" "$LAST" > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D"; stop_mock
expect_grep "patch: green" 'status=green files=big\.txt:501L\(\+1/-0\) gate=true ' "$D/report.txt"
expect_eq   "patch: the default budget is sent as is" "$(budget_sent "$D" 1)" 8000
expect_not_grep "patch: nothing is auto-sized" 'auto-sized' "$D/run.log"
expect_grep "patch mode was the default: the file exists" '^\[big\.txt\] mode: patch \(all 1 scope file\(s\) exist\)$' "$D/run.log"

scenario "mode: a new scope file makes the pass full mode; patch: true on a new file creates it with a FILE block"
D="$TMP/s49"; fixture "$D"
cat > "$D/spec.json" <<JSON
{ "root": "$D", "verify": [["$TSC", "--noEmit"]], "review": false, "scope": ["src/cart.ts", "src/money.ts"],
  "task": "Create src/money.ts with formatCents and use it in totalLabel() of src/cart.ts.",
  "assert": ["export function formatCents(cents: number): string", "import { formatCents } from \"./money\""] }
JSON
mkdir -p "$D/replies"
{ printf '%s\n' "$GOOD_MONEY"; printf '<<<FILE src/cart.ts>>>\nimport { formatCents } from "./money";\n'; sed 's|return "\$" + (cents / 100).toFixed(2);|return formatCents(cents);|' "$D/src/cart.ts"; printf '<<<END>>>\n'; } > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D"; stop_mock
expect_grep "mixed scope: full mode, and the log names the new file" '^\[src/cart\.ts\] mode: full \(src/money\.ts is new\)$' "$D/run.log"
expect_grep "mixed scope: green on attempt 1" 'status=green files=src/money\.ts:5L\(new\),src/cart\.ts:37L\(\+2/-1\) gate=tsc attempts=1 asserts=2/2' "$D/report.txt"
expect_not_grep "mixed scope: the usage line has no patch flag" '"root":"'"$D"'",.*"patch":true' "$DELEGATE_USAGE_LOG"
D="$TMP/s49b"; fixture "$D"; money_spec "$D" ', "patch": true'
mkdir -p "$D/replies"
printf '<<<EDIT src/money.ts>>>\n<<<SEARCH>>>\nexport function formatCents\n<<<REPLACE>>>\nexport function formatCents\n<<<END>>>\n' > "$D/replies/1.txt"
printf '%s\n' "$GOOD_MONEY" > "$D/replies/2.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D" --no-review; stop_mock
expect_grep "patch: true on a new file: the log says the spec chose it" '^\[src/money\.ts\] mode: patch \("patch": true in the spec\)$' "$D/run.log"
expect_grep "patch: true on a new file: the prompt says to create it" 'src/money\.ts does not exist yet \(create it\)' "$D/requests.jsonl"
expect_grep "an EDIT on the missing file is fed back with the fix" 'EDIT 1 on src/money\.ts: the file does not exist yet\. Create it with a <<<FILE src/money\.ts>>> block\.' "$D/requests.jsonl"
expect_grep "then the FILE block creates it: green on attempt 2" 'status=green files=src/money\.ts:5L\(new\) gate=tsc attempts=2 asserts=2/2' "$D/report.txt"

scenario "assert: a trailing comma on an object's last property matches; absent checks drop it too"
D="$TMP/s50"; mkdir -p "$D/replies"
INVOICE='<<<FILE src/invoice.ts>>>
export function toRow(inv: { id: string; paid_at: string | null }) {
  return {
    id: inv.id,
    paidAt: inv.paid_at ?? null,
  };
}
<<<END>>>'
cat > "$D/spec.json" <<JSON
{ "root": "$D", "verify": [["/usr/bin/true"]], "scope": ["src/invoice.ts"], "task": "Write toRow.",
  "assert": ["paidAt: inv.paid_at ?? null,"] }
JSON
printf '%s\n' "$INVOICE" > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D" --no-review; stop_mock
expect_grep "the assert with a trailing comma matches on attempt 1" 'status=green files=src/invoice\.ts:6L\(new\) gate=true attempts=1 asserts=1/1' "$D/report.txt"
D="$TMP/s50b"; mkdir -p "$D/replies"
cat > "$D/spec.json" <<JSON
{ "root": "$D", "verify": [["/usr/bin/true"]], "scope": ["src/invoice.ts"], "task": "Write toRow.",
  "assert": [{ "text": "paidAt: inv.paid_at ?? null,", "absent": true }, "paidAt: inv.paid_at"] }
JSON
printf '%s\n' "$INVOICE" > "$D/replies/1.txt"
printf '%s\n' "$INVOICE" | sed 's/?? null,/?? undefined,/' > "$D/replies/2.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D" --no-review; stop_mock
expect_grep "the absent check with a trailing comma fires" 'FORBIDDEN: src/invoice\.ts contains the text `paidAt: inv\.paid_at \?\? null,`\. Remove every occurrence\.' "$D/requests.jsonl"
expect_grep "and passes once the text is gone" 'status=green files=src/invoice\.ts:6L\(new\) gate=true attempts=2 asserts=2/2' "$D/report.txt"

# --- cloud (DeepSeek, --cloud) -----------------------------------------------

export MOCK_MODELS=deepseek-flash,deepseek-v4-pro DELEGATE_CLOUD_URL="$URL" DEEPSEEK_API_KEY=test-key
LEDGER="$TMP/cloud-balance.jsonl"
ago() { date -u -d "-$1" +%Y-%m-%dT%H:%M:%SZ; }

scenario "cloud ask: flash with the key, thinking off, secrets neither read nor grepped"
D="$TMP/cl1"; fixture "$D"; mkdir -p "$D/replies"
printf 'API_TOKEN=sk-live-zzz\n' > "$D/.env"
printf 'export const t = process.env.API_TOKEN;\n' > "$D/src/token.ts"
printf '[{"name":"grep","arguments":{"pattern":"API_TOKEN","path":"."}}]\n' > "$D/replies/1.tool.json"
printf '[{"name":"read_file","arguments":{"path":".env"}}]\n' > "$D/replies/2.tool.json"
printf 'API_TOKEN is read in src/token.ts:1.\n' > "$D/replies/3.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --cloud --ask "Where is API_TOKEN set?"; stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "the report shows the balance and the week's spend" '^NOTE: DeepSeek balance \$10\.00; \$0\.00 of this week.s \$2\.30 spent\.$' "$D/report.txt"
expect_grep "asks go to deepseek-flash with the key and thinking disabled" '^\{"model":"deepseek-flash",.*"auth":"Bearer test-key","cloud_thinking":"disabled"\}$' "$D/requests.jsonl"
expect_not_grep "no Qwen template switch" '"thinking":false' "$D/requests.jsonl"
expect_not_grep "the .env value never reaches the model" 'sk-live-zzz' "$D/requests.jsonl"
expect_grep "the .env read is refused" 'Error: \\"\.env\\" holds secrets' "$D/requests.jsonl"
expect_grep "other files are still searchable" 'src/token\.ts:1:export const t' "$D/requests.jsonl"
expect_grep "the usage log marks the run as cloud" '"cloud":true,"mode":"ask"' "$DELEGATE_USAGE_LOG"
expect_grep "the balance went into the ledger" '"usd":10\}$' "$LEDGER"

scenario "cloud: a week's spend at the budget -> exit 5 and nothing sent"
D="$TMP/cl2"; fixture "$D"; mkdir -p "$D/replies"
printf '{"ts":"%s","usd":10}\n' "$(ago '1 hour')" > "$LEDGER"
MOCK_BALANCE=7.50 start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --cloud --no-overflow --ask "q"; stop_mock
expect_eq   "exit code 5" "$(cat "$D/exit")" 5
expect_grep "STATUS says the budget is used up and to do it yourself" '^STATUS: aborted — DeepSeek balance \$7\.50; \$2\.50 of this week.s \$2\.30 spent, so the cloud budget is used up\. Do the task yourself' "$D/report.txt"
expect_eq   "no model call" "$(wc -l < "$D/requests.jsonl")" 0

scenario "cloud: a day's spend at the daily cap (half of a fresh week, \$1.15) -> exit 5, even though the week is not used up"
D="$TMP/cl2b"; fixture "$D"; mkdir -p "$D/replies"
printf '{"ts":"%s","usd":10}\n{"ts":"%s","usd":8.8}\n' "$(ago '20 hours')" "$(ago '1 hour')" > "$LEDGER"
MOCK_BALANCE=8.80 start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --cloud --no-overflow --ask "q"; stop_mock
expect_eq   "exit code 5" "$(cat "$D/exit")" 5
expect_grep "STATUS says today's budget is used up and to do it yourself" '^STATUS: aborted — DeepSeek balance \$8\.80; \$1\.20 of today.s \$1\.15 spent, so the cloud budget for today is used up\. Do the task yourself' "$D/report.txt"
expect_eq   "no model call" "$(wc -l < "$D/requests.jsonl")" 0

scenario "cloud: 60 cents today in a fresh week is under the day's \$1.15 -> runs"
D="$TMP/cl2c"; fixture "$D"; mkdir -p "$D/replies"
printf '{"ts":"%s","usd":10}\n{"ts":"%s","usd":9.4}\n' "$(ago '20 hours')" "$(ago '1 hour')" > "$LEDGER"
printf 'Answer.\n' > "$D/replies/1.txt"
MOCK_BALANCE=9.40 start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --cloud --no-overflow --ask "q"; stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0

scenario "cloud: after \$1.50 earlier in the week the day's cap falls to the \$0.50 floor"
D="$TMP/cl2d"; fixture "$D"; mkdir -p "$D/replies"
printf '{"ts":"%s","usd":10}\n{"ts":"%s","usd":8.5}\n{"ts":"%s","usd":8.5}\n' "$(ago '3 days')" "$(ago '2 days')" "$(ago '20 hours')" > "$LEDGER"
MOCK_BALANCE=7.90 start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --cloud --no-overflow --ask "q"; stop_mock
expect_eq   "exit code 5" "$(cat "$D/exit")" 5
expect_grep "the cap is the floor" 'of today.s \$0\.50 spent, so the cloud budget for today is used up' "$D/report.txt"

scenario "cloud: a drop older than a week and a top-up do not count"
D="$TMP/cl3"; fixture "$D"; mkdir -p "$D/replies"
printf '{"ts":"%s","usd":20}\n{"ts":"%s","usd":10}\n{"ts":"%s","usd":9.5}\n' "$(ago '9 days')" "$(ago '8 days')" "$(ago '1 hour')" > "$LEDGER"
printf 'Answer.\n' > "$D/replies/1.txt"
# The daily cap is its own scenario; here it would count the same 50-cent drop.
MOCK_BALANCE=19.50 start_mock "$D/replies" "$D/requests.jsonl"; DELEGATE_CLOUD_DAY_USD=1 run_ask "$D" --cloud --ask "q"; stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "only the 50-cent drop this week counts" '^NOTE: DeepSeek balance \$19\.50; \$0\.50 of this week.s \$2\.30 spent\.$' "$D/report.txt"

scenario "cloud: no key -> exit 4"
D="$TMP/cl4"; fixture "$D"; mkdir -p "$D/replies"
start_mock "$D/replies" "$D/requests.jsonl"; DEEPSEEK_API_KEY= run_ask "$D" --cloud --no-overflow --ask "q"; stop_mock
expect_eq   "exit code 4" "$(cat "$D/exit")" 4
expect_grep "names where the key goes" 'needs a DeepSeek API key in .*deepseek\.key' "$D/report.txt"

scenario "cloud agent: flash first, the key on the relay's /anthropic requests, thinking off, .env not in the work copy"
D="$TMP/cl5"; mkdir -p "$D/replies"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
printf 'SECRET=1\n' > "$D/proj/.env"
printf 'SECRET=2\n' > "$D/agent-env"
: > "$LEDGER"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts" ".env=$D/agent-env"
start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --cloud --no-review; stop_mock
expect_grep "the child runs deepseek-flash" '"--model","deepseek-flash"' "$D/rounds/runs.jsonl"
expect_grep "the relay sends the key to /anthropic with thinking disabled" '"path":"/anthropic/v1/messages","auth":"Bearer test-key","cloud_thinking":"disabled"' "$D/requests.jsonl"
expect_grep "the money file still lands" 'Math\.abs' "$D/proj/src/money.ts"
expect_eq   "the project's .env was never in the copy, so the agent's write to it does not land" "$(cat "$D/proj/.env")" "SECRET=1"
scenario "cloud agent: an ignored config/ holding .env is rebuilt without it; a secrets/ dir is left out"
D="$TMP/cl6"; mkdir -p "$D/replies"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
mkdir -p "$D/proj/config" "$D/proj/secrets"
printf 'SECRET=1\n' > "$D/proj/config/.env"
printf '{"port": 1}\n' > "$D/proj/config/app.json"
printf '{"db": "pw"}\n' > "$D/proj/secrets/prod.json"
printf 'config/\nnode_modules\n' > "$D/proj/.gitignore"
git -C "$D/proj" init -q && git -C "$D/proj" add -A && git -C "$D/proj" -c user.email=t@t -c user.name=t commit -qm init
printf 'SECRET=2\n' > "$D/agent-env"
: > "$LEDGER"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts" "config/.env=$D/agent-env" "secrets/prod.json=$D/agent-env"
start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --cloud --no-review; stop_mock
expect_grep "the money file still lands" 'Math\.abs' "$D/proj/src/money.ts"
expect_eq   "config/.env was not reachable through a linked config/" "$(cat "$D/proj/config/.env")" "SECRET=1"
expect_eq   "secrets/prod.json was not in the copy" "$(cat "$D/proj/secrets/prod.json")" '{"db": "pw"}'

scenario "cloud agent: a failed flash round moves round 2 to v4-pro"
D="$TMP/cl7"; mkdir -p "$D/replies"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
: > "$LEDGER"
agent_round "$D/rounds" 1 "first try" "src/money.ts=$D/broken.ts"
agent_round "$D/rounds" 2 "fixed" "src/money.ts=$D/good.ts"
start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --cloud --no-review; stop_mock
expect_grep "green on round 2" '^SUMMARY: status=green .*attempts=2 ' "$D/report.txt"
expect_eq   "round 1 on flash, round 2 on v4-pro" "$(grep -o '"--model","deepseek-[a-z0-9-]*"' "$D/rounds/runs.jsonl" | tr '\n' ' ')" '"--model","deepseek-flash" "--model","deepseek-v4-pro" '

scenario "cloud: a payments, auth or migration task is refused -> exit 6 and nothing sent"
D="$TMP/cl8"; fixture "$D"; mkdir -p "$D/replies"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --cloud --no-overflow --ask "Where is the invoice payment recorded?"; stop_mock
expect_eq   "exit code 6" "$(cat "$D/exit")" 6
expect_grep "names the word and says where to run it" 'cloud refused: the task mentions "payment"\. .*Run it on the local model' "$D/report.txt"
expect_eq   "nothing reached DeepSeek" "$(cat "$D/requests.jsonl" 2>/dev/null | wc -l)" 0
D="$TMP/cl9"; fixture "$D"; mkdir -p "$D/replies"
printf 'The book table has author_name.\n' > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --cloud --ask "Which author fields does the book table have?"; stop_mock
expect_eq   "author is not auth: the ask runs" "$(cat "$D/exit")" 0

scenario "cloud: without --no-overflow, a boundary task and a used-up budget go to Haiku instead"
D="$TMP/cl10"; fixture "$D"; agent_bin "$D"; mkdir -p "$D/replies"
agent_round "$D/rounds" 1 "Recorded in src/cart.ts:9."
agent_round "$D/rounds" 2 "Budget answer."
start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_ask "$D" --cloud --ask "Where is the invoice payment recorded?"
expect_eq   "boundary: exit code 0" "$(cat "$D/exit")" 0
expect_grep "boundary: the NOTE names the word" '^NOTE: --cloud refused: the task mentions "payment", which never goes to DeepSeek; ran on Haiku 5\.5\.$' "$D/report.txt"
expect_eq   "boundary: nothing reached DeepSeek" "$(wc -l < "$D/requests.jsonl")" 0
printf '{"ts":"%s","usd":10}\n' "$(ago '1 hour')" > "$LEDGER"
stop_mock; MOCK_BALANCE=7.50 start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_ask "$D" --cloud --ask "q"; stop_mock
expect_grep "budget: the NOTE says DeepSeek is out" '^NOTE: DeepSeek cannot take it \(DeepSeek balance \$7\.50; .* the cloud budget is used up\); ran on Haiku 5\.5\.$' "$D/report.txt"
expect_grep "budget: Haiku answered" '^Budget answer\.$' "$D/report.txt"

scenario "haiku agent: --haiku runs the child on claude-haiku-5-5 with the user's login, through the relay, no Qwen fields"
D="$TMP/hk1"; mkdir -p "$D/replies"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts"
start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_HAIKU_URL="$URL" DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --haiku --no-review; stop_mock
expect_grep "green" '^STATUS: green' "$D/report.txt"
expect_grep "the child runs Haiku" '"--model","claude-haiku-5-5"' "$D/rounds/runs.jsonl"
expect_not_grep "no placeholder key: the child signs in with the user's login" '"ANTHROPIC_API_KEY"' "$D/rounds/runs.jsonl"
expect_grep "the relay passed the request on to Anthropic's path, untouched" '"anthropic":true,.*"thinking":null' "$D/requests.jsonl"
expect_not_grep "not DeepSeek's path" '/anthropic/v1/messages' "$D/requests.jsonl"
expect_grep "the usage log marks it" '"haiku":true,"mode":"agent"' "$DELEGATE_USAGE_LOG"
unset MOCK_MODELS DELEGATE_CLOUD_URL DEEPSEEK_API_KEY

# --- the advisor: DeepSeek coaches a stuck local run (advise, gate failure) ---------------------

export MOCK_MODELS=qwen3.8-27b-delegate,deepseek-flash,deepseek-v4-pro DELEGATE_CLOUD_URL="$URL" DEEPSEEK_API_KEY=test-key

scenario "advisor: a failed local round gets guidance from DeepSeek into round 2"
D="$TMP/ad1"; mkdir -p "$D/replies"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
printf '{"ts":"%s","usd":10}\n' "$(ago '1 hour')" > "$LEDGER"
agent_round "$D/rounds" 1 "first try" "src/money.ts=$D/broken.ts"
agent_round "$D/rounds" 2 "fixed" "src/money.ts=$D/good.ts"
start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review; stop_mock
expect_grep "green on round 2" '^SUMMARY: status=green .*attempts=2 ' "$D/report.txt"
expect_grep "round 2's prompt holds the advice" 'Advice from a senior engineer who read your diff and the errors' "$D/rounds/runs.jsonl"
expect_grep "the report prints the ADVISOR line" '^ADVISOR: gate failure, [0-9]+s$' "$D/report.txt"
expect_grep "the advisor asked over /anthropic, thinking on, with the key" '"path":"/anthropic/v1/messages","auth":"Bearer test-key","cloud_thinking":"enabled"' "$D/requests.jsonl"
expect_grep "the advice brief carries the task, the diff and the errors" 'TASK:.*CHANGED FILES \(diff\):.*CHECK ERRORS:' "$D/requests.jsonl"
expect_grep "the mock's advice text is what round 2 got" 'the errors:\\nok\\nUse it if it fits' "$D/rounds/runs.jsonl"
expect_grep "the relay's own requests never carry the key (the run stayed local)" '^{"anthropic":true,"messages":\[.*\],"thinking":false\}$' "$D/requests.jsonl"
expect_grep "the usage log counts the advice" '"advice":1[,"]' "$DELEGATE_USAGE_LOG"

scenario "advisor: no DeepSeek key -> no advice, the run behaves as before"
D="$TMP/ad2"; mkdir -p "$D/replies"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
printf '{"ts":"%s","usd":10}\n' "$(ago '1 hour')" > "$LEDGER"
agent_round "$D/rounds" 1 "first try" "src/money.ts=$D/broken.ts"
agent_round "$D/rounds" 2 "fixed" "src/money.ts=$D/good.ts"
start_mock "$D/replies" "$D/requests.jsonl"
DEEPSEEK_API_KEY= DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review; stop_mock
expect_grep "green on round 2, as without the advisor" '^SUMMARY: status=green .*attempts=2 ' "$D/report.txt"
expect_not_grep "no ADVISOR line" 'ADVISOR' "$D/report.txt"
expect_not_grep "round 2 got no advice" 'Advice from a senior engineer' "$D/rounds/runs.jsonl"
expect_not_grep "nothing went to DeepSeek's path" '/anthropic/v1/messages' "$D/requests.jsonl"

scenario "advisor: a week's spend over the reserve line refuses --cloud but still advises"
D="$TMP/ad3"; mkdir -p "$D/replies"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
printf '{"ts":"%s","usd":10}\n' "$(ago '1 hour')" > "$LEDGER"
MOCK_BALANCE=8.00 start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLOUD_DAY_USD=5 run_ask "$D" --cloud --no-overflow --ask "q"; stop_mock
expect_eq   "exit code 5" "$(cat "$D/exit")" 5
expect_grep "the refusal says the rest of the week is kept for advice" 'kept for advice' "$D/report.txt"
agent_round "$D/rounds" 1 "first try" "src/money.ts=$D/broken.ts"
agent_round "$D/rounds" 2 "fixed" "src/money.ts=$D/good.ts"
MOCK_BALANCE=7.95 start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLOUD_DAY_USD=5 DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review; stop_mock
expect_grep "advice still runs under the full week's budget" '^ADVISOR: gate failure, [0-9]+s$' "$D/report.txt"
expect_grep "and round 2 got it" 'Advice from a senior engineer who read your diff and the errors' "$D/rounds/runs.jsonl"

# --- the advisor's two other doors: the agent's ask tool, and the relay's /advise ----------------

scenario "advisor mcp: initialize, tools/list and tools/call over stdio, answered through the relay's /advise"
mkdir -p "$TMP/replies-empty"; start_mock "$TMP/replies-empty" "$TMP/mcp-requests.jsonl"
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"ask","arguments":{"question":"why?"}}}' \
  '{"jsonrpc":"2.0","id":4,"method":"no/such"}' \
  > "$TMP/mcp-in.txt"
DELEGATE_ADVISOR_URL="$URL" "$ROOT/scripts/advisor-mcp.ts" < "$TMP/mcp-in.txt" > "$TMP/mcp-out.txt" 2> /dev/null
stop_mock
expect_grep "initialize names the server" '"serverInfo":\{"name":"advisor","version":"1.0.0"\}' "$TMP/mcp-out.txt"
expect_grep "tools/list holds the ask tool" '"name":"ask"' "$TMP/mcp-out.txt"
expect_grep "tools/call returns the advisor's text" 'MOCK ADVICE' "$TMP/mcp-out.txt"
expect_grep "an unknown method is a -32601 error" '"error":\{"code":-32601,"message":"method not found"\}' "$TMP/mcp-out.txt"
expect_eq "the notification got no reply, so four replies for the four ids" "$(wc -l < "$TMP/mcp-out.txt")" "4"

scenario "advisor mcp: no advisor behind the URL -> the tool says so instead of failing"
DELEGATE_ADVISOR_URL=http://127.0.0.1:9 "$ROOT/scripts/advisor-mcp.ts" < <(printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"ask","arguments":{"question":"why?"}}}') > "$TMP/mcp-out2.txt" 2> /dev/null
expect_grep "the tool text says the advisor is not available" 'The advisor is not available; continue on your own.' "$TMP/mcp-out2.txt"

export MOCK_MODELS=qwen3.8-27b-delegate,deepseek-flash,deepseek-v4-pro DELEGATE_CLOUD_URL="$URL" DEEPSEEK_API_KEY=test-key

scenario "advisor mcp: a local run with a DeepSeek key gets the advisor MCP server in the child's argv and prompt"
D="$TMP/ad4"; mkdir -p "$D/replies"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
printf '{"ts":"%s","usd":10}\n' "$(ago '1 hour')" > "$LEDGER"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts"
start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review; stop_mock
expect_grep "green" '^STATUS: green' "$D/report.txt"
expect_grep "the child gets --mcp-config pointing at advisor-mcp.ts" '"--mcp-config","\{\\"mcpServers\\":\{\\"advisor\\":\{\\"command\\".*advisor-mcp\.ts' "$D/rounds/runs.jsonl"
expect_grep "the config points the server at the relay, and the tool is allowed" 'DELEGATE_ADVISOR_URL[^,]*\}\}\}\}","--allowedTools","mcp__advisor__ask"' "$D/rounds/runs.jsonl"
expect_grep "round 1's prompt names the ask tool" 'call mcp__advisor__ask with the exact error and what you tried' "$D/rounds/runs.jsonl"

scenario "advisor mcp: no DeepSeek key -> no --mcp-config, no ask sentence, the run behaves as before"
D="$TMP/ad5"; mkdir -p "$D/replies"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
printf '{"ts":"%s","usd":10}\n' "$(ago '1 hour')" > "$LEDGER"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts"
start_mock "$D/replies" "$D/requests.jsonl"
DEEPSEEK_API_KEY= DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review; stop_mock
expect_grep "green" '^STATUS: green' "$D/report.txt"
expect_not_grep "no --mcp-config" '"--mcp-config"' "$D/rounds/runs.jsonl"
expect_not_grep "no ask sentence in the prompt" 'mcp__advisor__ask' "$D/rounds/runs.jsonl"

unset MOCK_MODELS DELEGATE_CLOUD_URL DEEPSEEK_API_KEY

scenario "overflow: a free lock but a slot busy with another program's request moves the ask on"
D="$TMP/s29f"; fixture "$D"; agent_bin "$D"; mkdir -p "$D/replies"
agent_round "$D/rounds" 1 "Haiku answered past the busy slot."
MOCK_SLOTS_BUSY=1 start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_ask "$D" --ask "q" --lock-wait 0; stop_mock
expect_grep "the NOTE names the foreign request" '^NOTE: the local model was busy with a request from another program, outside the delegate queue; waited 0s; ran on Haiku 5\.5' "$D/report.txt"
expect_grep "Haiku's answer is the report" '^Haiku answered past the busy slot\.$' "$D/report.txt"
expect_eq   "nothing was sent to the busy local model" "$(grep -c chat "$D/requests.jsonl" || true)" 0
expect_eq   "the lock was let go" "$(ls "$DELEGATE_LOCK_DIR"/*.lock 2>/dev/null | wc -l)" 0
D2="$TMP/s29f2"; fixture "$D2"; mkdir -p "$D2/replies"
printf 'Local answer.\n' > "$D2/replies/1.txt"
MOCK_SLOTS_BUSY=1 start_mock "$D2/replies" "$D2/requests.jsonl"
run_ask "$D2" --ask "q" --lock-wait 0 --no-overflow; stop_mock
expect_grep "--no-overflow still queues on the local model" '^Local answer\.$' "$D2/report.txt"

scenario "verify: quoted arguments reach the program whole"
D="$TMP/ag16"; fixture "$D/proj"; agent_bin "$D"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts"
cat > "$D/args.sh" <<'SH'
#!/bin/sh
out=$1
shift
: > "$out"
for a; do printf '%s\n' "$a" >> "$out"; done
exit 0
SH
chmod +x "$D/args.sh"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" "$LOOP" --agent "no-op" --root "$D/proj" --url "$URL" --log "$D/run.log" --no-review \
  --verify "$D/args.sh $D/args.txt -k 'a or b' \"x y\" plain" > "$D/report.txt" 2> "$D/stderr.txt"
echo $? > "$D/exit"; stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "single-quoted word arrives whole" '^a or b$' "$D/args.txt"
expect_grep "double-quoted word arrives whole" '^x y$' "$D/args.txt"
expect_grep "unquoted word arrives whole" '^plain$' "$D/args.txt"
expect_grep "the flag arrives whole" '^-k$' "$D/args.txt"
expect_grep "the gate ran the args.sh program" 'gate=args\.sh' "$D/report.txt"

scenario "look: screenshots get a verdict each; a tall page goes in tiles; FAIL and UNSURE are listed to look at"
if command -v magick >/dev/null; then
D="$TMP/lk1"; fixture "$D"; mkdir -p "$D/replies" "$D/out" "$D/good"
magick -size 300x200 xc:white "$D/out/home.png"
magick -size 300x200 xc:'#eeeeee' "$D/out/plan.png"
magick -size 200x500 xc:white "$D/out/tall.png"
cp "$D/out/home.png" "$D/good/home.png"
printf 'PASS\n' > "$D/replies/1.txt"
printf 'FAIL\n- the heading is cut off (top left)\n' > "$D/replies/2.txt"
printf 'Looks fine overall.\n' > "$D/replies/3.txt"
MOCK_MODELS="some-text-model,qwen4-35b" start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_VISION_MODEL=qwen4-35b run_ask "$D" --image "$D/out/home.png" --image "$D/out/plan.png" --image "$D/out/tall.png" --ask "The home page must show the book card."; stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "the PASS image is only counted, not printed" '^=== image 2/3: .*/out/plan\.png ===$' "$D/report.txt"
expect_grep "the FAIL keeps its problem line" '^- the heading is cut off \(top left\)$' "$D/report.txt"
expect_grep "no verdict word is UNSURE, with the answer quoted" '^- the model did not give a verdict; its answer: Looks fine overall\.$' "$D/report.txt"
expect_grep "counts" '^LOOK: 3 image\(s\): 1 PASS, 1 FAIL, 1 UNSURE, 0 unchanged, 0 not checked\.$' "$D/report.txt"
expect_grep "the caller looks at FAIL and UNSURE only" '^LOOK YOURSELF: .*/out/plan\.png .*/out/tall\.png$' "$D/report.txt"
expect_grep "STATUS answered" '^STATUS: answered — 3 image\(s\) checked on qwen4-35b' "$D/report.txt"
expect_grep "the vision entry got the image and the check" '"model":"qwen4-35b".*image_url.*The home page must show the book card' "$D/requests.jsonl"
expect_eq   "the tall page went as 4 tiles in one request" "$(tail -1 "$D/requests.jsonl" | grep -o 'data:image/png;base64' | wc -l)" 4
expect_grep "the usage log has a look line" '"mode":"look".*"images":3,"pass":1,"fail":1,"unsure":1' "$DELEGATE_USAGE_LOG"
D2="$TMP/lk2"; fixture "$D2"; mkdir -p "$D2/replies"
printf 'PASS\n' > "$D2/replies/1.txt"
MOCK_MODELS="some-text-model,qwen3.8-27b-delegate" start_mock "$D2/replies" "$D2/requests.jsonl"
run_ask "$D2" --image "$D/out/home.png" --image "$D/out/plan.png" --baseline "$D/good" --ask "q"; stop_mock
expect_grep "with no vision model set, look uses the text model (DELEGATE_MODEL)" '"model":"qwen3\.8-27b-delegate"' "$D2/requests.jsonl"
expect_grep "an image identical to the baseline is UNCHANGED" '^LOOK: 2 image\(s\): 1 PASS, 0 FAIL, 0 UNSURE, 1 unchanged, 0 not checked\.$' "$D2/report.txt"
expect_eq   "and costs no model call" "$(wc -l < "$D2/requests.jsonl")" 1
D3="$TMP/lk3"; fixture "$D3"; agent_bin "$D3"
agent_round "$D3/rounds" 1 "FAIL
- overlap (top)"
DELEGATE_CLAUDE_BIN="$D3/claude" run_ask "$D3" --image "$D/out/home.png" --cloud --ask "q"
expect_grep "--cloud with images goes to Haiku and says why" '^NOTE: --cloud with images; DeepSeek cannot see images; ran on Haiku 5\.5\.$' "$D3/report.txt"
expect_grep "Haiku's verdict is used" '^- overlap \(top\)$' "$D3/report.txt"
expect_grep "Haiku reads the image with Read only" '"--model","claude-haiku-5-5","--tools","Read"' "$D3/rounds/runs.jsonl"
expect_grep "the look child turns hooks off, so plugin rulesets stay out of its turns" '"--settings",".*disableAllHooks.*","--model","claude-haiku-5-5"' "$D3/rounds/runs.jsonl"
expect_not_grep "and its prompt is on stdin, not in argv" '"--","Use the Read tool' "$D3/rounds/runs.jsonl"
expect_grep "the look prompt arrives on stdin" '"stdin":"Use the Read tool' "$D3/rounds/runs.jsonl"
run_ask "$D3" --image "$D/out/home.png"
expect_eq   "--image without --ask is refused" "$(cat "$D3/exit")" 4
run_ask "$D3" --image "$D3/src/cart.ts" --ask "q"
expect_eq   "a non-image file is refused" "$(cat "$D3/exit")" 4
else
  echo "    skip (no ImageMagick)"
fi

scenario "handoff: a failed local run's findings go to the next --haiku run on a similar task; green clears them"
D="$TMP/ho1"; mkdir -p "$D/replies"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
rm -rf "$(dirname "$DELEGATE_USAGE_LOG")/handoff"
agent_round "$D/rounds" 1 "I changed formatCents in src/money.ts; the type is wrong." "src/money.ts=$D/broken.ts"
start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review --max-retries 0; stop_mock
expect_grep "the local run failed" '^STATUS: failed' "$D/report.txt"
expect_eq   "it left one handoff file" "$(ls "$(dirname "$DELEGATE_USAGE_LOG")/handoff" 2>/dev/null | wc -l)" 1
expect_grep "with the task, the changed file and its last message" '"task":"Create src/money.ts exporting formatCents\.".*"changed":\[\{"path":"src/money.ts".*"reply":"I changed formatCents' "$(dirname "$DELEGATE_USAGE_LOG")"/handoff/*.json
D2="$TMP/ho2"; mkdir -p "$D2/replies"; agent_bin "$D2"
cat > "$D2/spec.json" <<JSON
{ "root": "$D/proj", "agent": "Create src/money.ts exporting formatCents, and make the type right.",
  "assert": ["export function formatCents(cents: number): string"] }
JSON
agent_round "$D2/rounds" 1 "done" "src/money.ts=$D2/good.ts"
start_mock "$D2/replies" "$D2/requests.jsonl"
DELEGATE_HAIKU_URL="$URL" DELEGATE_CLAUDE_BIN="$D2/claude" run_loop "$D2" --haiku --no-review; stop_mock
expect_grep "the Haiku run says it got the notes" '^NOTE: gave this run what the failed local run at [0-9]{2}:[0-9]{2} found \(0 files read, 1 changed\)\.$' "$D2/report.txt"
expect_grep "its task carries them" 'Notes from an earlier attempt at this task by a smaller model.*Files it changed \(not applied\):.*src/money.ts.*Its last message:.*I changed formatCents' "$D2/rounds/runs.jsonl"
expect_grep "and it went green" '^STATUS: green' "$D2/report.txt"
expect_eq   "green cleared the handoff" "$(ls "$(dirname "$DELEGATE_USAGE_LOG")/handoff" 2>/dev/null | wc -l)" 0
D3="$TMP/ho3"; mkdir -p "$D3/replies"; fixture "$D3/proj"; agent_bin "$D3"; agent_spec "$D3"
agent_round "$D3/rounds" 1 "I tried." "src/money.ts=$D3/broken.ts"
start_mock "$D3/replies" "$D3/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D3/claude" run_loop "$D3" --no-review --max-retries 0; stop_mock
D4="$TMP/ho4"; mkdir -p "$D4/replies"; agent_bin "$D4"
cat > "$D4/spec.json" <<JSON
{ "root": "$D3/proj", "agent": "Rename the header component and update every import of it." }
JSON
agent_round "$D4/rounds" 1 "done"
start_mock "$D4/replies" "$D4/requests.jsonl"
DELEGATE_HAIKU_URL="$URL" DELEGATE_CLAUDE_BIN="$D4/claude" run_loop "$D4" --haiku --no-review; stop_mock
expect_not_grep "an unrelated task gets no notes" '^NOTE: gave this run' "$D4/report.txt"
expect_not_grep "and its task carries none" 'Notes from an earlier attempt' "$D4/rounds/runs.jsonl"
rm -rf "$(dirname "$DELEGATE_USAGE_LOG")/handoff"

scenario "fallback: a failed local agent run runs once more on Haiku in the same call, with its findings"
D="$TMP/fb1"; mkdir -p "$D/replies"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "I changed formatCents in src/money.ts; the type is wrong." "src/money.ts=$D/broken.ts"
agent_round "$D/rounds" 2 "done" "src/money.ts=$D/good.ts"
start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_NO_FALLBACK= DELEGATE_HAIKU_URL="$URL" DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review --max-retries 0; stop_mock
expect_grep "the local run failed first" '^STATUS: failed' "$D/report.txt"
expect_grep "the NOTE says why it ran again and where" '^NOTE: the local run failed \(retries exhausted\), so the same task ran again in this call, [0-9]+s limit; ran on Haiku 5\.5 ' "$D/report.txt"
expect_grep "the second run got the local run's notes" '^NOTE: gave this run what the failed local run at ' "$D/report.txt"
expect_grep "the second child is Haiku" '"--model","claude-haiku-5-5"' "$D/rounds/runs.jsonl"
expect_eq   "the last STATUS is green" "$(grep '^STATUS:' "$D/report.txt" | tail -1 | cut -c1-13)" "STATUS: green"
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "the change landed" 'export function formatCents' "$D/proj/src/money.ts"
expect_grep "the usage log has the Haiku run with the reason" '"haiku":true,"overflow":"the local run failed \(retries exhausted\)' "$DELEGATE_USAGE_LOG"
D="$TMP/fb2"; mkdir -p "$D/replies"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "I tried." "src/money.ts=$D/broken.ts"
start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_NO_FALLBACK= DELEGATE_HAIKU_URL="$URL" DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review --max-retries 0 --no-fallback; stop_mock
expect_not_grep "--no-fallback: no second run" 'second run' "$D/report.txt"
expect_eq   "and exit code 2" "$(cat "$D/exit")" 2
expect_eq   "and its FIX line prints as before" "$(grep -c '^FIX:' "$D/report.txt")" 1
expect_not_grep "a green second run: the failed run's FIX and errors stay out of the report" '^FIX:|^--- last errors ---' "$TMP/fb1/report.txt"
expect_grep "but they are in the log" 'held back \(a second run may follow\):' "$TMP/fb1/run.log"
D="$TMP/fb3"; mkdir -p "$D/replies"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "I tried." "src/money.ts=$D/broken.ts"
agent_round "$D/rounds" 2 "I tried again." "src/money.ts=$D/broken.ts"
start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_NO_FALLBACK= DELEGATE_HAIKU_URL="$URL" DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review --max-retries 0; stop_mock
expect_eq   "a failed second run: exit code 2" "$(cat "$D/exit")" 2
expect_eq   "two STATUS: failed lines" "$(grep -c '^STATUS: failed' "$D/report.txt")" 2
expect_eq   "one FIX, the second run's" "$(grep -c '^FIX:' "$D/report.txt")" 1
expect_eq   "one errors block" "$(grep -c '^--- last errors ---' "$D/report.txt")" 1

scenario "fallback: a local ask with no answer runs once more on Haiku in the same call"
D="$TMP/fb4"; fixture "$D"; agent_bin "$D"; mkdir -p "$D/replies"; : > "$D/replies/1.txt"
agent_round "$D/rounds" 1 "Haiku answer."
start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_NO_FALLBACK= DELEGATE_CLAUDE_BIN="$D/claude" run_ask "$D" --ask "q" --max-turns 1; stop_mock
expect_grep "the local ask failed first" '^STATUS: failed — no answer after 1 turn' "$D/report.txt"
expect_grep "the NOTE says why and where" '^NOTE: the local ask failed, so the same question ran again in this call, [0-9]+s limit; ran on Haiku 5\.5 ' "$D/report.txt"
expect_grep "Haiku's answer is printed" '^Haiku answer\.$' "$D/report.txt"
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
D="$TMP/fb5"; fixture "$D"; agent_bin "$D"; mkdir -p "$D/replies"; : > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_NO_FALLBACK= DELEGATE_CLAUDE_BIN="$D/claude" run_ask "$D" --ask "q" --max-turns 1 --no-fallback; stop_mock
expect_not_grep "--no-fallback: the ask stops there" 'second run' "$D/report.txt"
"$LOOP" --stats > "$D/stats.txt" 2>&1
expect_grep "--stats counts the agent second runs" '^agent: [0-9]+ local run\(s\), [0-9]+ failed; 2 second run\(s\), 1 green \(50%\), [0-9]+s median$' "$D/stats.txt"
expect_grep "and the ask second run" '^ask: [0-9]+ local run\(s\), [0-9]+ failed; 1 second run\(s\), 1 answered \(100%\), [0-9]+s median$' "$D/stats.txt"
expect_eq   "exit code 2" "$(cat "$D/exit")" 2
rm -rf "$(dirname "$DELEGATE_USAGE_LOG")/handoff"

scenario "haiku ask: hooks off, prompt on stdin (a 200 KB input does not hit E2BIG), a long answer is cut and logged"
D="$TMP/hk9"; fixture "$D"; agent_bin "$D"
agent_round "$D/rounds" 1 "$(for i in $(seq 1 2000); do echo "line number $i of the answer"; done)"
head -c 200000 /dev/zero | tr '\0' x | DELEGATE_CLAUDE_BIN="$D/claude" run_ask "$D" --haiku --stdin --ask "Summarise the input."
expect_eq   "exit code 0 with a 200 KB input" "$(cat "$D/exit")" 0
expect_grep "the ask child turns hooks off" '"--settings",".*disableAllHooks.*","--model","claude-haiku-5-5"' "$D/rounds/runs.jsonl"
expect_not_grep "the question is not in argv" '"--","Summarise' "$D/rounds/runs.jsonl"
expect_grep "the question arrives on stdin, whole" '"stdinChars":2[0-9]{5},"stdin":"Summarise the input\.' "$D/rounds/runs.jsonl"
expect_grep "the answer is cut at a line end" '^line number [0-9]+ of the answer$' "$D/report.txt"
expect_eq   "no half line at the cut" "$(grep -c '^line' "$D/report.txt")" "$(grep -c '^line number [0-9]* of the answer$' "$D/report.txt")"
expect_not_grep "the last line is not in the report" '^line number 2000 of the answer$' "$D/report.txt"
expect_grep "the cut gets the WARNING" '^WARNING: the answer was cut off at 2000 tokens; re-ask with --max-tokens 8000' "$D/report.txt"
expect_grep "the usage line says truncated" '"mode":"ask".*"truncated":true' <(tail -n 1 "$DELEGATE_USAGE_LOG")
D2="$TMP/hk10"; fixture "$D2"; agent_bin "$D2"
agent_round "$D2/rounds" 1 "$(for i in $(seq 1 2000); do echo "line number $i of the answer"; done)"
DELEGATE_CLAUDE_BIN="$D2/claude" run_ask "$D2" --haiku --max-tokens 20000 --ask "q"
expect_grep "--max-tokens raises the Haiku cap: the last line is there" '^line number 2000 of the answer$' "$D2/report.txt"
expect_not_grep "and no cut warning" '^WARNING: the answer was cut off' "$D2/report.txt"
expect_not_grep "usage line without truncated" '"truncated"' <(tail -n 1 "$DELEGATE_USAGE_LOG")
D3="$TMP/hk11"; fixture "$D3"; agent_bin "$D3"
agent_round "$D3/rounds" 1 $'Found part.\nNOT FOUND: the retry code'
DELEGATE_CLAUDE_BIN="$D3/claude" run_ask "$D3" --haiku --ask "q"
expect_grep "usage line says notFound" '"mode":"ask".*"notFound":true' <(tail -n 1 "$DELEGATE_USAGE_LOG")
expect_not_grep "and no truncated key" '"truncated"' <(tail -n 1 "$DELEGATE_USAGE_LOG")

scenario "overflow ETA: an agent behind a fresh agent run moves on at once; behind one near its end it waits; an ask behind a fresh ask waits; a look is not depth-skipped"
D="$TMP/eta1"; fixture "$D/proj"; agent_bin "$D"; mkdir -p "$D/replies" "$DELEGATE_LOCK_DIR"
cat > "$D/spec.json" <<JSON
{ "root": "$D/proj", "agent": "In src/cart.ts make remove compare the other way round." }
JSON
sed 's/return this.lines.length < before;/return before > this.lines.length;/' "$D/proj/src/cart.ts" > "$D/cart2.ts"
agent_round "$D/rounds" 1 "src/cart.ts: remove compares the other way" "src/cart.ts=$D/cart2.ts"
printf 'OK\n' > "$D/replies/1.txt"
LOCKF="$DELEGATE_LOCK_DIR/127.0.0.1_$PORT.lock"
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
bash -c 'exec -a delegate-loop-holder sleep 60' & HOLDER=$!
sleep 0.2
printf '{"pid":%d,"mode":"agent","root":"/busy","started":"%s","expect":200}' "$HOLDER" "$NOW" > "$LOCKF"
start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" CLAUDE_CODE_SESSION_ID=abcdef1234567 run_loop "$D"
rm -f "$LOCKF"; stop_mock
expect_grep "an agent behind a fresh agent run (ETA 200 s > 120 s) overflows with waited 0 s" '^NOTE: the local model was busy \(agent on /busy; waited 0s\)' "$D/report.txt"
expect_grep "the usage line has the ETA, runs ahead (holder included) and the holder's mode" '"eta":(19[0-9]|200),"ahead":1,"holderMode":"agent"' "$DELEGATE_USAGE_LOG"
LATE=$(date -u -d '170 seconds ago' +%Y-%m-%dT%H:%M:%SZ)
printf '{"pid":%d,"mode":"agent","root":"/busy","started":"%s","expect":200}' "$HOLDER" "$LATE" > "$LOCKF"
D2="$TMP/eta2"; fixture "$D2/proj"; agent_bin "$D2"; mkdir -p "$D2/replies"
cat > "$D2/spec.json" <<JSON
{ "root": "$D2/proj", "agent": "In src/cart.ts make remove compare the other way round." }
JSON
sed 's/return this.lines.length < before;/return before > this.lines.length;/' "$D2/proj/src/cart.ts" > "$D2/cart2.ts"
agent_round "$D2/rounds" 1 "src/cart.ts: remove compares the other way" "src/cart.ts=$D2/cart2.ts"
printf 'OK\n' > "$D2/replies/1.txt"
start_mock "$D2/replies" "$D2/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D2/claude" run_loop "$D2" &
RUN=$!
sleep 3
kill "$HOLDER" 2>/dev/null; wait "$HOLDER" 2>/dev/null; rm -f "$LOCKF"
wait "$RUN"; stop_mock
expect_grep "an agent behind an agent run that started 170 s ago (ETA 30 s) waits" '^waiting: another delegate-loop run \(pid [0-9]+, agent on /busy' "$D2/run.log"
expect_not_grep "and does not overflow" 'NOTE: the local model was busy' "$D2/report.txt"
expect_grep "it ran on the GPU after the wait" '^SUMMARY: status=green' "$D2/report.txt"
D3="$TMP/eta3"; fixture "$D3"; mkdir -p "$D3/replies"
printf 'Answer.\n' > "$D3/replies/1.txt"
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
bash -c 'exec -a delegate-loop-holder sleep 60' & HOLDER=$!
sleep 0.2
printf '{"pid":%d,"mode":"ask","root":"/busy","started":"%s","expect":90}' "$HOLDER" "$NOW" > "$LOCKF"
start_mock "$D3/replies" "$D3/requests.jsonl"
CLAUDE_CODE_SESSION_ID=abcdef1234567 run_ask "$D3" --ask "q" &
RUN=$!
sleep 3
cat "$LOCKF".queue/* > "$D3/ticket.json" 2>/dev/null
kill "$HOLDER" 2>/dev/null; wait "$HOLDER" 2>/dev/null; rm -f "$LOCKF"
wait "$RUN"; stop_mock
expect_grep "an ask behind one fresh ask (ETA 90 s <= 150 s) waits, then answers locally" '^Answer\.$' "$D3/report.txt"
expect_not_grep "no overflow NOTE" 'NOTE: the local model was busy' "$D3/report.txt"
expect_grep "the waiter's ticket carries expect and caller" '"expect":90,"caller":"abcdef12"' "$D3/ticket.json"
D4="$TMP/eta4"; fixture "$D4"; printf 'x' > "$D4/shot.png"
bash -c 'exec -a delegate-loop-holder sleep 60' & HOLDER=$!
sleep 0.2
mkdir -p "$LOCKF.queue"
for i in 1 2 3; do printf '{"pid":%d,"mode":"ask","root":"/busy","started":"%s","expect":5}' "$HOLDER" "$NOW" > "$LOCKF.queue/10000000000000$i-$HOLDER"; done
"$LOOP" --root "$D4" --url "$URL" --log "$D4/run.log" --image "$D4/shot.png" --ask "q" --lock-wait 60 > "$D4/report.txt" 2>&1 &
RUN=$!
sleep 3
kill "$RUN" 2>/dev/null; wait "$RUN" 2>/dev/null
kill "$HOLDER" 2>/dev/null; wait "$HOLDER" 2>/dev/null; rm -rf "$LOCKF" "$LOCKF.queue"
expect_grep "a look behind 3 short tickets is not depth-skipped: it queued" '^waiting: 3 earlier run\(s\) are queued' "$D4/run.log"
expect_not_grep "and did not overflow" 'NOTE: the local model was busy' "$D4/report.txt"

scenario "quoted ranges: wantsText adds the rule on every backend; a range prints exactly its lines; the cap names the rest"
D="$TMP/qr1"; fixture "$D"; mkdir -p "$D/replies"; seq 1 500 | sed 's/^/line /' > "$D/big.txt"
printf 'Cart class: src/cart.ts:3-6\nRest: src/cart.ts:5\xe2\x80\x938 and src/cart.ts:32\n' > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"
run_ask "$D" --ask "Quote the Cart class in full."; stop_mock
expect_eq   "overlapping ranges (hyphen and en dash) print once as 3-8" "$(grep -c '^--- ' "$D/report.txt")" 1
expect_eq   "the range prints exactly its lines" "$(sed -n '/^--- src\/cart\.ts:3-8 ---$/{n;N;N;N;N;N;p}' "$D/report.txt")" "$(awk 'NR>=3&&NR<=8{printf "%s%d\t%s", (NR>3?"\n":""), NR, $0}' "$D/src/cart.ts")"
expect_not_grep "a single line cite is not printed without --cite-lines" '^--- src/cart\.ts:32' "$D/report.txt"
expect_grep "the system prompt carries the rule" 'Never type out code or file text\. For each piece of text the question asks for, give its location as path:start-end' "$D/requests.jsonl"
expect_grep "the usage line counts the printed lines" '"quoted":6,' <(tail -n 1 "$DELEGATE_USAGE_LOG")
printf 'The file is big.txt:1-500\n' > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"
run_ask "$D" --ask "Print big.txt in full."; stop_mock
expect_eq   "400 lines are printed" "$(grep -cE $'^[0-9]+\tline [0-9]+$' "$D/report.txt")" 400
expect_grep "the cap line names the rest" '^NOT PRINTED \(cap 400 lines\): big\.txt:401-500\. Read those ranges yourself \(offset/limit\)\.$' "$D/report.txt"
D2="$TMP/qr2"; fixture "$D2"; mkdir -p "$D2/replies"
printf 'Fine.\n' > "$D2/replies/1.txt"
for q in "Print src/lib/planView.ts in full with line numbers" "Quote verbatim the full contents of core/json/Json.kt" "quote the nameOf definition"; do
  start_mock "$D2/replies" "$D2/requests.jsonl"; run_ask "$D2" --ask "$q"; stop_mock
  expect_grep "wantsText: $q" 'Never type out code or file text' "$D2/requests.jsonl"
done
for q in "the quote sheet and the quote list pages" "Where is the invoice total computed?"; do
  start_mock "$D2/replies" "$D2/requests.jsonl"; run_ask "$D2" --ask "$q"; stop_mock
  expect_not_grep "not wantsText: $q" 'Never type out code or file text' "$D2/requests.jsonl"
done
start_mock "$D2/replies" "$D2/requests.jsonl"; run_ask "$D2" --ask "Where is the cart total?" --cite-lines 2; stop_mock
expect_grep "--cite-lines adds the rule too" 'Never type out code or file text' "$D2/requests.jsonl"
D3="$TMP/qr3"; fixture "$D3"; agent_bin "$D3"
agent_round "$D3/rounds" 1 "Cart class: src/cart.ts:3-4"
DELEGATE_CLAUDE_BIN="$D3/claude" run_ask "$D3" --haiku --ask "Quote the Cart class in full."
expect_grep "Haiku gets the rule in its system prompt" 'Never type out code or file text' "$D3/rounds/runs.jsonl"
expect_grep "and its range is printed" $'^3\t' "$D3/report.txt"

scenario "audit fixes: lock took time, secret cites, cite merge, Haiku cut keeps NOT FOUND, ask waits then moves on, grep -- path, wantsText"
# F1: started 300 s ago but took the lock just now: the ETA counts from took
D="$TMP/au1"; fixture "$D/proj"; agent_bin "$D"; mkdir -p "$D/replies" "$DELEGATE_LOCK_DIR"
cat > "$D/spec.json" <<JSON
{ "root": "$D/proj", "agent": "In src/cart.ts make remove compare the other way round." }
JSON
sed 's/return this.lines.length < before;/return before > this.lines.length;/' "$D/proj/src/cart.ts" > "$D/cart2.ts"
agent_round "$D/rounds" 1 "src/cart.ts: remove compares the other way" "src/cart.ts=$D/cart2.ts"
printf 'OK\n' > "$D/replies/1.txt"
LOCKF="$DELEGATE_LOCK_DIR/127.0.0.1_$PORT.lock"
OLD=$(date -u -d '300 seconds ago' +%Y-%m-%dT%H:%M:%SZ); NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
bash -c 'exec -a delegate-loop-holder sleep 60' & HOLDER=$!
sleep 0.2
printf '{"pid":%d,"mode":"agent","root":"/busy","started":"%s","took":"%s","expect":200}' "$HOLDER" "$OLD" "$NOW" > "$LOCKF"
start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D"
rm -f "$LOCKF"; stop_mock; kill "$HOLDER" 2>/dev/null; wait "$HOLDER" 2>/dev/null
expect_grep "took just now (started 300 s ago): the agent overflows at once" '^NOTE: the local model was busy \(agent on /busy; waited 0s\)' "$D/report.txt"
expect_grep "ETA near 200" '"eta":(19[0-9]|200),"ahead":1' "$DELEGATE_USAGE_LOG"
# F2 + F3 + F5
D="$TMP/au2"; fixture "$D"; mkdir -p "$D/replies" "$D/cfg" "$D/app"
printf 'SECRET_TOKEN=abc123\nline2\n' > "$D/app/.env.local"
ln -s app/.env.local "$D/notes.txt"; printf '{"k":"SECRETJSON"}\n' > "$D/cfg/credentials.json"
printf 'See app/.env.local:1-2 and notes.txt:1-2 and cfg/credentials.json:1-1 and src/cart.ts:5-8\n' > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "Where is the token?" --cite-lines 1; stop_mock
expect_grep "secret range cite is refused" '^app/\.env\.local: not printed \(secret file\)$' "$D/report.txt"
expect_grep "symlink to a secret is refused" '^notes\.txt: not printed \(secret file\)$' "$D/report.txt"
expect_grep "credentials dir is refused" '^cfg/credentials\.json: not printed \(secret file\)$' "$D/report.txt"
expect_not_grep "no secret content" 'abc123|SECRETJSON' "$D/report.txt"
expect_grep "a normal range still prints" '^--- src/cart\.ts:5-8 ---$' "$D/report.txt"
printf 'Lines src/cart.ts:10 and src/cart.ts:8-12\n' > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "Where?" --cite-lines 2; stop_mock
expect_eq "overlapping single and range cites print each line once" "$(grep -cE $'^(8|9|10|11|12)\t' "$D/report.txt")" 5
expect_eq "and one block" "$(grep -c '^--- ' "$D/report.txt")" 1
printf 'Cites a.txt:1-3 b.txt:1-3 c.txt:1-3 d.txt:1-3 e.txt:1-3 f.txt:1-3 g.txt:1-3 h.txt:1-3 i.txt:5 j.txt:1-2\n' > "$D/replies/1.txt"
for f in a b c d e f g h i j; do seq 1 9 > "$D/$f.txt"; done
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "Where?" --cite-lines 1; stop_mock
expect_grep "cites past the 8-cite limit are named" '^NOT PRINTED \(cap 8 cites\): i\.txt:5, j\.txt:1-2\.' "$D/report.txt"
for i in $(seq 1 30); do printf 'row %d %s\n' "$i" "$(head -c 1000 /dev/zero | tr '\0' y)"; done > "$D/wide.txt"
printf 'wide.txt:1-30\n' > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "Print wide.txt in full."; stop_mock
expect_grep "the char cap is named when it is the one hit" '^NOT PRINTED \(cap 24,000 chars\): wide\.txt:' "$D/report.txt"
# F4
D="$TMP/au3"; fixture "$D"; agent_bin "$D"
agent_round "$D/rounds" 1 "$(for i in $(seq 1 2000); do echo "line number $i of the answer"; done; echo 'NOT FOUND: the retry code')"
DELEGATE_CLAUDE_BIN="$D/claude" run_ask "$D" --haiku --ask "q"
expect_grep "the cut keeps the NOT FOUND line" '^NOT FOUND: the retry code$' "$D/report.txt"
expect_grep "and the not-found WARNING" '^WARNING: not found: the retry code\.' "$D/report.txt"
expect_grep "and the cut WARNING" '^WARNING: the answer was cut off' "$D/report.txt"
expect_grep "usage logs both flags" '"truncated":true.*"notFound":true|"notFound":true.*"truncated":true' <(tail -n 1 "$DELEGATE_USAGE_LOG")
# F6a: an ask waits a few seconds, then moves on
D="$TMP/au4"; fixture "$D"; agent_bin "$D"
agent_round "$D/rounds" 1 "Haiku answer."
bash -c 'exec -a delegate-loop-holder sleep 60' & HOLDER=$!
sleep 0.2
printf '{"pid":%d,"mode":"ask","root":"/busy","started":"%s","expect":1}' "$HOLDER" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$LOCKF"
DELEGATE_CLAUDE_BIN="$D/claude" run_ask "$D" --lock-wait 33 --ask "q"
kill "$HOLDER" 2>/dev/null; wait "$HOLDER" 2>/dev/null; rm -rf "$LOCKF" "$LOCKF.queue"
expect_grep "an ask that could wait waited a few seconds, then moved on" '^NOTE: the local model was busy \(ask on /busy; waited [1-9][0-9]*s\)' "$D/report.txt"
# F6b: a file named -x.ts is searched, not taken as an option
D="$TMP/au5"; fixture "$D"; mkdir -p "$D/replies"
printf 'const dashMarker = 1;\n' > "$D/-x.ts"
printf '[{"name":"grep","arguments":{"pattern":"dashMarker","path":"-x.ts"}}]\n' > "$D/replies/1.tool.json"
printf 'Found it.\n' > "$D/replies/2.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "Where is dashMarker?"; stop_mock
expect_grep "grep searched -x.ts" '"role":"tool","tool_call_id":"mock_1_0","content":"[^"]*dashMarker' "$D/requests.jsonl"
# F7
D="$TMP/au6"; fixture "$D"; mkdir -p "$D/replies"; printf 'Fine.\n' > "$D/replies/1.txt"
for q in "Do not quote the code, just say where the total is computed" "Explain in full detail how login works"; do
  start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "$q"; stop_mock
  expect_not_grep "not wantsText: $q" 'Never type out code or file text' "$D/requests.jsonl"
done
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "Show config.go RelayIdentity function in full"; stop_mock
expect_grep "wantsText: Show config.go RelayIdentity function in full" 'Never type out code or file text' "$D/requests.jsonl"

# --- long ask answers are shortened; a failing local entry cools down -----------

LONG_ANSWER=$(for i in $(seq 1 40); do printf 'Point %s: totalLabel() in src/cart.ts:32 formats the cart total as dollars, and this sentence pads the answer.\n' "$i"; done)

scenario "ask: a long answer is shortened by one more call that keeps every path:line"
D="$TMP/cd1"; fixture "$D"; mkdir -p "$D/replies"
printf '%s\n' "$LONG_ANSWER" > "$D/replies/1.txt"
printf 'totalLabel() formats the cart total as dollars (src/cart.ts:32).\n' > "$D/replies/2.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "Where is totalLabel?"; stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "the short answer is printed" '^totalLabel\(\) formats the cart total as dollars \(src/cart\.ts:32\)\.$' "$D/report.txt"
expect_not_grep "the long one is not" '^Point 1:' "$D/report.txt"
expect_eq   "two model calls" "$(wc -l < "$D/requests.jsonl")" 2
expect_grep "the shortening call carries the answer, thinking off, no tools" '"thinking":false,"messages":\[\{"role":"system","content":"You shorten an answer.*Point 40:.*"tools":0' "$D/requests.jsonl"
expect_grep "usage log: printed size and the size before" '"answerChars":6[0-9],"condensedFrom":[0-9]{4}' "$DELEGATE_USAGE_LOG"

scenario "ask: a shortened answer that drops a path:line is thrown away"
D="$TMP/cd2"; fixture "$D"; mkdir -p "$D/replies"
printf '%s\n' "$LONG_ANSWER" > "$D/replies/1.txt"
printf 'totalLabel() formats the cart total as dollars.\n' > "$D/replies/2.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "Where is totalLabel?"; stop_mock
expect_grep "the original answer is printed" '^Point 40: totalLabel' "$D/report.txt"
expect_eq   "after one shortening try" "$(wc -l < "$D/requests.jsonl")" 2

scenario "ask: --max-tokens means the caller wants the long form: no shortening"
D="$TMP/cd3"; fixture "$D"; mkdir -p "$D/replies"
printf '%s\n' "$LONG_ANSWER" > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --max-tokens 8000 --ask "Where is totalLabel?"; stop_mock
expect_grep "the long answer is printed" '^Point 40: totalLabel' "$D/report.txt"
expect_eq   "one model call" "$(wc -l < "$D/requests.jsonl")" 1

scenario "ask: three server failures cool the local entry down; the next ask skips it; a good run clears it"
D="$TMP/cd4"; fixture "$D"; mkdir -p "$D/replies"
for n in 1 2 3; do printf 'upstream command exited prematurely\n' > "$D/replies/$n.error.txt"; done
start_mock "$D/replies" "$D/requests.jsonl"
for n in 1 2 3; do run_ask "$D" --ask "Where is totalLabel?"; done
expect_grep "a server failure is a failed ask" '^STATUS: failed — model server request failed' "$D/report.txt"
before=$(wc -l < "$D/requests.jsonl")
run_ask "$D" --ask "Where is totalLabel?"
expect_grep "the fourth ask says why it skipped the local model" '^NOTE: the local model \(qwen3\.8-27b-delegate\) failed 3 times in the last 10 min, so it is skipped until [0-9]{2}:[0-9]{2}; ran on Haiku 5\.5' "$D/report.txt"
expect_eq   "and sent the local server nothing" "$(wc -l < "$D/requests.jsonl")" "$before"
run_ask "$D" --no-overflow --ask "Where is totalLabel?"
expect_not_grep "--no-overflow still uses the local model" '^NOTE: the local model' "$D/report.txt"
expect_grep "and its good answer" '^STATUS: answered' "$D/report.txt"
expect_eq   "clears the entry" "$(jq -c '.["qwen3.8-27b-delegate"]' "$TMP/local-health.json")" null
stop_mock

scenario "ask: two recent failures do not trip the cooldown; a good answer clears them"
D="$TMP/cd5"; fixture "$D"; mkdir -p "$D/replies"
for n in 1 2 3; do printf 'fine\n' > "$D/replies/$n.txt"; done
printf '{"qwen3.8-27b-delegate":[%s,%s]}' "$(($(date +%s)*1000-60000))" "$(($(date +%s)*1000-30000))" > "$TMP/local-health.json"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "Where is totalLabel?"; stop_mock
expect_not_grep "two failures do not trip it" '^NOTE: the local model' "$D/report.txt"
expect_eq   "and a good answer clears them" "$(jq -c '.["qwen3.8-27b-delegate"]' "$TMP/local-health.json")" null

scenario "look: a failing local vision entry hands the image to Haiku in the same call"
if command -v magick >/dev/null; then
D="$TMP/cd6"; fixture "$D"; agent_bin "$D"; mkdir -p "$D/replies" "$D/out"
magick -size 300x200 xc:white "$D/out/home.png"
printf 'model failed to load\n' > "$D/replies/1.error.txt"; printf 'model failed to load\n' > "$D/replies/2.error.txt"
agent_round "$D/rounds" 1 "PASS"
MOCK_MODELS="some-text-model,qwen4-35b" start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_VISION_MODEL=qwen4-35b DELEGATE_NO_FALLBACK= DELEGATE_CLAUDE_BIN="$D/claude" run_ask "$D" --image "$D/out/home.png" --ask "q"; stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "it says why it moved" '^NOTE: the local vision model failed \(HTTP 500: model failed to load.*\); ran on Haiku 5\.5' "$D/report.txt"
expect_grep "Haiku's verdict counts" '^LOOK: 1 image\(s\): 1 PASS, 0 FAIL, 0 UNSURE, 0 unchanged, 0 not checked\.$' "$D/report.txt"
expect_grep "the failure is counted for the vision entry" '"qwen4-35b":\[[0-9]+\]' "$TMP/local-health.json"
else
  echo "  (skipped: magick not installed)"
fi

scenario "deadline: a batch skips the tasks it cannot start in time, exit 2, no registry file"
D="$TMP/dl1"; fixture "$D/proj"; agent_bin "$D"
printf 'Create src/money.ts exporting formatCents.' > "$D/t1.txt"
printf 'Create src/other.ts.' > "$D/t2.txt"
printf 'export const other = 1;\n' > "$D/other.ts"
agent_round "$D/rounds" 1 "money done" sleep=2 "src/money.ts=$D/good.ts"
agent_round "$D/rounds" 2 "other done" "src/other.ts=$D/other.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
(cd "$D/proj" && DELEGATE_CLAUDE_BIN="$D/claude" "$LOOP" --root "$D/proj" --url "$URL" --agent-file "$D/t1.txt" --agent-file "$D/t2.txt" --no-review --deadline 1 --log "$D/run.log" > "$D/report.txt" 2>&1; echo $? > "$D/exit"); stop_mock
expect_eq   "exit code 2" "$(cat "$D/exit")" 2
expect_grep "task 2 header" '^=== task 2/2 ===$' "$D/report.txt"
expect_grep "task 2 skipped at the deadline" '^STATUS: skipped — call deadline 1s reached before this task started\.$' "$D/report.txt"
expect_grep "the batch counts it as not green" '^BATCH: 0/2 task\(s\) green' "$D/report.txt"
expect_eq   "no file left in the active registry dir" "$(find "$TMP/active" -name '*.json' 2>/dev/null | wc -l)" 0

scenario "deadline: a stuck call exits 7 at the deadline plus grace, with the abort line, and leaves no lock"
D="$TMP/dl2"; fixture "$D"; mkdir -p "$D/replies"
printf 'The answer.\n' > "$D/replies/1.txt"
export MOCK_DELAY_MS=70000; start_mock "$D/replies" "$D/requests.jsonl"; unset MOCK_DELAY_MS
DELEGATE_DEADLINE_GRACE_MS=1000 run_ask "$D" --ask "q" --deadline 1 --max-seconds 30; stop_mock
expect_eq   "exit code 7" "$(cat "$D/exit")" 7
expect_grep "the abort line" '^STATUS: aborted — call deadline 1s passed \(\+1s grace\) while .* on task 1/1; reports above stand, the rest did not run\.$' "$D/report.txt"
expect_grep "the fix line" '^FIX: split the work into smaller calls, or raise --deadline\.$' "$D/report.txt"
expect_eq   "no lock left" "$(find "$DELEGATE_LOCK_DIR" -type f | wc -l)" 0
expect_eq   "no registry file left" "$(find "$TMP/active" -name '*.json' 2>/dev/null | wc -l)" 0

# --- summary -----------------------------------------------------------------

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
