# Review gates pass on objective evidence

- Status: done
- Open: not yet run live on a real design or QA gate
- Config: `[projects.<id>] gate_pass`, `[projects.<id>] design_gate`

Plan p104, proposal 4. Since Nov 15 the user passed 29 review gates by chat, most of them on work whose evidence was already green. A project can now let the daemon pass its design and QA review gates on that evidence. The user reviews the page afterwards, in the briefing, and can send it back in one command. The model is Lauren Tan's: humans look at verification artifacts, not at work as it happens, and the agent that judges a change is never the one that wrote it.

## Turning it on

```toml
[projects.appsec-signal]
gate_pass = "evidence"
```

`"evidence"` is the only value; unset, every review gate waits for a human channel as before. Any other value is `config_invalid`.

## When a gate passes

The daemon's pass (`src/attention/evidence-pass.ts`) runs on the validator's tick. The rules (`src/attention/evidence-gate.ts`) are plain code, except for the design reviewer's verdict.

A **QA gate** (stage skill `flowryn-visual-qa`) passes when all of these hold:

- The card's verdict is `works`.
- No finding is a `blocker` or a `major` (minors and nits are fine).
- Every `qa/probe-*.json` in the task's report dir is clean: no error, `pageOverflow` and every list below present (a probe missing one holds), no sideways page scroll, and empty `overflow`, `overlaps`, `contrast`, `names` and `images` lists, and no `clipped` entry without an ellipsis. `contrastUnknown`, `offToken` and an ellipsis clip are left out on purpose, because the QA method says they need judgement. A page whose card says "Nothing visible." needs no probe; any other page needs at least one.
- The project's verify passed at the gate's head. The pass queues that verify itself, once, under `local:<branch>` with the run's worktree (source `auto`, event `gate.evidence_verify`), and waits for it, and for any rerun at that head (a verify cut off by a daemon restart is requeued and judged by its rerun). A project with appsec-signal's `ui-check` step behind `when_changed = ["ui/**"]` (proposal 3) runs it here, so "the UI checks are green at that head" is the verify's own record. A project with no verify steps holds.

A **design gate** (stage skill `flowryn-design`) passes when all of these hold:

- The gap check's verdict is `ready` or `ready with the fixes below`.
- The gap check's first check, "Simplest secure option", records exactly `none` (anything else, such as "none needed, but a new Redis service", holds). That check names every new piece of infrastructure, key, credential, service, setting or cross-repo change, so any finding there means the design may add infrastructure, and the review stays the user's. `design-gap-check.md` now says so.
- One independent validator round says pass. This is the gate validator (`src/attention/gate-validator.ts`): a fresh, read-only, capped model call over the brief, the pinned spec, the page and the branch's diff, with no access to the worker's conversation. The round is recorded in `gate_validations` with `basis = 'evidence'`. A `changes` verdict sends the design back with its findings, as under away. No verdict, or eligibility lost while it ran, leaves the gate to the user with an item, and no further evidence round runs on that stage. A round the daemon cut off (a restart while it ran) judged nothing, so the next tick starts one fresh round; a second cut-off round hands the stage to the user. Every round counts against `validator_rounds`.

Both kinds also need:

- the task is not sensitive;
- the gate carries no phase plan (only the user approves a plan);
- the page (and spec) are unchanged since they were pinned;
- the branch has not moved since the review opened (`gates.pass_head`);
- the user has never reopened an evidence pass of this task's stage;
- no earlier evidence round of the stage was held, failed or advised (a round the daemon cut off counts only from the second);
- fewer than `[decisions] validator_rounds` evidence rounds have run on the stage.

The pass waits, rather than holds, while unattended mode covers the run (its own pass owns the gate), while a validation runs, and while the gate's questions are open for the user.

A passed gate is recorded like any other: an approval on the new channel `evidence` (migration 69), consumed by `recordGatePass`, and event `gate.evidence_passed` with its evidence (the verdict, the number of probes and the verify id for QA; the gap verdict and the round for design), the head and the page.

## When it holds

Only design and QA review gates are judged; a review gate of any other stage is left to the user without an event or a briefing line.

