# Write mode

You: contract, spec, report. Script: checks, formatting, gate, review, retries. Model: writes new files whole, patches existing ones.

## Contract (`task`)

Quality comes from `task` and `assert`. Ambiguity is the one failure mode seen. The model sees every scope file whole, so name code, do not paste it: say what changes and where, by name, and dictate code only for asserted text and math. Measured on a 2,300-line component: a 2,351-char contract written that way did the edit exactly as well as a 4,138-char one that spelled out the code.

Do not read the scope files to write the contract. Ask for the names, signatures and the idiom to copy (`--ask "in src/x.ts, what are the exported functions and their signatures?"`). A contract that needs a file's exact text to be written is a change for agent mode, or a small edit to make yourself.

- Every file path. New file: "emit it COMPLETE". Edit: each change and where it goes ("directly after the closing brace of `formatElapsed`"), and what must NOT change.
- Every export's full signature; the idiom to copy, named in a `context` file.
- Edge and error behaviour, one line each ("empty input returns []").
- Index/offset math as literal code. A plausible wrong formula passes every gate.
- A worked example for any rule with two readings: `-2^2 is -4`, `2^-3 is 0.125`.
- Which functions each rule covers.
- Many sections: number them; say "Do not abbreviate, do not write a placeholder, do not stop early."
- No file bodies in `task`: list the file in `context`.

## Spec

Write it to your scratchpad (Write tool), not the project, then run it with both paths in full:

```sh
~/.claude/skills/delegate-to-local/scripts/delegate-loop.ts /abs/scratchpad/spec.json
```

Its `verify` is argv arrays with absolute tool paths (`[["/usr/bin/bun","test","src/x.test.ts"]]`), unlike agent mode's `--verify "bun test src/x.test.ts"` strings.

```json
{ "root": "/abs/project",
  "passes": [
    { "name": "money",
      "task": "1. Create src/money.ts, emit it COMPLETE ...",
      "scope": ["src/money.ts", "src/money.types.ts"],
      "assert": [
        { "text": "export function formatCents(cents: number): string", "file": "src/money.ts" },
        { "text": "export interface Money {", "file": "src/money.types.ts" },
        { "text": "export default", "absent": true } ] },
    { "name": "cart",
      "task": "Edit src/cart.ts: replace each toFixed(2) with formatCents ...",
      "scope": ["src/cart.ts"],
      "context": ["src/money.ts"],
      "assert": [
        "import { formatCents } from \"./money\"",
        { "text": "toFixed(2)", "absent": true },
        { "regex": "^export interface CartLine" } ] } ] }
```

- **Keys:** top `root`, `model`, `passes`; pass `name`, `task`, `scope`, `context`, `assert`, `verify`, `fix`, `eslintScope`, `maxTokens`, `allowShrink`, `patch`, `review` (the last eight are also top-level defaults). Others abort before any call.
- **Mode:** a pass whose files all exist is patched; one with any new file re-emits all its files whole. Keep new files and edits in separate passes. `patch: false` only to rewrite a small file with scattered changes.
- **`scope`** can hold a file plus its types and barrel. Split passes when a file needs an earlier one's output in `context`, or its own gate.
- **Order** dependencies first, riskiest early: the first non-green pass stops the batch. One spec per feature, never a shell loop. A later pass may fix what an earlier one broke (code, then its callers or tests): its gate may start red.
- **`assert` every pass**, only on text you dictated verbatim (signatures, imports, names, error strings). A string must appear (whitespace-insensitive), `absent` must not, `file` (in `scope`) pins one: pin every positive check when `scope` has several files. Edits: assert the new text, `absent` the old, and neighbours that must survive.
- **`maxTokens`:** leave it out, unless a patch pass changes over ~600 lines or a new file is over ~700 lines: then set lines x 10.
- **`context`:** no lockfiles, minified files or big JSON. They overflow, and the server drops your contract.
- **Gate:** default `eslint --fix`, then tsc + eslint (tsc alone without an eslint config; needs `tsconfig.json`). Formatting never costs a retry. Else `verify`: argv arrays, absolute tool paths, existing files only, commands that exit (`vitest run`, not `vitest`); add `fix` for a formatter (`[["/usr/bin/gofmt","-w","x.go"]]`). `verify` replaces tsc, so list tsc too when you want both. Gate each pass on its OWN work (`-k TestUnits`, a test file per pass); a whole-suite gate fails pass 1 forever.
- **Test first:** write the test file yourself, then a pass for the code with `verify` running that test (it fails before the pass, by design; that is fine).
- `allowShrink: true` for a pass meant to delete code.

- **A gate that already fails** is the baseline: only new errors, or errors in scope files, count. A `WARNING: pass=...` line names old errors left outside the scope.

Flags: `--gate-timeout N` (300 s) for a slow gate; `--from <pass name>` to re-run a batch from the pass that failed.

## Report

```
SUMMARY: pass=cart status=green files=src/cart.ts:212L(+6/-4) gate=tsc+eslint attempts=1 asserts=3/3 review=OK elapsed=81s
STATUS: green — 2/2 pass(es) verified in 174s.
```

One SUMMARY per pass that ran, a `REVIEW:` block if the review found something, then STATUS.

- `review=` is `OK`, `fixed`, or `kept-verified` (its fix failed the gate; the verified version stayed, and may still hold what the review flagged). A `REVIEW:` block marks where the contract is ambiguous or not followed.
- `files=` gives each file's lines and `+added/-removed`. `+2/-1` where you expected `+40`: it did less than asked. A big `-`: it dropped code.

**After green, never re-read the generated files.** The SUMMARY counts are your diff stat. Run one smoke test of the new path, or the tests the gate did not run. Read `git diff` of a file only when its counts look wrong or a `REVIEW:` block names it. Tell the user the files, gate and review results, and what is unverified. Do not commit.

**After failed:** `STATUS: failed` names the cause, a `FIX:` line says what to do, and the head of the last errors follows. The model already saw the numbered lines around each error, so the fix is in the contract: tighten it with an Edit to the spec, and re-run with `--from <the failed pass>`. At most twice, then do it yourself and tell the user.
