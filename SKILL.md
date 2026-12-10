---
name: delegate-to-local
description: Hands code reading and writing to the local model (Qwen4-35B-A3B on Avalon, 512k context, ~140-185 tok/s) so Claude spends few tokens; the default worker when CLAUDE.md says so or the user asks ("delegate", "use the local model"). ASK answers repo questions with path:line; AGENT finds and edits files; LOOK checks screenshots; WRITE builds to an exact contract. --cloud (DeepSeek) and --haiku take over when the local model is busy or fails.
---

# Delegate to Local

The local model reads and writes code; you decide and check. Your tokens go on questions, tasks and short reports, never on file contents. A follow-up on the same work ("now build it", "fix what you found") keeps the delegation.

## Where your tokens go

You pay for what you read, what you write, and every turn, which re-sends your whole context (180-260K tokens a turn in real sessions). A file you read stays in your context for every later turn. So:

- **Do not read code to find out how it works. Ask.** A question costs ~150 tokens out and a short answer back; reading the files costs thousands, every turn after.
- **Do not read files to prepare a delegation.** Ask for the names and signatures you need, or let agent mode find the files. When the user names the local model, your first ask comes before your first Read.
- **A short task beats a long spec.** A spec built from files read in full costs more than the edit.
- **Fewer turns beat shorter turns.** Several questions: one call. Several changes: one call. A fix and the question about it: one call (`--agent-file` with `--ask`).
- **Do it yourself** only for a small edit in a file already in your context, design calls, and the boundary files the script refuses (auth, migrations, RLS, security definer, entitlements, `.server.*`).

## Pick a mode

| You need | Mode | You write | You read |
|---|---|---|---|
| Facts: where, how, what calls what, "find every X", log triage, a diff to review (pipe it, `--stdin`) | ask | One question | The answer |
| Browser checks (Playwright): pass/fail and why | ask, `--stdin` | A script that asserts text, DOM state and console errors (an agent task writes it); pipe its output | The summary |
| Screenshots: does the screen look right | look (`--image`) | What the screen must show, in one `--ask` | FAIL/UNSURE lines; you Read those images and one PASS per screen |
| A change you can describe, in files you have not read; a new module with its tests; help pages | agent | The user's request plus what you know, in a task file | `files=`, a one-line reply |
| Code that must match an exact contract word for word (asserted signatures and strings) | write | A spec (read write.md first) | One SUMMARY line per pass |

- Tell the user in one line which mode and why.
- Start with **agent** for most changes. **write** only when the result must be checked against dictated text.

## Run it

```sh
~/.claude/skills/delegate-to-local/scripts/delegate-loop.ts --root /abs/project --ask '<question>'
~/.claude/skills/delegate-to-local/scripts/delegate-loop.ts --root /abs/project --ask '<question 1>' --ask '<question 2>'   # several questions, one call
~/.claude/skills/delegate-to-local/scripts/delegate-loop.ts --root /abs/project --agent-file /abs/scratchpad/task1.txt --agent-file /abs/scratchpad/task2.txt   # several changes, one call
~/.claude/skills/delegate-to-local/scripts/delegate-loop.ts --root /abs/project --agent-file /abs/scratchpad/fix.txt --ask '<question about the result>'   # tasks first, then questions
bun test 2>&1 | tail -300 | ~/.claude/skills/delegate-to-local/scripts/delegate-loop.ts --root /abs/project --stdin --ask 'which tests fail and why? path:line'
~/.claude/skills/delegate-to-local/scripts/delegate-loop.ts --root /abs/project --image /abs/out/home.png --image /abs/out/cart.png --ask '<what the screen must show>'
~/.claude/skills/delegate-to-local/scripts/delegate-loop.ts /abs/scratchpad/spec.json   # write mode
```