A gate whose evidence is not green is held once: event `gate.evidence_held` with why, and meta `evidence_held:<gate>`. The pass never looks at that gate again, and it waits for the user as before.

## The digest and the send-back

The briefing's "Decided for you" section, in both the morning briefing and the return brief, lists each evidence pass with its evidence, its page link and the undo while the run is live and undelivered:

```
- [g12] qa review of Inbox redesign (sig-inbox-4k) → passed on evidence (works, 6 clean probes, verify v88 passed at 1a2b3c4d; page: http://127.0.0.1:4387/session/…; undo: flowryn gate reopen sig-inbox-4k --gate qa --body-file -)
- [g14] design review of Graph filters (sig-graph-9q) → waits for you: the design may add infrastructure: its Simplest secure option check records 1, 2 (page: …)
```

`flowryn gate reopen <task> --gate <stage> --body-file -` now also takes back a pass on channel `evidence`. It sends the run back to that stage with the user's words, and the stage's next review is the user's. An evidence round that passed is listed once, by its gate; its own `[j<N>]` line is left out.

## Choices

- **One reviewer, the existing validator.** It already reads the brief, the spec, the page and the diff with fences, caps and a fixed reply schema, and it keeps a report for `flowryn show j<N>`. A second reviewer would be a parallel path. The rounds share `[ask] max_concurrent`, `validator_max_usd` and `validator_rounds`. Its contract no longer says "the user is away", which an evidence round would make untrue.
- **The QA rule has no model.** Every one of its checks is a record that already exists (the page check's verdict and severities, the probe's JSON, a verification row), so a model would add cost and no judgement.
- **QA verifies the branch head before ship.** The verify runs at the gate rather than waiting for the landing verify, because the gate must judge the head it passes. It costs one more verify per QA gate; landing still verifies what it lands.
- **Hold once, then never again.** A held gate is the user's, like a gate the validator held under away. Retrying on the next tick would turn a red check into a polling loop.
- **Rejected: a separate setting per stage, or thresholds for minors.** The brief's rule is fixed. A project that wants only QA can leave its designs to answer questions; a gate with open questions waits for the user.

## Design reviews that always wait for the user

Task design-review-gates-2w. On 2026-11-28 a Signal design gate passed under unattended mode without the user seeing it, and the page flattened Signal's look. The user said: "I think I need to see some design artifacts first before we continue". A project can now keep its design reviews for the user:

```toml
[projects.appsec-signal]
design_gate = "user"
```

`"user"` keeps them for the user; `"review"` passes them as other review gates. Unset, a run whose workflow has a visual QA stage (`flowryn-visual-qa`, as `feature-ui`) keeps them for the user and any other passes as before (docs/notes/2026-11-28-phase-tuned-defaults-5w.md). Any other value is `config_invalid`. The setting is read on its own (`designGateSetting`, `src/verify/config.ts`), so a mistake elsewhere in the project's table never turns it off, and an unreadable value falls back to the default.

With it set, a review gate on a design stage (stage skill `flowryn-design`) passes only on a channel that carries the user's word: Approve on the review page, the user's answer to a chat question, `flowryn gate pass` after Claude's prompt (or Pi's confirm), or `flowryn approve --gate`. The rule sits in `recordGatePass` (`src/policy/gates.ts`), which every gate pass goes through. Its argument type makes a pass without the user's word (unattended mode, the validator, evidence) bring the config, so the setting is always read. A pass of that kind with no config is refused. The leader never passes a gate alone either way, except while the user is away (below). QA gates and other stages are unchanged.

The daemon's passes leave such a gate open rather than tripping over the refusal:

