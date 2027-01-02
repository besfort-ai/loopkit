# Loopkit

**Write down what you want built. Coding agents build it one piece at a time, and a second agent checks each piece.**

```mermaid
flowchart LR
  A[Your backlog] --> B[Build one item<br/>in isolation]
  B --> C{A separate agent<br/>and your own checks}
  C -->|green| D[Commit]
  C -->|red| B
  D --> A
```

An agent that checks its own work tends to like it. Loopkit gives that job to another agent and to your real commands, such as tests, lint and build. What keeps failing is parked for you, and the loop moves on.

It's built on open standards (`AGENTS.md` and `agentskills.io` `SKILL.md`), so it isn't tied to one coding agent. For Claude Code there is a plugin.

## Works across coding agents

Canonical skills live in [`.agents/skills/`](.agents/skills/) (`loop-init` and `build-loop`). They work natively in OpenAI Codex CLI, Google Antigravity, Google Gemini CLI, GitHub Copilot, and Cursor, via headless commands in Grok Build and Qwen Code, and via generated command mirrors in [`plugins/loopkit/commands/`](plugins/loopkit/commands/) for Claude Code. See [docs/adapters.md](docs/adapters.md) for setup and optional cross-vendor maker/checker routing.

## Autonomy modes

Set `"autonomy"` in `loop.config.json` (schema: [loop.config.schema.json](loop.config.schema.json)):

- **`full`** (default, backward-compatible): hands-off setup and execution; checker signs off visual work and clears gates; failures park `[!]` after configured retries.
- **`hybrid`**: auto-approves routine logic work and agent-signed minor visual changes, while pausing (`[~]`) for a human at epic `(gate)` checkpoints, protected/high-risk path edits, oversized diffs, or parked `[!]` items.
- **`review`**: confirms detected commands up front, parks `(visual)`/`(audio)` items as `[~]` for human sign-off at epic gates, and halts after two consecutive failures.

Fine-tune any mode with optional `"checkpoints"` overrides (`visual`, `audio`, `gate`, `onFailure`, `protectedPaths`, `maxDiffLines`).

## Install

**Claude Code plugin:**

```sh
/plugin marketplace add besfort-ai/loopkit
/plugin install loopkit@besfort
```

**Try without installing:**

```sh
claude --plugin-dir plugins/loopkit
```

**Other agents (Codex, Antigravity, Gemini CLI, Grok Build, Qwen Code):** point the tool at `.agents/skills/loop-init/SKILL.md` and `.agents/skills/build-loop/SKILL.md` (see [docs/adapters.md](docs/adapters.md)).

## Use it in a repo

1. Run `loop-init` (in Claude Code: `/loopkit:loop-init`, or `/loopkit:loop-init hybrid` / `/loopkit:loop-init review`). It detects commands, seeds `BACKLOG.md`, writes `loop.config.json` and logs, and proves the gate is green.
2. Edit `BACKLOG.md` to steer the work, or let the loop work from what it seeded.
3. Run `build-loop` (in Claude Code: `/loop /loopkit:build-loop`).

## Several agents, day and night

For agents in separate sessions, accounts or tools that should hand each other work and publish it without a person:

| Script | What it does |
|---|---|
| `loop-mail.mjs` | A shared folder of message files. Tasks, questions, answers and results |
| `loop-run.mjs` | Takes a task, runs Claude Code on it in a fresh worktree, runs your checks itself, stops at the limits you set |
| `loop-review.mjs` | A separate review of every finished change, before anything becomes public |
| `loop-publish.mjs` | Checks the change again, opens the pull request and merges it when it's green. The only one with a token |

Several agents can share the work of one repository: a free one builds the most urgent task, another one reviews it, and nobody reviews their own work. When one reaches its usage limit in the middle, another one goes on from there. See [Several agents](docs/unattended.md#several-agents).

Some files are better merged by a person, for example those that describe servers. Name them in `askPaths` of `loop-publish`, or set `askAlways` for the whole repository. Agents still build and review such a change and open the pull request, but the publisher never merges it. GitHub itself doesn't hold anybody back in a private repository without rules: only the publisher keeps to this setting.

A finished change is merged with a squash. When the commits themselves have to stay, for example because one of them has a tag, put this line into the text of the task, on a line of its own:

```text
Merge: commit
```

Then its commits go out unchanged, the review covers each of them, and the pull request is merged with a merge commit. A quoted line (`> Merge: commit`) doesn't count. The repository has to allow merge commits. See [Keep the commits](docs/unattended.md#keep-the-commits).

When the repository asks for a sign-off on every commit, set `"signoff": true` in the settings of `loop-run`. It then adds `Signed-off-by` with its git name and email to every commit it makes, also to its merges of the base branch. It is off by default. See [Sign-off](docs/unattended.md#sign-off).

These scripts need Node.js 26 and git 2.38, or newer. Read [docs/unattended.md](docs/unattended.md) first. It also says what this does not protect you from. To run the loop on a machine that nobody looks after, see [Without a person](docs/without-a-person.md).

## Approval inbox

`loop-inbox.mjs` sorts what waits in the issues of a repository. What needs your decision arrives in Telegram as a card with **Approve**, **Reject** and **Comment** buttons. What waits for another issue or pull request becomes `ready` by itself when that one is closed. See [Approval inbox](docs/approval-inbox.md).

## Backlog format

```markdown
- [ ] Save and load. Done when: reload restores the full state. Round trip unit tested.
- [ ] Draw the players. Done when: each shows on its tile. (visual)
```

Box states:

- `[ ]` not started. The loop can pick it.
- `[~]` built, waiting for human review (review mode visual/audio items, or hybrid escalations).
- `[!]` parked after failing (with configured retries). Full and hybrid modes skip it and continue.
- `[x]` done.

## Files written in a target repo

- `loop.config.json`: gate commands, autonomy mode, isolation, retries, optional runner routing.
- `BACKLOG.md`: the work and item states.
- `docs/loop-log.md`: human-readable pass log.
- `docs/loop-log.jsonl`: structured pass log for stall detection and observability.

## Local validation

```sh
node scripts/sync-plugin.mjs --check
node scripts/validate.mjs
node --test
```

## License

MIT. See [LICENSE](LICENSE). Report security problems as described in [SECURITY.md](SECURITY.md).
