# Review posts: ready PRs grouped, with who to tag

- Status: done
- Open: not yet seen live: Copy post in Herdr Desktop (`cx.write_to_clipboard`), how Slack renders the pasted `<url|text>` links and `<@ID>` tag, and GitHub's contents API answer on the user's own repositories
- Config: `[reviews] slack_ids`, `[reviews] tag_repos`, `[reviews] pin_checks`, `[reviews] orgs`

The user posts ready PRs in #reviews by hand, a few to a post: the PRs of one ticket across repositories, in the order they must merge, tagging who should review. Flowryn now does the grouping, finds who to tag and keeps the queue of posts: most critical first, one at a time, each recorded once posted. Flowryn never talks to Slack.

## What you run

```sh
flowryn reviews                    # every post in queue order: state, priority, PRs, merge order, checks, who to tag
flowryn reviews next               # the one post to send now, as the Slack text
flowryn reviews posted SEC-224 --link https://acme.slack.com/archives/C0123/p1765900000123456
flowryn reviews SEC-224 --slack    # one post as text to paste into #reviews
flowryn reviews gateway#812        # the post holding that PR (ticket, repo#n, owner/repo#n or the PR URL)
```

## The queue

Posts are listed most critical first (src/attention/review-posts.ts, `reviewPosts`):