- **Unattended mode** parks it at once (`autonomy.parked`, with the parked task's morning item). With away off, the item tells the leader to show the user the page and says only the user passes it. While the user is away, the leader judges it instead (below).
- **`gate_pass = "evidence"`** treats it like a stage it does not judge. No round runs, no event is written, and the gate waits. QA gates still pass on evidence.
- **The away validator** starts no round on it, so it costs nothing and cannot send the design back unseen.

Choices:

- **A new key, not a third `gate_pass` value.** `gate_pass` covers design and QA together. The user asked only about designs, and a project may want both evidence-passed QA and user-kept designs.
- **One check, at the choke point.** The three passes also skip the gate, but only to avoid a wasted round and a misleading reason. The refusal in `recordGatePass` holds even if a pass forgets to skip.

## While the user is away

Task while-the-user-jh. On 2026-12-01 two Signal design reviews sat for hours because the parked item said "only they pass it". The user said: "I said not to wait for me im away and you should work autonomously. Why are you waiting on me". It was the fourth time they said so (2026-11-20, 11-23, 11-29).

`leaderAwayGrant` (`src/policy/gates.ts`, over `leaderAwayJudgement`) is the one rule. It returns the grant when any away but the automatic one is on, an autonomy grant in force covers the run (started after the autonomy migration, its project named), and the gate is a design review (a review gate on a `flowryn-design` stage, whoever keeps it) or a verifier's escalated gate (`verifierEscalated`). That is the rule as task a-leader-s-7w left it; the paragraphs below tell how it got there. Three places read it:

- **The parked item.** Unattended mode still parks the gate, because judgement is needed and the daemon never passes it. The item now leads with the leader's step: `the leader judges it: flowryn gate pass <task> --gate-id g<N> --rationale -, or flowryn gate changes <task> --body-file -`, ahead of the task's title so the short line keeps the command whole. Its reason is `USERS_DESIGN_AWAY_WHY`: judge the design after a second pass, and publish the page as a private artifact for the record. It never says only the user passes it. That park's event carries `leader: true`, and the item wakes an idle leader as an action item (`LEADER_WAKE_SQL` in `src/attention/items.ts`), though other parks stay the user's and wake nobody. The park mark (meta `autonomy_parked:g<N>`) records whether the leader was told to judge it, so a gate parked before the user left is parked again when the away starts, and handed back to the user once the leader no longer judges it (`flowryn back`, which ends the grant too, the grant's expiry, or the away's end; this runs on every unattended-mode tick, grant or not): its old item is resolved and the new one carries the right step. A gate's item (the leader's or the user's) opens even when the run already has a parked question's item. A run that ended (cancelled, failed) is never handed back. When its gate or question closes, that item is resolved while another park item of the run stays open (`settleAutonomyParked`), so a passed gate's item never outlives the pass. The return brief's Parked group lists each gate once (its latest park) and says what became of it: the leader passed it, passed since, sent back since, or the user's `flowryn approve` while it is still open.
- **`flowryn gate pass` from the leader session.** With no chat-answer grant and no Pi confirm key, the pass records an approval on channel `autonomous`. The actor is `standing approval u<N> (…), judged by leader L<N>`. It also writes an `autonomy.gate_passed` event with `by: leader`, which the return brief lists as "passed by the leader". `recordGatePass` checks again, in its own transaction, that the grant the approval names (`leaderAway`) is still the one in force. It is never recorded as the user's: nothing writes `answered_by = captain` or a human channel. If the leader brings the user's own word (a chat answer, Pi's key), that word is recorded as before.
- **The Claude leader's PreToolUse hook.** It does not ask the user about that `gate pass` and records no attempt, so no prompt waits for a user who is away. The leader's settings carry no static `Bash(flowryn gate pass *)` ask rule, which would prompt anyway (M0 c08). As with merges, the hook asks for every other gate pass, and the verb refuses one with no attempt the hook recorded.

The pass is refused, and nothing is recorded, with away off, under the automatic away, with no grant covering the run (none, past its end, after `flowryn back`, which ends the grant), for a worker token, or for a reader session. A leader's refusal names the check that failed (`leaderAwayJudgement`). With away off everything is as before. The leader skill's Review gates bullet says the same in short.

Task while-the-user-e5 (2026-12-06) added the verifier's escalated gate. A verifier stage opens a review gate only when its verdict cannot route the run: the third failed round in a row, the same claims failing twice in a row (docs/notes/2026-12-14-two-strikes-the-ez.md), or no claim shown running (`openVerifierGate` in `src/lifecycle/stages.ts`). Both are escalations, so both count. Such a gate has no page, so the daemon never passes it. With away off, its park says `ESCALATED_WHY` (read the claims in `flowryn show`, then pass or send back) with the user's `flowryn approve --gate <stage>`. While the user is away it parks with `ESCALATED_AWAY_WHY` and the leader's step, exactly as a user-kept design review does, and `flowryn gate changes` sends it back to build. A pass the leader judged is checked again at `recordGatePass` for every gate, not only a design one: an approval naming `leaderAway` passes only while that grant is still the one in force. Other gate kinds and merges are unchanged.

Task a-work-hours-98 (2026-12-11) counts the work-hours away too, but only beside the grant the user's standing consent started (docs/notes/2026-12-08-away-brings-unattended-et.md): `leaderAwayGrant` passes when the away is the user's (`human`, `captain-chat`), or is the schedule's (`by = schedule`) and the grant in force has `from_consent = 1`. Both inputs are the user's: the work hours they set and the consent only a human channel makes. The leader's own away and the inactivity away still never count, consent or not, and neither does a work-hours away with no grant. The verb, the Claude leader's hook and the parked item read the same rule, and `recordGatePass` checks it again.

Task while-the-user-s7 (2026-12-12) widened that to any grant. That night gate g2342 parked as "only they pass it" and the leader's pass was refused (`approval_required`, no prompt under bypassPermissions): the away was the schedule's and the grant in force (u28) was one the user started in chat, not the consent's. The user said: "Don't ask for my permission you should be in autonomous mode". Every grant needs the user's word (`AutonomyChannel` is `cli-tty` or `claude-chat`; the consent is made only on one of them), so `leaderAwayGrant` now passes a schedule away beside any grant in force covering the run. The same pass also needs the leader's reason: `flowryn gate pass <task> --gate-id g<N> --rationale -` (stdin, as `flowryn decide`). Without one it is refused with `bad_args` before anything is recorded. The reason goes into the `autonomy.gate_passed` event (`rationale`) and the return brief's "Gates passed" line (`why: …`). On the user's-word paths (chat answer, Claude prompt, Pi key) `--rationale` is accepted and not used, so an answered prompt is never wasted. Merge gates, discards, captain answers and QA reviews are unchanged. Deadline defaults and the away review-gate validator still need an away the user started. Known limit: a leader that edits `[away] work_hours` can start the schedule's away, but that config already lets it set `design_gate = "review"`, so it opens nothing new.

Task a-leader-s-qi (2026-12-12) closed the hook side. Right after while-the-user-s7 landed, the leader's `flowryn gate pass landscape-rollup-threat-gb --gate-id g2342 --rationale "…"` sat on a Claude permission prompt for 6 minutes: the daemon did not ask, but nothing answered allow, so Claude fell back to its own prompt (its `Bash(flowryn *)` allow did not cover that line). The user said: "You just did the same thing". The leader-prompt rule (`leaderAllow`, `src/policy/toolkit.ts`) now answers allow for exactly one shape: `flowryn gate pass <task> --gate-id g<N> --rationale <text|->` (no other flag, each as `--flag value`), alone on its line, every word literal (no cd, `;`, `&&`, pipe, `2>&1`, redirect, `$`, backtick, glob), a `-` reason from a quoted heredoc or here-string, a non-empty reason, while `flowryn away` is on (read from flowryn.db in the hook process; unreadable is not away). Whether the gate is the leader's is still the daemon's one rule: its PreToolUse asks unless `leaderAwayGate` holds, and its ask wins. The allow (`needsDaemon`) is printed only when the daemon answered with no permission of its own, so a daemon that is down or slow gets no allow and Claude prompts as before; this also keeps a late reply's recorded attempt from being matched as the user's prompt. The verb checks `leaderAwayGrant` again, so a pass that is not the leader's is refused (`approval_required`). merge, approve, hook, cleanup and leader repin stay unsafe, and no static `Bash(flowryn gate pass *)` rule exists either way (`src/policy/static.ts`). The leader skill says to run the parked item's line alone. Tests: `test/unit/leader-prompt.test.ts` ("the away gate pass") and `test/integration/design-gate-away.test.ts` (the real hook: ask at the Mac, ask and a refused pass away without a grant, allow under the grant, silent with the daemon down).

Task a-leader-s-7w (2026-12-25) counts the leader's own away. That afternoon gate g3593 (appsec-signal, signal-ui) parked as "only they pass it", and the leader's reasoned pass was refused `approval_required` with "under bypassPermissions there is no prompt to trust". The user said: "why are you asking for my permission? I'm away you should be in autonomous mode". The cause was not Claude's permission mode: the leader had switched the away on itself at 09:08 and extended it to Dec 29 with the user's chat words but no chat grant, so it was `by: leader`, and the rule refused a leader's away whatever grant stood. The user's standing consent had made unattended mode (u46) live for that very away. Now the grant is the authority and the away only says the user is not at the Mac: any away but the automatic one counts beside a grant covering the run. The automatic away still never counts (nobody chose it; it ends at the user's next message). The same task applies the rule to every design review, not only a user-kept one: under `design_gate = "review"` the daemon still passes it on its evidence first (`autonomyGateVerdict` runs its evidence checks before the leader's park), and only one it cannot pass carries the leader's step, so a reviewer-kept review never needs more than a user-kept one; when the leader no longer judges it, it is handed back with the evidence check that fails (`REVIEWED_DESIGN_BACK_WHY` when none does any more). The refusal's text now names the failed check: the user is not away, the away is the automatic one, the gate is not a design review or a verifier's escalation, the run predates unattended mode, or no grant covers the project. Known limit: while the standing consent stands, the leader can switch away on at the Mac and judge a design review; under that grant it could already answer reserved questions, every pass is in the return brief with its reason, and `flowryn unattended off` revokes the consent.

Limit: the Pi leader's `flowryn_gate_pass` tool still asks for its confirm, and its shell may not run `gate pass`. Only the Claude leader passes these gates without a prompt.

## Tests

`test/unit/design-gate-user.test.ts` ("while the user is away …") covers the parked item's wording and command, the leader's park waking the leader (the user's never does), its rewrite when the away starts after the park and ends again, the leader's pass and its record, the hook not asking (and asking again after `back`), each refusal, and a forged `leaderAway` refused at `recordGatePass`. It also covers a work-hours away beside the consent's grant and beside one the user started in chat (g2342's case), a pass without a reason refused, the reason in the event and the brief, and a merge or QA gate never the leader's. It covers g3593's case (the leader's own away beside the consent's grant or a chat one, on a signal-ui workflow), a reviewer-kept design review parked for the leader and handed back, and that each refusal names its check. The same file covers the verifier's escalated gate: the leader's park, pass and record, the refusals under the automatic away, with none, and after `back` (whose park goes back to the user), and `gate changes` to build. `test/unit/autonomy.test.ts` covers the verdict with and without away, and that a reviewer-kept design review the leader may judge still passes on clean evidence. `test/integration/design-gate-away.test.ts` runs it through the real leader settings and hooks: prompted with away off, refused naming the missing grant under the leader's own away, unprompted once the user's standing consent stands.


`test/unit/evidence-gate.test.ts` covers:

- the setting;
- the probe, QA and design rules, a probe missing a list, and probe reading (a symlink is refused);
- each refusal on its own, hold and wait;
- a QA gate end to end: the verify queued once, the pass on channel `evidence`, the event, the brief's line and the reopen;
- a QA verify cut off by a restart: the rerun is waited on and its pass passes the gate;
- the holds: a major finding (once), a failed verify, a dirty probe, a sensitive task, a moved branch;
- a project without the setting;
- a design gate end to end through the validator's seam: a pass (`basis = 'evidence'`), changes sending the design back, a design that may add infrastructure held without a round, a round with no verdict ending evidence rounds on the stage, a cut-off round rerun once (a second cut-off hands it over), and a reopened stage held;
- a review gate of another stage left alone without an event.

`test/unit/design-gate-user.test.ts` covers `design_gate`:

- the setting, including that it fails closed;
- the gate pass refusing every channel without the user's word (and one with no config), and passing on the page, the terminal and a Claude prompt;
- QA gates and other projects left alone;
- unattended mode parking the gate with its item, an evidence project starting no round, and the away validator starting none (and starting one without the setting).

No model, git or Herdr is reached.
