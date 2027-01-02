# Approval inbox

One label such as `blocked` mixes what waits for you with what waits for other work. `scripts/loop-inbox.mjs` keeps them apart in the issues of one repository, and brings what waits for you to Telegram.

| Label | Meaning | What the program does |
|---|---|---|
| `needs-decision` | Waits for a decision, an approval or a step by hand | Sends one card to Telegram |
| `waiting-on-pr` | Waits for other issues or pull requests | Makes it `ready` when all of them are closed |
| `deferred` | Set aside for later | Nothing |

It needs plain Node.js 26 or newer and no webhook, workflow or open port: it asks GitHub and Telegram itself.

## Set it up

1. Create a bot with `@BotFather` in Telegram. Use a bot of its own for this, without a webhook: two readers of one bot take each other's presses.
2. Write to the bot, or add it to your group. Find the number of the chat and of your user in the answer of `https://api.telegram.org/bot<token>/getUpdates`. Don't paste that address anywhere, it holds the token.
3. Create a fine-grained GitHub token for the repository with issues read and write. Add pull requests read and write when pull requests carry these labels. To wait for items of other repositories, it must be able to read them.
4. Put both tokens into files that only the user who runs the program can read. Give it an OS user of its own, as for the [other programs](unattended.md).
5. Write `loop.inbox.json`. Paths are relative to this file.

```json
{
  "slug": "owner/repo",
  "tokenFile": "github-token",
  "telegramTokenFile": "telegram-token",
  "chatId": 123456789,
  "userIds": [123456789],
  "state": "inbox-state",
  "labels": { "decision": "needs-decision" }
}
```

`labels` can rename `decision`, `waiting`, `deferred`, `ready` and `blocked`. `pollSeconds` (50) is how long it waits for a press before it looks at GitHub again.

```sh
node scripts/loop-inbox.mjs labels --config loop.inbox.json   # creates the labels
node scripts/loop-inbox.mjs --config loop.inbox.json          # runs; with --once for a single round
```

Run one of it per bot and repository.

## What an issue says

Each on a line of its own in the text of the issue. Lines in quotes, code blocks and comments don't count.

```text
Ask: Publish the new price page?
Blast radius: Only the price page changes. Checkout stays as it is.
Link: https://github.com/owner/repo/pull/12/files
Waiting on: #12, owner/other#3, https://github.com/owner/repo/pull/14
```

Without `Ask:` the card shows the title, without `Blast radius:` it says `not stated`. The link of the issue is always on the card, the one from `Link:` (`https` only) in addition.

Only the references on a `Waiting on:` line count, not other words on it. Without such a line an issue waits until somebody changes its label. A pull request that was closed without a merge counts as closed too. An issue can wait on up to 20 others. With more it keeps waiting and gets one comment that says so. An issue that also needs a decision or is deferred loses `waiting-on-pr` and does not become `ready`.

The author of an issue can change its text without any rights in the repository, also after somebody else labelled it. So when the author has no write access, the issue becomes `ready` only if its title and text are unchanged since `waiting-on-pr` was set, and if the author didn't set the label, for example through a form for new issues. Otherwise it keeps waiting and gets one comment that says why. Read the text, then remove the label and set it again.

One exception: a bot may set the label on its own issue, also when GitHub doesn't report write access for it. A bot can't use a form, so it needs a token with the right to change issues here to set a label at all. Its text must still be unchanged since then. If a bot opens issues with text from outside, don't let it set `waiting-on-pr`, because nobody has read that text.

## The buttons

- **Approve** writes the decision into a comment on the issue, adds `ready` and removes `needs-decision`. It doesn't merge anything. An issue that is also `waiting-on-pr` or `deferred` does not get `ready`, and the card says so: the first becomes `ready` when what it waits on is closed, the second stays set aside until somebody changes its labels.
- **Reject** writes the decision into a comment, closes the issue or pull request and removes `needs-decision`.
- **Comment** asks for a reply and posts it on the issue. A reply to the card does the same. The label stays. After the decision a reply is no longer posted, and the bot says so.

The comments for decisions and replies name the numeric Telegram user ID of the person. On a public repository everybody can read it.

## What protects it

- A press or reply counts only from a user in `userIds` and in the chat `chatId`.
- A press counts for the title and text the card shows. After a change of either, the card is rewritten and has to be pressed again. Changes of the linked pull request or page are not noticed.
- That holds too when GitHub takes a decision late, for example after an outage. If the title or text was changed by then, the issue was closed or its label was taken away, the decision is not carried out. The old card and a comment say so, and an issue that still needs a decision gets a new card.
- A decision is written down in `state` before anything changes on GitHub. A second press changes nothing, and what GitHub didn't take is finished in a later round.
- An author without write access can't release an issue by changing what it waits on. For bots that label their own issues there is an exception, see [above](#what-an-issue-says). Sorting the old label doesn't get around that, see [below](#sort-the-old-label).
- Each comment of the program carries a hidden mark, so that it is not posted twice. The marks are made with a secret in `state`, and each fits one issue, so nobody else can post one in advance to keep a comment away. Keep `state`: without it an explanation can appear a second time.
- Cards are plain text. A text that looks like it holds a secret is not sent or posted.
- The bot token is not printed and not written into `state`.
- An issue that fails is tried again in each round and doesn't stop the others. A press or reply that is refused for good is given up, and the bot says so. During an outage or a rate limit it is kept and handled later.

Everybody who can set the label or edit a labelled issue chooses what its card says. Read the linked change before you approve it.

Nothing here watches an issue once it is `ready`: its author can still change the text then. New commits on a pull request are not noticed either. Whatever starts work on `ready` has to check what it reads.

## Sort the old label

```sh
node scripts/loop-inbox.mjs migrate --config loop.inbox.json                                  # only shows
node scripts/loop-inbox.mjs migrate --config loop.inbox.json --set 7=deferred,9=decision --apply
```

An open issue labelled `blocked` with a `Waiting on:` line goes to `waiting-on-pr`, one with an `Ask:` line to `needs-decision`. All others stay as they are until `--set` names them. An issue that GitHub refuses to read or change is named in the output and doesn't stop the others, and the command ends with exit code 1. Run it again for that one.

An issue whose author has no write access, or a bot for which GitHub doesn't report it, doesn't go to `waiting-on-pr` by itself, and `--set 7=waiting` is not enough either: the label would vouch for a text that nobody may have read. The output shows a code for it. Read the title and text of the issue, then pass the code, as in `--set 7=waiting:<code>`. It fits only the title and text from when it was shown, so after a change the issue is left again, with a new code.
