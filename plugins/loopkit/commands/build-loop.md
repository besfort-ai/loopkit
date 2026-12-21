---
description: Run one pass of the loopkit autonomous build loop in this repo. Reads loop.config.json, picks the next backlog item, builds it in an isolated worktree with a maker agent, verifies it with a separate checker agent and real gate commands, records structured logs, and stops or continues based on full, hybrid, or review autonomy.
---

<!-- Generated from .agents/skills/build-loop/SKILL.md by scripts/sync-plugin.mjs. Do not edit directly. -->

# Build loop, one pass

You are the loop runner. Complete exactly **one** backlog item (or one gate check) in this pass, then stop. Your harness loop (Claude Code `/loop`, a scheduled automation, or a shell wrapper) calls you again for the next pass. Work from the repository root.

## 0. Read the config and resolve effective policy

Read `loop.config.json` in the repo root (schema: `loop.config.schema.json`). If it is missing, stop and tell the user to run `loop-init` first.

Defaults when omitted (preserving backward compatibility):
- `autonomy`: `"full"` (`"full"` | `"hybrid"` | `"review"`)
- `isolation`: `"worktree"` (`"worktree"` | `"inplace"`)
- `retries`: `1` (number of maker retry attempts with checker feedback before parking)
- `stallThreshold`: `3` (consecutive failures that halt `full`/`hybrid`; `review` always halts on `2`)
- `maker`: `{ "harness": "subagent" }`
- `checker`: `{ "harness": "subagent" }`
- `visualCheck`: `{ "tool": "playwright-mcp", "failOnConsoleError": true, "screenshotDir": "docs/screenshots" }`
- `log`: `{ "markdown": "docs/loop-log.md", "jsonl": "docs/loop-log.jsonl" }` (fall back to `loop-log.md` if `docs/` does not exist)

Resolve per-checkpoint policy from `autonomy`, overridden by any fields in `checkpoints`:

| Setting | `full` | `hybrid` | `review` |
|---|---|---|---|
| `visual` | `"agent"` | `"agent"` | `"human"` |
| `audio` | `"agent"` | `"human"` | `"human"` |
| `gate` | `"agent"` | `"human"` | `"human"` |
| `onFailure` | `"park"` | `"park"` | `"stop"` |
| `protectedPaths` | `[]` | `[".github/**", "auth/**", "migrations/**", "package.json", "package-lock.json"]` | `[]` |
| `maxDiffLines` | `null` (no cap) | `400` | `null` (no cap) |

Whenever effective `checkpoints.protectedPaths` or `checkpoints.maxDiffLines` are triggered (default in `"hybrid"`, or explicitly configured in any `autonomy` mode), the item escalates to human review (`[~]`) even when tests pass.

## 1. Load state & check halt conditions

- Read `BACKLOG.md` and the structured log (`log.jsonl`) if it exists, otherwise the markdown log (`log.md`).
- Decide whether to stop before starting new work:
  - **`review` mode** (`onFailure: "stop"`): if the last 2 recorded passes are both failures, stop and ask for a human.
  - **`full` / `hybrid` mode** (`onFailure: "park"`): stop on a broad stall when either:
    - the last `stallThreshold` (default 3) recorded passes are all failures, or
    - no `[ ]` items remain (only `[!]`, `[~]`, `[x]`) and self-found work is not landing either.
    When stopping, summarize parked `[!]` and paused `[~]` items with their reasons and ask for a human.

## 2. Pick the work

Look at the top `[ ]` item in `BACKLOG.md`. Skip `[~]` (awaiting review) and `[!]` (parked).

- If `ui` is `true` and the top `[ ]` item is a `(gate)`, do not build — run the **Gate pass** below, then stop.
- Otherwise pick:
  1. The top `[ ]` item.
  2. Every third pass, or when no `[ ]` items remain, propose one small, isolated polish/test item with a concrete `Done when:` line.
- Spot unrelated bugs or cleanup? Append them to `BACKLOG.md` for later; do not fix them in this pass.
- Record a `"started"` entry in the markdown log (and JSONL if enabled).

## Gate pass (only when `ui` is `true` and top `[ ]` is a `(gate)`)

How a gate clears depends on effective `checkpoints.gate`:

- **`"human"` (`review` and default `hybrid`):**
  1. List the epic's `[~]` items (and any newly built items awaiting sign-off since the last gate).
  2. Start the app with `run`, inspect `url` using `visualCheck.tool` (Playwright MCP, Chrome DevTools MCP, or Playwright CLI), capture console/network errors, save screenshot under `visualCheck.screenshotDir`, and stop the app. Reuse the previous screenshot if nothing changed.
  3. Append a `"gate"` event to the log with epic, screenshot path, and items awaiting review.
  4. Report the screenshot, each item to verify (or listen to for `(audio)`), and stop for the human to tick `[x]`.

- **`"agent"` (`full` or overridden `hybrid`):**
  1. Start the app with `run`, capture screenshot + console/network errors via `visualCheck.tool`, and stop the app.
  2. Spawn the checker agent with the screenshot, console/network summary, and epic done lines. It decides pass or fail with a concrete reason.
  3. Pass: mark the gate `[x]`, log `"gate cleared (agent)"`, and end the pass so the next iteration opens the next epic.
  4. Fail: park the gate `[!]` with the reason, log `"gate parked"`, and leave the epic open.

