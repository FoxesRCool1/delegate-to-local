#!/usr/bin/env bash
# Deterministic tests for scripts/delegate-loop.ts against a scripted mock server.
# No local model needed. Run: test/run.sh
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
unset DELEGATE_URL DELEGATE_CTX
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

scenario() { echo; echo "== $1"; }

# --- scenarios ---------------------------------------------------------------

scenario "green first try, review OK"
D="$TMP/s1"; fixture "$D"; money_spec "$D" ""
mkdir -p "$D/replies"; printf '%s\n' "$GOOD_MONEY" > "$D/replies/1.txt"; printf 'OK\n' > "$D/replies/2.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D"; stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "SUMMARY green, 1 attempt, 2/2 asserts, review OK" 'status=green files=src/money\.ts:5L\(new\) gate=tsc attempts=1 asserts=2/2 review=OK' "$D/report.txt"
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
expect_grep "green with attempts=1" 'status=green .* attempts=1 asserts=2/2 review=OK' "$D/report.txt"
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
expect_grep "green on attempt 1" '^SUMMARY: pass=src/money\.ts status=green .* attempts=1 ' "$D/report.txt"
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
expect_grep "green on attempt 1" 'status=green .* attempts=1 ' "$D/report.txt"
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

agent_round() { # $1 rounds dir, $2 N, $3 reply text, rest: path=contentfile to write, -path to delete, sleep=S
  python3 - "$@" <<'PY'
import json, sys
d, n, result = sys.argv[1], sys.argv[2], sys.argv[3]
r = {"write": {}, "delete": [], "result": result}
for a in sys.argv[4:]:
    if a.startswith("sleep="):
        r["sleep"] = float(a[6:])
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
CLAUDE_CODE_ENTRYPOINT=claude-desktop DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D"; stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "SUMMARY: new file, tsc gate, asserts, review, turns" '^SUMMARY: pass=agent status=green files=src/money\.ts:5L\(new\) gate=tsc attempts=1 asserts=1/1 review=OK turns=3 elapsed=[0-9]+s$' "$D/report.txt"
expect_grep "the agent's reply on one line" '^AGENT: src/money\.ts \| nothing skipped$' "$D/report.txt"
expect_grep "STATUS green" "^STATUS: green — the agent's changes verified in [0-9]+s\.$" "$D/report.txt"
expect_grep "claude runs bare, restricted, with Bash, Edit, Read, no git or runners" '"--bare","--restricted","--strict-mcp-config","--model","qwen3\.8-27b-delegate","--tools","Bash,Edit,Read","--disallowedTools","Bash\(git:\*\),Bash\(deno:\*\),Bash\(bun:\*\),[^"]*Bash\(make:\*\)","--permission-mode","acceptEdits"' "$D/rounds/runs.jsonl"
expect_grep "turn cap" '"--max-turns","60"' "$D/rounds/runs.jsonl"
expect_not_grep "no Bash allowlist: Claude Code's own read-only check decides" '"--allowedTools"' "$D/rounds/runs.jsonl"
expect_grep "the agent is told its root, a copy of the project" 'The project root is /[^"]*/delegate-agent-[^"/]*\. Read and Edit need absolute paths' "$D/rounds/runs.jsonl"
expect_grep "the new file reached the project" 'Math\.abs' "$D/proj/src/money.ts"
expect_eq   "the work copy is removed" "$(ls -d "$TMPDIR"/delegate-agent-* 2>/dev/null | wc -l)" 0
expect_not_grep "a first round is a new session" '"--resume"' "$D/rounds/runs.jsonl"
expect_not_grep "the caller's CLAUDE_* settings do not leak" 'CLAUDE_CODE_ENTRYPOINT' "$D/rounds/runs.jsonl"
expect_grep "the child talks to the local relay" '"base":"http://127\.0\.0\.1:[0-9]+"' "$D/rounds/runs.jsonl"
expect_not_grep "not straight to the server" "\"base\":\"$URL\"" "$D/rounds/runs.jsonl"
expect_grep "the relay made the system message a user turn" '"anthropic":true,"messages":\[\{"role":"user","content":"hi"\},\{"role":"user","content":\[\{"type":"text","text":"<system-reminder>\\nToday'"'"'s date is X\.\\n</system-reminder>"\}\]\}\],"thinking":false' "$D/requests.jsonl"
expect_grep "the review saw the new file's diff" 'unified diff of the change' "$D/requests.jsonl"
expect_grep "usage log has an agent line" '"mode":"agent","root":"'"$D/proj"'","status":"green","attempts":1,"turns":3' "$DELEGATE_USAGE_LOG"

scenario "agent: failed checks go back into the session; off-limits edits are reverted"
D="$TMP/ag2"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "first try" "src/money.ts=$D/broken.ts" "src/auth/session.ts=$D/good.ts"
agent_round "$D/rounds" 2 "fixed" "src/money.ts=$D/good.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review; stop_mock
expect_grep "green on round 2" '^SUMMARY: pass=agent status=green files=src/money\.ts:5L\(new\) gate=tsc attempts=2 asserts=1/1 review=off turns=6 ' "$D/report.txt"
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
expect_grep "SUMMARY failed, no files" '^SUMMARY: pass=agent status=failed files=none gate=tsc attempts=2 ' "$D/report.txt"
expect_grep "STATUS names the cause" '^STATUS: failed — retries exhausted \(2 rounds\)\. [0-9]+s\. Log: ' "$D/report.txt"
expect_grep "FIX says what to do" '^FIX: Read the errors\. Name the files and functions in the task' "$D/report.txt"
expect_grep "the last error says nothing changed" '^No file has changed\.' "$D/report.txt"

scenario "agent: a claude CLI that cannot run is a failed run, not a crash"
D="$TMP/ag4"; fixture "$D/proj"; agent_spec "$D"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN=/no/such/claude run_loop "$D"; stop_mock
expect_eq   "exit code 2" "$(cat "$D/exit")" 2
expect_grep "STATUS: agent run failed" '^STATUS: failed — agent run failed\.' "$D/report.txt"
expect_grep "FIX says it never got going" '^FIX: The agent never got going' "$D/report.txt"
expect_grep "the error names the binary" 'cannot run "/no/such/claude"' "$D/report.txt"

scenario "agent: review findings are reported, not applied"
D="$TMP/ag5"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts"
mkdir -p "$D/replies"; printf '1. src/money.ts:2 rounds the wrong way.\n' > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D"; stop_mock
expect_grep "green, review=found, one round" '^SUMMARY: pass=agent status=green files=src/money\.ts:5L\(new\) gate=tsc attempts=1 asserts=1/1 review=found ' "$D/report.txt"
expect_grep "REVIEW block says it was not applied" '^REVIEW: pass=agent found \(not applied; it is often wrong, check each against the task\):$' "$D/report.txt"
expect_grep "with the finding" '^  1\. src/money\.ts:2 rounds the wrong way\.$' "$D/report.txt"
expect_eq   "the agent ran once" "$(wc -l < "$D/rounds/runs.jsonl")" 1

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
expect_grep "green after the finishing round" '^SUMMARY: pass=agent status=green .* attempts=2 ' "$D/report.txt"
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
expect_grep "green" '^SUMMARY: pass=agent status=green ' "$D/report.txt"
expect_grep "REMOVED ASSERTS header" '^REMOVED ASSERTS \(old checks whose values changed; check the task asked for each\):$' "$D/report.txt"
expect_grep "the changed assert, old text" '^  src/money\.test\.ts: expect\(2\)\.toBe\(2\);$' "$D/report.txt"
expect_grep "and its new form" '^    now: expect\(2\)\.toBe\(3\);$' "$D/report.txt"
expect_grep "reshaped asserts are counted" '^  \(3 more asserts reshaped with the same values; not listed\)$' "$D/report.txt"
expect_not_grep "a kept assert is not listed" 'expect\(1\)\.toBe\(1\)' "$D/report.txt"
expect_not_grep "toBe to toEqual is not listed" 'tile\("a"\)' "$D/report.txt"
expect_not_grep "an added argument is not listed" 'tile\("b"' "$D/report.txt"
expect_not_grep "a split assert with the same values is not listed" 'tile\("c"' "$D/report.txt"

expect_grep "the agent is asked about the changed assert, old and now" 'Your change rewrote these existing test asserts.*src/money\.test\.ts: expect\(2\)\.toBe\(2\);\\n  now: expect\(2\)\.toBe\(3\);.*find the words in the task' "$D/rounds/runs.jsonl"
expect_grep "that check is a round" '^SUMMARY: pass=agent status=green .* attempts=2 ' "$D/report.txt"

scenario "agent: the assert check can put the old behaviour back, and a check that breaks the gate is rolled back"
D="$TMP/ag7c"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
printf 'declare function expect(x: unknown): { toBe(y: unknown): void };\nexpect(2).toBe(2);\n' > "$D/proj/src/money.test.ts"
printf 'declare function expect(x: unknown): { toBe(y: unknown): void };\nexpect(2).toBe(3);\n' > "$D/new.test.ts"
cp "$D/proj/src/money.test.ts" "$D/old.test.ts"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts" "src/money.test.ts=$D/new.test.ts"
agent_round "$D/rounds" 2 "restored" "src/money.test.ts=$D/old.test.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review; stop_mock
expect_grep "green after the check" '^SUMMARY: pass=agent status=green files=src/money\.ts:5L\(new\) .* attempts=2 ' "$D/report.txt"
expect_not_grep "nothing left to list" 'REMOVED ASSERTS' "$D/report.txt"
expect_grep "the old assert is back in the project" 'toBe\(2\)' "$D/proj/src/money.test.ts"
D="$TMP/ag7d"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
printf 'declare function expect(x: unknown): { toBe(y: unknown): void };\nexpect(2).toBe(2);\n' > "$D/proj/src/money.test.ts"
printf 'declare function expect(x: unknown): { toBe(y: unknown): void };\nexpect(2).toBe(3);\n' > "$D/new.test.ts"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts" "src/money.test.ts=$D/new.test.ts"
agent_round "$D/rounds" 2 "broke it" "src/money.ts=$D/broken.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review; stop_mock
expect_grep "still green" '^SUMMARY: pass=agent status=green ' "$D/report.txt"
expect_grep "the verified code is back" 'Math\.abs' "$D/proj/src/money.ts"
expect_grep "and the changed assert is still listed" '^  src/money\.test\.ts: expect\(2\)\.toBe\(2\);$' "$D/report.txt"

scenario "agent: when every removed assert was only reshaped, the report says nothing about asserts"
D="$TMP/ag7b"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
DECL='declare function expect(x: unknown): { toBe(y: unknown): void; toEqual(y: unknown): void; toContain(y: unknown): void };\n'
printf "$DECL"'expect(1).toBe(1);\nexpect("a").toBe("b");\nexpect("k").toContain("x");\n' > "$D/proj/src/money.test.ts"
printf "$DECL"'expect(1).toEqual(1);\nexpect("a").toEqual("b");\nexpect("k").toBe("a x");\n' > "$D/new.test.ts"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts" "src/money.test.ts=$D/new.test.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review; stop_mock
expect_grep "green" '^SUMMARY: pass=agent status=green ' "$D/report.txt"
expect_not_grep "no REMOVED ASSERTS output" 'REMOVED ASSERTS|reshaped' "$D/report.txt"

scenario "agent: edits the caller makes during the run are not the agent's, and win over the agent's"
D="$TMP/ag8"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
printf 'export const a = 1;\n' > "$D/proj/src/other.ts"; printf 'export const a = 2;\n' > "$D/other.ts"
printf 'export const money = "mine";\n' > "$D/mine.ts"; printf 'export const b = 1;\n' > "$D/proj/src/shared.ts"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts" "src/shared.ts=$D/other.ts" "$D/proj/src/other.ts=$D/other.ts" "$D/proj/src/shared.ts=$D/mine.ts"
mkdir -p "$D/replies"; printf 'OK\n' > "$D/replies/1.txt"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D"; stop_mock
expect_grep "green, only the agent's files listed" '^SUMMARY: pass=agent status=green files=src/money\.ts:5L\(new\),src/shared\.ts:1L\(\+1/-1\) ' "$D/report.txt"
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
expect_grep "failed after one round" '^SUMMARY: pass=agent status=failed files=none gate=tsc attempts=1 .* elapsed=[0-9]s$' "$D/report.txt"
expect_grep "STATUS names the time limit" '^STATUS: failed — time limit \(2s\) reached\. ' "$D/report.txt"
expect_grep "FIX says split or raise it" '^FIX: Split the task, or raise --max-seconds' "$D/report.txt"
expect_grep "WARNING names the limit" '^WARNING: the 2s time limit stopped the agent mid-round' "$D/report.txt"
expect_grep "and no time for round 2" '^WARNING: the 2s time limit left no time for round 2' "$D/report.txt"
D="$TMP/ag10"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --max-seconds 30; stop_mock
expect_grep "green, review=no-time" '^SUMMARY: pass=agent status=green .* review=no-time ' "$D/report.txt"
expect_grep "WARNING about the review" '^WARNING: the 30s time limit left no time for the self-review' "$D/report.txt"

scenario "agent: a gate that already fails is the baseline: old errors elsewhere do not count, and the agent sees them"
D="$TMP/ag11"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
printf 'export const broken: number = "x";\n' > "$D/proj/src/broken.ts"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review; stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "green in one round" '^SUMMARY: pass=agent status=green files=src/money\.ts:5L\(new\) gate=tsc attempts=1 ' "$D/report.txt"
expect_grep "the agent is shown the old errors with the task" "Before your change, the checks already fail with these errors\..*src/broken\.ts\([0-9]+,[0-9]+\): error TS2322" "$D/rounds/runs.jsonl"
expect_grep "WARNING names what is left" '^WARNING: the gate already failed before the run; 1 of those error\(s\) remain in files the agent did not change: src/broken\.ts \(not counted against it\)\.$' "$D/report.txt"
D="$TMP/ag12"; fixture "$D/proj"; agent_bin "$D"; agent_spec "$D"
printf 'export const broken: number = "x";\n' > "$D/proj/src/broken.ts"
printf '// touched\nexport const broken: number = "x";\n' > "$D/touched.ts"; printf 'export const broken: number = 1;\n' > "$D/fixed.ts"
agent_round "$D/rounds" 1 "done" "src/money.ts=$D/good.ts" "src/broken.ts=$D/touched.ts"
agent_round "$D/rounds" 2 "fixed" "src/broken.ts=$D/fixed.ts"
mkdir -p "$D/replies"; start_mock "$D/replies" "$D/requests.jsonl"
DELEGATE_CLAUDE_BIN="$D/claude" run_loop "$D" --no-review; stop_mock
expect_grep "an old error in a file the agent changed counts" '^SUMMARY: pass=agent status=green .* attempts=2 ' "$D/report.txt"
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
expect_grep "agent: the gate is the --verify commands" '^SUMMARY: pass=agent status=green .* gate=true\+tsc ' "$D/report.txt"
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
expect_grep "grep result reached the model as a tool message" '"role":"tool","tool_call_id":"mock_1_0","content":"src/cart\.ts:32:  totalLabel\(\): string \{' "$D/requests.jsonl"
expect_grep "read_file result carries the file, line-numbered" '"role":"tool","tool_call_id":"mock_2_0","content":"1\\t/\*\* A shopping cart line\. \*/\\n2\\texport interface CartLine \{' "$D/requests.jsonl"
expect_grep "list_dir follows symlinks and puts dirs first" '"role":"tool","tool_call_id":"mock_2_1","content":"DIR   node_modules\\nDIR   replies\\nDIR   src\\nFILE  ' "$D/requests.jsonl"
expect_grep "usage log has an ask line" '"mode":"ask","root":"'"$D"'","status":"answered","turns":3,"reads":1,"greps":1' "$DELEGATE_USAGE_LOG"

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
expect_grep "the system prompt states the turn limit" 'Budget: 60 file reads and 2 turns\.' "$D/requests.jsonl"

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
expect_grep "the system prompt has the layout" 'Project layout \(directory, file count, biggest subdirectories\):\\n([^"]*\\n)?db/ 1\\n' "$D/requests.jsonl"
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

scenario "ask: spec file and --ask together are rejected"
D="$TMP/s21"; fixture "$D"; money_spec "$D" ""
run_loop "$D" --ask "q"
expect_eq   "exit code 4" "$(cat "$D/exit")" 4
expect_grep "clear message" 'give one of a spec file, --ask or --agent' "$D/stderr.txt"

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
expect_eq   "the answer turn gets the full budget" "$(tail -1 "$D/requests.jsonl" | python3 -c 'import json,sys; print(json.load(sys.stdin)["max_tokens"])')" 8000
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
expect_eq   "second request has the full budget" "$(sed -n 2p "$D/requests.jsonl" | python3 -c 'import json,sys; print(json.load(sys.stdin)["max_tokens"])')" 8000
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

scenario "write: a retry shows the numbered lines around each gate error, at a higher temperature"
D="$TMP/s27a"; fixture "$D"; money_spec "$D" ''
mkdir -p "$D/replies"
printf '%s\n' "$BROKEN_MONEY" > "$D/replies/1.txt"; printf '%s\n' "$GOOD_MONEY" > "$D/replies/2.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D" --no-review; stop_mock
last_msg "$D/requests.jsonl" 2 > "$D/msg2.txt"
expect_grep "green on attempt 2" 'status=green .* attempts=2' "$D/report.txt"
expect_grep "retry names the file as it is now" '^--- src/money\.ts, as it is now with your edits ---$' "$D/msg2.txt"
expect_grep "retry shows the error line, numbered" '^     2\|   const x: number = "not a number";$' "$D/msg2.txt"
expect_grep "attempt 1 at temperature 0.2" '"temperature":0\.2,' <(sed -n 1p "$D/requests.jsonl")
expect_grep "attempt 2 at temperature 0.6" '"temperature":0\.6,' <(sed -n 2p "$D/requests.jsonl")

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
expect_grep "second report has a NOTE" '^NOTE: waited [0-9]+s for another delegate-loop run \(pid [0-9]+, ask on ' "$D/report.txt"
expect_eq   "both runs released the lock" "$(find "$DELEGATE_LOCK_DIR" -type f | wc -l)" 0
expect_grep "usage log records the wait" '"waited":[0-9]+' "$DELEGATE_USAGE_LOG"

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
run_ask "$D2" --ask "q" --lock-wait 0
stop_mock; kill "$HOLDER" 2>/dev/null; wait "$HOLDER" 2>/dev/null; rm -f "$LOCKF"
expect_eq   "exit code 3" "$(cat "$D2/exit")" 3
expect_grep "STATUS names the holder" '^STATUS: aborted — another delegate-loop run \(pid [0-9]+, write on /busy, started now\) still holds the model after 0s of waiting\.' "$D2/report.txt"
expect_eq   "no request was sent while blocked" "$(wc -l < "$D/requests.jsonl")" 1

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
printf '{"pid":%d,"mode":"write","root":"/busy","started":"now"}' "$HOLDER" > "$LOCKF"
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

scenario "settings: the context ceiling is read from the server, the model from the environment"
D="$TMP/s39"; fixture "$D"; mkdir -p "$D/replies"
printf 'Fine.\n' > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"; run_ask "$D" --ask "q"; stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "the log says the ceiling came from the server" '^model qwen3\.8-27b-delegate at http://127\.0\.0\.1:[0-9]+, context ceiling 98304 tok \(reported by the server\)$' "$D/run.log"
expect_grep "the model from DELEGATE_MODEL was sent" '"model":"qwen3.8-27b-delegate"' "$D/requests.jsonl"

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
expect_grep "bad key: STATUS names the key and the file" '^STATUS: aborted — unknown key "modle" in .*config\.json; the keys are url, model, ctx$' "$D/report.txt"
expect_eq   "no request was sent" "$(wc -l < "$D/requests.jsonl")" 0

scenario "defaults: 60 reads, short answers, the server's context is the ceiling"
D="$TMP/s43"; fixture "$D"; mkdir -p "$D/replies"
printf 'Defaults.\n' > "$D/replies/1.txt"
start_mock "$D/replies" "$D/requests.jsonl"
run_ask "$D" --ask "q" --max-tokens 90000
D2="$TMP/s43b"; fixture "$D2"
run_ask "$D2" --ask "q" --max-tokens 98000
stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "a 90000-token answer budget fits the server's ceiling" '^STATUS: answered — 1 turn\(s\), 0 file\(s\) read of 60,' "$D/report.txt"
expect_grep "the system prompt states 60 reads" 'Budget: 60 file reads and 32 turns\.' "$D/requests.jsonl"
expect_grep "the system prompt asks for a short answer" 'Keep the answer as short as a complete one allows: an inventory is a bare list, one item per line; anything else stays under about 200 words unless the question sets a length\.' "$D/requests.jsonl"
expect_eq   "98000 does not fit: exit code 2" "$(cat "$D2/exit")" 2
expect_grep "98000 does not fit: STATUS names the server's ceiling" '^STATUS: failed — prompt ~[0-9]+ tok \+ answer budget 98000 tok exceeds the 98304 tok context ceiling\.' "$D2/report.txt"
expect_eq   "98000 does not fit: nothing was sent" "$(wc -l < "$D/requests.jsonl")" 1

scenario "defaults: with no model set, the only model served is used"
D="$TMP/s44"; fixture "$D"; mkdir -p "$D/replies"
printf 'Only one.\n' > "$D/replies/1.txt"
export MOCK_MODELS="some-other-model"; start_mock "$D/replies" "$D/requests.jsonl"; unset MOCK_MODELS
( unset DELEGATE_MODEL; run_ask "$D" --ask "q" ); stop_mock
expect_eq   "exit code 0" "$(cat "$D/exit")" 0
expect_grep "that model was sent" '"model":"some-other-model"' "$D/requests.jsonl"
expect_grep "the log says why" '^model some-other-model \(the only one served\) at ' "$D/run.log"

scenario "defaults: with no url set, the run targets 127.0.0.1:8080 (seen without any network call)"
D="$TMP/s45"; fixture "$D"
"$LOOP" --help > "$D/help.txt"
expect_grep "--help names the built-in url" '--url URL +Server base URL \(else DELEGATE_URL, the config file, or http://127\.0\.0\.1:8080\)' "$D/help.txt"
expect_grep "--help names the ctx fallback" 'config file, the size the server reports at /props, or 32768\)' "$D/help.txt"
expect_grep "--help gives the new read budget" '--read-budget N +Max read_file calls \(default: 60\)' "$D/help.txt"
# The lock file is named after the url's host and is taken before the server is contacted.
# A plain file where the lock directory should be stops the run right there.
: > "$D/not-a-dir"
( unset DELEGATE_MODEL; DELEGATE_LOCK_DIR="$D/not-a-dir" "$LOOP" --ask "q" --root "$D" > "$D/report.txt" 2> "$D/stderr.txt"; echo $? > "$D/exit" )
expect_eq   "exit code 4" "$(cat "$D/exit")" 4
expect_grep "the lock is named for 127.0.0.1:8080" '^STATUS: aborted — cannot create the run lock directory .*/not-a-dir/127\.0\.0\.1_8080\.lock\.queue \(ENOTDIR\)\.' "$D/report.txt"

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
expect_grep "green on the first attempt" 'status=green files=big\.txt:501L\(\+1/-0\) gate=true attempts=1 ' "$D/report.txt"
expect_eq   "budget = ceil(40000 / 3.2 * 1.25) + 3000" "$(budget_sent "$D" 1)" 18625
expect_grep "the log names the raise" 'budget auto-sized 8000 -> 18625 tok to re-emit 40000 chars of existing scope$' "$D/run.log"

scenario "write: auto-size keeps a higher maxTokens and stops at 65536"
D="$TMP/s47"; mkdir -p "$D/replies"; big_file "$D/big.txt" 500; autosize_spec "$D" ', "patch": false, "maxTokens": 20000'; reemit_big "$D"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D"; stop_mock
expect_eq   "a maxTokens above the auto size is kept" "$(budget_sent "$D" 1)" 20000
expect_not_grep "and nothing is logged as auto-sized" 'auto-sized' "$D/run.log"
D="$TMP/s47b"; mkdir -p "$D/replies"; big_file "$D/big.txt" 2500; autosize_spec "$D" ', "patch": false'; reemit_big "$D"
start_mock "$D/replies" "$D/requests.jsonl"; run_loop "$D" --ctx 262144; stop_mock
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
expect_grep "patch: green" 'status=green files=big\.txt:501L\(\+1/-0\) gate=true attempts=1 ' "$D/report.txt"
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

# --- summary -----------------------------------------------------------------

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
