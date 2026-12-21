---
description: Bootstrap the loopkit autonomous build loop in a repository. Detects test, build, and UI run commands, writes loop.config.json (full, hybrid, or review autonomy), seeds BACKLOG.md and logs, and proves the gate is green before running build-loop.
---

<!-- Generated from .agents/skills/loop-init/SKILL.md by scripts/sync-plugin.mjs. Do not edit directly. -->

# Set up the build loop in this repo

You are setting up an autonomous build loop in the current repo. Work in the repo root (current working directory). Do these steps in order and do not skip the gate check.

The autonomy mode is **full** unless the user passes `hybrid` or `review` (for example `/loopkit:loop-init hybrid` or `$loop-init review`):

- `full` (default, backward-compatible): hands-off setup and execution; checker signs off visual work and clears gates; failures park `[!]` after retries.
- `hybrid`: hands-off setup and auto-approved routine logic work, while pausing for a human at epic `(gate)` checkpoints, protected/high-risk path changes, large diffs, or parked `[!]` items.
- `review`: confirms detected commands up front, parks `(visual)`/`(audio)` items as `[~]` for human sign-off at epic gates, and halts after two consecutive failures.

Argument received (if provided by the harness): `$ARGUMENTS`.

## 1. Learn the repo

- Read `AGENTS.md` (and `CLAUDE.md`, `GEMINI.md`, or `README.md` if present) so you follow the house rules.
- Detect the gate commands from `package.json`, `Cargo.toml`, `pyproject.toml`, `go.mod`, `Makefile`, or `justfile`:
  - `test`: unit test command. This is the gate and must exist.
  - `build`: build or typecheck command, if present (empty string if none).
  - `run` and `url`: only when the repo has a UI you can open and inspect in a browser.
- Set `ui` to `true` for web apps/games/visual apps, or `false` for libraries, CLIs, and headless services.
- Detect whether browser tooling is available (`playwright-mcp`, `chrome-devtools-mcp`, `playwright-cli`, or `none`).

## 2. Settle the commands

- **`full` and `hybrid` modes:** Do not block on confirmation. State plainly what you detected (`autonomy`, `ui`, `test`, `build`, and `run`/`url` if UI). If `build` or `run` is ambiguous, choose the best candidate and note it. If no `test` command can be found at all, stop and ask the user — the gate must exist.
- **`review` mode:** Present what you detected and wait for the user to confirm or edit before writing files.

## 3. Write the files

Write `loop.config.json` in the repo root (schema: `loop.config.schema.json`):

```json
{
  "$schema": "https://raw.githubusercontent.com/besfort-ai/loopkit/main/loop.config.schema.json",
  "autonomy": "full",
  "ui": true,
  "test": "npm test",
  "build": "npm run build",
  "run": "npm run dev",
  "url": "http://localhost:5173",
  "isolation": "worktree",
  "retries": 1,
  "stallThreshold": 3,
  "maker": {
    "harness": "subagent"
  },
  "checker": {
    "harness": "subagent"
  },
  "visualCheck": {
    "tool": "playwright-mcp",
    "failOnConsoleError": true,
    "screenshotDir": "docs/screenshots"
  },
  "log": {
    "markdown": "docs/loop-log.md",
    "jsonl": "docs/loop-log.jsonl"
  }
}
```

Adjustments:
- For `hybrid` mode, set `"autonomy": "hybrid"` and optionally add:
  ```json
  "checkpoints": {
    "visual": "agent",
    "audio": "human",
    "gate": "human",
    "onFailure": "park",
    "protectedPaths": [".github/**", "auth/**", "migrations/**", "package.json", "package-lock.json"],
    "maxDiffLines": 400
  }
  ```
- For `review` mode, set `"autonomy": "review"`.
- For logic-only repos, set `"ui": false` and omit `run`, `url`, and `visualCheck`.
- If there is no build step, set `"build": ""`.
- Cross-vendor routing is opt-in: `maker.harness` and `checker.harness` accept `"subagent"`, `"claude"`, `"codex"`, `"gemini"`, `"grok"`, `"qwen"`, or `"custom"` (see `docs/adapters.md`). Keep `"subagent"` as the zero-config default.

Write `BACKLOG.md` using the template below. Seed epics and items from the README and codebase in build order. If the repo gives little to infer, seed two safe starters (raise test coverage on the core module; harden error handling on the main entry point). Mark the file as auto-generated and editable in a comment at the top.

Write `docs/loop-log.md` (or `loop-log.md` if no `docs/` directory exists) with a header and a baseline line populated in step 4. Create `docs/loop-log.jsonl` lazily when the first structured event is appended.

If you plan to keep loop worktrees inside the repo checkout instead of a sibling/temp directory, add `.loop-worktree/` to `.gitignore` so `git status` and `scripts/loop-gate.mjs` do not treat it as untracked changes.

## 4. Prove the gate

Run the `test` command (and `build` when set). If `loopkit`'s `scripts/loop-gate.mjs` is available, you can run `node <loopkit>/scripts/loop-gate.mjs --mode baseline --log`. Both must pass on a clean tree before the loop is allowed to run. Record the result as the baseline line in the log. If either fails, stop and report the failure.

## 5. Hand off

Tell the user plainly:
- what files were written and the chosen `autonomy` mode (`full`, `hybrid`, or `review`)
- the `isolation` mode (`worktree` by default, keeping local untracked files safe)
- the seeded backlog and that `BACKLOG.md` is editable
- how to start the loop in their harness (e.g. Claude Code `/loop /loopkit:build-loop`, Codex/Gemini/Antigravity invoking `build-loop`, or Grok/Qwen headless loop — see `docs/adapters.md`)
- how to switch modes by changing `autonomy` in `loop.config.json` to `"full"`, `"hybrid"`, or `"review"`

## BACKLOG.md template

```markdown
<!-- Auto-generated by loop-init. Edit freely to steer the loop. -->
# Backlog

What it takes to finish this project. The loop reads this top to bottom, so order
matters. Earlier items are the ground later ones stand on. Build them first.

Format:

- [ ] Title. Done when: a concrete, checkable result.

Box states:

- `[ ]` not started. The loop can pick it.
- `[~]` built, waiting for review. Review mode parks `(visual)` and `(audio)` items here; hybrid mode pauses here when a checkpoint requires a human.
- `[!]` parked. A pass failed (after configured retries) or a gate failed agent review. Full and hybrid modes skip it and keep going.
- `[x]` done.

How the loop uses this:

- Pick the top `[ ]` item. Skip `[~]` and `[!]`.
- `full` mode: checker agent signs off visual/audio work and clears epic `(gate)` checkpoints; failed items park `[!]` after retries.
- `hybrid` mode: logic items auto-finish on green; checker signs off routine visual work unless flagged by `checkpoints.protectedPaths`, `checkpoints.maxDiffLines`, or an epic `(gate)` checkpoint, which pause for a human.
- `review` mode: visual/audio items wait as `[~]` for human sign-off at epic `(gate)` checkpoints; two failures in a row stop the loop.
- Too big for one pass? Split it into smaller items first.
- When the list runs thin, the loop finds its own polish and test work.

Logic-only repos can drop the `[~]`, `(visual)`, and `(gate)` notes.

## Epic 1: name it

- [ ] First item. Done when: a concrete, checkable result.
- [ ] Second item. Done when: ...
```
