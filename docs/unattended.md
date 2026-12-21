# Running agents unattended

Four small programs, plain Node.js 22 or newer, no dependencies. Each has one job and only the keys for that job.

```text
lead ──task──▶ mailbox ──▶ loop-run ──bundle──▶ loop-publish ──▶ pull request ──▶ GitHub merges
                  ▲          (no key)             (build key)          ▲            by its rules
                  └────────── result, or a task to fix it ─────────────┤
                                                               loop-review (review key)
```

## Set it up

1. **A machine of its own.** Use a virtual machine without access to your own files or network. An agent runs commands there.
2. **One OS user per program.** The builder must not be able to read the two GitHub keys or write to another agent's mail folder.
3. **Two GitHub Apps**, installed only on the repositories the agents work on:
   - build: contents and pull requests, read and write
   - review: checks, read and write; contents and pull requests, read
4. **Rules for `main`**: pull request required, no force push, your tests and the check `agent-review` from the review app required. Turn on auto-merge.
5. **A mailbox**: `node scripts/loop-mail.mjs init --agents lead,app,github --task-from lead,github`

## loop-run

```json
{
  "agent": "app",
  "reportTo": "lead",
  "mail": "/srv/mail",
  "repo": "/srv/app/repo",
  "work": "/srv/app/work",
  "outbox": "/srv/app/outbox",
  "checks": ["npm test"],
  "maxTaskUsd": 5,
  "maxAttempts": 3,
  "forbidden": ["\\bPROJ-\\d+\\b"]
}
```

- A task ends as done or as parked. It is parked after `maxAttempts`, at `maxTaskUsd`, or when the agent needs something only you have.
- The costs are the estimates Claude Code reports, not your bill.
- A usage limit or an outage isn't an attempt. The runner waits and tries again.
- `forbidden` holds patterns that must not become public, such as ticket numbers. Keep this file out of the public repository.

## loop-publish

Needs `agent`, `builder`, `reportTo`, `mail`, `outbox`, `repo` (its own bare clone), `state`, `slug`, `appId`, `installationId`, `keyFile` and `reviewAppId`.

It refuses a change that touches `protectedPaths`, removes tests, or holds a secret or a `forbidden` pattern. Then nothing is pushed and the lead gets a message.

## loop-review

Needs `repo` (its own clone), `work`, `slug`, `appId`, `installationId`, `keyFile` and `buildApp` (the login of the build app, such as `my-build[bot]`). Add your own points to look for in `rules`.

## Stop

Create a file named `STOP` in the mailbox. Running tasks finish, new ones don't start.

## What this does not do

- The reviewer is a model too. It can miss the same mistake as the builder. Keep releases and production behind a person.
- The secret check knows a few common key formats, not every secret.
- A removed test file is refused by rule. A test that was only weakened has to be caught by the review.
- The programs don't sandbox the agent. The virtual machine and the OS users do that.
- There is no limit for all tasks together. Set one in your Claude account if you want it.
