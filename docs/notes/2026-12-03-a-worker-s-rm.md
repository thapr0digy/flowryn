# A worker's PR title starts with its Jira ticket key

- Status: done
- Open: not yet run live: whether no-mistakes redrafts a PR title a worker fixed by hand on a later pipeline run (the delivery check reads the live title either way)

The user asked (2026-12-03) that a PR for a ticket carries the ticket in its title, so Jira's GitHub integration links it. That integration links a PR whose title holds the issue key. A CI check in one repository was tried first and rejected (devops PR #1815), so this is Flowryn behaviour for every project. Plain code, no model: it finds the key, tells the worker the exact title, and checks the title at delivery. No config key, verb, flag, error code or stored state.

## What counts as the ticket

`ticketKeys` in src/lifecycle/ticket.ts reads the task as dispatched (its title and brief, from the `run.dispatched` event).

- A key is `[A-Z][A-Z0-9]+-[0-9]+` standing alone: no letter, digit, `_` or `-` on either side. `XSEC-1x` and `SEC-1-2` are not keys.
- In the **title**, a key counts written bracketed (`[SEC-227] Fix`, `Fix [SEC-227]`) or as the title's first word (`SEC-227: Fix`). A bare key later in the title does not, so `Add X86-64 release builds` names no ticket.
- In the **brief**, a key counts only where it is clearly a ticket reference: on a line labelled `Ticket:`, `Tickets:` or `Jira:` (a list marker and bold are fine, e.g. `- **Jira:** SEC-301`), written bracketed (`[SEC-301]`), or in a Jira link (`.../browse/SEC-301`). A bare key in prose does not count, because a false ticket blocks delivery.
- Text in inline code or a fenced block never counts: it is an example.
- Prefixes in `NOT_TICKETS` (CVE, CWE, GHSA, RFC, ISO, UTF, SHA, MD, AES, RSA, TLS, SSL, HTTP, IPV, ECMA, PEP, WCAG, GPT, PR, COVID) never count, so "UTF-8" or "SHA-256" is no ticket.
- Title keys first, then brief keys, in order, without repeats. The first is the ticket; the rest go in the PR body.

**For a leader:** put the ticket in the task title as `[SEC-227] ...` (as leaders already do), or give the brief a `Ticket: SEC-227` line.

## What the worker is told

For a ship delivered direct-PR or through no-mistakes, `deliveryLines` (src/harness/contract-text.ts) adds, in the last stage's text:

```
  PR title: start it with "[SEC-227] " exactly once; PR body: link https://acme.atlassian.net/browse/SEC-227; also name SEC-228.
```

and for no-mistakes, which writes its own title in its PR-drafting step and has no title flag:

```
  Put that title rule in your --intent; if its PR title lacks it, gh-axi pr edit <n> --title "[SEC-227] <title>" before deliver (deliver refuses it).
```

A task with no ticket, a scout and a local-only ship get exactly the text they got before. The contract suite's tasks name no ticket, so `CONTRACT_REVISIONS` is unchanged.

One helper, `runDelivery` (src/lifecycle/stages.ts), builds a run's delivery for the launcher, the task file and stage steers; `flowryn promote` passes the ticket too.

### The Jira link

`jiraSite` reads the site from acli's own login (`~/.config/acli/jira_config.yaml`; acli is jira-axi's dependency): the profile matching `current_profile` (`<cloud_id>:<account_id>`), else the only profile. The site must be a bare lowercase hostname, because it enters a worker's prompt. A missing, unreadable or odd file means no link: the body names the key. It never stops a launch.

## The delivery check

`deliver --pr` (`verifyPrDelivery`, src/lifecycle/delivery.ts) reads the PR title from the same forge read it already makes. For an open PR of a ticketed task it refuses with `delivery_refused` when the title does not start with `[KEY] ` or names the key more than once. The refusal gives the exact fix, e.g. `gh-axi pr edit 12 --title "[SEC-227] Fix the link", then deliver again`. No divergence is opened: it is a fixable worker mistake, like a PR into the wrong base. A merged PR is not checked (renaming finished PRs is out of scope), and the body is not checked: Jira links by title.

If a false key ever blocks a delivery, add its prefix to `NOT_TICKETS`.

## Tests

- test/unit/ticket.test.ts: key in the title (bracketed or first word), key only in brief (ticket line, bold label, Jira link, brackets), no key, key already prefixed, several keys; standards, a bare or key-shaped word mid-title (`Add X86-64 release builds`), prose, code and this task's own brief find none; the title check and the suggested title; the acli site (current profile, sole profile, missing, bad YAML, not a hostname); delivery lines with and without a ticket, identical to before without one.
- test/integration/delivery.test.ts: a `[SEC-227]` task's PR titled without the key is refused with the exact edit and no divergence, then accepted once the title is fixed.