- Write the script path and `--root` out in full in every call: each Bash call is a new shell, and in a worktree session a hook refuses a command named by a variable (`$S`) and any heredoc.
- Progress goes to a log under `~/.local/state/delegate-to-local/runs/` by itself. Never read it. `--log /abs/path` picks the file, `--verbose` prints progress to stderr instead.
- **An agent task goes in a file:** write it to the scratchpad, then `--agent-file /abs/scratchpad/task.txt`. Inline `--agent '...'` gets refused by hooks and costs the text twice.
- A question goes in single quotes and may span lines; write `'\''` for a `'` inside it. Single quotes keep `$name` and backticks; double quotes do not.
- Bash in the foreground, `timeout: 600000`. stdout is the whole report. One ask (420 s cap) or one agent run (420 s local, then a second run in what is left of 570 s) ends inside it. A batch of several tasks, or a long write run, goes to the background: wait for its notice, then Read the output file it names once. Do not poll.
- **A background run always ends, and its notice always comes.** Every call has a deadline (`--deadline`; default 20 min per agent task + 8 min per question; write 40 min): past it a batch skips the tasks it has not started, and a stuck call is killed (exit 7). So keep working beside it, or end your turn with one line: what runs and "the app wakes me when it ends (within N min)". Do not wait in the foreground for it. A batch of 2 agent tasks takes 5-12 min, a research subagent about 10: that is not stuck.
- **Before you stop, nudge or kill a run** (yours, or as an orchestrator another session's): `~/.claude/skills/delegate-to-local/scripts/delegate-loop.ts --status`. Each live run shows its task, phase, elapsed time, seconds since its last progress and its deadline. Recent progress means it works: leave it. Only `STALLED?` (no progress for 3 min, 5.5 min in a gate) is stuck: `kill <pid>` from its line. Never `pkill -f <pattern>`: it matches your own shell.
- **Start a background run with `run_in_background: true`**, never `&`, `nohup` or `setsid`: only then does its notice wake you. Need its result before you go on (a release check, the next step)? `~/.claude/skills/delegate-to-local/scripts/delegate-loop.ts --wait --root /abs/project` in the foreground: it returns when that project's runs end (exit 0), or after 540 s with `STATUS: still running` (exit 2; run it again). Never write your own wait loop with `pgrep -f`, `ps | grep` or `until ...; sleep`: the pattern matches the loop's own shell, so it never ends.
- While a write run goes, do not edit its scope files. Ask and agent runs are safe to work beside (agent mode works in a copy).
- A spec file is written with the Write tool and kept: on a failure you Edit it and re-run.
- Call the script by its path, never via `bun run`.
- **GPU busy: nothing to do.** One run at a time on the GPU. An ask waits up to 150 s (not at all with 3 ahead), an agent run up to 120 s (not at all with 2 ahead); then it moves on by itself to DeepSeek, else Haiku 5.5, and a `NOTE:` says so. Agent and write runs go ahead of asks; an `--agent-file` batch holds the GPU to its last task, so asks that arrive meanwhile move on at once. Send fix tasks as one batch; do not start review asks to the local model while a batch runs.
- Do not check the server first: a down server reports `STATUS: aborted` in seconds, naming its fix.

## Fallback: DeepSeek (`--cloud`), then Haiku (`--haiku`)

Order: **local model (coached by DeepSeek) -> DeepSeek -> Haiku 5.5 -> you.**

Inside a local agent run DeepSeek is the **advisor**: after a failed gate round, when the agent loops or stalls, or when it calls its `mcp__advisor__ask` tool, DeepSeek sends short guidance and the local model keeps working (at most 3 per run, cents each; one `ADVISOR:` line per call). Nothing to do on your side. The last 20% of the week's DeepSeek budget is kept for advice, so a `--cloud` run can be refused with "kept for advice" while advice still runs: use `--haiku` then. A DeepSeek run costs the user cents from a small monthly budget; a Haiku run costs plan usage, far less than you doing the work; both carry the work that would otherwise land on you.

1. A failed local agent run or ask runs once more in the same call on DeepSeek (else Haiku): `=== second run ===` marks it, and the last `STATUS:` is the result. Do nothing when that one is green. The failed run's `FIX:` and errors print only when no second run follows. `--no-fallback` skips it.
2. Local `STATUS: failed` with no second run (write mode, under 60 s left in the call, `--no-fallback`): fix the task as its `FIX:` line says, then run it with `--cloud`. Do not re-run locally. The failed run's findings (files read, diff, errors) are handed to a `--cloud`/`--haiku` agent run on the same project within 30 minutes by themselves; a `NOTE:` says so. Write nothing about it into the task. `--no-handoff` skips it.
3. `--cloud` failed (the second run too): fix the task as its `FIX:` line says, then the same task with `--haiku`.
4. `--haiku` failed: do it yourself and say so.

Use `--cloud` at once, with no local run, only when the work is too much for the local model: more than 10 files that must land together, or an ask that came back `WARNING: not found` twice for the same part. A bug that needs reasoning across several files goes to the local model first (it plans with thinking; a failed run falls through to DeepSeek by itself).

- When a `NOTE:` says the DeepSeek budget is used up, use `--haiku` instead of `--cloud` for the rest of the session. Write mode has no Haiku: make it an agent task.
- Auth, migrations, RLS, security, payments, secrets, credentials, personal data, and `--stdin` with logs or data never go to DeepSeek: the script sends them to Haiku instead and never ships `.env*`, keys, or credential files. Details: reference.md.

## Ask mode

Read-only. The model sees the project layout, greps, outlines and reads files under `--root`; only its answer reaches you (default cap 2000 tokens, `--max-tokens N` for an inventory). Up to 32 turns and 420 s.

- One topic per ask; related parts of one flow are one topic. Say when to stop: "List each handler as path:line with its HTTP method. Stop when `server/routes/` is covered."
- "Map this whole module" is several topics: one ask for the tables and actions, one for the components, one for other modules that touch it. An ask gets 60 reads; `--read-budget 100` for one very wide inventory.
- Name the files, directories and symbols you know.
- Ask for facts and locations. When you need the text itself (a function you will edit, a block to compare), say so ("quote X", "X in full"): the model answers with `path:start-end` and the script prints those lines exactly, up to 400 lines per call. Never ask it to retype a whole file. `--cite-lines 12` adds 12 numbered lines around each cited `path:line`.
- Never paste code into the question. Pipe output instead (`--stdin`): test and build output, logs, a diff you must review.
- Trust it for orientation: citations are exact or a few lines off. It miscounts past ~25 items: ask for the list and count it. Read a cited line yourself only when a wrong answer would cost more than the read (a bug verdict, a security claim).
- `WARNING: not found: X`: re-ask only X, naming the file or symbol you know. Do not read the files yourself instead.

## Look mode (screenshots)

Each image you Read costs ~1,400 tokens, paid again on every later turn. The local vision model checks each screenshot against your `--ask` and prints only the FAIL and UNSURE images with one line per problem, a `LOOK:` count line and a `LOOK YOURSELF:` list.

- **It is a filter, not the judge.** Read every image in `LOOK YOURSELF:`. Before you report a screen as good, Read one PASS image of it. Never report a visual result you neither saw nor got a PASS for.
- Assert first, look second: text, DOM state, console errors and HTTP status belong in the script's asserts; screenshots are for what the DOM cannot tell (overlap, clipping, layout).
- Say what the screen must show and which state it is in; an in-between state (menu open, loading) gets flagged unless the check expects it.
- One `--ask` per call applies to every `--image` in it; screens that need different checks go in different calls. About 5 s per image, up to ~40 images per call. Viewport-sized screenshots beat tall full-page ones.
- `--baseline /abs/out-good`: images identical to the same-named file there are `UNCHANGED` and not checked. After a run you accept, copy `out/` to `out-good/`.
- Busy GPU: it moves to Haiku 5.5 (DeepSeek cannot see images).

## Agent mode

Headless Claude Code on the local model, with Read, Edit, Write, Grep, Glob and read-only Bash, in a private copy of `--root`. Afterwards the script reverts edits to boundary files, formats, runs the gate on the changed files (tsc + eslint with a `tsconfig.json`, else your `--verify`), the unit tests next to or importing the changed files, and the asserts; failures go back into the same session for one more round (two on `--cloud`/`--haiku`; `--max-retries N`). A green run's changes go into the project; a failed run changes nothing (`NOT APPLIED:` names the copy that holds the agent's files).

