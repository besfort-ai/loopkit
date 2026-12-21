# Multi-harness & cross-vendor adapters

Loopkit's canonical workflows live in [`.agents/skills/`](../.agents/skills/) (`agentskills.io` open standard). You can run them directly inside any compatible harness, and optionally mix vendors between `maker` and `checker` in `loop.config.json`.

## Running the loop by harness

| Harness / Vendor | Discovery | How to run one pass / loop |
|---|---|---|
| **Anthropic Claude Code** | Plugin (`plugins/loopkit/commands/`) or `.claude/skills/` bridge | `/loop /loopkit:build-loop` (or `claude -p "Follow .agents/skills/build-loop/SKILL.md"`) |
| **OpenAI Codex CLI** | Native `.agents/skills/` + `AGENTS.md` | Invoke `$build-loop` (or headless `codex exec "Follow .agents/skills/build-loop/SKILL.md"`) |
| **Google Antigravity** | Native `.agents/skills/` + `AGENTS.md` | Invoke the `build-loop` skill (or `/schedule` / recurring automation) |
| **Google Gemini CLI** | Native `.agents/skills/` + `AGENTS.md` | Invoke `build-loop` skill (or headless `gemini -p "Follow .agents/skills/build-loop/SKILL.md"`) |
| **xAI Grok Build** | Reads `AGENTS.md` / plugin skills | `grok --prompt "Follow .agents/skills/build-loop/SKILL.md"` |
| **Alibaba Qwen Code** | Reads `AGENTS.md` / skills (or OpenAI-compatible endpoint) | `qwen -p "Follow .agents/skills/build-loop/SKILL.md"` |

## Cross-vendor Maker / Checker routing

By default both `maker` and `checker` use `"harness": "subagent"` inside your active tool (zero extra setup). To eliminate shared model blind spots, configure different harnesses or models in `loop.config.json`:

```json
{
  "autonomy": "hybrid",
  "maker": {
    "harness": "claude",
    "model": "sonnet",
    "maxTurns": 25
  },
  "checker": {
    "harness": "codex"
  }
}
```

Supported headless invocation patterns when the loop orchestrator spawns a separate vendor:

| `harness` | Example headless invocation |
|---|---|
| `claude` | `claude -p --model <model> "<prompt>"` |
| `codex` | `codex exec [-m <model>] "<prompt>"` |
| `gemini` | `gemini -p [-m <model>] "<prompt>"` |
| `grok` | `grok --prompt "<prompt>"` |
| `qwen` | `qwen -p [-m <model>] "<prompt>"` |
| `custom` | User-provided `command` template (receives prompt on stdin or `{prompt_file}`) |

> Keep API keys and auth in each CLI's own environment/keyring. Never store secrets in `loop.config.json`.

## Opt-in deterministic hooks

`scripts/loop-gate.mjs` enforces the gate and maker-never-commits rule outside the prompt. It exits `0` cleanly in repos that have no `loop.config.json`, so it is safe to wire into user or project settings. In `--hook-stop` mode, it reads Claude Code's `stop_hook_active` field from stdin to avoid infinite stop-hook loops, and prints a concise failure excerpt to stderr when the gate fails.

Example Claude Code `settings.json` snippet:

```json
{
  "hooks": {
    "Stop": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "node /path/to/loopkit/scripts/loop-gate.mjs --hook-stop"
          }
        ]
      }
    ]
  }
}
```

For maker passes, set `LOOPKIT_ROLE=maker` and wire a `pre-commit` hook (or `PreToolUse` check) to:

```sh
node /path/to/loopkit/scripts/loop-gate.mjs --hook-pre-commit
```