## 3. Build it (maker)

### Workspace isolation
- **`isolation: "worktree"` (default):** Never edit the main checkout directly. Use the harness's native worktree isolation (for example Claude Code `isolation: "worktree"`, Codex/Grok worktrees) or create one explicitly in a sibling or OS temp directory outside the repo checkout so `git status` and `scripts/loop-gate.mjs` do not pick it up as untracked files:
  ```sh
  git worktree add -b loop/pass-<timestamp> ../<repo>-loop-worktree HEAD
  ```
  If you keep a worktree inside the repo (for example `.loop-worktree`), add `.loop-worktree/` to `.gitignore` first. If the repo needs untracked local files (like `.env`), check `.worktreeinclude` or copy only what is declared there. Remove the worktree cleanly in step 5 on both pass and fail.
- **`isolation: "inplace"`:** Edit in the current checkout (only recommended when worktrees are impossible).

### Maker execution
Run the maker using `maker.harness` (default `"subagent"` in the current harness; or invoke headless CLI per `docs/adapters.md` for `claude`, `codex`, `gemini`, `grok`, `qwen`, or `custom`). Pass `maker.maxTurns` when supported.

Give the maker the single chosen item and these rules:
- Follow `AGENTS.md` (and any scoped rule files) in the repo.
- For logic work, write the failing test first, then the smallest change that passes.
- Run `test` (and `build` if set) until green.
- Build only what the `Done when:` line needs.
- **Never commit.** Leave changes uncommitted in the worktree and return a concise summary: files changed, new test names, and (for visual work) what changed on screen.

## 4. Check it (checker)

Use a **separate** checker agent (`checker.harness` — ideally a different model/vendor than the maker when configured, per `docs/adapters.md`). It must not be the agent that wrote the code.

1. Run the real gate yourself (do not trust the maker's claim): execute `test` and `build`, plus diff-size and protected-path checks against `checkpoints`. If `scripts/loop-gate.mjs` is available, run it inside the worktree:
   ```sh
   node <loopkit>/scripts/loop-gate.mjs --mode check --json
   ```
   Collect the diff (`git diff`), changed file list, line count, and test/build output.
2. For `(visual)` items (when `ui` is `true`), start the app in the worktree, open `url` with `visualCheck.tool`, capture screenshot under `visualCheck.screenshotDir`, collect console/network errors, and stop the app. Treat console errors as failure when `visualCheck.failOnConsoleError` is `true`.
3. Hand the checker the diff, gate output, screenshot (if any), console/network summary, and the item's `Done when:` line. It answers pass or fail with a clear reason and failure class (`test`, `build`, `visual`, `scope`, `infra`).

### Retry on failure (before parking)
If the checker fails and retries remain (`attempt <= retries`), send the checker's specific failure reason and output back to the maker inside the same isolated worktree for a targeted fix, then re-run step 4. Never retry on `infra` failures that indicate a broken environment.

## 5. Record & clean up

- **Pass:**
  - Check escalation (`hybrid` or custom `checkpoints`): if the diff touches `checkpoints.protectedPaths`, exceeds `checkpoints.maxDiffLines`, or the item is `(visual)`/`(audio)` with effective policy `"human"`, mark the item `[~]` and pause for human review (commit to a branch or keep pending per repo rules, and note the exact escalation reason).
  - Otherwise mark logic items `[x]`. For `(visual)`/`(audio)` with `"agent"` policy, save the screenshot and mark `[x]` (`passed (visual, agent-signed)`).
  - Apply the clean patch from the worktree onto the target branch (or merge/cherry-pick), commit with a short message following the repo's conventions, push if remote exists and git workflow permits, and remove the worktree + temp branch (`git worktree remove --force <worktree-path>` and delete temp branch).
- **Fail (after exhausting retries):**
  - **`isolation: "worktree"`:** simply remove the worktree and temp branch — the main checkout and any untracked local files stay untouched.
  - **`isolation: "inplace"`:** reset tracked changes (`git reset --hard HEAD`) and only remove files created during this pass (avoid blindly wiping unrelated untracked files like `.env`).
  - `onFailure: "stop"` (`review`): leave box `[ ]`.
  - `onFailure: "park"` (`full`/`hybrid`): mark box `[!]` with a short parenthetical reason and failure class.
- **Log both formats:**
  - Append one human-readable line to `log.md`.
  - Append one JSON object line to `log.jsonl` with: `ts`, `item`, `status` (`passed`, `pending_human`, `failed`, `gate_cleared`, `gate_parked`, `gate_pending`), `autonomy`, `maker`, `checker`, `attempt`, `durationMs`, `commit`, `screenshot`, `failureClass`, `diffLines`, `reason`.

## 6. Decide

- If a gate or hybrid escalation paused for a human, stop and explain clearly what needs review.
- If the backlog is empty and no useful self-found work remains, stop and say so.
- Otherwise apply the stall check from section 1 and end the pass cleanly so the harness invokes the next one.

## Guardrails

- One item per pass; small, isolated diffs only.
- The maker never commits. Commit only after the real gate and separate checker both pass.
- Never weaken or delete a test to make the gate pass.
- Prefer worktree isolation over destructive resets.
- Record every pass (including failures) in the log for stall detection and observability.
