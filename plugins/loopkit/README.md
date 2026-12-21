# Loopkit plugin

Cross-agent autonomous, backlog-driven build loop for any repo.

- Canonical skills live in `../../.agents/skills/` (`loop-init`, `build-loop`).
- `commands/loop-init.md` and `commands/build-loop.md` are generated mirrors kept in sync via `node scripts/sync-plugin.mjs`.
- Supports `full` (default), `hybrid`, and `review` autonomy modes, isolated git worktrees, deterministic gate verification (`scripts/loop-gate.mjs`), structured JSONL logs, and optional cross-vendor maker/checker routing.

In Claude Code:

```sh
/loopkit:loop-init
/loop /loopkit:build-loop
```

Pass `hybrid` or `review` to `/loopkit:loop-init` to choose another mode. See the root `README.md` and `docs/adapters.md` for details.