- You may keep working in the project during the run. A file you changed meanwhile keeps your version; a `CONFLICT:` line names it.
- The whole run stops at 480 s (`--max-seconds N`). A task of 7-10 files: `--max-seconds 900`, in the background (E6, 10 files, took 84-181 s on Qwen4-35B; a second round needs the room).
- Size: up to 10 code files per run (E6, 10 files, green on Qwen4-35B 2026-12-06). Bigger work: several task files in one call, shared code first, then its users. The same small edit in several files is one run that names them all.
- One file per task when each file needs its own reading elsewhere (a test that must build its rows from the schema, a page that must match its screen), batched in one call. Prose (help pages, docs): one page per run, the points to check as a numbered list.
- A new module with its tests (a pure function, a parser): one run, the cases in the task as input -> expected output.
- `NOTHING TO CHANGE: <why>` means the files already do what the task says (green, `files=none`). Check its reason against the task; re-run naming the missing point if it is wrong.

The task: the user's request in your words, the files and symbols you know, what must not change, and "done" in one line. Name things; do not paste code.

- Name the target by its identifier or its visible label in quotes (`the "Card name" input, name prop`), not by what it does.
- A shared component, hook or handler: name its other users you know ("also used by the side panel's chat; keep its focus as is").
- The agent cannot run anything but read-only search. Never tell it to "run X to see the error": paste the error into the task, or pass the command as `--verify` so its errors come back each round.
- Other tests or a non-TS gate: `--verify "bun test src/x.test.ts" --verify "bunx tsc --noEmit"` (one flag per command). It replaces tsc + eslint, so list tsc too when you want it. `--no-tests` skips the related unit tests. No tsconfig and no `--verify`: no gate, and a WARNING says so.
- The gate may already fail (you changed a shared file and hand the broken callers over): just run it; only new errors, or errors in files it changed, count.

