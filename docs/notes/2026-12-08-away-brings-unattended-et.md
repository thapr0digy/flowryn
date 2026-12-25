# Away brings unattended mode, on your standing consent

- Status: done
- Open: not yet run live against a real Claude leader's chat answer

Asked on 2026-12-08: "if we're in away mode, then autonomous mode is also on". On that day u19 ended at 08:40 while the schedule's away was still on, and reserved questions q322-q324 waited until a chat renewal (u20). Now you can give a **standing consent** once. After that, every away also starts unattended mode for the projects you named, and it ends when that away ends.

## Verbs

```sh
flowryn unattended on [--projects a,b] [--body-file -]   # give it (your terminal: types back a code)
flowryn unattended off                                   # revoke it; unattended mode it started ends now
```

- **In your terminal** `unattended on` shows what you are giving and asks you to type back a four-letter code read from `/dev/tty`, the same way `away --autonomous` does (`autonomy.begin --standing` / `autonomy.confirm`).
- **Through the Claude leader** it needs your answer to the binding chat question `flowryn chat-question unattended:<projects>` (options "Every away" / "No"). The leader then runs `flowryn grant use <grant>`, which runs `unattended on` for exactly those projects. A leader call without that grant is refused with `approval_required`, and its help names the item to ask. A grant for `unattended:web` cannot be used for `web,other`.
- `--projects` defaults to every project with verify steps that you can see. Each project must be registered and have verify steps (the same check a grant uses). Giving it again replaces the old consent and needs the same human channel.
- **`unattended off`** can be run by you or by the leader. It needs no confirmation, because it only takes rights away (like `flowryn back`). It ends a grant the consent started (`end_reason = revoked`). A grant you made yourself with `away --autonomous` keeps running; `flowryn back` ends it. With no consent in place it refuses with `not_found`.

## What it does

`followConsent` (src/attention/away.ts) runs on every attention tick (1 s), right after the work-hours schedule and automatic away. The `away` verb and `unattended on` also call it straight away. While the consent stands and an away is on (one you started, the leader's, an automatic one after inactivity, or the schedule's outside work hours), it keeps an `autonomy_grants` row live for the consent's projects. The row ends when that away ends (capped at 7 days). It is an ordinary grant on the u19/u20 terms, marked `from_consent = 1`, with the consent's channel, actor, chat grant and words.

- **A grant you made yourself wins** while it lasts. When it expires and the away is still on, the consent's grant takes over.
- **The away's end moves** (you extend it, or the schedule takes over an automatic away): the consent's grant is replaced with one that ends at the new time (`superseded`).
- **Away ends** in `endAway`, the one place every away ends, and the consent's grant ends there in the same transaction. The end reason is the away's: `back`, `returned` (your own message ended an automatic away), `schedule`, or `expired`. When an away runs to its end, including the schedule's away at a work start, the grant reaches its own end at the same moment and is recorded as `expired`. `flowryn back` still ends every grant, and so does a work start, unless an away a person set past it is on (docs/notes/2026-12-07-work-hours-the-mv.md, "A longer away holds").
- **A project loses its verify steps**: it is left out. If none are left, no grant starts, and a live grant from the consent ends (`superseded`).
- The return brief's Autonomous section lists what the grant did, as it does for any grant. A grant from the consent is never offered for renewal (`renewLine`, `renewableAutonomy`), because the next away brings it back.

## Status

`flowryn fleet` and the briefing show `unattended`: "every away also starts unattended mode for web (standing consent since 2026-12-08 20:30, from your terminal; flowryn unattended off revokes it)". Projects in other scopes appear only as a count. `flowryn show autonomy` marks a grant from the consent with `from: standing consent`.

## Data and events

- Meta `unattended_consent`: JSON `{projects, channel, actor, grant, words, since}`, or empty. At most one consent stands. Its history is kept in events.
- Migration 81 `unattended-consent`: `autonomy_grants.from_consent`.
- Events: `unattended.consent_given` `{projects, channel, grant, replaced?}`, `unattended.consent_revoked` `{by, projects, ended?}`. Also `autonomy.started` with `consent: true`, and `autonomy.ended` with the new reasons `returned` and `revoked`. No event carries your words.

## Trust

- Only your terminal's code or your chat answer records the consent or widens it. Nothing in config.toml does: `[away]` has no such key, and an unknown key is a config error. Tests cover a leader without a grant, a direct daemon call, a widened project list and the config key.
- While the consent stands, an away the leader starts (or causes by editing work hours) brings unattended mode for **your** named projects. That is what the consent means, and the chat question says so in its text. Since task a-leader-s-7w that includes judging your design reviews (docs/notes/2026-11-23-phase-gates-pass-8f.md, "While the user is away"); the automatic away still never lets the leader judge a gate. The leader cannot add a project or make the grant outlast the away. If you no longer want this, run `unattended off`.
- What unattended mode may do is unchanged. It never waives a red check and never force-pushes. Destructive, credential, security and outward questions follow the u20 terms (they park, or the leader decides after a second look and the return brief lists them).

## Tests

`test/unit/away.test.ts` "away brings unattended mode on the user's standing consent" and `test/integration/autonomy.test.ts` (the chat-answer path, leader refusals and a widened list, the terminal's pty flow).

## Not built

An end date on the consent itself, and a different list of projects for each kind of away.
