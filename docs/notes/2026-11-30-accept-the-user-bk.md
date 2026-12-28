# Typed answers to chat questions

- Status: done
- Open: not yet run live against a real Claude leader; Claude only (the Pi leader has no chat-answer grants)

Before this, only an AskUserQuestion answer made a chat-answer grant (docs/notes/2026-10-10-chat-answers-authorise-5g.md). A user who typed "pass" under a review gate the leader showed in chat still had to pick Pass again in the dialog. Now the user's typed reply is the answer when it is the whole prompt and the item has two options. The grant is the same `c<N>` grant in `captain_grants`, used with `flowryn grant use`. No new grant type and no new `answered_by` path: the command it runs takes it with `takeGrant`, as before.

## How it works

1. The Claude leader runs `flowryn chat-question <item>`. When the item can be typed, the reply has one more hint: `the user may type "pass" or "changes: <what to change>" as their whole reply: show the question's text verbatim in chat, and use AskUserQuestion only if they don't`. The read's `afterRead` makes the item this session's **pending** item: a `chat_pending` row (migration 79), one per leader session. A newer `chat-question` replaces it; one for an item that cannot be typed ends it and records none. Event `chat.pending` (source `hook`).
2. The leader shows the question's text in chat, word for word, and ends its turn.
3. The user's next prompt reaches the prompt hook (`flowryn hook prompt`, UserPromptSubmit). The session's earlier grants are voided first, as for any message. Then, if a pending item exists, is under an hour old, and the whole prompt answers it, the hook mints the grant AskUserQuestion would have minted and adds the usual line: `Grant c<N>: pass for gate g<N>. Run it now: flowryn grant use c<N>. It ends with this turn.` Event `grant.recorded` with `via: "typed"`. A `chat_questions` row with tool use `typed:<session>:<shown at>` records it, already answered. While the leader's session has a live pending item, its prompt hook waits up to 60 s for a slow daemon, like an AskUserQuestion's PostToolUse, instead of stepping aside after 2 s (the leader's settings give this hook a 70 s timeout, since Claude's UserPromptSubmit default is 30 s): the daemon mints the grant either way, so a hook that gave up would leave a grant the leader never hears of (`typedAnswerPending`, src/policy/grants.ts; `hookTimeouts`, src/cli/commands/hook.ts). Every other prompt keeps the 2 s wait.
4. `flowryn grant use c<N>` checks Claude's transcript (`typedRecord` in src/policy/grants.ts) instead of looking for an AskUserQuestion call. After the item was printed, a message you typed must equal the grant's answer, and the leader's last chat text before it must hold the question exactly as `chat-question` wrote it. An entry with only tool calls and no text does not count as chat text. Everything after your answer is judged as for any grant: one more message from you voids it, and background notices hold it.
5. Using the grant deletes the pending item. Any other prompt mints nothing and leaves the pending item as it is.

## What counts as an answer

Plain code (`typedPair`, `mapTypedAnswer` in src/policy/chat-questions.ts). The whole prompt is trimmed and compared case-insensitively:

- Only an item with exactly two options qualifies, and only when it is not a multi-select and exactly one option is labelled Pass, Merge, Approve or Yes (a trailing ` (Recommended)` is ignored). That covers review gates, merges and two-option decisions such as yes/no. Divergences, allow-red, discard, autonomy, autonomy-renew, away and decisions with three or four options keep needing AskUserQuestion.
- `pass`, or the yes label (`merge`, `yes`, `approve`), is the yes choice.
- The no label on its own is the no choice: `don't merge` is a recorded decline that grants nothing, and `no` answers a yes/no decision. A gate's `changes` needs your words, so `changes` alone is not an answer.
- `changes: <text>` sends a gate back with `<text>` as your words. It works only where the no choice takes words.
- Anything else, including `pass please` and `I don't want to pass this`, is not an answer.

If the item's facts changed after it was shown (the question text differs now, such as a moved PR head), or it can no longer be asked (the gate already passed), a typed answer mints nothing. The leader gets `Flowryn: no grant for <item> (<why>)`, and the pending item ends.

## Security

The threat is the model forging an approval. A typed grant comes only from the prompt hook's read of the prompt you submitted, and only for the Claude leader session's own token (`claudeLeaderSession`). A reader session can neither record a pending item nor mint a grant. A worker's prompt hook takes the run path and never reaches this code. As with AskUserQuestion grants, a forged hook call could still mint a grant, so its use also needs Claude's own transcript, which the leader cannot write: your message, word for word, right after leader text that shows the question. An AskUserQuestion that names a `typed:` tool use is denied.

## Tests

- test/unit/chat-grants.test.ts, "typed answers": the mapping (whole prompt, case, words, text that merely contains "pass"), which items qualify, a grant used once after the transcript shows the question and the reply, a later message voiding it, an expired, replaced or changed item minting nothing, and a `typed:` AskUserQuestion denied.
- test/integration/chat-grants.test.ts, "a review gate shown in chat passes when the user types pass": through the real hooks and CLI. A worker-token prompt hook mints nothing, "pass please" mints nothing, then "Pass", typed while the daemon is stalled past the hook's 2 s, still hands the leader a grant that `flowryn grant use` uses to pass the gate (channel `claude-chat`), with no AskUserQuestion.