## After a run

- Report lines: `SUMMARY: status=green files=a.ts(+5/-2) gate=tsc+tests review=OK ...`, `AGENT: <one line per file>`, then `STATUS:`. `files=` lists every changed file with `+added/-removed`: expected files and sizes means done. A file you did not expect: ask what it changed there and why.
- **Green: do not re-read the files and do not `git diff` them.** `gate=...+tests` means the unit tests next to the changed files ran; run only what it did not (e2e, other suites). Tell the user the files, the gate and what is unverified. Do not commit.
- `review=OK`: done. A `REVIEW:` block (a bug hunt on the green diff, report only; on the local model a verify pass has already dropped findings that do not match the code, `verified: kept K of N`): Read only the cited lines; fix a real one yourself when it is a few lines, else re-run with the finding as the task. A finding that argues against the task is wrong: drop it. `--no-review` skips it. Never pipe a green agent diff to a second review.
- `REMOVED ASSERTS:` lists old test asserts whose checked values are gone, each with its new form. One the task does not call for: a second run that names the case to keep.
- `WARNING: the agent used all N turns in its last round`: some of the task may be undone; split the rest into a new run.
- Another worker's diff (a subagent, an implementer): `git diff <range> | <script> --root /abs/project --stdin --ask 'bugs and risks, path:line'`, and read only the lines it flags. A specific worry about a result: ask it, naming the file.
- Failed (the last `STATUS:` of the call): the project is unchanged. Read the `FIX:` line, fix the task, re-run with `--cloud`, or `--haiku` when the second run was already DeepSeek (see Fallback). Do not `git diff` or `git checkout`: there is nothing to undo.
- Write mode reviews and applies its own fix: `review=fixed` may be wrong, and `review=kept-verified` may still hold the problem.

Write-mode specs: write.md. Flags, guards, limits, measured numbers and the history behind these rules: reference.md.