1. **Jira priority**: the highest priority among the post's tickets, Highest > High > Medium > Low > Lowest (Jira's classic scheme ranks alongside: Blocker, Critical, Major, Minor, Trivial) > any other name > none. A post with no ticket, or whose tickets Jira never answered, has `priority: none`, sorts last, and its `priority_note` says why (`no ticket`, `Jira not read: <error>`, `not found in Jira`, `no priority set in Jira`, `priority not read yet`).
2. **Age**: then the post whose oldest PR has waited longest (its ready item's open time).
3. Then the post id.

Each post has a `state`:

- `posted`: recorded by `reviews posted` and its PR set unchanged since. `posted` carries the Slack link and time.
- `next`: the first post, in that order, that is not posted and is ready. At most one.
- `waiting`: the rest; `why` gives the reason: what is not ready (`cloud#12 has changes requested`, `checks pending`, `checks not read`, `checks red: <names>`), `its PRs changed since it was posted`, or `after <the next post's id>`.

**Ready** means every PR (drafts are in no post) has no open changes request (a `pr_feedback` row of kind `changes` not ignored or answered; for a GitHub-only PR, GitHub's `review:changes_requested`), and its checks are green, have none, or are red only on a `[reviews] pin_checks` check (default `check-common-pin`, matched as a substring of the check name) while the PR waits on another PR in the same post. A red pin check with the common PR elsewhere still waits: merging the post's PRs would not turn it green.

**Posted** is keyed by post id and PR set (the sorted PR URLs). Add a PR to the post, or close or merge one, and the set differs: the post queues again with `why: its PRs changed since it was posted`. `reviews posted` checks the link looks like a Slack message link (`https://<workspace>.slack.com/archives/<channel>/p<ts>`), finds the post through the caller's lens, writes `review_posted` and appends `review.posted`; posting again replaces the row.

`reviews next` prints only the `next` post's Slack text (below), or `No review post is ready` with how many wait. Its `--json` envelope carries the post and a hint naming the `reviews posted` call.

### Who posts

Flowryn never posts. The leader runs `reviews next`, shows the text to the user, posts it with its own Slack connector after their OK, then runs `reviews posted <id> --link <url>` (the leader skill's "Review posts" line, src/bridges/skill.ts). This split needs no Slack token or new credential in Flowryn, keeps a person's OK in front of every post in a shared channel, and keeps Flowryn's part deterministic and testable; the posting step that needs judgement (is this the right moment, does the text read right) stays with the leader and the user.

### Jira priorities

Each delivery watcher pass, after `watch.review-posts`, reads the priorities of every ticket in a waiting post through jira-axi, the existing Jira path with its own acli login (`jira-axi workitem search "key in (…)" --fields priority`, `[tools] jira_axi`, src/watch/ticket-priority.ts), via `runCommand` with a 30 s deadline, 50 keys a call; when Jira rejects keys by name (one bad key fails the whole search), those keys record the error and the rest are searched again; any other failure (Jira down) is one read, its error on every key. A key is read again after an hour; a failed read keeps the priority read before (the post keeps its rank: an hour-old priority beats none), records the error, and is tried again after ten minutes. Rows live in `ticket_priority` (migration 84); each read appends `review.priorities_read`. The step runs outside the GitHub backoff, so Jira being down never slows the forge. Reads (`reviews`, `brief`) stay pure SQLite.

`--slack` prints plain text, not TOON (a verb's `text` hook, src/api/verbs.ts; `--json` still prints the envelope), in the user's own #reviews format (their decision, 2026-12-16):

```
[SEC-224] [SEC-231] Gateway and box parse WireGuard keys (merge in this order):
• common: <https://github.com/slidehq/common/pull/2160|github.com/slidehq/common/pull/2160>
• gateway: <https://github.com/slidehq/gateway/pull/138|github.com/slidehq/gateway/pull/138>
• box: <https://github.com/slidehq/box/pull/1556|github.com/slidehq/box/pull/1556>
```

- First line: the post's ticket keys (`[No ticket]` when it has none), the first PR's title without its keys, then `(merge in this order)` when a PR waits on another (`(merge order unclear)` for a cycle), then a colon.
- One bullet a PR in merge order, as a Slack link shown without its scheme; `repo: ` before it only when the post spans repositories.
- A last `<@ID>` line only by the tag rule below. Nothing else: no checks, counts or GitHub logins. The terminal view (`flowryn reviews`, the panel) keeps check state and the suggested logins.

`flowryn brief --json` carries the same objects as `posts`, so the Herdr panel draws them with no third read (docs/notes/2026-12-14-herdr-desktop-panel.md). `reviews` is a read for a leader, a reader or your terminal; a scoped leader's lens filters PRs before grouping, so another scope's PR neither shows nor joins a post.

## Which PRs

Every open PR you authored in your orgs, from two sources (`reviewSources`, src/attention/review-posts.ts, one rule for the verb and the watcher):

- **task**: a run in state `ready` with an open `pr_ready` or `sensitive_action_waiting` item, delivered as a PR (not a local-only branch), and no live auto-merge or landing-queue entry (the daemon merging it is not waiting for you; `DAEMON_MERGING_SQL`, src/attention/items.ts).
- **github**: the user's other open PRs, from GitHub's search (below). A PR whose delivering task still has a live run (launching, running, validating, ready or merging) is left to that run: Flowryn is still working on it, it waits in Ready to merge, or the daemon is merging it. A PR a task delivered whose runs all ended (failed, cancelled, landed) comes in as `github`, its task kept.

A PR both sources name is the task's. Each PR says its `source`; each post says `source: task`, `GitHub only` or `task + GitHub`, so a PR Flowryn did not deliver is visible as such.

**Drafts are left out** of every post. `flowryn reviews` only counts them (`drafts`, in the list without a post argument).

**Tickets** of a GitHub-only PR: the `[SEC-123]` keys in its title, else the first Jira link in its description (`…/browse/SEC-123`; `prTickets`). A PR with neither is its own post, `priority: none`, ranked last.

**Scope**: a GitHub-only PR in a project's repository is seen through that project's lens; one in no project only by an unscoped caller (your terminal, or a home with one scope).

### GitHub's search

The delivery watcher's review-posts step first searches (src/watch/review-search.ts, `GitHubForge.searchPulls` through src/forge at `[github] api_url`) for `is:pr is:open author:@me org:<org>`, each org in turn, every page to GitHub's 1,000-result cap, and again with `review:changes_requested` (a GitHub-only PR's changes request). At most every 5 minutes (`REVIEW_SEARCH_MS`): two requests an org (more past 100 results), 304s once unchanged.

- Orgs: `[reviews] orgs = ["slidehq"]`, else the owners of the projects' GitHub repositories.
- A search GitHub refuses (a mistyped org, one the token cannot search) is logged and costs only that org: its rows stay as they were, the other orgs are read and drop what closed, and the watcher does not back off. Only a GitHub outage (`isForgeOutage`, src/forge/types.ts: unreachable, rate-limited, refusing the token, or a malformed answer) backs it off.
- Each non-draft PR's head, base and checks are read (the pass's shared PR read and a conditional checks read) and kept as PR evidence in `review_github_prs` (migration 84), so the posts read GitHub-only PRs exactly as they read a run's: checks, pin-check rule, ready state. Their facts (CODEOWNERS, dependencies, go.mod pins) are read by the same step as a run's.
- A row is written only when its content changed; `review.github_read` names what changed and what went. A PR the search no longer finds (closed, merged, taken by a run) goes, but only after its org's search read every result: an incomplete or refused org drops none of its own rows.
- The Herdr panel draws only Flowryn's own items, so a GitHub-only post shows in `flowryn reviews` and `brief`, not in Ready to merge.

## Grouping and order

Plain rules, no model (src/attention/review-posts.ts):

- **Tickets join.** A PR's tickets are the keys in its title (`[SEC-224] [SEC-231]`, or a leading `SEC-224:`; `titleKeys`, src/lifecycle/ticket.ts), else its task's ticket. Two PRs sharing any key are one post.
- **Waiting joins and orders.** An edge "A merges before B" comes from: the backlog's task deps; a `dispatch --after <PR>` watch; a stacked run (its `base_branch` is the other PR's head branch in the same repository); the PR description (a `Depends on:` / `Dependencies:` line, or the lines under a Dependencies heading, naming a full PR URL on the forge's own host, `owner/repo#n`, `repo#n` or `#n`; code blocks skipped); a go.mod pin (below). Edges match PRs with owner and repository case ignored, as GitHub does; edges to PRs that are not waiting for review are ignored.
- **Order** is the longest-path step from the PRs with nothing before them (step 1). Ties sort by repository, then number. A post with no edges says `any order`; a cycle says `unclear (cycle)` and lists every PR after the rest.

A PR with no partner is a one-PR post.

## go.mod pins

`go get module@branch` records a pseudo-version (`v0.0.0-20261215103000-abcdef123456`), never the branch. For a PR that changes a `go.mod`, the watcher reads that file at the PR's head and keeps every pinned commit whose module lives on the forge's host (src/forge/gomod.ts). Each pass it matches the pins against the commits of the other waiting PRs in the pinned repository (one conditional `pulls/{n}/commits` read each), so a PR that becomes ready later is still found.

## Who to suggest

The terminal view and the panel list suggested reviewers (`tag`):

1. **CODEOWNERS**, read from the PR's **base** branch (a PR cannot name its own reviewers), from `.github/CODEOWNERS`, `CODEOWNERS`, then `docs/CODEOWNERS`, the first that exists (cached an hour per repository and branch). The last matching rule owns a file, as GitHub decides (src/forge/codeowners.ts); a trailing `/*`, as in `docs/*`, owns only that directory's own files. Owners are ranked by how many of the PR's files they own; the author and email owners are dropped; teams are kept whole.
2. Else **recent reviewers**: who left a review on this repository's delivered PRs in the last 30 days (`pr_feedback`, written while `[upkeep] steer_reviews` is on), most reviews first, bots and the author dropped.
3. Else `none found`.

At most 3 names a PR and 4 a post. A PR the watcher has not read yet names nobody (its owners are not known, so a fallback could be wrong). `tag_from` says which source named them, with why owners were not found (`no CODEOWNERS`, `files not read`), or `not read yet`; `read` says how long ago the watcher read the PR.

## The Slack tag

The pasted post tags nobody by default. It tags one person, as a last `<@ID>` line, when a PR is in a `tag_repos` repository and its suggestion is exactly one person (not a team, not several), and that login has a Slack member ID. When several PRs qualify, the first in merge order does.

```toml
[reviews]
slack_ids = { frank = "U012AB3CD" }   # GitHub login -> Slack member ID; no entry, no tag
tag_repos = ["signal", "devops"]      # the default: Signal and devops PRs tag their reviewer
```

A key must be a GitHub login (a team is refused: teams are never tagged) and a value a Slack member ID (`U` or `W`, then capitals and digits), so nothing else can reach the post as markup. Case is ignored in the lookup. A bad entry fails `flowryn reviews` with the error; `brief` then shows the posts with no tag rather than failing the panel.

## What the watcher reads

The delivery watcher's `watch.review-posts` step (src/watch/review-facts.ts), after `watch.reviews`, keeps one `review_facts` row a waiting PR (migration 84): author, the description's dependencies, go.mod pins and the PRs they resolve to, code owners. It shares the pass's PR read; it reads the files, CODEOWNERS and go.mod again only when the head or the description changes, or the row is 6 hours old. A row goes when its run stops waiting. A GitHub outage (`isForgeOutage`: unreachable, rate-limited, refusing the token, or a malformed answer) backs the whole watcher off; any other failure costs only that fact and is logged. Titles and checks are not stored: the posts read them from the run's PR evidence.

`fileText` (src/forge/github.ts) reads a file through the contents API at a ref, through the forge's own request path (token to `[github] api_url` only); a missing file is null, one over 256 KiB is refused.

## Untrusted text

PR titles, descriptions and CODEOWNERS come from anyone who can open a PR. Titles are sanitized (`sanitizeLine`) for the terminal and panel; the Slack text also drops `<!…>`, `<@…>` and `<#…>` tokens and every other `<` or `>` (so a title's `<url|text>` is never a link), and defangs `@here`, `@channel` and `@everyone`. The only links are Flowryn's own PR URLs. Owner tokens and logins must look like GitHub names. Descriptions are hashed, never stored or printed, and no link in one is ever fetched: a reference only names a PR already in the set.

## Rejected

- Reading GitHub when the verb runs: every panel poll would hit GitHub, the read-only fallback would break, and the token would leave the daemon's forge path.
- A new panel lane or screen for posts: a second place for the same PRs. Grouping inside Ready to merge keeps one row per PR.
- Posting to Slack from Flowryn or assigning reviewers on GitHub: a Slack token is a new credential, and a post in a shared channel should pass a person first. The leader's own connector posts after the user's OK (above).
- Reading Jira when the verb runs: a slow or logged-out Jira would stall every `reviews` and panel poll; the watcher caches it instead.
- A new migration for the queue tables: they extend migration 84, which is new in this same change.
- Listing each repository's open PRs instead of one search: a call per repository in the org (dozens) every pass, and a new repository would need adding first.
- Reading each GitHub-only PR's reviews for a changes request: one more paged read per PR; the search's `review:changes_requested` answers it for all of them in one request.

## Tests

- `test/unit/review-posts.test.ts`: the user's #reviews on 2026-12-16 (SEC-276 cloud#2879 + box#1498; SEC-342 publicapi#342 + cloud#2919; SEC-226 devops#1807 + ansible-runner#31; SEC-224 common#2160 first, then gateway and box by go.mod pins; SEC-343 alone), each edge source, a cycle, the lens, tag caps and fallback, the Slack text format, the Slack tag rule, `[reviews]` config, Slack markup; the queue: priority then age order with the no-ticket and Jira-error notes, a posted post leaving the queue, a PR added or merged queuing it again, each not-ready reason, and the pin-check rule; a PR with no Flowryn task (its ticket from a Jira link), no key ranked last, a task's PR winning over the search's row, drafts left out and counted, a GitHub-only PR's scope.
- `test/unit/review-sources.test.ts`: CODEOWNERS matching, go.mod pins, jira-axi's priority table, the read cadence and a failed read keeping the old priority.
- `test/unit/review-facts.test.ts`: the watcher step against the fake GitHub: base-branch CODEOWNERS, rereads, pins, dropped rows, backoff; the search: a PR no task delivered read and owned like a run's, a live run's PR left to it, a draft counted, changes requested, the 5-minute cadence, a closed PR dropped.
- `test/unit/forge.test.ts`: `fileText` (found, missing, oversize); `searchPulls` reading past its first page.
- `test/unit/github-spend.test.ts`: the search's share of an hour's requests.
- `test/integration/review-posts.test.ts`: a daemon reads CODEOWNERS from the fake GitHub; `flowryn reviews`, `--slack` and `brief` print the post; with jira-axi stubbed out the post says `Jira not read`; `reviews next` prints it, `reviews posted` refuses a non-Slack link, records a Slack one, and `next` then has none.
