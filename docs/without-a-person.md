# Without a person

How a machine can run the loop when nobody looks after it. [Running agents unattended](unattended.md) describes the programs of loopkit. They are not enough for this: you need some programs around them, which are **not part of loopkit**:

- a **dispatcher**, which hands out tasks and reads the results. In the mailbox it is an agent in `taskFrom`, and the one that `reportTo` names.
- an **updater**, which installs new versions of loopkit.
- a **watcher**, which watches all the others.

Each part below says what loopkit does and what is left for these programs.

## Roles

**loopkit.** With one builder and one reviewer the roles are fixed. With [several agents](unattended.md#several-agents) in the settings, who builds and who reviews can change from task to task:

- A builder asks for a task when it has nothing to do. A review goes to a reviewer that has nothing to do, and when all are busy, one of them gets it anyway.
- When a usage limit lasts longer than `takeoverMinutes`, [another agent takes over](unattended.md#when-an-agent-reaches-its-limit) the build or the review. A build waits for a builder that asks for it.
- Nobody reviews their own work. So a build also waits for its own agent when nobody would be left to review it.

## A task stops

**loopkit.** The mailbox carries the [outcome](unattended.md#results). A task has stopped at `parked` or `needs-person`, and the body of the message says why. A very long report of a parked task is cut.

**The dispatcher** posts the full reason where the task came from. When the text is too long for one comment, it makes several of it. It leaves out only the lines that look like a secret.

A thread holds `maxThread` messages, 8 by default. Results still arrive in a full thread, but a new task is refused. So when `loop-publish` can't send a fix to the builder, the dispatcher gets a result with `needs-person` that only says that the mailbox refused the text. The dispatcher then takes the text from the last verdict of the reviewer (`text` in the file of that change in `verdicts`, which it must be able to read). Or it names the pull request, which is the one for the branch `task/<thread id>`, and its failed checks.

To go on, a person answers and sets the task free again. The dispatcher sends a new task with the answers, the reason and, when the report names a branch of [unfinished work](unattended.md#unfinished-work), the line `Continue-from:` with it.

## A task changes a workflow file

**loopkit.** By default `loop-publish` refuses every change to a [protected path](unattended.md#loop-publish), and `.github` is one. Keep it like that.

**Around it.** The first entry in `checks` of `loop-run` can be a small program of yours that takes the changes under `.github` out of the worktree and saves them as a patch. The checks after it, and the commit, then hold what is really published.

- It compares with the merge base of `HEAD` and main. In the middle of a merge it compares with main itself, the commit in `MERGE_HEAD`. Otherwise it would undo what main changed.
- The checks run in the folder of the task, which is named after the thread, so the program can name the patch after it.
- It runs again with each attempt, when the changes can be gone already. So it must not replace a saved patch with an empty one.
- Keep the program where the builder can't change it.
- `forbidden` and `maxDiffLines` still count these lines, because `loop-run` looks at the change before the checks. Its secret check for the commit runs after them and doesn't see the patch.

**The dispatcher** looks for secrets in the patch, posts it and keeps the task open after the merge until a person has applied it. loopkit knows nothing about the patch: the outcome can be `merged`, or `unchanged` when the task changed nothing else. A person reads the patch before applying it, because an agent wrote it.

## The machine was the cause

**loopkit** waits, without counting an attempt, at a usage limit, at an outage, when a fetch or push gets no answer, and when [the disk is too full](unattended.md#a-full-disk). So no new task starts when the disk is nearly full. A missing tool, or a check or run that takes too long, counts as a failed attempt.

**The dispatcher.** A full disk, too little memory, a missing tool or a time limit says nothing about the task. The dispatcher looks for them in the report of a task that was parked after its attempts. It puts the machine right and hands the task out again, at most twice. Then a person has to look.

The words of an agent can't be checked like that. In them only a missing tool counts, and only when the repair really installed it.

## A new version of loopkit

loopkit doesn't update itself. **The updater** does it like this:

1. It looks at main. Each new commit has to come from a merged pull request that somebody else than its author approved, in exactly the version that was merged.
2. It runs the tests on the machine once more, without network, without keys and without access to the rest of the machine.
3. Changes to how the programs publish, review or carry messages install themselves too. A person says yes, for exactly one commit, only when a workflow or a foreign package changes, when one of these programs changes a line about the keys, or when a review is missing.
4. It refuses the version when the dispatcher doesn't know every [outcome](unattended.md#results) that the new `loop-mail` can send.
5. Each version lies in a folder of its own, and a link names the one in use. One repository starts the new one first. The others follow, each when its agent has nothing in hand.
6. For half an hour it watches for a program that stops or starts over, gives no [sign of life](unattended.md#sign-of-life) or fails in every round. Then all go back to the old version, and this one is not tried again.

## What still needs a person

- an alert from the watcher
- a patch for a protected file
- a yes for a version that waits
- a decision that a task asks for
- what loopkit itself reports as `needs-person` or `merged-needs-person`, such as a [merge that is left to a person](unattended.md#leave-the-merge-to-a-person)

**The watcher** is one program that watches all others, including the dispatcher and the updater. It tells a person in a way that doesn't depend on any of them. `loop-mail status` shows it what the programs of loopkit say about themselves.

## Not a promise

This doesn't protect from a fault that shows only after half an hour, or from a bad change that the reviewer approved and the tests don't catch. See also [what loopkit does not do](unattended.md#what-this-does-not-do).
