# delegate-loop reference

Detail behind SKILL.md and write.md. Script: `~/.claude/skills/delegate-to-local/scripts/delegate-loop.ts`; `--help` lists every flag and key. E1 and E2 in the notes below are replays of real commits in a 1,700-file TypeScript app: E1 a 3-file dashboard change, E2 an 11-file product-search change.

## Settings and server

First match wins: flag > environment > config file > detection > built-in.

| Setting | Flag | Env | Config key | Detected from | Built-in |
|---|---|---|---|---|---|
| server URL | `--url` | `DELEGATE_URL` | `url` | — | `http://127.0.0.1:8080` |
| model id | `--model` (or `model` in the spec) | `DELEGATE_MODEL` | `model` | the only id the server lists at `/v1/models` | — (several served and none chosen aborts, naming them) |
| context ceiling | `--ctx` | `DELEGATE_CTX` | `ctx` | `n_ctx` from `/props` (llama-server) or `/upstream/<model>/props` (llama-swap) | 32768, with a log line saying so |

- The config file is `~/.config/delegate-to-local/config.json` (`DELEGATE_CONFIG` moves it; `XDG_CONFIG_HOME` is honoured), a JSON object with any of `url`, `model`, `ctx`. The probe runs after the run lock is held, because behind llama-swap it loads the model.
- **With Ollama, LM Studio or vLLM, set `ctx`** to the model's real context length: they do not report it, and a prompt over it is cut at its head, where the contract lives, without a word. Ollama's default context is small: raise `num_ctx` (or `OLLAMA_CONTEXT_LENGTH`) and set `ctx` to match.
- **Agent mode** also needs the Anthropic Messages API (`/v1/messages`) at the same URL, and the `claude` CLI. llama-server and llama-swap serve that API. Its context grew to 86K tokens on a 3-file change: give it 64K or more.
- **Thinking models work.** Write, fix and review calls think, with 4096 tokens of extra room (`THINK_HEADROOM` in the script: match your server's `--reasoning-budget`). Ask and agent turns send `chat_template_kwargs: {enable_thinking: false}`; a server or template without that switch ignores it. Measured 2026-09-25 on Bonsai 2 27B: write mode failed a parser pass and a CSV pass with thinking off and passed both with it on.
- **Measured setups:** Qwen3.8-27B (UD-Q4_K_XL, thinking off, 96K context) for the README numbers; Ternary Bonsai 2 27B (thinking on, 256K context) for the rest; each on one 24 GB GPU with one request slot. `examples/llama-swap.config.yaml` is a starting point. Another model or GPU changes the speeds.

## Spec fields

| Field | Where | Meaning |
|---|---|---|
| `root` | top | Absolute project root; `scope`/`context` must resolve inside it. |
| `model` | top | Optional model id. |
| `passes` | top | Ordered passes; the first non-green one stops the batch. |
| `name` | pass | Report label; defaults to the first scope file. |
| `task` | pass | The contract. No length limit. |
| `scope` | pass | Files the pass may create or edit. |
| `context` | pass | Read-only files for the model. Checked when the pass starts, so it may list an earlier pass's output. |
| `assert` | pass | Contract checks. |
| `verify` | pass/top | Gate argv arrays run in `root`; all must exit 0. Replaces tsc+eslint. |
| `fix` | pass/top | Formatter argv arrays run after each write, before the gate; exit codes ignored. Replaces the default `eslint --fix`. |
| `eslintScope` | pass/top | Files eslint checks; default `scope`. |
| `maxTokens` | pass/top | Budget floor per call. |
| `allowShrink` | pass/top | Turn off the shrink guard. |
| `patch` | pass/top | Default on when every scope file exists. `false` forces full-file; `true` forces patch (new files come back whole). |
| `review` | pass/top | Self-review, default on. |

A top-level pass/top value is every pass's default. An unknown key is refused with the right name (`asserts` → `assert`) before any call, exit 4. To show a file from outside `root`, copy a trimmed version into `_ref/` inside it and delete it after.

## Assert forms

- `"text"` or `{"text": ...}`: literal, must appear in a scope file. Compared with all whitespace removed and trailing commas before `) ] }` dropped, so a wrapped signature matches and a wrong name fails. No escaping; may end in a comma.
- `{"text": ..., "absent": true}`: must not appear.
- `{"text": ..., "file": "path"}`: only that file counts; it must be in `scope` (else exit 4). Unpinned checks accept any scope file.
- `{"regex": ...}`: JavaScript regex, `m` flag, strict then whitespace-tolerant. In JSON `\` is `\\`.

Failures are fed back like compiler errors. A dictated signature is matched; prose (`@throws RangeError when lo > hi`) gets reworded and never matches.

## Gates

- **Default:** `bunx eslint --fix` on the scope files the model wrote, then `bunx tsc --noEmit`, then `bunx eslint` on the existing scope files. Needs `tsconfig.json` in `root` (else exit 4); without an eslint config it is tsc alone. The fix step exists because prettier/prettier errors (a call that now fits on one line) cost a retry each; measured 2026-10-01 on a 2,300-line component.
- **`fix`:** formatters for a `verify` gate, run the same way: `[["/usr/bin/gofmt","-w","x.go"]]`, `[["/usr/bin/ruff","format","x.py"]]`. The log names the files they changed.
- **Errors** fed back and reported have the absolute `root` prefix stripped.
- **`verify`:** absolute tool paths; check only files that exist. For a file that may not exist yet:
  `["/usr/bin/python3", "-c", "import pathlib,py_compile; p='bin/x.py'; py_compile.compile(p, doraise=True) if pathlib.Path(p).exists() else None"]`
- **Pre-flight:** the gate runs on the unchanged tree first. A gate that cannot run or times out stops the pass in 0 s (`gate cannot run`). One that fails is the baseline (since 2026-10-08; before, it refused and needed `--allow-dirty-gate`, now a no-op): a tsc error counts when it is new (path, code and message, line and column aside, as a multiset) or in a scope file; any other gate section counts unless it reads as before, numbers aside. Old errors left outside the scope print as `WARNING: pass=<name>: the gate already failed before the pass; N ... remain outside its scope: <files>`. So a test-first pass and a new file the project already imports need no flag. Skipped when the previous pass left the tree green under the same gate (same `verify`, or tsc + eslint over the same files). On a later pass of a batch every error counts, since an earlier pass may have broken the gate on purpose (code first, then its callers or tests).
- **Every command ends:** one that cannot start reports `cannot run "<tool>"`; one past `--gate-timeout` (300 s, `0` = none) is killed with `timed out after Ns`. At pre-flight that is a gate that never ends (watch mode, a prompt); on a retry, usually an endless loop in the generated code. No stdin.
- `node --check`, `py_compile`, `qmllint` prove syntax only. A hand-written test suite is the strongest gate and usually less work than the code.

## Patch mode

Default when every scope file exists. The model answers with blocks:

```
<<<EDIT src/cart.ts>>>
<<<SEARCH>>>
export function total(lines: CartLine[]): string {
<<<REPLACE>>>
export function total(lines: CartLine[]): string {
  if (lines.length === 0) return formatCents(0);
<<<END>>>
```

- **SEARCH must match exactly one place:** exact text, then ignoring trailing whitespace, then ignoring indentation (REPLACE is re-indented). Several matches: it is shown them and asked for a neighbouring line. No match: it gets the real numbered lines where SEARCH's first line occurs.
- **Applied to the ORIGINAL file every attempt**, in order, so each reply carries the full set of edits.
- **All or nothing:** one failed block writes nothing.
- An empty REPLACE deletes lines. A new file comes back as `<<<FILE path>>>`; a FILE block for an existing file is refused.
- Same guards as full-file; the review is shown a diff.
- **Why default:** 2026-09-30, copy of a real 1,700-file TypeScript app. Patch went green on attempt 1 at 723, 1,495 and 2,689 lines, byte-identical to a hand-made reference, 72-119 s at any size. Full-file was exact at 723 and 1,495 lines but 1.3-1.7x slower, and at 2,689 lines silently altered untouched code on attempt 1 in 2 of 2 runs (caught only because tsc broke).

## Budget and context

- **Full-file:** the budget is raised to fit re-emitting the existing scope files, up to 65536 tokens (~6,000 lines). An explicit value is never lowered.
- **Patch:** 8000 unless set, enough for several hundred changed lines. Set `maxTokens` past ~600 (~10 tokens per line).
- **Truncation** doubles the budget, up to 4 times / 65536, without spending a retry.
- **Thinking:** write, fix and review calls think; the script adds 4096 tokens for it. Ask turns do not think.
- **Before every call**, prompt (chars / 3.5) + budget must fit the context ceiling (`ctx`). Retries append the reply and up to 12,000 chars of errors; the oldest are dropped to fit. Only a first prompt that cannot fit fails.
- chars / 3.5 holds for source only. JSON, lockfiles, minified files and base64 are denser: they pass the check, overflow, and the server silently drops the head of the prompt (the contract).

## Retries

- **Error context:** each retry gets the gate errors plus the numbered lines around every location they name (tsc `path(l,c)`, eslint's file header and `l:c`, Python's `File "p", line l`, and `path:l[:c]`): ±3 lines, up to 10 locations, from the files as they are now. In patch mode the model has only seen the original file, so this is the first time it sees what its edit did. A file outside scope is labelled read-only.
- **Near misses:** a missed text assert names the closest line (most shared identifiers); a SEARCH whose first line matches nothing shows the most similar part of the file.
- **Early stops:** the same errors (line numbers aside) three attempts in a row end the pass (`same errors 3 attempts in a row`); gate errors only in files outside scope two attempts in a row end it too (`errors only outside scope: <files>`, FIX: add them to scope). Neither fires on the last attempt.
- **Temperature:** attempt 1 at 0.2, retries at 0.6 (Qwen3's thinking-mode setting), so a retry does not repeat attempt 1's mistake.
- **Task reminder:** after more than 40,000 chars of files the task is repeated (over 3,000 chars: pointed back to) just before the reply starts.
- **`--from <pass>`:** re-runs a batch from that pass (name or 1-based number), after the spec is fixed; the passes before it are already green on disk.

## Other write guards

- **Shrink:** an edit leaving a 20+ line file under 50% of its lines is rejected and fed back.
- **Scope:** paths outside `scope` in a reply are ignored, and the model is told.
- **Boundary:** path tokens naming auth, migrations, RLS, security definer, entitlements, or a `.server.*` suffix are refused on scope, context and every returned path (`authMiddleware.ts` and `user-auth/` match, `author.ts` does not). Ask mode may read them.
- **Fail-fast:** files from green passes, and the failed pass's last generation, stay on disk.
- **Self-review:** after green, a fresh call returns `OK` or up to 5 defects. It is told to read each requirement's scope exactly (2026-10-05, agent mode: it read "up to three tiles, use the old grid" as all cases and its fix broke correct code and its tests, `review=fixed`). One fix attempt through the same gate and asserts; a failing fix is rolled back (`kept-verified`) and the findings print as `REVIEW:`. It is capped, so on hard logic it rambles; it reliably marks where the contract is ambiguous.
- **Lock:** a waiter reports `NOTE: waited Ns`; after `--lock-wait` (1800 s, `0` = none) it aborts, exit 3. A lock over 60 s old whose pid is gone is cleared.

## Ask mode

Spec: `{"root", "ask"}` plus optional `readBudget`, `maxTurns` (32), `maxSeconds` (420), `maxReadChars`, `maxFileBytes`, `maxTokens`, `toolTurnTokens`, `presencePenalty`, `model`; or `--ask` with `--root` and the matching flags, plus `--stdin`.

| Tool | Cost | Behaviour |
|---|---|---|
| `read_file(path, start_line?, end_line?)` | 1 of `--read-budget` (60; 30 until 2026-10-05, when a 7-part ask used all 30 and stalled) | Lines come back numbered (`n<TAB>text`). Refuses binaries and files over `--max-file-bytes` (500,000). A whole file over `--max-read-chars` (40,000) keeps head 60% + tail 40% and names the omitted range; a range over it stops early and says where to go on. |
| `list_dir` | free | Directories first, 300 entries. |
| `grep(pattern, path?, glob?)` | free | ripgrep. Up to 200 matches as `path:line:text`; over 200, per-file counts and a note to narrow. |
| `outline(path)` | free | A file's declarations by regex (functions, classes, types, top-level constants, React hooks, Python, Go, Rust, SQL `create function/table/...`) as `line<TAB>text`, up to 400. |

The system prompt carries the project layout: top-level directories by file count with their biggest subdirectories, and the root files (git's view, else a walk). Measured 2026-10-05 on a real app: the first grep went to `supabase/` instead of only `src/`.

The model is told its limits, to grep first and search every directory that may hold the answer, to outline a big file and answer from the outline when it suffices, to read a file under ~800 lines whole and longer ones in ranges up to ~400 lines, to batch calls (at most 10 a turn), never repeat one, cite `path:line` from the numbers it was shown, answer short, and end with `NOT FOUND: <parts>` when part of the question is unanswered. Temperature 0.1, presence penalty 1.0, thinking off.

- A tool turn gets 1000 tokens (`--tool-turn-tokens`), so a runaway stops fast; a plain answer cut there is re-asked with `--max-tokens`.
- A broken turn (cut off mid-call, over 10 calls, bad arguments) is dropped and retried once; a second ends tool use with a WARNING.
- Each distinct call runs once; a repeat gets "Already done". Two turns of only repeats end tool use.
- At 60% of the turns (runs of 6+) it is told how many are left. On the last turn, past `--max-seconds` (420, so an ask fits one foreground Bash call), or at 90% of the context, tools are withdrawn and it must answer, naming what it did not get to in a NOT FOUND line. STATUS says `answered at the turn/time/context limit`.
- The answer turn still offers the tools (and says not to use them): the chat template puts them at the top of the prompt, so dropping them re-reads the whole transcript. Measured 2026-10-05: forced answers took 83-149 s at 49-66k tokens without tools, a natural answer 7 s at 47k with them. A tool call on the answer turn is asked again with none offered.
- `--ask -` reads the question from stdin (a quoted heredoc keeps `$` and backticks; with `--stdin` it is refused).
- **One more look (2026-10-08):** an answer with a `NOT FOUND:` line, given with at least half of the turns and of `--max-seconds` left, a read left, not forced, is kept in the transcript and the model is told how many turns and reads it has and to look up what it named, then answer the whole question again. Once per ask; STATUS says `continued once after NOT FOUND`, the usage log `"continued":true`. Seen 2026-10-06: a 4-part ask stopped on repeats after 7 of 32 turns and 34 s, said it had not read the files for 3 parts, and the caller then read them itself.
- `NOT FOUND: X` becomes `WARNING: not found: X` with the fix (re-ask that part). `NOT FOUND: none` is dropped from the answer. A limit alone is no WARNING: three forced answers, 2026-10-05, were all complete.
- The answer budget never grows and is not retried.

## Agent mode

`--agent "<task>"` (`--agent -` reads it from stdin) or a spec `{"root", "agent"}` plus optional `assert`, `verify`, `fix`, `maxTurns` (60 per round), `maxSeconds` (480 for the whole run), `review`. Flags: `--verify "cmd args"` (repeatable, split on spaces, program found on PATH; with `--agent` only), `--max-turns`, `--max-retries` (2 more rounds), `--max-seconds`, `--no-review`, `--gate-timeout`.

- **A gate that already fails (2026-10-08):** 2 of 6 real agent runs (two apps, 2026-10-05) stopped in 1 s with `gate already failing before any change`: the caller had changed a shared file on purpose and handed the broken callers to the agent. Now the pre-flight errors are the baseline. They go to the agent after the task ("Fix the ones this task is about and leave the rest", up to 4,000 chars). After each round a tsc error counts when it is new (path, code and message, line and column aside, as a multiset) or in a file the agent changed; any other gate section counts unless it reads as before, numbers aside. What is left out is reported: `WARNING: the gate already failed before the run; N of those error(s) remain in files the agent did not change: <files> (not counted against it).` A gate that cannot run or times out still stops the run (`gate cannot run`).

- **A private copy (2026-10-05, after a real run):** the caller kept editing the project during a background agent run. The snapshot diff counted the caller's edits as the agent's, the review listed them as defects ("the contract said do not touch any other file"), and the fix round was told to undo them; it ran 25+ min until the caller stopped it. Now the run copies the project's files (git's view: tracked and untracked, not ignored) to `$TMPDIR/delegate-agent-*` and symlinks what git ignores (`node_modules`, `.next`, `.env`, `data/`), so the gate runs as in the project (probed on a real app: tsc pre-flight clean in the copy, 193 files in ~1 s). The agent, gate, asserts and review all work in the copy. At the end each changed file goes into the project only if the project's file is still as it was at the start; else a `CONFLICT:` line names it, the caller's version stays, and the copy is kept for the agent's version. Writes through the symlinks still reach the project.
- **Time limit:** `--max-seconds` (480) covers every round, the extra rounds and the review; a round in progress at the limit is killed and its edits checked as they are. Under 60 s left: no new round, no review, no review fix; each says so in a WARNING. Out of time without green: `STATUS: failed — time limit (Ns) reached`.

- **The agent:** `claude -p --bare --restricted --strict-mcp-config --model <model> --tools Bash,Edit,Read --disallowedTools "Bash(git:*),Bash(deno:*),Bash(bun:*),..." --permission-mode acceptEdits`, with no Bash allowlist, and a system prompt that gives it the absolute project root (with a 120-char root it mistyped paths in Read). git is denied because `git log`/`git show` pass the read-only check and the agent spent ~15 of 54 calls in history on E1; denied, it gets "Permission ... denied" and stops trying (probed with the fake model; `rg` still runs).
- **Runners denied too (2026-10-08):** deno, bun, bunx, npx, npm, pnpm, yarn, node, tsc, eslint, prettier, vitest, jest, python, python3, pytest, cargo, go, make. They only ever got "This command requires approval", which the agent took as worth another try: 30 of 122 turns went on `deno check` in a real run (2026-10-05), 6 on `bun test` in another. Denied, it tried once on E1 and said so in its reply.
- **Batching:** the prompt tells it to make all the calls it needs in one reply. None of six agent transcripts before (2026-10-05) had two tool calls in one reply. E1 round 1 after: 21-30 turns, 68-256 s (before: 31-46 turns, 139-231 s), n=3.
- **Bash, probed 2026-10-05 on Claude Code 2.1.289 with a scripted fake model:** with no allowlist, Claude Code's own read-only check runs `rg -n`, `rg -l`, `rg -g`, `grep -n`, `find -name`, `ls -R`, `head`, `tail`, `wc` and `sed -n 1,2p`, and refuses `rg --pre prog`, `rg --files` and `sed -n 1w file`. The old allowlist (`Bash(rg:*)`, `Bash(sed -n:*)`) ran both of those. acceptEdits also runs `touch`, `rm`, `mkdir`, `cp` and `>` inside the root, allowlist or not, and `--disallowedTools "Bash(rm:*)"` did not stop them; in the copy these touch only the copy, except through the symlinks to ignored entries (known gap). This build has no Grep or Glob tool: `--tools Read,Edit,Grep,Glob` sends only Read and Edit, and an agent run that way guessed paths with Read for 40 turns. Under `-p`, Edit works only in acceptEdits mode.
- A clean environment: the caller's `CLAUDE_*` settings, OAuth and hooks never reach it. `DELEGATE_CLAUDE_BIN` replaces the binary (the tests use `test/fake-claude.ts`).
- **The relay:** an in-process server on a free port between Claude Code and the server's `/v1/messages`. Claude Code sends `role: "system"` messages inside `messages` (the date, reminders); the Qwen template answers them with HTTP 500 "System message must be at the beginning". The relay turns each into a user turn wrapped in `<system-reminder>`, in place. It also sets `chat_template_kwargs: {enable_thinking: false}` on every request (this wins over a `thinking` field, probed): with thinking, each turn at an 86K context streamed 140-470 KB and took 27-72 s.
- **Checks:** a snapshot of the copy's text files before the run; afterwards the changed files are what it touched. Edits to boundary paths are reverted and the agent is told. Then `fix` or `eslint --fix`, the gate on the changed files (tsc + eslint with a `tsconfig.json`, else `verify`, else none and a WARNING), the asserts (unpinned ones over the changed files), and a review of the diffs. Failures go back with `--resume` into the same session.
- **Out of turns but green (2026-10-08):** one more round: finish what is left, or change nothing. Rolled back if not green. The `used all N turns` WARNING prints only when the last round ended on the limit. E2 (a 2-file sku change) and a real 4-file run both went green on a round that used all 60 turns, with no sign whether work was left.
- **Review, report only (2026-10-08):** findings print as `REVIEW: pass=agent found (not applied; ...)` and `review=found`; no fix round. Its fixes made things worse each time they were examined: on E1 it "fixed" correct code and tests; on E2 two of two fixes rewrote a deliberate choice, one claiming code was missing that was in the diff. Write mode keeps its review fix.
- **Assert check (2026-10-08):** once green, if old test asserts lost their values (the REMOVED ASSERTS rule), one more round sends the agent each old assert with its `now:` form: name the task words that ask for the change, or put the old behaviour and the old assert back. A round that does not come back green is rolled back. E1, thinking off, before: 4 of 8 runs wrong (the 4+ tile grid changed, its assert rewritten, review OK every time). After: 3 of 3 right; one of them was wrong after round 1 and the check put the old grid back (162 s, 12 turns; that run then had no time left for the review).
- **Thinking while planning, tried 2026-10-08 (`DELEGATE_AGENT_THINK=plan|on`, experiment only):** thinking on until the agent's first Edit. Claude Code asks for a big thinking budget, so turns took 57-106 s (up to 1.1 MB streamed); with the relay capping it at 1024 tokens (`thinking: {type: "enabled", budget_tokens}` maps to llama-server's per-request reasoning budget), round 1 still took 297 s and 439 s (36 and 50 turns). Both runs' code was right, but the second ran out of the 480 s. Off by default; the assert check is cheaper.
- **Report:** `SUMMARY: pass=agent ... turns=N`, `AGENT:` its final reply on one line (600 chars), any `WARNING:`, `REMOVED ASSERTS:` (assert statements from existing test files, `expect(`/`assert`, gone after the change, up to 12, each with its closest new statement as `now:`; one whose string and number values all still appear in a single new assert, a string also inside a longer one, is only counted as reshaped: on 2026-10-05 all 11 listed lines of two real runs were such reshapes. On the wrong E1 run of 2026-10-08 it lists `expect(tileGridClass("auto", 6)).toContain("2xl:grid-cols-3")` with `now: ...toBe("sm:grid-cols-2 2xl:grid-cols-4")`), `REVIEW:`, then STATUS and, on failure, `FIX:` and the head of the errors.
- **Measured 2026-10-01**, a 2-file job in a real app from a 1,538-char task (write mode needed a 2,351-char spec): green in round 1, 31 turns, 413 s with the review (write mode: 153 s); `eslint --fix` fixed the one prettier miss; one harmless deviation from the task (the after-save calls inside the save's `try`) that the review passed. Report 330 chars. Claude Code's `--bare` prompt is ~300 chars plus three tool schemas, so a round starts fast.

## Failure notes and exit codes

A failed write report is SUMMARY lines, `STATUS: failed — <note>`, a `FIX:` line, and the first 2,500 chars of the last errors (the log keeps them whole).

| note | FIX says |
|---|---|
| `gate cannot run` | `cannot run`: fix the verify path. `timed out`: the gate never ends (watch mode, a prompt), or raise `--gate-timeout`. |
| `context file not found` | Fix the path in `context`, or remove it. |
| `prompt exceeds context ceiling` | Trim `context`, or split the scope across passes. |
| `still truncated ... after N budget bump(s)` | Split the edits across passes; split a huge new file into several. |
| `boundary violation`, `model returned a hard-boundary path` | Off limits; write it yourself or hand it to the user. |
| `model server request failed` | The error is the server's reply; check the server's log, and `ctx` against the model's real context size. |
| `errors only outside scope: <files>` | Add those files to `scope` and say what changes there, or tell the task to keep the API they use. |
| `same errors 3 attempts in a row` | Say the fix in the task (a name, a type, an import), or add the file the errors point at to scope. |
| none (`retries exhausted`) | An ambiguous contract, or an assert on text it cannot emit verbatim. Tighten and re-run with `--from`. |

`STATUS: aborted` (setup) with: `still holds the model after Ns` (exit 3: another run, named; wait or raise `--lock-wait`), `cannot reach the model server` (exit 3: the server is down or elsewhere), `internal error` (exit 1: a script bug).

Exit codes: 0 green/answered, 1 internal error, 2 failed, 3 server or lock, 4 bad spec or setup.

## Measured on Ternary Bonsai 2 27B (24 GB GPU)

- Prefill 800-950 tok/s. New code 90-135 tok/s. Re-emitting text already in the prompt 175-270 tok/s. About 10 tokens per line of code.
- 2026-10-01, replay of a real commit (2 files, one 2,300 lines, patch mode): before `eslint --fix`, green on attempt 2 (attempt 1 failed one prettier rule), report 517 chars; after, attempt 1, report 357 chars, 162 s, code matches the commit. The same job from a 2,351-char contract (names, not code) instead of 4,138 chars: green on attempt 1, 153 s, equally correct.
- 2026-10-01, ask with line ranges and line numbers vs head/tail only: an 18-function inventory of the 2,300-line file 26 s / 6 turns vs 36 s / 9 turns (same 16/18, both missed the two `async function`s); a 3-symbol "where is it defined" 17 s / 8 turns vs 39 s / 13 turns, all exact in both.

- 2026-10-05, a real app, old vs new ask (n=1 each): invoice numbering, new found the newest migrations in 93 s, old stalled on repeats; email senders, new also found the server-side senders and the cron job (308 s vs 207 s); a 25-function inventory, the same list in 21 s vs 95 s once the answer turn kept the tools and the model answered from `outline`.
- 2026-10-05, a 3-file dashboard change (E1): a 3-pass write spec green in one run, 209 s (it had failed at pass 2 on the old pre-flight); agent mode from the user's words plus file hints, green, logic identical to the commit, 14-23 min (thinking at an 86K-token context dominates; now off, see Agent mode).
- 2026-10-05, E1 agent mode with thinking off (relay), n=2: 205 s and 267 s end to end (round 1: 151 s and 196 s, 40 turns each, both at the old cap), vs 1,034-1,383 s with thinking. Run 1 correct (it also moved Active orders up in the widget list: no visible change). Run 2 changed the 4+ tile grid too, rewrote the old `tileGridClass("auto", 6)` assert to match, gate green, review OK. Replayed through the review with the removed asserts listed and "quote the task words that require each": run 2 still OK, run 1 a rambling false finding. So removed asserts go to the report, not the review. Three more runs: 1 more wrong (2 of 5 in all), and the report lines named the rewritten assert in both wrong runs. Adding "a rule for one case leaves the other cases as they are; keep every existing test assert unless the task changes the behaviour it checks" to the agent prompt made it worse: 3 of 5 wrong, 312-754 s, one round of 60 turns with no edit at all (the task does change one old assert). Removed.
- 2026-10-05, Claude's side, Sonnet as the caller: the same change done directly cost 112K tokens; with the old docs and write mode, 138K, because it read the files in full to write an 8,800-char spec. Three asks with the old docs cost 91K, much of it re-reading cited lines.

## Testing the script

In the skill directory: `bun run typecheck`, and `test/run.sh` (deterministic, against a mock server; no model or GPU).
