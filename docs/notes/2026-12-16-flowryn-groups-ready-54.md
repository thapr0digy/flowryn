# Review posts: ready PRs grouped, with who to tag

- Status: done
- Open: not yet seen live: Copy post in Herdr Desktop (`cx.write_to_clipboard`), Slack turning a pasted `@name` into a mention, and GitHub's contents API answer on the user's own repositories
- Config: `[review] slack_names`

The user posts ready PRs in #reviews by hand, a few to a post: the PRs of one ticket across repositories, in the order they must merge, tagging who should review. Flowryn now does the grouping and finds who to tag; the user still posts. Flowryn never talks to Slack.

## What you run

```sh
flowryn reviews                    # every post: PRs, merge order, checks, who to tag
flowryn reviews SEC-224 --slack    # one post as text to paste into #reviews
flowryn reviews gateway#812        # the post holding that PR (ticket, repo#n, owner/repo#n or the PR URL)
```

`--slack` prints plain text, not TOON (a verb's `text` hook, src/api/verbs.ts; `--json` still prints the envelope):

```
*[SEC-224] [SEC-231] WireGuard peer names checked before use* (merge in order)
1. common https://github.com/acme/common/pull/2160 (green)
2. gateway https://github.com/acme/gateway/pull/812 (green), after common#2160
2. box https://github.com/acme/box/pull/1502 (pending), after common#2160
Reviewers: @chris.oult @edge-team
```

`flowryn brief --json` carries the same objects as `posts`, so the Herdr panel draws them with no third read (docs/notes/2026-12-14-herdr-desktop-panel.md). `reviews` is a read for a leader, a reader or your terminal; a scoped leader's lens filters PRs before grouping, so another scope's PR neither shows nor joins a post.

## Which PRs

A run in state `ready` with an open `pr_ready` or `sensitive_action_waiting` item, delivered as a PR (not a local-only branch), and no live auto-merge or landing-queue entry (the daemon merging it is not waiting for you; `DAEMON_MERGING_SQL`, src/attention/items.ts). One rule, `reviewPrRuns` (src/attention/review-posts.ts), for the verb and the watcher.

## Grouping and order

Plain rules, no model (src/attention/review-posts.ts):

- **Tickets join.** A PR's tickets are the keys in its title (`[SEC-224] [SEC-231]`, or a leading `SEC-224:`; `titleKeys`, src/lifecycle/ticket.ts), else its task's ticket. Two PRs sharing any key are one post.
- **Waiting joins and orders.** An edge "A merges before B" comes from: the backlog's task deps; a `dispatch --after <PR>` watch; a stacked run (its `base_branch` is the other PR's head branch in the same repository); the PR description (a `Depends on:` / `Dependencies:` line, or the lines under a Dependencies heading, naming a full PR URL on the forge's own host, `owner/repo#n`, `repo#n` or `#n`; code blocks skipped); a go.mod pin (below). Edges to PRs that are not waiting for review are ignored.
- **Order** is the longest-path step from the PRs with nothing before them (step 1). Ties sort by repository, then number. A post with no edges says `any order`; a cycle says `unclear (cycle)` and lists every PR after the rest.

A PR with no partner is a one-PR post.

## go.mod pins

`go get module@branch` records a pseudo-version (`v0.0.0-20261215103000-abcdef123456`), never the branch. For a PR that changes a `go.mod`, the watcher reads that file at the PR's head and keeps every pinned commit whose module lives on the forge's host (src/forge/gomod.ts). Each pass it matches the pins against the commits of the other waiting PRs in the pinned repository (one conditional `pulls/{n}/commits` read each), so a PR that becomes ready later is still found.

## Who to tag

1. **CODEOWNERS**, read from the PR's **base** branch (a PR cannot name its own reviewers), from `.github/CODEOWNERS`, `CODEOWNERS`, then `docs/CODEOWNERS`, the first that exists (cached an hour per repository and branch). The last matching rule owns a file, as GitHub decides (src/forge/codeowners.ts). Owners are ranked by how many of the PR's files they own; the author and email owners are dropped; teams are kept whole.
2. Else **recent reviewers**: who left a review on this repository's delivered PRs in the last 30 days (`pr_feedback`, written while `[upkeep] steer_reviews` is on), most reviews first, bots and the author dropped.
3. Else `none found`.

At most 3 names a PR and 4 a post. A PR the watcher has not read yet names nobody (its owners are not known, so a fallback could be wrong). `tag_from` says which source named them, with why owners were not found (`no CODEOWNERS`, `files not read`), or `not read yet`; `read` says how long ago the watcher read the PR.

## Slack names

```toml
[review]
slack_names = { alice = "alice.w", "acme/edge" = "edge-team" }
```

A GitHub login or `org/team` to the Slack name the pasted text tags instead (case ignored). Without an entry the GitHub name is used. A value must be lowercase letters, digits, `.`, `_` or `-` (at most 80), so it cannot carry Slack markup. A bad entry fails `flowryn reviews` with the error; `brief` then shows the posts with GitHub names rather than failing the panel.

## What the watcher reads

The delivery watcher's `watch.review-posts` step (src/watch/review-facts.ts), after `watch.reviews`, keeps one `review_facts` row a waiting PR (migration 84): author, the description's dependencies, go.mod pins and the PRs they resolve to, code owners. It shares the pass's PR read; it reads the files, CODEOWNERS and go.mod again only when the head or the description changes, or the row is 6 hours old. A row goes when its run stops waiting. GitHub unreachable, rate-limited or refusing the token backs the whole watcher off; any other failure costs only that fact and is logged. Titles and checks are not stored: the posts read them from the run's PR evidence.

`fileText` (src/forge/github.ts) reads a file through the contents API at a ref, through the forge's own request path (token to `[github] api_url` only); a missing file is null, one over 256 KiB is refused.

## Untrusted text

PR titles, descriptions and CODEOWNERS come from anyone who can open a PR. Titles are sanitized (`sanitizeLine`) for the terminal and panel; the Slack text also drops `<!…>`, `<@…>` and `<#…>` tokens and defangs `@here`, `@channel` and `@everyone`. Owner tokens and logins must look like GitHub names. Descriptions are hashed, never stored or printed, and no link in one is ever fetched: a reference only names a PR already in the set.

## Rejected

- Reading GitHub when the verb runs: every panel poll would hit GitHub, the read-only fallback would break, and the token would leave the daemon's forge path.
- A new panel lane or screen for posts: a second place for the same PRs. Grouping inside Ready to merge keeps one row per PR.
- Posting to Slack or assigning reviewers on GitHub: out of scope; a Slack token is a new credential for something the user does in a second.

## Tests

- `test/unit/review-posts.test.ts`: the user's #reviews on 2026-12-16 (SEC-276 cloud#2879 + box#1498; SEC-342 publicapi#342 + cloud#2919; SEC-226 devops#1807 + ansible-runner#31; SEC-224 common#2160 first, then gateway and box by go.mod pins; SEC-343 alone), each edge source, a cycle, the lens, tag caps and fallback, Slack markup.
- `test/unit/review-sources.test.ts`: CODEOWNERS matching and go.mod pins.
- `test/unit/review-facts.test.ts`: the watcher step against the fake GitHub: base-branch CODEOWNERS, rereads, pins, dropped rows, backoff.
- `test/unit/forge.test.ts`: `fileText` (found, missing, oversize).
- `test/integration/review-posts.test.ts`: a daemon reads CODEOWNERS from the fake GitHub; `flowryn reviews`, `--slack` and `brief` print the post.
