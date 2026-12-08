# Design pages answer the user's words first

- Status: done

appsec-signal's corrections scout found one design-page mistake three times in two days: a revision that buried the reviewer's suggestions, a recommendation changed only in prose, and no option beyond the brief's own. The design stage now carries the fix for every project.

## The answers part

- The design template (`src/skills/design-template.ts`) carries `<section data-section="answers">`, headed "Answers to your words", commented out right after "What I need from you". A revision takes it out of its comment and answers each of the user's suggestions there, before any new mockup.
- `answersProblems(html, { required })` checks it: missing when required, empty, or not between the ask and change parts. HTML comments are ignored, so the template's commented-out copy never counts. It sits above the fold, so the plain-words rule and the 500-word budget apply to it.
- Required once the user wrote on a review of this task's stage, on any run (`userSpokeOnReview`, `src/lifecycle/stages.ts`): their `review_messages` rows (author `user`), or a person's words sending the review back or reopening it (`gate changes` by the user or the leader relaying them, a revival with their words, `gate reopen`; `changedDesignGates`, `src/claims/carried.ts`). The worker's and Flowryn's messages, the gate validator's send-backs (`by` = `validator <id>`) and a gate's machine `feedback` (such as "promoted to a ship") never count.
- Checked in both places a revision reaches the user:
  - `stage done` after a send-back: `checkDesignPage(page, { widget, revision })` refuses with `design_page_invalid`.
  - A revision while the review is open: the poller and `review reply` copy the page through `refreshSnapshot`, which takes `revisionCheck(db, gate)` (`src/lifecycle/stages.ts`, a design gate the user wrote on). The check runs only when the page differs from the copy, so a reply in words with the page unchanged is never refused. A refused revision keeps the last good copy, records `gate.page_refused`, and the poller steers the worker as for any refused page.
- Only presence and place are proven; whether each suggestion is answered well is the reviewer's to judge (no model call).

## Instructions

- Design skill step 2: Other ways list options beyond the brief's own, doing nothing included, with the maintainability case for the recommended one; a revision answers the user first.
- Step 3: a recommendation revised during review becomes a question in questions.json (the new pick recommended), never only prose. Detecting a changed recommendation in prose would need judgement, so this stays an instruction plus the gap check.
- Gap check 1 ("Simplest secure option") asks for the wider options and the maintainability case; check 3 ("Decisions honoured") asks whether the answers part answers each suggestion and every changed recommendation is a question.
- The page-message steer tells the worker a revised design page answers their words first.

## Tests

- `test/unit/design-template.test.ts` "the answers part of a revision": `fixtures/design-page/revision-no-answers.html` is refused as a revision and passes as a first page; empty, misplaced and commented-out parts; plain words and budget.
- `test/unit/review-snapshot.test.ts`: only the user's messages count; a person's send-back with words counts (the user's or the leader relaying it), the validator's does not; an unchanged page is not refused; a revised page without answers is refused and the copy kept; a non-design gate is not checked.
- `test/integration/gate-questions.test.ts` "a review page whose run ended for good": the revived run carries the user's words, so its page needs the answers part (`filledDesignPage({ answers: true })`); without it, its stage done is refused. `test/integration/workflows.test.ts` and `test/integration/chat-grants.test.ts`: a revision after a send-back with words carries the answers part.
- The flowryn-design skill's size limit in `test/unit/prompts-that-keep.test.ts` rises from 4,200 to 4,500 characters for the three rules.

Follow-up if token answers appear: count one answer per user message.
