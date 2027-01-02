# Running agents unattended

Four small programs, plain Node.js 26 or newer and git 2.38 or newer, no other dependencies. Each has one job and only the keys for that job. For a machine that nobody looks after, see also [Without a person](without-a-person.md).

Check `git --version` before you set them up or update them, because some systems still ship an older git, for example Ubuntu 22.04 with 2.34. With an older one, `loop-review` gives no verdict for a branch that holds a merge, and `loop-run` makes such a merge whenever it brings a branch up to date. `loop-publish` can't check the merge of a task that [keeps its commits](#keep-the-commits), so nobody hears that it was merged.

```text
lead ──task──▶ mailbox ──▶ loop-run ──bundle──▶ loop-review ──verdict──▶ loop-publish ──▶ pull request ──▶ merged
                  ▲        (no key)             (no key)                (the only token)       │
                  └──────── result, or a task to fix it ───────────────────────┴───────────────┘
```

## Set it up

1. **A machine of its own.** Use a virtual machine without access to your own files or network. An agent runs commands there.
2. **One OS user per program.** The builder must not be able to read the token, write a verdict or write to another agent's mail folder.
3. **One token for GitHub**, readable by the publisher only. Use a fine-grained token, limited to the repositories the agents work on, with an expiry: contents and pull requests read and write, actions read. No administration, no workflows.
4. **Rules for `main`**: pull request required, your tests required, no force push, nobody on the bypass list. The token belongs to a person, so whatever that person may skip, the publisher may skip too.
5. **A mailbox**: `node scripts/loop-mail.mjs init --agents lead,app,github --task-from lead,github`

## Texts

The builder hands over its texts in fields of their own, besides the title:

| Field | What it holds | Where it goes |
| --- | --- | --- |
| `publicText` | For somebody who reads the code: what changed and why, what a reader has to know such as a change that breaks something, and one or two lines on the tests. At most 1,500 characters. | The commit, the pull request, the outbox note and the report |
| `workNotes` | What didn't run and why, what is left, patches for somebody else, anything about the machine. | The outbox note, the report and the result of a merge, never anything public |
| `forPerson` | What a person has to do before the task is finished: a legal or money decision, a question nobody else can answer, a secret, account, DNS record or permission outside the repository, or a patch for a file the agent may not change. Routine work is decided by the agent. Not a check after the merge, a wish or an idea. At most 4,000 characters. Empty when there is nothing. | The outbox note, the report and the reviewer, never anything public |

