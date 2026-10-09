---
name: delegate-to-local
description: Hands coding work to the user's local LLM (llama.cpp, llama-swap, Ollama, LM Studio, vLLM - any OpenAI-compatible server) so the cloud model spends few tokens. Use it when the user asks for it - they type /delegate-to-local, or tell you to delegate or to use or ask the local model. Do not start it unprompted - it trades wall time for tokens, and that trade is the user's call. Once asked, push all the reading and writing you can through it for that task, or for the whole session if the user says so. ASK answers repo questions with path:line citations; WRITE writes or patches files to a contract, gated, reviewed and retried; AGENT finds and edits the files itself.
---

# Delegate to Local

The user asked for the local model. From now on, for the task they named (or the whole session if they said so), the local model reads and writes code and you decide and check. Your tokens go on questions, tasks and short reports, not on file contents.

A follow-up on the same work is the same task: research first, then "now build it" or "fix what you found", keeps the delegation. Measured 2026-10-06: two asks, then the user said "implement this well", and the rest of the job (318K output tokens, 174 file reads) ran without the local model.

## Where your tokens go

You pay for what you read, what you write, and every turn, which re-sends your whole context. A file you read stays in your context for every later turn. So:

- **Do not read code to find out how it works. Ask.** One question costs ~150 tokens out and a ~300-token answer. Reading the files costs thousands, every turn after.
- **Do not read files to prepare a delegation.** Ask for the names and signatures you need, or let agent mode find the files.
- **A short task beats a long spec.** Measured 2026-10-05, a 3-file dashboard change: done directly, 112K tokens; delegated with an 8,800-char write spec built from files read in full, 138K. The spec cost more than the edit.
- **It costs time.** Measured 2026-10-08, an 11-file feature: alone 109K tokens in 4 min; delegated 88K tokens in 26 min. That is why it runs only when the user asks.
- **Do it yourself** only for a small edit in a file already in your context, design calls, and the boundary files the script refuses (auth, migrations, RLS, security definer, entitlements, `.server.*`).

## Pick a mode

| You need | Mode | You write | You read |
|---|---|---|---|
| Facts: where, how, what calls what, "find every X", log triage | ask | One question | The answer |
| A change you can describe, in files you have not read | agent | The user's request plus what you know | Files changed, one-line reply |
| New code from an exact contract: a module, parser, component, test file; or exact edits to files you name | write | A spec (read write.md first) | One SUMMARY line per pass |

- Tell the user in one line which mode and why.
- Start with **agent** for most changes: your cost is the task and the report. Use **write** when you can state the result exactly (signatures, asserted text) or the new code is long: it checks your contract word for word.
- Several questions or changes in a row: one run each, one after another. Never stop to read the code yourself between them.

## Run it

```sh
S=~/.claude/skills/delegate-to-local/scripts/delegate-loop.ts   # in this skill's directory
W=<your scratchpad dir>
$S --root /abs/project --log "$W/ask.log" --ask - <<'EOF'
<question>
EOF
$S --root /abs/project --log "$W/agent.log" --agent - <<'EOF'
<task>
EOF
$S "$W/spec.json" --log "$W/run.log"            # write
```

- Give the question or task as `-` with a quoted heredoc, as above. In a double-quoted string the shell eats `$name` and backticks: on 2026-10-05 the route file `orders_.$orderId.fulfillment.tsx` reached the model as `orders_..fulfillment.tsx`, and that part came back "not found".

- Bash in the foreground, `timeout: 600000` (Claude Code; elsewhere give the call 10 minutes). stdout is the whole report. Never read the log. An ask (420 s cap) and an agent run (480 s cap) end inside that time. A longer write run moves to the background: wait for its notice, then Read the output file it names. Do not poll.
- While a write run goes, do not edit its scope files: it writes them in place. Ask and agent runs are safe to work beside (agent mode works in a copy).
- A spec goes in the same Bash call as the run: `cat > "$W/spec.json" <<'EOF'` ... `EOF`, then the command. Keep the file: on a failure you Edit it and re-run.
- Call the script by this path, never via `bun run`. One run at a time (one GPU slot); a second run waits and says so.
- Skip it only if the user says the GPU is busy. Do not check the server first: a down server reports `STATUS: aborted` in seconds.
- `STATUS: aborted` is setup (bad key, missing file, server down) and names its fix. `STATUS: failed` comes with a `FIX:` line. Follow it, re-run at most twice, then do the task yourself and say so.

## Ask mode

Read-only. The model sees the project layout, greps, outlines files and reads them under `--root`; only its answer reaches you. Up to 32 turns and 420 s.

- One topic per ask; related parts of one flow (how X is made, deleted, refunded) are one topic. Say when to stop: "List each handler as path:line with its HTTP method. Stop when `server/routes/` is covered."
- "Map this whole module" is several topics. Split it: one ask for the tables and actions, one for the components, one for other modules that touch it. One 7-part ask (2026-10-05) used all 30 reads and left parts unread. Each ask now gets 60 reads; `--read-budget 100` for one very wide inventory.
- Name the files, directories and symbols you know; each saves it turns.
- Inventories come back as a bare list, else about 200 words; per-item citations run longer. `--max-tokens 16000` for a very big inventory.
- Never paste code into the question. Pipe output instead: `bun test 2>&1 | tail -300 | $S --ask 'which tests fail and why? path:line' --root /abs/project --stdin` (a piped ask takes its question in single quotes). Same for build errors, logs and a big `git diff` you must review.
- Trust it for orientation: in tests its citations were exact or a few lines off. It miscounts past ~25 items: ask for the list and count it yourself. Read a cited line yourself only when a wrong answer would cost more than the read (a bug verdict, a security claim).
- `WARNING: not found: X` means it could not answer part X. When it answered NOT FOUND early, the script already sent it back once to look. Re-ask only X, naming the file or symbol you know. Do not read the files yourself instead.

## Agent mode

Headless Claude Code on the local model, with Read, Edit and read-only Bash (rg, grep, find), in a private copy of `--root`. Afterwards the script reverts edits to boundary files, formats, runs the gate on the changed files (tsc + eslint with a `tsconfig.json`, else your `verify`), checks asserts, reviews the diff, and sends failures back into the same session (2 more rounds). Only then do its changes go into the project.

- It needs the `claude` CLI on PATH and a server that also serves the Anthropic API (`/v1/messages`; llama-server and llama-swap do). Without them the run fails and says why: use write mode.
- You may keep working in the project during the run. The checks and the review see only the agent's changes. A file you changed during the run keeps your version; a `CONFLICT:` line names it and where the agent's version is.
- The whole run stops at 480 s (`--max-seconds N`), so it fits one foreground Bash call. With no time left it skips further rounds and the review, and says so in a WARNING.
- Size: real runs in a 1,700-file app, 2026-10-05: 3 files 3.6 min; 4 files 7.4 min, using all 60 turns of a round; 7 files 11.6 min with `--max-seconds 1200`, green with review=OK, yet with three real defects the caller then fixed by hand (it read the saved setting where the task said the unsaved select). Give one run 1-3 files. Split bigger work into runs, one after another, each with its own short task (the shared code first, then each screen). The same small edit in several files (three pickers) is one run that names them all.
- A new pure function with its tests: put the cases in the task as input -> expected output, or use write mode with asserts. When the agent writes both the code and the tests, a wrong test and wrong code look the same to it: on an 11-file feature (2026-10-08) such a run failed after 3 rounds, and an ask about which side was wrong answered wrongly.

- The task: the user's request in your words, the files and symbols you know, what must not change, and "done" in one line. Name things; do not paste code.
- Tests or a non-TS gate: `--verify "bun test src/x.test.ts" --verify "bunx tsc --noEmit"` (one flag per command, program found on PATH). It replaces tsc + eslint, so list tsc too when you want it. No tsconfig and no `--verify`: no gate, and a WARNING says so. A spec file (`{"root", "agent", "verify", "assert"}`) only when you need asserts.
- The gate may already fail: you changed a shared file yourself and hand the broken callers over. Just run it. The agent gets those errors with the task; afterwards only new errors, or errors in files it changed, count. `WARNING: the gate already failed before the run; N ... remain in files the agent did not change: <files>` names what is left for you or a next run.
- `files=` lists every file it changed with `+added/-removed`. Expected files and sizes: done. A file you did not expect: read `git diff` of that file only.
- `REMOVED ASSERTS:` lists old test asserts whose checked values are gone, each with its closest new form (`now:`). Asserts only reshaped (`toBe` to `toEqual`, an added argument, the same values) are just counted. The agent was already asked once to name the task words behind each change or put the old behaviour back (in a 3-file test it turned a wrong run right). So a listed one is a change the agent stands by: check it against the task. One the task does not call for: a second agent run that names the case to keep.
- A run that ends on its turn limit while green gets one more round to finish. `WARNING: the agent used all N turns in its last round` means it ran out again: some of the task may be undone. Split the rest into a new run.

## After a run

- Green: do not re-read the files. Run the tests the gate did not run. Tell the user the files, the gate, the review result and what is unverified. Do not commit.
- A specific worry about the result ("does the preview use the unsaved select?"): ask it, naming the file. That costs a question and an answer, not the diff.
- A `REVIEW:` block (agent mode): the model's own review thinks something is wrong. Nothing was changed for it, because its fixes made correct code wrong (three times, 2026-10-05 and 2026-10-08). It is often wrong: check each finding against the task, by an ask naming the file or by reading that hunk, and fix only the real ones (a short agent run).
- Write mode still applies its review's fix: `review=fixed` may be wrong, and with `review=kept-verified` the kept version may still hold the problem.

Write-mode specs: write.md. Flags, guards, limits, measured numbers: reference.md.