The note in the outbox has the fields `title`, `publicText`, `workNotes` and `forPerson`. A note without `forPerson`, or a pull request opened from one, counts as nothing left. The report in the mailbox is the public text, followed by the work notes under the line `Work notes:` and by `forPerson` under the line `For a person:`. Work notes longer than 15,000 characters are cut, and `forPerson` at 4,000. Without a change the public text has no limit. A report that is then too long for one message of the mailbox is cut where the work notes end, a line says so, and `forPerson` follows whole. The report of a task that is parked after its last attempt was refused begins with the reason. The refused text follows, with its public text cut at the limit, or is left out when it holds something that looks like a secret. When the last attempt failed without an answer, such as a run that took too long, there is only that reason. What is there of the work follows, see [below](#unfinished-work).

`loop-review` gets title and public text as what becomes public, and the work notes and `forPerson` apart from them. It refuses when the public text holds work notes or leaves out something a reader has to know, or when something is missing in `forPerson` or does not belong there. For a note without the field it is told that this is no reason to refuse. The secret check covers `forPerson` too.

### The check for work notes

`loop-run` and `loop-publish` look for work notes in title and public text before anything is published, and so does `loop-review` before it spends money on a review. The list of patterns is fixed, in `scripts/lib/public-text.mjs`, and matches phrases such as:

- a sandbox or "this machine" as the place of work, and temporary files or folders that are still there
- the headings "Still to do", "Left to do" and "Left behind"
- queue, task and ticket numbers
- runbooks, and things kept outside the repository

An empty or too long public text stops the change too. The words that were found go back to the builder, and nothing is pushed. Add your own patterns with `forbidden`. The list is narrow on purpose, so "Retry when the queue is full" passes. The reviewer judges the rest.

A note from an older version has only a `summary`. It is not published: `loop-publish` sends the builder a task to hand over a public text. If the mailbox can't take that task, `reportTo` gets a message with the outcome `needs-person`.

## Public or private

The builder and the reviewer are told whether the repository is public or private. In a private one the reviewer doesn't refuse internal content, such as names, plans or task numbers, because of publication. Everything else is reviewed as strictly as in a public one: the split into `publicText` and `workNotes`, the search for secrets, `forbidden` and the check for work notes stay.

Nobody sets which kind it is. In every round `loop-publish` asks GitHub for the repository and writes the answer (`private`) into a file. The other two only read that file and need no token for it. Set the same `visibilityFile` in the settings of `loop-publish`, `loop-review` and `loop-run`, for example `"visibilityFile": "/srv/app/visibility/visibility.json"`:

- Put it into a folder of its own that only the OS user of the publisher can write to and the other two can read. It must not be in the outbox or in any other folder the builder can write to, because whoever writes this file decides how strict the review is. The file is written for everyone to read, unless the umask of the publisher forbids it.
- Use one file per repository.
- The token needs no new permission. Every fine-grained token can read the metadata of its repositories.

**Everything unclear means public:** no `visibilityFile`, a file that is missing or can't be read, a link in its place, an answer without a clear `private`, or one older than a day. The log of `loop-run` and `loop-review` says why a file that is set wasn't used. When GitHub gives no answer, the last one stays until it is a day old, and `loop-publish` shows `trouble`. What a change says about its repository, in its files or its texts, never counts.

The verdict says for which kind of repository the review was made. Before `loop-publish` publishes a change that was reviewed for a private one, it asks GitHub again:

- If the repository is public by then, nothing is published. `loop-publish` names the change in `visibilityFile`, and `loop-review` reviews it again for a public repository. What was published before isn't reviewed again.
- If GitHub gives no answer, the change waits for the next round.
- A pull request that is already open isn't merged by `loop-publish` either once the repository is public. It goes back to the builder, and what the builder hands over gets a new review. Its content is visible already, so look through the open pull requests, the branches and the history yourself before you make a repository public.

A verdict from an older version doesn't name the kind and counts as made for a public repository.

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

- A task ends as done or as parked. It is parked after `maxAttempts`, at `maxTaskUsd`, or when the agent needs something only you have. Its work is kept, see [below](#unfinished-work).
- Before a task starts, all branches are fetched, and those deleted at the origin go. So a task can begin from `origin/<branch>` without network or sign-in. Its worktree still begins at the newest `main`. If only the other branches can't be fetched, the log says so once and the task goes on.
- The costs are the estimates Claude Code reports, not your bill.
- A command can end with exit 0 although it tested nothing. [Say what its output has to show](#what-a-check-has-to-print).
- When a check fails, the builder and the report get at most 8,000 characters: the first lines that look like an error (from Go, Node's test runner, compilers such as TypeScript's, or Python) with some lines around them, and the end of the output. Without such a line it is the beginning and the end. What is left out is marked, colour codes are removed, and `No space left on device` is named in the first line.
- The full output of the last failed check is in `work/<thread id>.check.log`, and the report of a parked task names it. The next run of the checks for this task replaces or removes it, and it goes when the task is finished. Output that looks like it holds a secret is not written there, shown to the builder or put into the report, which says so.
- A usage limit or an outage isn't an attempt. The runner waits and tries again. When several agents share the tasks, a long limit gives the task to [another agent](#when-an-agent-reaches-its-limit).
- The most urgent task goes first (`loop-mail send --priority 9`, from 0 to 9, without it 0), and among equal ones the oldest. A task to fix something is as urgent as the one it belongs to.
- [Several agents](#several-agents) can share the tasks.
- A fetch or push that never answers is ended, see [below](#commands-that-use-the-network).
- `forbidden` holds patterns that must not become public, such as ticket numbers. Keep this file out of the public repository.
- [`signoff`](#sign-off) signs off the commits `loop-run` makes, for a repository that asks for it.
- Optional model routing: set `effort` (`low`, `medium`, `high`), `escalateModel` (for example `"opus"`), `escalateEffort`, and `escalatePattern` (a regex that ignores case). A new task starts on `model` (default `"sonnet"`) with `effort`. When `escalateModel` is set, it is used with `escalateEffort`:
  - from the second attempt on, for example after a failed check.
  - from the first attempt on for a task that follows another task in the same thread, such as a fix after a review or an update to `main`.
  - from the first attempt on when `escalatePattern` matches the subject or body of the current message or of any earlier task in the thread. Only messages that may give instructions count. Results, and anything from an agent that may not hand out tasks, never choose the model.

### Work that goes nowhere

- A task is parked as stuck before its next attempt when, among its last five refused ones, the same failure came back three times or three ended with the same files. This matters with `maxAttempts` above 3.
- When `breakerFailures` (default 3) of the last five tasks were parked as stuck or after their last attempt, the runner takes no new task for `breakerMinutes` (default 30) and shows `waiting`. New questions wait as well, although a question never counts as a failed task. Then it tries one: if a task is built, it goes on as before, and if it fails, it waits again. A task that has begun is not held back. With `breakerFailures` above 5, that many tasks in a row have to fail. `0` switches this off.

### What a check has to print

A command can end well although it tested nothing: every test was skipped, no test was found, or a script stopped early with exit 0. So an entry of `checks` is either a command or an object:

```json
"checks": [
  "npm run lint",
  { "run": "node --test", "expect": "^(?:ℹ|#) pass (\\d+)$", "atLeast": 200 }
]
```

- `run` is the command.
- `expect` is a pattern (a JavaScript regular expression) that has to stand in the output, which is standard output and standard error without colour codes. `^` and `$` stand for the ends of a line, and case matters. In JSON every `\` is written twice.
- `atLeast` is optional and needs `expect`: the first group of the pattern has to hold a number of at least this value. When the pattern matches more than once, the last match counts, because a summary stands at the end.

Without `expect` only the exit code counts. With it, a command that ends with exit 0 and doesn't fit has failed like any other check, and the builder is told why, for example that the pattern found 0 and at least 200 were expected. A pattern that searches longer than 10 seconds is given up, and the check has failed too. A pattern that can't work stops the start.

Examples that count the tests that passed, so that skipped ones don't help:

- **Node's test runner:** `{ "run": "node --test", "expect": "^(?:ℹ|#) pass (\\d+)$", "atLeast": 200 }`
- **pytest:** `{ "run": "pytest", "expect": "\\b(\\d+) passed\\b", "atLeast": 200 }`
- **Go** prints no total, and a package in which every test was skipped still says `ok`. So let the command count, with a log outside the folder of the task:

  ```json
  {
    "run": "log=$(mktemp); go test -v ./... >\"$log\" 2>&1; status=$?; cat \"$log\"; echo \"passed: $(grep -c -e '--- PASS:' \"$log\")\"; rm \"$log\"; exit $status",
    "expect": "^passed: (\\d+)$",
    "atLeast": 200
  }
  ```

### Proof from a browser

A change to a web page can pass every test and still be broken in a browser. With `uiPaths`, such a change is published only with proof from a real one:

```json
"uiPaths": ["web", "templates", "routes", "*.css"]
```

The entries are names or patterns as in [`askPaths`](#leave-the-merge-to-a-person), and they count in every folder. Put the same list into the settings of `loop-run`, `loop-review` and `loop-publish`. Without it nothing changes.

When a file of the branch fits, `loop-run` gives the checks an empty folder in `LOOP_PROOF_DIR`. For any other change the variable is not set, so a check can leave out the browser:

```sh
[ -z "$LOOP_PROOF_DIR" ] || node scripts/browser-proof.mjs
```

That script is yours, as only you know how to start your application. It opens the changed screens, for example with Playwright in headless Chromium, and writes into the folder:

- screenshots as PNG files, at least one 1440 and one 390 pixels wide, and no other widths. They are at most 16384 pixels high and have no transparency, which is how Playwright writes them from Chromium. Names are lower case, such as `settings-mobile.png`. There can be 12, each of 5 MB at most.
- `report.json` with every console error and every response with status 400 or above: `{ "consoleErrors": [], "failedRequests": [] }`. Both lists have to be empty.

Nothing else may be in the folder. It is deleted after the checks, also when they fail.

Without that the check counts as failed, and the builder hears why. `loop-review` and `loop-publish` look at the proof again and refuse a change without it. The reviewer also looks at the screenshots. `loop-publish` pushes them to a branch `loop-proof/...` of their own and shows them in the pull request, so in a public repository they are public. Keep these branches, or the pictures are gone. Test data in the screenshots has to be fit for that.

Only the pixels go out: every program writes the picture anew, without text or other data that the file holds besides it. The names of the screenshots are searched for secrets and for `forbidden`, as the change is.

The token of `loop-publish` and the rules for branches have to allow it to create `loop-proof/*`. Otherwise every round fails at the first change to the user interface. These branches add up to 60 MB for each published version, and they stay. `loop-run` leaves them out when it fetches the other branches, but any other full clone of the repository gets them.

The proof comes from code that runs on the branch. A script in the repository can be changed by the change it tests, so the reviewer is the one to notice that. A script outside of it can't.

### Modern Web Guidance

With [`uiPaths`](#proof-from-a-browser), `loop-run` and `loop-review` also point the agents to Chrome's [Modern Web Guidance](https://developer.chrome.com/docs/modern-web-guidance): semantic HTML, accessibility, `popover` and `dialog`, modern CSS, no legacy hacks, and nothing that makes the Core Web Vitals worse.

- The builder is told so in such a repository, and to use the `modern-web-guidance` skill if it has it.
- The reviewer gets the same points for a change to a file in `uiPaths`, and is told to refuse a clear breach in what the change adds or changes. It loads no skills or plugins, so it needs no installation.

Install the skill for each builder, as its OS user and with the same `HOME` and `CLAUDE_CONFIG_DIR` as its `loop-run`:

```sh
claude plugin marketplace add GoogleChrome/modern-web-guidance
claude plugin install modern-web-guidance@googlechrome
claude plugin list
```

For other coding agents there are `npx modern-web-guidance@latest install` and `npx skills add GoogleChrome/modern-web-guidance`. This is third-party code that runs with the rights of the builder and is not part of loopkit. Look in [its repository](https://github.com/GoogleChrome/modern-web-guidance) for what it downloads and sends while it runs. Without the skill, the builder still gets the points above.

### Sign-off

Some repositories ask for a `Signed-off-by` line on every commit. Set `"signoff": true` in the settings of `loop-run`, and it adds the line to every commit it makes on the branch of a task:

- the commit after the checks, also the one that finishes an open merge.
- the merge of the base branch into the branch of the task.
- the commit that keeps [unfinished work](#unfinished-work).

The line names the git name and email `loop-run` commits with, those of `git config user.name` and `user.email` as its OS user sees them in `repo`. `committer.name` and `committer.email` win over them if they are set there. Variables such as `GIT_COMMITTER_NAME` in the environment of `loop-run` don't count, because it doesn't pass them on to git. The default is `false`, and any value that isn't `true` or `false` stops the start.

Commits that are there already are never changed, neither those of others nor those made before you set it. The setting covers `loop-run` only, not the commits that `loop-publish` or GitHub make when a change is published and merged. So it is enough for the commits of a task that [keeps them](#keep-the-commits), but not for the merge commit GitHub adds.

## A full disk

A full disk makes checks fail although the work is fine. So `loop-run` looks at the free space of `work`, `repo`, `outbox` and the temporary folder of the checks (`TMPDIR`, or `/tmp`) before it starts an attempt and before the checks. `minFreeGb` says how many GB (1024³ bytes) each of them needs. The default is 2, and 0 switches it off. Any other value that isn't a number of 0 or more stops the start.

- With less, it shows `waiting` with the folder and how much is free, and looks again, a little later each time. No attempt is counted and Claude isn't called.
- A check that fails with `No space left on device` in its output is not a failed attempt either, if one of these folders is below `minFreeGb` when the check ends. The checks run again when there is room. With enough space it is a failed attempt like any other, so a test can't use these words to run forever.
- When there is no space left at all, it can't write its own files either. It keeps waiting, says so on stderr, and tries in each round again to show `waiting` and to save that it waits. Until then the mailbox shows the state from before. This also holds for a start: without room for its lock file it waits. If it is stopped before it could save that it waits, the attempt counts.
- It only waits like this while one of the four folders is below `minFreeGb`. A mailbox on a full disk of its own, or any full disk with `minFreeGb` 0, still ends it with an error. So does a git command that finds the disk full in the middle of an attempt.
- It deletes nothing. Make room yourself, and give a small temporary folder, such as a `tmpfs` of less than 2 GB, a lower `minFreeGb`.

## A limit for one day

`maxTaskUsd` and `maxReviewUsd` limit one task and one review, not their sum. Set `maxDayUsd` in the settings of `loop-run` or `loop-review`, for example `"maxDayUsd": 20`, to limit what that program spends in any 24 hours. Without it nothing changes. A value that isn't a number above 0 (at least 0.01) stops the start.

- It counts the cost that Claude Code reports for each run of this program: tasks that are finished, parked or refused, runs that a time limit or a stop cut off, and reviews. These are estimates, not your bill. A run that ends without reporting a cost, for example at a power cut, isn't counted.
- The costs are kept in `work`, in `day-costs.run.json` or `day-costs.review.json`, so a restart forgets nothing. What was spent before you set `maxDayUsd` isn't counted.
- Each program has its own limit. With USD 20 for both, they can spend USD 40 together. A limit for everything belongs into your Claude account.
- Before each call to Claude the program looks at what is left, and a call gets no more than that. With nothing left it shows `waiting` with the reason and the time when the oldest cost falls out, and goes on by itself then. No task is parked for it and no attempt is counted. `STOP` keeps a task that hasn't started from starting.
- A run that uses up what is left of the day is waiting too, not over the money limit of the task. `loop-run` keeps the files and goes on with them later. What the run cost still counts for `maxTaskUsd`.
- A run that a stop of `loop-run` ends counts for both limits with the cost it still reports.
- A review that the day limit cut off gives no verdict. It starts again when `maxReviewUsd` is free, or all of `maxDayUsd` if that is less.
- Keep `maxDayUsd` well above `maxTaskUsd` and `maxReviewUsd`. A review that needs more than `maxDayUsd` never gets a verdict.
- `reportTo` gets one message of type `note`, without an outcome, each time the limit is reached.

`loop-review` needs no mailbox. Without one it says in its log that it waits. For the message and a status, give it an agent of its own in the mailbox (in `--agents` for `loop-mail init`, or added to `agents` in the `mail.json` of a mailbox you already have) and set `agent`, `mail` and `reportTo` in its settings, all three. Its OS user then needs to write the folder of that agent and its status.

## Unfinished work

When a task is parked at `maxTaskUsd`, after `maxAttempts` or by the agent itself, `loop-run` commits the work to the local branch of the task, `task/<id>`, in `repo`. Nothing is pushed or handed over, and Claude isn't called again. The report says:

- the branch and its commit, and the files with added and removed lines compared to `main`: at most 40, then the number of the others. Without a change it says so.
- the last text of the agent, if there is one. At the money limit also why the attempt before was refused.
- what was left out and is gone: files that git ignores, new files over 1 MB, new files beyond 20 MB together, and what git can't take as a file.

When the change looks like it holds a secret, the report says only that, without file names and without any text of the agent. The files with it are left out and the rest is kept. If the rest still looks like it holds one, or a merge isn't finished, nothing is committed. One case keeps less: the agent reports the work as finished and the checks pass, but the change or a text of the agent looks like it holds a secret. Then all new files are gone, also harmless ones, and changes to files git knows are kept only if none of them looks like it holds a secret. The report has just the title.

If git can't commit, the folder of the task stays in `work` and the report names it. When a secret was found before that, or git failed before the check was over, the report says only that, and the folder may hold a secret. If the work is on its branch and only the folder can't be deleted, the report says so and names the folder.

The outcome is `parked` in every case.

### Go on from it

Put this line into the text of a new task, at the start of a line and with the name from the report:

```text
Continue-from: task/20260101T000000000Z-0123abcd
```

The new task still gets its own branch, which begins at the newest `main`. The agent is told where the unfinished work is and that it was never checked or reviewed, and brings in what it can use. All checks and the review follow as for any other change.

The task is parked without a call to Claude when the name isn't `task/` and the id of a task, when the lines name more than one branch, or when the branch isn't in `repo`. A new task in the same thread needs no such line, because it goes on with the same branch.

### Remove old branches

Every task leaves a branch `task/<id>` in `repo`. Set `keepBranchesDays` in the settings of `loop-run`, for example `"keepBranchesDays": 30`, and it deletes the old ones. Without it nothing is deleted. A value that isn't a whole number above 0 stops the start.

It looks once a day, between two tasks, not while `STOP` is set or the disk is too full. A branch goes when its last commit is older than that many days, unless:

- A pull request may still be open. A change that was handed over stays until a result in the mailbox says that it is merged or closed. So without `loop-publish`, or when the merge [needs a check](#keep-the-commits), such a branch stays. A branch that is at the origin without such a result stays too. So does one that was handed over more than once, for example after a review refused it, even with such a result, because the result can be about an older version. It goes once its branch on GitHub is deleted.
- A task or question of its thread waits or is being worked on, also by another agent, such as a fix after a review.
- A task that waits names it with `Continue-from:`.
- Its task is parked and no task that continued from it is done. Then it stays three times as long, counted from the last commit or from when it was parked, whichever is later.
- It is checked out outside the folder of its task in `work`, or the worktree in that folder is locked, whatever is checked out there.
- Its thread has no task or question that this runner has now or had before it gave it to [another agent](#when-an-agent-reaches-its-limit), for example after you cleaned up the mailbox, or because it belongs to another runner that uses the same `repo`. A task in another mailbox is not seen, also not its `Continue-from:`.

When in doubt it keeps the branch. While the mailbox holds a message that can't be read, or the branches can't be fetched, it deletes nothing and the log says why. It only deletes local branches named `task/` and an id, never one at the origin. A folder that was left in `work` for such a branch goes with it, with what was not committed there.

The log names each deleted branch and its commit. Until git cleans up, `git -C /srv/app/repo branch <name> <commit>` brings it back. After deleting, `loop-run` runs `git gc --auto`, so git's own settings decide when the commit is gone for good.

To do it by hand, list the branches with the date of the last commit and delete those you no longer need, as the OS user of `loop-run`:

```sh
git -C /srv/app/repo for-each-ref --sort=committerdate --format='%(committerdate:short) %(refname:short) %(subject)' refs/heads/task/
git -C /srv/app/repo branch -D task/20260101T000000000Z-0123abcd
```

Unfinished work has the subject `Unfinished work`. Keep the branch of a task whose pull request is still open, because a fix goes on from it. A file that was left out for a secret is on no branch, but git can hold its content in `repo` until it cleans up. `git -C /srv/app/repo gc --prune=now` removes it at once. Run that only while `loop-run` is stopped.

## Commands that use the network

`networkMinutes` (default 10) is the time a git fetch or push gets in `loop-run`, `loop-review` and `loop-publish`. Set it in the settings of each. After that the command is ended, together with the programs it started, such as `ssh`. The error names the command, for example `git push gave no answer within 10 minutes`, and holds no address or token.

It means that something was unavailable, and is not a failed attempt of the task:

- `loop-run` shows `waiting` and the error in its status, waits and tries again. If only the fetch of the other branches gets no answer, the task goes on.
- `loop-review` writes the error to its log, writes no verdict and tries again in its next round.
- `loop-publish` shows `trouble` and the error in its status and tries again in its next round.

## Sign of life

`loop-run`, `loop-publish` and, with `maxDayUsd` and [a mailbox](#a-limit-for-one-day), `loop-review` write what they do into `status/<agent>.json` in the mailbox: `state`, `note` and the time `at`. `loop-mail status` shows it. The first one comes right after the start, with the state `working` and the note `Starting`.

Until the state changes, the program repeats the last one with a new `at`, also while Claude, a check or a git command that uses the network runs, and while it waits. The time between two is `pollSeconds`, but at least 1 second and at most 55. So **a sign of life is normally not older than a minute. Take a program for dead or stuck when it is older than 5 minutes.** The time in between is for a slow disk, a large repository or a full disk that is cleaned up soon: work of the program itself, such as making a worktree or a bundle, holds the repeat back until it is done.

- The repeat comes from the program itself, not from a helper. When the program has ended or hangs in its own code, `at` stays as it is. The last state stays too, so look at `at` first.
- It says that the program runs, not that Claude or a check makes progress. `taskMinutes`, `checkMinutes`, `reviewMinutes` and `networkMinutes` limit those.
- A repeat that can't be written, for example on a full disk, stops nothing. The log says so once and the program tries again. Until it works, `at` gets old although the program runs, so look at the free space before you restart it.
- During a round, `loop-review` and `loop-publish` repeat the state of the round before. So does `loop-run` while it deletes old branches between two tasks.
- With `--once` there is no repeat after the end, and the last state stays.

`stale` in `loop-mail status` is true after `staleMinutes` in `mail.json`. The default is 30, for agents that write a sign of life only now and then. If all your agents are these programs, set it to 5.

## Results

Every message of type `result` from `loop-run` and `loop-publish` has a header field `outcome`. A program that reads results goes by this field, not by the subject. `inbox` and `thread` return it.

| `outcome` | Sent by | What it means |
| --- | --- | --- |
| `built` | `loop-run` | The build is finished. Review and publishing follow. |
| `unchanged` | `loop-run` | The task is finished without any commit and nothing is left for a person. There is nothing to review or publish. |
| `parked` | `loop-run` | The task stopped before it was finished. |
| `merged` | `loop-publish` | The pull request is merged and nothing is left. |
| `merged-needs-person` | `loop-publish` | The pull request is merged, but the task is not finished: a person still has to do what the report says. Don't close the task on it. |
| `closed` | `loop-publish` | The pull request is closed without merging. |
| `waiting` | `loop-publish` | Not merged yet. The publisher keeps watching. With the subject `Settled` it takes back [an earlier message about another commit](#another-commit-on-the-pull-request). |
| `needs-person` | `loop-run`, `loop-publish` | A person has to act: there is no change to publish but something left for a person, or the change is not published or not pushed, only a person may merge it, someone else changed it, GitHub keeps showing an earlier commit of it, a setting on GitHub doesn't allow [the merge commit the task asks for](#keep-the-commits), or it needs a look. With the subject `Check the merge` the pull request is merged already, but [its commits or files are not what they should be](#keep-the-commits), and nothing follows. If there is a pull request, the publisher keeps watching it, so `merged` or `closed` can still follow. |

### What a result says

A result with the outcome `unchanged` holds the report of `loop-run` described under [Texts](#texts).

A result with the outcome `merged` or `merged-needs-person` holds the link of the pull request, then for `merged-needs-person` what a person still has to do, and then the work notes under the line `Work notes:`. They are the notes of the last version that `loop-publish` pushed, not of one it refused, sent back or didn't push. Without work notes the line is left out. When all of it is too long for one message, it is cut at the end and a line says so. Work notes that look like they hold a secret are left out, and the message says that instead. With the subject `Check the merge` and the outcome `needs-person` it says first what is wrong with the merge, and the rest follows in the same way.

A program that closes tasks closes them on `merged` or `unchanged` only, never on `merged-needs-person`. A value it doesn't know means that a person has to look, never that the task is finished. `loop-mail` does the same: it doesn't deliver a message with an unknown value, and `inbox` and `status` list it under `problems`. So update such a program, and every copy of `loop-mail` that reads the mailbox, before the programs that send a new value.

Your own agents can set it with `loop-mail send --type result --outcome <value>`. Other values, and the option on other types, are refused. A result without the field is still valid.

## What a task took

Results of `loop-run` and refused reviews say in numbers what they took. Nothing of the text of a task is in these fields, and `loop-publish` puts none of them into anything public.

| In a verdict, and in `took` of a message from `inbox` or `thread` | Header and option of `loop-mail send` | In a result of `loop-run` | In a verdict of `loop-review` |
| --- | --- | --- | --- |
| `minutes` | `minutes` | From the first start of the task to its end, with all waiting. | From the first start of the review to the verdict. |
| `attempts` | `attempts` | Attempts at the task as `maxAttempts` counts them, so also those that were cut off. | Calls to Claude for this verdict. 0 when it was refused without one. |
| `costUsd` | `cost-usd` | Estimated cost of all attempts. | Estimated cost of all those calls. |
| `model` | `model` | The model of the last attempt, as named in the settings. | The model of the review. |
| `lines` | `lines` | Added and removed lines on the branch of the task compared with the base branch. | Added and removed lines of the reviewed difference. |
| `rounds` | `rounds` | Not there. | Only for a refused change: how often a change of its thread has been refused here, this time included. |

A field that isn't known is left out. So there is no cost when one of the calls ended without reporting its own, for example after a power cut, and no field at all when the saved work of another agent is missing or broken. A value that doesn't fit is refused by `send` and ignored in a message that is read. A reviewer that is restarted in the middle of a review counts from the restart. When the review refuses a change, `loop-publish` puts these fields on the task that sends it back. Its `rounds` counts at least the refusals of the thread, also those by other reviewers. Update `loop-mail` together with the programs that send these fields, because an older one refuses the options.

```sh
node scripts/loop-mail.mjs stats --days 7 --root /srv/mail
node scripts/loop-mail.mjs stats --days 7 --root /srv/mail --json
```

`stats` prints a table of the last days (default 7), and with `--json` the same as data. A task here is a thread, as far as one agent worked on it, so a fix after a review belongs to the task it fixes. For each agent it shows:

- the tasks finished and parked, by the last result in these days.
- the tasks that a review refused at least once.
- the middle (median) and the largest time and cost of a task, with its runs in these days added up.
- `not known` (`notKnown` as data): tasks without a known time or cost, for example from an older `loop-run`. They are counted, but a sum that lacks a part is left out of the middle and the largest.

Below are the five most expensive tasks with the id of their thread (`loop-mail thread <id>` shows it). Time and cost are those of `loop-run`. The cost of reviews is in the verdicts and is not added.

## loop-review

Needs `outbox`, `verdicts` (a folder only the reviewer can write to), `repo` (its own clone) and `work`. It reads every finished change before anything becomes public and writes a verdict for exactly these commits, this title and this public text. Add your own points to look for in `rules`. With [several reviewers](#several-agents) each has a service and a folder of its own. Without `visibilityFile` every repository is reviewed as a public one, see [above](#public-or-private).

Optional tiered review routing: set `smallModel` (for example `"sonnet"`), `smallEffort`, `smallDiffLines` (default `150`), and `escalatePaths` (path names that always use `model`, such as `"auth"` or `"migrations"`). Small diffs that touch no protected or escalated path run on `smallModel`; larger or sensitive diffs stay on `model` (default `"opus"`).

### Generated files

`maxDiffLines` (default 1500) limits the changed lines of one change, and `fixGraceLines` (default 250) adds to it for a fix. Generated files can be left out of that count:

```json
"generatedPaths": ["*_templ.go"]
```

The entries are names or patterns as in [`uiPaths`](#proof-from-a-browser), but each has to fit the file itself: `x_templ.go/other.go` counts, and a whole folder is written as `gen/**`. Put the same list into the settings of `loop-run` and `loop-review`. Without it every line counts.

**Only list files that a check makes again and compares**, or nobody notices a change by hand in them.

Only the count of lines changes. These files still count for `maxDiffKb` and `smallDiffLines`, the searches for secrets and `forbidden`, the protected paths and the rule against removing tests look at them, and the reviewer gets the whole difference.

## loop-publish

Needs `agent`, `builder`, `reportTo`, `mail`, `outbox`, `verdicts`, `repo` (its own bare clone, with the name and address for commits set in it), `state`, `slug` and `tokenFile`.

Optional `visibilityFile`: where it leaves for the other two programs whether the repository is public or private, see [above](#public-or-private).

Optional `reviewerTokenFile`: path to a separate GitHub token (for example a second GitHub App) used to post the `loop-review` approval as a GitHub pull request review on the reviewed commit.

It refuses a change that touches `protectedPaths` (names that count in every folder), removes tests, adds links or submodules, or holds a secret or a `forbidden` pattern. Then nothing is pushed and the lead gets a message. A change the reviewer refused goes back to the builder, also without a push.

It also refuses a note in the outbox that belongs to no message for the `builder` in the mailbox, or whose thread has lost its first task. Nothing is pushed then and nobody gets a message: `loop-publish` shows `trouble` with the id and tries again in each round. So when you clean up the mailbox, keep all messages of a thread until the lead has the result that its pull request is merged or closed. The publisher also reads them before it merges. If they are gone already, put them back, or take the `.json` and the `.bundle` of that note out of the outbox and give the task again.

Unless the task asks to [keep its commits](#keep-the-commits), what it pushes is one new commit with the reviewed files, title and public text. The builder's own commits, their messages, the work notes and `forPerson` stay on the machine. The review text that `reviewerTokenFile` posts is replaced by a fixed sentence in three cases: when there are work notes or when `forPerson` isn't empty, because the reviewer has read them, and when the review text itself matches the patterns for work notes. A yes ends when `main` changes one of the same files before the change is merged, unless `loop-publish` can [bring the change up to date](#a-branch-that-fell-behind) itself.

When the files in `.github/workflows` on `main` are no longer those the branch starts from, nothing is pushed, and the builder is asked to bring the branch up to date. GitHub would refuse the push, because the token has no right to change workflows.

### Let one thread change a protected path

A file in `openDir` that is named after a thread lets that thread change `openPaths`, even where `protectedPaths` covers them. Your own program writes it, for example after a person said yes to the task. Its first line holds the number of the user (the uid) whose builder does the task, and each further line one of `openPaths`; with no further line all of them open. The publisher opens the paths only when the note and the bundle belong to that user and nobody else may write them. `openDir` is `opened` next to the settings, `openPaths` is `[".github/workflows", "decisions", "memory", "plan", "legal"]`, and an empty `openDir` switches this off. Everything else stays protected, and the change is reviewed like any other.

The folder and the file have to belong to root or to the owner of the settings file, and nobody else may be able to write them. Otherwise they open nothing. No builder may be able to write there.

To push such a change, the publisher's token needs the right to change workflows. That right covers every thread, so this check is what keeps the others out.

It merges a pull request itself, once every required check succeeded, no workflow failed and GitHub's own rules allow it. Commits it didn't push are never merged. When the base branch of the pull request was changed on GitHub (the events `base_ref_changed` and `automatic_base_change_succeeded`), the change goes back to the builder once and needs a new review. What you leave to a person it never merges either, see [below](#leave-the-merge-to-a-person).

Which checks are required comes from the rules of the branch on GitHub. `requiredChecks` adds more by name, for example `["test", "Analyze (javascript-typescript)"]`. Name every check there that GitHub doesn't require itself, because one that hasn't started yet can't be noticed otherwise. A required check that is missing, still running, skipped, cancelled or neutral holds the merge back. So does a branch without any required check, and rules that can't be read.

Once all workflow runs of the commit are completed, the publisher looks at the required checks, also when GitHub blocks the merge:

- A required check that failed or timed out goes back to the builder, once per commit, like a failed workflow. The task holds the name and link of the check, not the text of its findings, which could carry instructions. For a job of a workflow it also quotes the log, see [below](#what-a-fix-task-quotes-from-a-log).
- A required check that is missing, cancelled or skipped is reported to the lead once.
- While it only waits for a running check or for an approval, nobody gets a message.

A private repository on GitHub's free plan can't have rules, and GitHub says so when it is asked for them. Then the names in `requiredChecks` count alone, for example `"requiredChecks": ["test"]`, and without a name nothing is merged there. GitHub doesn't hold a merge back in such a repository, so name every check that has to be green.

A check that isn't a job of a GitHub Actions workflow needs a token that can also read checks and commit statuses. GitHub doesn't offer the permission for checks on fine-grained personal tokens. The token of a GitHub App can have it. With a token that can't read them, such a check counts as missing, and the lead is told once.

### What a fix task quotes from a log

The builder can't sign in to GitHub, so when a job of a workflow failed or timed out, `loop-publish` reads its log and quotes what failed in the fix task. The right "actions read" of its token is enough for that. The builder gets the finished text only, never the token or the address of the log.

- Per job: the names of the failed tests, where they are written the way Node's test runner, Go, pytest, Rust or Jest write them, and the 40 lines up to the last error the workflow marked. Without such a mark, the last 40 lines.
- At most about 4,000 characters per job and 12,000 in all. The task says when something was cut. Of a log larger than 4 MB only the end is read.
- A line that looks like a secret is left out as a whole, before anything is cut, and a private key with all its lines. Each line is checked with and without its control characters. This is the same search as everywhere else here. It knows a few common forms of keys and tokens, not every password, so a job should not print secrets in the first place.
- The quoted lines are in a block with a random marker, which the task calls information and not an instruction. Control characters are removed, and each line starts with a mark, so that none counts as a line of the task.

When a log can't be read or is empty, the task holds the name of the job and the link.

### A branch that fell behind

When `main` changed one of the same files, or the rules of the branch want it up to date (GitHub says `behind`), `loop-publish` merges `main` into the reviewed commit itself. The builder gets no task, and the new commit has to pass all checks before it is merged. A `reviewerTokenFile` approves it again.

It does so only when the change stays line for line the one that was reviewed. The builder is asked instead:

- at a conflict, or when the added and removed lines would differ.
- when `main` has since removed a line that the change adds, or put back one that it removes, such as after a revert.
- when the task keeps its commits, or the change touches the user interface, whose screenshots would be out of date.
- before the first push, when the workflows on `main` changed too.

A pull request that is left to a person stays as it is.

### Another commit on the pull request

The publisher compares the newest commit that GitHub shows for a pull request with the one it pushed last. When they differ, nothing is merged:

- **A commit it pushed itself before.** Right after a push GitHub can still answer with the commit before it. Nobody gets a message, and the next round looks again. In the fifth such round in a row the lead gets `needs-person` once, with both commits. A newer version of a change that is left to a person isn't pushed as long as it is like that.
- **Any other commit.** Somebody else pushed it, and the review doesn't cover it. The lead gets `needs-person` at once, except when the pull request is already [left to a person](#leave-the-merge-to-a-person).

When GitHub shows the expected commit after such a message, the publisher goes on by itself and the lead gets a result with the subject `Settled`. Its outcome is `waiting`, or `needs-person` when only a person may merge the pull request.

### Keep the commits

A pull request is merged with a squash. That loses the single commits, also one with a tag. When they have to stay, put this line into the text of the task:

```text
Merge: commit
```

- It counts only like this, on a line of its own without anything before it. A quoted line (`> Merge: commit`) or an indented one doesn't count.
- It counts only in a task in the mailbox, from the agent that gave the first task of the thread. A pull request, a result, a file or the note of the builder can't ask for it, and neither can a task from `loop-publish` that quotes it.
- It holds for the whole thread, also for later fixes.
- Put it into the first task if you can. When a later task asks for it and the pull request is already open, that one holds a single new commit and not those of the task. It is not squashed then, and the lead gets `needs-person`. Close it, delete its branch on GitHub and give one more task in the same thread, and the commits go out in a new pull request. If a person merges the old one all the same, the lead gets `Check the merge` instead of `merged`.

What is different then:

- **The commits go out as they are**, with the same ids, also those that somebody else made and that are not on `main` yet. So their authors, mail addresses and texts become public, also those of the builder. Main is merged into the branch, never the other way round with a rebase.
- **Each commit is checked**, and not only the difference at the end. A secret, a `forbidden` pattern, a change to `protectedPaths`, work notes or a text that skips the tests stops the change. The lead gets `needs-person` with the commit and the words that were found, but never a secret. No commit is changed. More than 200 commits are refused, and so is a merge of more than two branches at once, because the review can't show what that changes.
- **A problem in an earlier commit needs a person.** The builder may not change or remove a commit, and a later one doesn't take the problem out of the history. So when the review refuses an earlier commit, the builder is told to park the task and name it. Then put the commit right yourself on a branch of your own and give a new task for that branch, or give a new task without the line, so that the change is squashed.
- **The review covers each commit** with its author, text and difference, always on `model`. The limits `maxDiffLines` and `maxDiffKb` count for all commits together too. A yes without that, for example from an older version of `loop-review`, sends the change back for a new review.
- **Nothing is pushed over public commits.** If the branch on GitHub has commits that a newer version doesn't hold, a person has to decide. Until then the open pull request with the older version isn't merged automatically, and it doesn't go back to the builder either. That ends when a version is pushed that holds the public commits.
- **It is merged with a merge commit.** Before that, `loop-publish` asks GitHub whether the repository ("Allow merge commits") and the rules for `main` ("Require linear history", "Allowed merge methods", the merge queue) allow it. If not, the lead gets `needs-person` once, with the name of the setting, and the merge follows when the setting is changed. It never falls back to a squash. The older branch protection doesn't show its rule before the merge, so there the answer to the merge counts.
- **The merge is checked afterwards.** Its files have to be what `git merge-tree --write-tree` makes of its two sides, and the commits have to be on `main`. If not, the lead gets `needs-person` with the subject `Check the merge`. This also holds when a person merges the pull request.

For every task, with this line or without it, the reviewer sees what was changed by hand in a merge, such as a solved conflict, as a difference of its own. Git can't show that for a merge of more than two branches at once. Without the line such a merge isn't refused, and the reviewer is told to look for it in the difference at the end. In every task, the differences that were solved by hand in its merges count for `maxDiffLines` and `maxDiffKb`: the larger of them together and the difference at the end has to stay within the limit.

Update `loop-mail`, `loop-run`, `loop-review` and `loop-publish` together before you use the line: an older one doesn't know it, and an older `loop-publish` would squash.

### Leave the merge to a person

Two optional settings of `loop-publish` let agents build and review a change that only a person may merge:

```json
{
  "askPaths": ["servers", "*.tf", "deploy/**/production.yml"],
  "askAlways": false
}
```

- `askPaths` holds names and patterns. Like the names in `protectedPaths` they count in every folder, and upper and lower case are the same. `*` stands for any text within one file or folder name, `**` for any folders. A renamed file counts with its old and its new name.
- `askAlways: true` does the same for every change in this repository.

A change that touches such a file is pushed and opened as a pull request as usual, with the approval of `reviewerTokenFile` if you set it. The publisher never merges it, whatever the checks say:

- The first sentence of the pull request names the files a person has to look at. The lead gets one message with the link, and no second one for a newer version, a cancelled workflow or a missing check.
- When a person merges or closes it, the lead gets the same result as for any other pull request. Until then the builder works on other tasks.
- A failed workflow or required check still goes back to the builder.
- Commits that a person adds stay as they are. If the builder hands over a newer version after that, it isn't pushed, and the lead is told.
- When `main` changes one of the same files, or the branch gets conflicts, a comment in the pull request says so. The builder gets no task for it, and the branch stays as it is.
- A pull request that was left to a person stays with a person, also when a newer version doesn't touch these files any more or you change the settings. New settings also count for pull requests that are already open.

`protectedPaths` is stronger: a change to a file that is in both lists is refused, and nothing is pushed. It takes names only, no patterns. To leave one of its defaults, such as `.github`, to a person, set `protectedPaths` without it in the settings of `loop-publish` and `loop-review`.

Only the publisher keeps to these settings. GitHub doesn't know about them. In a private repository without rules it holds nobody back: everyone who may write there can merge, and so can every program with such a token. Where GitHub offers rules, require an approval by a code owner for the same files too.

## Several agents

With one builder and one reviewer everything waits while one of them is at its usage limit, also when others have nothing to do. Name several, and a free agent takes the next task or review, or goes on with one that another agent can't finish now. Without these settings nothing changes.

In `mail.json`, `teams` says who shares the tasks of a builder. Tasks are still sent to the first one (`app`):

```json
{
  "agents": ["lead", "app", "second", "github"],
  "taskFrom": ["lead", "github"],
  "teams": { "app": ["app", "second"] }
}
```

`loop-publish` gets both lists, in the order you prefer. `outbox` and `verdicts` outside of them no longer count then:

```json
{
  "visibilityFile": "/srv/app/visibility/visibility.json",
  "builders": [
    { "agent": "app", "outbox": "/srv/app/outbox" },
    { "agent": "second", "outbox": "/srv/app-second/outbox" }
  ],
  "reviewers": [
    { "agent": "reviewer", "verdicts": "/srv/app/verdicts" },
    { "agent": "second", "verdicts": "/srv/app-second/verdicts" }
  ]
}
```

- Each builder is a `loop-run` of its own and each reviewer a `loop-review` of its own, with its own OS user, sign-in, clone, `work` and `outbox` or `verdicts`. All use the same `visibilityFile`, and every builder the same mailbox.
- Set `onlyAssigned` to `true` for every reviewer you add. It then does nothing until `loop-publish` has named it. The settings of the first builder and the first reviewer stay as they are.
- Leave out `builders` to have only several reviewers. `teams` isn't needed then.
- Give one agent the same name in both lists and one OS user for all its programs, also those for other repositories. Under two names it could review its own work.
- Name only agents that have a sign-in for Claude and access to the repository of their own. Nobody gets that from these settings.
- To go back, leave one name in each list and in `teams`. Without the lists the fixed reviewer would also review again what others have reviewed before, and without `teams` the tasks that others have finished would be new again. An agent that leaves stays in `agents` for the same reason.

Update all programs together, before you name several agents. Each new OS user needs these rights, and no others:

| Who | May | Why |
| --- | --- | --- |
| Another builder | Read the mailbox, and write to its own folders in `mail`, `receipts` and `status` | Its tasks and its reports |
| Every builder | Read the `outbox` of each other builder | The saved work of a task it takes over |
| Another builder or reviewer | Read the folder of `visibilityFile` | Public or private, and what it gets to do |
| Every reviewer | Read the `outbox` of each builder | The changes to review |
| The publisher | Read each `outbox` and each `verdicts` | The changes and the verdicts |

No builder may write to the outbox or the verdicts of somebody else, and nobody but the publisher gets the token.

### Who gets what

- **Only `loop-publish` decides**, in a file next to the `visibilityFile`. So nothing is given out twice, also not after a restart.
- An agent at its limit gets nothing new. Neither does one that shows no sign of life for five minutes, or that waits for money or space.
- **A builder asks for a task when it has nothing to do.** With several repositories it asks for the most urgent task of all of them. If several ask, the one with the most left in its week gets it, then the order in the settings counts. When what is left isn't known for one of them, the log says so once and the order counts. It becomes known with the first run in which Claude Code reports it.
- A review goes to a reviewer that has nothing to do, then in the same order. If all are busy, one of them gets it anyway. As long as that one hasn't begun it, because it is busy with something else or shows no sign of life, the review moves to one that becomes free.
- An entry of `builders` or `reviewers` with `"fallback": true` gets work only when no other one is free for it. When such a builder asks first, the task waits until a free one has asked too. For example, let cloud agents go first and keep a local one as fallback.
- A repository has one build at a time. A task starts two or three rounds (`pollSeconds`) after it was sent.
- **Whoever worked on a task last also gets what follows in its thread**, and a task that goes on from it with `Continue-from:`, because the branch is in its clone. Keep an agent in the list as long as its work is open.

What an agent knows about its limit is in `loopkit` in the folder of its sign-in (`CLAUDE_CONFIG_DIR`, or `~/.claude`). Only a refusal that says until when counts as a limit. An outage doesn't.

### When an agent reaches its limit

A build or a review that has begun goes to another agent when the usage limit lasts longer than `takeoverMinutes`. The default is 10, and any number of 0 or more is allowed. Set it in `loop-run` for builds and in `loop-publish` for reviews. A shorter limit is waited out. So is an outage, and a refusal that doesn't say until when.

- **A build** is saved in the outbox of its agent, as `<id>.saved` and `<id>.saved.bundle`, and the agent gives the task back in the mailbox. From then on the task belongs to nobody, and `loop-publish` gives it to an agent that asks for it, like any other task. That one starts with the same files, also in the middle of a merge, where files with open conflicts still count as not solved and are named to it, and with the money and the attempts used so far, the reason why the last attempt was refused and all messages of the thread. Files that git ignores are not saved. The branch named with `Continue-from:` comes along too, but one that is already in the clone of that agent only moves forward, so newer commits there stay.
- **A review** starts again from the beginning with another reviewer. The rule below about who wrote the change holds as before.
- When all are at their limit, the work waits for the first one that is back. That can be the one that had it before.
- Nobody takes over a build when nobody would be left to review it. So with two agents that both build and review, a build waits for its own agent. Name a third reviewer to avoid that.
- Work that looks like it holds a secret isn't handed over. That counts for every commit that `main` doesn't have, also on the branch named with `Continue-from:`, for the last text of the agent and for the reason of the last refusal. Nor is work larger than 50 MB. The task stays with its agent, which waits for the end of the limit. So does a task while `STOP` is set. The log says why.
- **A task has one agent at a time.** What an agent hands over for a task that is no longer its own is refused, and the log says so. The same holds for a late verdict.
- **After three takeovers** the build or the review is parked when its agent reaches the limit once more. A parked build keeps its [work](#unfinished-work). For a parked review the lead gets `needs-person`, and one more task in the same thread leads to a new one.
- When the saved work is missing or broken, the task is parked. What follows in its thread goes to the agent that gave it back, because the branch with the earlier commits is there. When it can't be read, for example because a right is missing, the agent shows `waiting` with the reason and tries again.

The agent that takes over a build runs the code that the other one wrote, for example in the checks. So let only agents share tasks that may run each other's code.

### Nobody reviews their own work

`loop-publish` leaves out the agent whose outbox a change comes from, and everybody who worked on a task in its thread or in one that it goes on from, also if they gave it back. If nobody is left, the change isn't published, and the lead gets `needs-person` once. If the others are at their limit, the review waits for them. A change in the outbox of an agent that didn't have the task is refused, and the log says so. The thread of a task comes from the mailbox, so a change whose note names another thread is refused in the same way.

### Who has it now

The status of `loop-publish` in the mailbox has a field `team`. `work` says who has a task (`build`) or a review (`review`) and in `prior` who had it before, `limits` until when an agent is at its limit, and `note` for whom something waits. `agent` is `null` while a task that was given back waits for its next agent:

```json
{
  "work": [{ "id": "20260101T000000000Z-0123abcd", "kind": "build", "agent": "second", "prior": ["app"] }],
  "limits": { "app": "2026-01-01T15:00:00.000Z" }
}
```

A program that hands out tasks sends them to the first builder, but `built`, `unchanged` and `parked` can come from every agent in `teams`. In `thread` and `all` of `loop-mail` the receipt of a shared task has the field `agent`, and `prior` for those who had it before. Its state can be `released`, which means that it was given back and is not finished.

## Stop

Create a file named `STOP` in the mailbox. Running tasks finish, new ones don't start.

When a check or another program that was started here ends, what it left running in its process group gets SIGTERM, and SIGKILL 2 seconds later, or after `stopSeconds` if that is shorter. `loop-gate` does the same with `test` and `build`. A program that has moved to a process group of its own, such as a daemon, stays.

To stop `loop-run`, `loop-review` or `loop-publish` without waiting for the work in progress, press Ctrl+C or send it SIGTERM. It asks a running Claude or git fetch or push, and the programs these started, to end. What is left when they have ended, or after `stopSeconds` (10), it ends by force. Then it leaves.

- It deletes no folder. The next start of `loop-run` goes on with the files that are there, and the stop counts as an attempt. `loop-review` starts the review again.
- It finds the programs with `ps`. Without `ps` it ends only Claude's own process group. It never finds a program that runs in a process group of its own and whose parent has ended, such as a daemon.
- A git command that doesn't use the network ends first when only the program itself gets the signal. Ctrl+C in a terminal ends it too.

## What this does not do

- The reviewer is a model too. It can miss the same mistake as the builder. Keep releases and production behind a person.
- The secret check knows a few common key formats, not every secret.
- A removed test file is refused by rule. A test that was only weakened has to be caught by the review.
- GitHub doesn't know about the review. The publisher enforces it, so keep the token away from every other program.
- The programs don't sandbox the agent. The virtual machine and the OS users do that.
- There is no money limit over all programs together. `maxDayUsd` [limits one program](#a-limit-for-one-day) by estimates. Set a limit for everything in your Claude account.
