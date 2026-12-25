import { FlowrynError } from "../api/errors.ts";
import { boolArg, stringArg, type Args, type HandlerCtx, type ReadCtx, type VerbSpec } from "../api/verbs.ts";
import type { FlowrynConfig } from "../config/config.ts";
import type { Db } from "../db/db.ts";
import { listProjects } from "../lifecycle/projects.ts";
import { AUTONOMY_MAX_MS, autonomyRef, awayRef, canonicalTerms, checkProjects, checkTerms, consentLine, giveConsent, grantSpan, liveAutonomy, parseAutonomyRenewRef, projectsOf, renewableAutonomy, revokeConsent, splitProjects, stampOf, startAutonomy, unattendedRef, type AutonomyRow, type AutonomyTerms, type UnattendedConsent } from "../policy/autonomy.ts";
import { AUTONOMY_SUMMARY, chatAsk, chatForm } from "../policy/chat-questions.ts";
import { claudeLeaderSession, GRANT_ARG, grantActor, prepareCaptainGrant, recordPending, takeGrant } from "../policy/grants.ts";
import { mergeConfig } from "../config/merge.ts";
import { PARKING_CLASSES } from "./autonomy-pass.ts";
import { awayConfig, DEFAULT_REVIEWS, leaderTiming, reviewsConfig, type ReviewsConfig } from "../config/leader.ts";
import { githubConfig } from "../config/delivery.ts";
import { findPost, prSetOf, reviewPosts, reviewQueue, type ReviewPost } from "./review-posts.ts";
import { appendEvent } from "../db/events.ts";
import { recordIntent } from "../journal/journal.ts";
import { CI_WAIT_ORIGIN } from "../lifecycle/ci-wait.ts";
import { getDecision, isDeferred, type DecisionRow } from "../lifecycle/decisions.ts";
import { getRun, isTerminal } from "../lifecycle/runs.ts";
import { createSteer } from "../lifecycle/steers.ts";
import { settleAutonomyParked } from "./items.ts";
import { AWAY_MAX_MS, CHAT_AWAY_BY, clockLabel, defaultAwayEnd, endAwayAsBack, followConsent, heldAway, lastAway, parseUntil, scheduleStatus, startAway, takePendingBrief, userStarted, type AwayPosture } from "./away.ts";
import { composeBriefing, composeReturnBrief, itemUrl, readOnlyBanner } from "./briefing.ts";
import { jiraSite } from "../lifecycle/ticket.ts";
import { homedir } from "node:os";
import type { CommandMessage, CommandOutcome } from "./notify.ts";
import { lensFor, projectRefScope, requireInScope } from "../leader/scope.ts";
import { sanitizeLine } from "../util/sanitize.ts";

/**
 * `flowryn brief`: the briefing on demand, as a session start would show it.
 * A read: it records no presentation and does not use up the morning section.
 */
const brief: VerbSpec = {
  name: "brief",
  summary: "The briefing: what needs you, what is in flight, what is due",
  positionals: [],
  flags: {},
  kind: "read",
  // anonymous: Herdr Desktop's Flowryn panel reads it with no terminal, as it reads fleet.
  roles: ["leader", "reader", "human", "anonymous"],
  scope: { kind: "list" },
  read(ctx) {
    if (ctx.caller.role === "reader") return { data: { briefing: [readOnlyBanner(ctx.db, ctx.caller.session ?? "")] }, hints: ["flowryn leader claim"] };
    const briefing = composeBriefing(ctx.db, {
      session: ctx.caller.role === "leader" ? (ctx.caller.session ?? null) : null,
      now: ctx.now,
      morningHour: ctx.config.morning_hour,
      ageMs: leaderTiming(ctx.config).age_ms,
      markMorning: false,
      config: ctx.config,
      lens: lensFor(ctx.db, ctx.config, ctx.caller.scope),
    });
    // Each row's page for the Herdr panel's click; the acli config is read once per brief.
    const site = jiraSite(homedir());
    const needs = briefing.needs.map((i) => ({ id: i.id, lane: i.lane, kind: i.kind, task: i.task_id, line: i.full_line ?? i.line, opened_at: i.opened_at, url: itemUrl(ctx.db, i, site) }));
    const decisions = briefing.reserved.map((d) => ({ id: d.id, task: d.task_id, question: d.question, reason: d.reserved_reason, url: itemUrl(ctx.db, { kind: null, task_id: d.task_id, run_id: d.run_id }, site) }));
    // A [reviews] setting the file gets wrong costs the posts their Slack tag, never the briefing: `flowryn reviews` names the error.
    const { posts } = reviewQueueFor(ctx, briefReviewsConfig(ctx.config));
    return { data: { briefing: briefing.text.split("\n"), needs, decisions, posts }, hints: ["flowryn fleet", "flowryn show <id>"] };
  },
};

function reviewQueueFor(ctx: ReadCtx, reviews: ReviewsConfig): { posts: ReviewPost[]; drafts: number } {
  return reviewQueue(ctx.db, { lens: lensFor(ctx.db, ctx.config, ctx.caller.scope), webUrl: githubConfig(ctx.config).web_url, now: ctx.now, reviews });
}

function briefReviewsConfig(config: FlowrynConfig): ReviewsConfig {
  try {
    return reviewsConfig(config);
  } catch (error) {
    if (error instanceof FlowrynError && error.code === "config_invalid") return { ...DEFAULT_REVIEWS, slack_ids: {} };
    throw error;
  }
}

/**
 * `flowryn reviews [post] [--slack]`: the PRs waiting for your review, grouped into the posts you put in
 * #reviews, with merge order, checks and who to tag (docs/notes/2026-12-16-flowryn-groups-ready-54.md).
 * A read of what the delivery watcher saved; Flowryn never posts to Slack.
 */
const reviews: VerbSpec = {
  name: "reviews",
  summary: "Ready PRs grouped into review posts: merge order, checks and who to tag",
  positionals: [{ name: "post", required: false, help: "One post, by ticket key or PR (repo#n or its URL)" }],
  flags: { slack: { type: "boolean", help: "Print the posts as text to paste into Slack" } },
  kind: "read",
  roles: ["leader", "reader", "human"],
  scope: { kind: "list" },
  read(ctx, args) {
    const { posts: all, drafts } = reviewQueueFor(ctx, reviewsConfig(ctx.config));
    const wanted = stringArg(args, "post");
    const posts = wanted ? [findPost(all, wanted)].filter((p): p is ReviewPost => p !== null) : all;
    if (wanted && posts.length === 0) throw new FlowrynError("not_found", `no review post names ${sanitizeLine(wanted, 80)}`, "flowryn reviews");
    // Drafts are in no post: the list only counts them.
    const data: Record<string, unknown> = wanted ? { posts } : { posts, drafts };
    if (boolArg(args, "slack")) data.text = posts.length > 0 ? posts.map((p) => p.slack).join("\n\n") : "No PRs are waiting for review.";
    return { data, hints: posts.length > 0 ? ["flowryn reviews <ticket> --slack"] : [] };
  },
  text: (data) => (typeof data.text === "string" ? data.text : null),
};

/**
 * `flowryn reviews next`: the one post to put in #reviews now, as the text to paste: the most critical unposted
 * post with nothing blocking it. The leader shows it, posts it through its own Slack connector after the user's
 * OK, then records it with `flowryn reviews posted`.
 */
const reviewsNext: VerbSpec = {
  name: "reviews next",
  summary: "The next review post to put in #reviews, as the text to paste",
  positionals: [],
  flags: {},
  kind: "read",
  roles: ["leader", "reader", "human"],
  scope: { kind: "list" },
  read(ctx) {
    const all = reviewQueueFor(ctx, reviewsConfig(ctx.config)).posts;
    const next = all.find((p) => p.state === "next") ?? null;
    const waiting = all.filter((p) => p.state === "waiting").length;
    const text = next ? next.slack : `No review post is ready${waiting > 0 ? `: ${waiting} waiting (flowryn reviews says why)` : "."}`;
    return { data: { post: next, text }, hints: next ? [`after posting it: flowryn reviews posted ${next.id} --link <slack message url>`] : ["flowryn reviews"] };
  },
  text: (data) => (typeof data.text === "string" ? data.text : null),
};

/** A Slack message link: the workspace's own host, a channel and a message timestamp. */
const SLACK_MESSAGE_URL = /^https:\/\/[a-z0-9-]{1,63}\.slack\.com\/archives\/[A-Z0-9]{1,20}\/p\d{10,20}(?:\?[A-Za-z0-9_=&.%-]{0,200})?$/;

/**
 * `flowryn reviews posted <post> --link <url>`: record that a post is in #reviews, with the PR set it had. It
 * stays out of the queue until that set changes (a PR added, closed or merged). Flowryn never posts itself.
 */
const reviewsPosted: VerbSpec = {
  name: "reviews posted",
  summary: "Record that a review post is in #reviews, with its Slack message link",
  positionals: [{ name: "post", required: true, help: "The post, by ticket key or PR (repo#n or its URL)" }],
  flags: { link: { type: "string", help: "The Slack message's link (required)", placeholder: "url" } },
  kind: "mutation",
  roles: ["leader", "human"],
  // The post is looked up through the caller's lens: a scoped leader can only record a post it sees.
  scope: { kind: "self" },
  apply(ctx, args) {
    const config = ctx.config();
    const now = ctx.now();
    const link = stringArg(args, "link") ?? "";
    if (!SLACK_MESSAGE_URL.test(link)) throw new FlowrynError("bad_args", "--link must be a Slack message link, like https://acme.slack.com/archives/C0123ABC/p1765900000123456", "copy it from the message's Copy link");
    const wanted = stringArg(args, "post") ?? "";
    const post = findPost(reviewPosts(ctx.db, { lens: lensFor(ctx.db, config, ctx.caller.scope), webUrl: githubConfig(config).web_url, now, reviews: briefReviewsConfig(config) }), wanted);
    if (!post) throw new FlowrynError("not_found", `no review post names ${sanitizeLine(wanted, 80)}`, "flowryn reviews");
    const prs = post.prs.map((p) => p.url);
    ctx.db
      .query(
        `INSERT INTO review_posted (post_id, pr_set, link, posted_by, posted_at) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(post_id) DO UPDATE SET pr_set = excluded.pr_set, link = excluded.link, posted_by = excluded.posted_by, posted_at = excluded.posted_at`,
      )
      .run(post.id, prSetOf(post), link, ctx.caller.role, now);
    appendEvent(ctx.db, { source: "cli", kind: "review.posted", payload: { post: post.id, prs, link, by: ctx.caller.role }, ts: now });
    return { data: { post: post.id, prs, link }, hints: ["flowryn reviews next"] };
  },
};

interface ItemRef {
  id: string;
  class: string;
  state: string;
  kind: string;
  task_id: string | null;
  run_id: string | null;
  decision_id: string | null;
}

/**
 * An open question's item is not dismissed: that closed the question too, so
 * a later answer was refused ("already dismissed") and lost. Answer it, or
 * defer it first when the worker should decide for itself.
 */
function refuseOpenQuestion(item: string, d: DecisionRow, role: string): never {
  const answer =
    role === "human"
      ? `answer it: flowryn decide ${d.id} <choice> --by captain`
      : d.reserved_reason
        ? `ask the user: flowryn chat-question ${d.id}`
        : `answer it: flowryn decide ${d.id} <choice> --rationale -`;
  throw new FlowrynError(
    "decision_open",
    `item ${item} is question ${d.id}, still open: dismissing it would close the question and lose its answer`,
    `${answer}; or, to let the worker decide, flowryn decision defer ${d.id} --until <YYYY-MM-DD>, then flowryn dismiss ${item}`,
  );
}

/**
 * `flowryn dismiss <item>`: you decided an item needs nothing more (design
 * section 9). An item whose question is still open is refused
 * (refuseOpenQuestion); a deferred question is closed as dismissed, its
 * captain hold lifted, and the worker told to decide for itself.
 */
const dismiss: VerbSpec = {
  name: "dismiss",
  summary: "Close an item that needs nothing more; a dismissed question tells its worker to decide",
  positionals: [{ name: "item", required: true, help: "item id, such as i41" }],
  flags: {},
  kind: "mutation",
  roles: ["leader", "human"],
  scope: { kind: "ref", arg: "item" },
  apply(ctx, args) {
    const id = stringArg(args, "item")!;
    const item = ctx.db.query("SELECT id, class, state, kind, task_id, run_id, decision_id FROM items WHERE id = ?1").get(id) as ItemRef | null;
    if (!item) throw new FlowrynError("not_found", `no item ${id}`, "flowryn fleet");
    if (item.state !== "open" && item.state !== "presented") throw new FlowrynError("bad_args", `item ${id} is already ${item.state}`);
    const decision = item.decision_id ? getDecision(ctx.db, item.decision_id) : null;
    if (decision?.gate_id) {
      throw new FlowrynError(
        "bad_args",
        `item ${id} is review question ${decision.id} of gate ${decision.gate_id}: only the user answers it`,
        `relay the user's answer: flowryn decide ${decision.id} <choice> --by captain; or send the review back (flowryn gate changes), which closes it`,
      );
    }
    const now = ctx.now();
    if (decision?.state === "open" && !isDeferred(decision, now)) refuseOpenQuestion(id, decision, ctx.caller.role);
    ctx.db.query("UPDATE items SET state = 'dismissed', resolved_by = ?2, resolved_at = ?3 WHERE id = ?1").run(id, `dismissed by ${ctx.caller.role}`, now);
    appendEvent(ctx.db, { source: "cli", kind: "item.dismissed", runId: item.run_id, taskId: item.task_id, payload: { item: id, kind: item.kind, by: ctx.caller.role } });
    let steer: string | null = null;
    // Only a deferred question is still open here: dismissing it is the choice to let its worker decide.
    if (decision && decision.state === "open") {
      ctx.db.query("UPDATE decisions SET state = 'dismissed', answered_via = ?2, answered_at = ?3 WHERE id = ?1").run(decision.id, ctx.caller.role, now);
      appendEvent(ctx.db, { source: "cli", kind: "decision.dismissed", runId: decision.run_id, taskId: decision.task_id, payload: { decision: decision.id, by: ctx.caller.role } });
      if (decision.blocking) recordIntent(ctx.db, { file: "backlog", verb: "unhold", taskId: decision.task_id, positional: [decision.task_id], now });
      if (decision.run_id) settleAutonomyParked(ctx.db, decision.run_id, `decision.dismissed ${decision.id}`, now);
      const run = decision.run_id ? getRun(ctx.db, decision.run_id) : null;
      // The CI-wait watchdog's question was not the worker's: nothing to tell it (the watchdog asks again later).
      if (run && !isTerminal(run.state) && decision.origin !== CI_WAIT_ORIGIN) {
        steer = createSteer(ctx.db, run, `Your question ${decision.id} was dismissed: no answer is coming. Decide yourself and carry on.`, now, decision.id).id;
      }
    }
    return { data: { item: id, state: "dismissed", decision: decision?.id ?? "-", steer: steer ?? "-", run: decision?.run_id ?? "-" } };
  },
  async settle(ctx, result) {
    if (result.data.run !== "-") ctx.fleet.bus.notify(String(result.data.run));
    return result;
  },
};

/** `back` reprints the last return brief for this long after away ended. */
const REPRINT_MS = 24 * 60 * 60_000;

/**
 * `flowryn away [--until <time>] [--body-file -]`: you are away (autonomy
 * spec 2). Every new item that needs you wakes the leader, so it reaches you
 * in the remote-control chat. Run again to extend it. Delivery only: it
 * grants nothing. The leader runs it only on your words.
 *
 * `--autonomous [--projects a,b]` also grants unattended mode
 * (docs/notes/2026-11-05-unattended-mode-one-9e.md): the standing approval
 * src/policy/autonomy.ts records. Only a human channel makes one: in your
 * terminal the CLI runs `autonomy.begin` / `autonomy.confirm` (a /dev/tty
 * code); the Claude leader needs your answer to the binding chat question for
 * exactly these terms (`flowryn chat-question autonomy:<projects>@<until>`),
 * a grant only its own hooks mint. Nothing else can start or extend it.
 *
 * A leader's plain away asks for it in the same step (autonomyAsk): with no grant in force it
 * prints that item and its question for every project a grant would take, and names the rest.
 */
const away: VerbSpec = {
  name: "away",
  summary: "Say you are away: items that need you wake the leader until you are back or it expires; --autonomous also grants unattended mode",
  positionals: [],
  flags: {
    until: { type: "string", help: "when it ends: HH:MM, +7d, +8h, +90m or YYYY-MM-DD HH:MM (default: [away] default_hours, or the next work start if sooner)", placeholder: "time" },
    "body-file": { type: "string", help: "the user's words, from a file or - for stdin", fileFor: "body" },
    autonomous: { type: "boolean", help: "also grant unattended mode (at most 7 days): in your terminal it asks for a code; the Claude leader needs the user's chat answer" },
    projects: { type: "string", help: "with --autonomous: the projects it covers (default: every project with verify steps you see)", placeholder: "a,b" },
    renew: { type: "string", help: "with --autonomous: renew the grant this autonomy-renew:<projects>@<until> item names, on the user's chat answer (flowryn grant use passes it)", placeholder: "item" },
  },
  kind: "mutation",
  roles: ["leader", "human"],
  // Your posture, for every scope; the words are yours and name no task. --autonomous checks each project's scope itself.
  scope: { kind: "none" },
  async prepare(ctx, args): Promise<AwayPrepared> {
    if (!boolArg(args, "autonomous")) {
      if (stringArg(args, "projects") !== undefined) throw new FlowrynError("bad_args", "--projects belongs to --autonomous");
      if (stringArg(args, "renew") !== undefined) throw new FlowrynError("bad_args", "--renew belongs to --autonomous");
      return { autonomy: null, chat: chatAwayGrant(ctx, args) };
    }
    const now = ctx.now();
    const renew = stringArg(args, "renew");
    if (renew !== undefined) return { autonomy: renewPrepared(ctx, args, renew, now) };
    const terms = autonomyTermsOf(ctx, args, now);
    const ref = autonomyRef(terms);
    if (ctx.caller.role !== "leader") {
      throw new FlowrynError("approval_required", "unattended mode starts only from your own terminal (a /dev/tty code) or your chat answer to the Claude leader", "in your terminal: flowryn away --autonomous");
    }
    if (!claudeLeaderSession(ctx)) throw new FlowrynError("approval_required", "only the Claude leader can relay the user's chat answer for unattended mode", "the user runs, in their own terminal: flowryn away --autonomous");
    const grant = prepareCaptainGrant(ctx, args, { item: ref, choice: "start" }, null);
    if (!grant) throw new FlowrynError("approval_required", `unattended mode needs the user's own answer for ${ref}`, `ask the user: flowryn chat-question ${ref} (then flowryn grant use <grant>)`);
    return { autonomy: { projects: terms.projects, until: terms.until, grant } };
  },
  apply(ctx, args, prepared) {
    const now = ctx.now();
    const cfg = awayConfig(ctx.config());
    const autonomy = (prepared as AwayPrepared | undefined)?.autonomy ?? null;
    if (boolArg(args, "autonomous") && !autonomy) throw new FlowrynError("approval_required", "unattended mode needs the user's own answer", "in your terminal: flowryn away --autonomous");
    if (autonomy) {
      const terms = { projects: autonomy.projects, until: autonomy.until };
      checkTerms(ctx.db, ctx.config(), terms, now);
      const item = autonomy.renews?.ref ?? autonomyRef(terms);
      // The grant it renews is checked again in this transaction: a newer grant or a back since refuses it.
      const renewed = autonomy.renews ? renewableAutonomy(ctx.db, parseAutonomyRenewRef(autonomy.renews.ref)!) : null;
      if (renewed && renewed.id !== autonomy.renews?.id) throw new FlowrynError("approval_required", `${item} now names ${renewed.id}, not ${autonomy.renews?.id ?? "?"}`, `ask the user again: flowryn chat-question ${item}`);
      const used = takeGrant(ctx.db, autonomy.grant, `away --autonomous ${item}`, now);
      if (used.item !== item || used.action !== (renewed ? "autonomy-renew" : "autonomy")) throw new FlowrynError("approval_required", `grant ${used.id} is for ${used.item}, not ${item}`);
      const words = [used.words?.trim() ?? "", (stringArg(args, "body") ?? "").trim()].filter((w) => w.length > 0).join(" / ") || renewed?.words || null;
      const row = startAutonomy(ctx.db, { terms, channel: "claude-chat", actor: grantActor(used), grantId: used.id, words, now, ...(renewed ? { renews: renewed.id } : {}) });
      // The grant is the user's own chat answer, so the away it rides along with is theirs too.
      const posture = awayAlongside(ctx.db, row.expires_at, words, CHAT_AWAY_BY, now);
      return { data: autonomyStarted(row, posture, now), hints: ["flowryn back ends both and prints the return brief", "flowryn show autonomy"] };
    }
    const text = stringArg(args, "until");
    const until = text === undefined ? defaultAwayEnd(cfg, now) : parseUntil(text, now);
    if (until === null) throw new FlowrynError("bad_args", `--until ${text} is not a time`, "HH:MM, +7d, +8h, +90m or YYYY-MM-DD HH:MM");
    if (until <= now) throw new FlowrynError("bad_args", `--until ${text} is in the past`);
    if (until - now > AWAY_MAX_MS) throw new FlowrynError("bad_args", `--until ${text} is more than 7 days away`);
    const chat = (prepared as AwayPrepared | undefined)?.chat ?? null;
    let words = stringArg(args, "body") ?? null;
    let by: string = ctx.caller.role;
    if (chat) {
      // The user's own chat answer for exactly this end time (docs/notes/2026-11-08-unattended-loops-answer-4y.md).
      const used = takeGrant(ctx.db, chat.grant, `away ${chat.ref}`, now);
      if (used.item !== awayRef(until) || used.action !== "away") throw new FlowrynError("approval_required", `grant ${used.id} is for ${used.item}, not ${awayRef(until)}`);
      words = [used.words?.trim() ?? "", (words ?? "").trim()].filter((w) => w.length > 0).join(" / ") || null;
      by = CHAT_AWAY_BY;
    }
    // The default end never shortens a longer away (docs/notes/2026-12-07-work-hours-the-mv.md, "A longer away holds").
    const { posture, extended } = startAway(ctx.db, { until, words, by, now, keepLonger: text === undefined });
    // The user's standing consent brings unattended mode with any away, at once (the daemon's tick would within a second).
    followConsent(ctx.db, ctx.config(), now, "cli");
    const ask = ctx.caller.role === "leader" ? autonomyAsk(ctx, posture, now) : null;
    // The ask comes first: a reply keeps only MAX_HINTS hints.
    const hints = [...(ask?.hints ?? []), "flowryn back ends it and prints the return brief"];
    // A leader's own away delivers items but decides nothing for the user; their chat answer makes it theirs.
    if (by === "leader" && !userStarted(posture) && ask?.data.autonomy === "none") hints.push(`nothing is decided for the user under this away; to let Flowryn decide while they are away, ask: flowryn chat-question ${awayRef(posture.until)} (then flowryn grant use <grant>)`);
    return {
      data: { away: extended ? "extended" : "started", since: clockLabel(posture.since, now), until: clockLabel(posture.until, now), words: posture.words ?? "-", by: posture.by, wake_ceiling_per_hour: leaderTiming(ctx.config()).wake_ceiling_per_hour, ...scheduleStatus(cfg.work_hours, now), ...ask?.data },
      hints,
    };
  },
  async settle(ctx, result) {
    // Idle waiters look again: an item already waiting may now wake the leader.
    ctx.attention.bus.notifyAll();
    return result;
  },
};

interface AwayPrepared {
  autonomy: { projects: string[]; until: number; grant: string; renews?: { ref: string; id: string } } | null;
  /** A plain away on the user's chat answer: the grant for `away:<until>`. */
  chat?: { grant: string; ref: string } | null;
}

/**
 * `away --autonomous --renew autonomy-renew:<projects>@<until>`, as `flowryn grant use` runs it:
 * the renewed grant's projects for its span from now, only on the user's chat answer to that
 * item. A terminal renews by granting again (`flowryn away --autonomous`).
 */
function renewPrepared(ctx: HandlerCtx, args: Args, ref: string, now: number): NonNullable<AwayPrepared["autonomy"]> {
  if (stringArg(args, "until") !== undefined || stringArg(args, "projects") !== undefined) throw new FlowrynError("bad_args", "--renew takes its projects and span from the grant it renews; leave out --until and --projects");
  const named = parseAutonomyRenewRef(ref);
  if (!named) throw new FlowrynError("bad_args", `--renew ${sanitizeLine(ref, 80)} is not autonomy-renew:<projects>@<YYYY-MM-DDTHH:MM>`);
  const config = ctx.config();
  for (const p of named.projects) requireInScope(config, ctx.caller, projectRefScope(ctx.db, config, p), `project ${p}`);
  if (!claudeLeaderSession(ctx)) throw new FlowrynError("approval_required", "renewing unattended mode needs the user's chat answer to the Claude leader", "in your own terminal: flowryn away --autonomous");
  const row = renewableAutonomy(ctx.db, named);
  const terms = canonicalTerms(named.projects, now + grantSpan(row));
  checkTerms(ctx.db, config, terms, now);
  const grant = prepareCaptainGrant(ctx, args, { item: ref, choice: "renew" }, null);
  if (!grant) throw new FlowrynError("approval_required", `renewing unattended mode needs the user's own answer for ${ref}`, `ask the user: flowryn chat-question ${ref} (then flowryn grant use <grant>)`);
  return { projects: terms.projects, until: terms.until, grant, renews: { ref, id: row.id } };
}

/**
 * A plain away the Claude leader starts on the user's chat answer: the grant for exactly this end
 * time (`away:<YYYY-MM-DDTHH:MM>`), checked against Claude's transcript, or null (another caller,
 * an end time that does not parse, or no answer yet: the away is then the leader's own).
 */
function chatAwayGrant(ctx: HandlerCtx, args: Args): { grant: string; ref: string } | null {
  if (!claudeLeaderSession(ctx)) {
    if (stringArg(args, GRANT_ARG)) throw new FlowrynError("role_refused", "only the Claude leader session that asked uses a chat-answer grant");
    return null;
  }
  const text = stringArg(args, "until");
  if (text === undefined) return null;
  const until = parseUntil(text, ctx.now());
  if (until === null) return null;
  const ref = awayRef(until);
  const grant = prepareCaptainGrant(ctx, args, { item: ref, choice: "start" }, null);
  return grant ? { grant, ref } : null;
}

/**
 * The terms `--until` and `--projects` name, checked: the end at most 7 days ahead (default
 * defaultAutonomyEnd), each project in the caller's scope with verify steps
 * (default: every such project the caller sees).
 */
function autonomyTermsOf(ctx: Pick<HandlerCtx, "db" | "config" | "caller">, args: Args, now: number): AutonomyTerms {
  const config = ctx.config();
  const text = stringArg(args, "until");
  const until = text === undefined ? defaultAutonomyEnd(ctx.db, config, now) : parseUntil(text, now);
  if (until === null) throw new FlowrynError("bad_args", `--until ${text} is not a time`, "HH:MM, +7d, +8h, +90m or YYYY-MM-DD HH:MM");
  const terms = canonicalTerms(grantProjectsOf(ctx, args), until);
  checkTerms(ctx.db, config, terms, now);
  return terms;
}

/** The end of a grant that names no `--until`: the live away's when that is later than defaultAwayEnd, at most 7 days ahead. */
function defaultAutonomyEnd(db: Db, config: FlowrynConfig, now: number): number {
  const end = defaultAwayEnd(awayConfig(config), now);
  return Math.min(heldAway(db, end, now)?.until ?? end, now + AUTONOMY_MAX_MS);
}

/**
 * The projects `--projects` names, each in the caller's scope, or by default every project a grant
 * would take that the caller sees. Named projects go to the checks as they are, so a refused one is an error.
 */
function grantProjectsOf(ctx: Pick<HandlerCtx, "db" | "config" | "caller">, args: Args): string[] {
  const named = stringArg(args, "projects");
  return named !== undefined ? namedProjects(ctx, named) : splitProjects(ctx.db, ctx.config(), visibleProjects(ctx)).accepted;
}

/** The consent's projects, sorted and unique, each checked (scope, registered, verify steps). */
function consentProjectsOf(ctx: Pick<HandlerCtx, "db" | "config" | "caller">, args: Args): string[] {
  const projects = canonicalTerms(grantProjectsOf(ctx, args), 0).projects;
  checkProjects(ctx.db, ctx.config(), projects);
  return projects;
}

/** Every project the caller sees. */
function visibleProjects(ctx: Pick<HandlerCtx, "db" | "config" | "caller">): string[] {
  const lens = lensFor(ctx.db, ctx.config(), ctx.caller.scope);
  return listProjects(ctx.db).filter((p) => lens.project(p.id)).map((p) => p.id);
}

/** The projects `--projects` names, each in the caller's scope. */
function namedProjects(ctx: Pick<HandlerCtx, "db" | "config" | "caller">, named: string): string[] {
  const config = ctx.config();
  const projects = named.split(",").map((p) => p.trim()).filter((p) => p.length > 0);
  for (const p of projects) requireInScope(config, ctx.caller, projectRefScope(ctx.db, config, p), `project ${p}`);
  return projects;
}

interface AutonomyAsk {
  data: { autonomy: string; ask?: string; question?: string; left_out?: string };
  hints: string[];
}

/**
 * A leader's away asks for unattended mode in the same step (docs/notes/2026-11-05-unattended-mode-one-9e.md):
 * with no grant in force, the exact autonomy item for the away's end and every project a grant would take,
 * its AskUserQuestion question, and each project left out with the reason. It grants nothing: only the
 * user's answer and `flowryn grant use` do. Call inside the away's transaction.
 */
function autonomyAsk(ctx: HandlerCtx, posture: AwayPosture, now: number): AutonomyAsk {
  const live = liveAutonomy(ctx.db, now);
  if (live) return { data: { autonomy: `live ${live.id} until ${clockLabel(live.expires_at, now)}` }, hints: [] };
  const session = claudeLeaderSession(ctx);
  if (!session) return { data: { autonomy: "terminal" }, hints: ["unattended mode needs the user's own grant: they run flowryn away --autonomous in their terminal"] };
  const config = ctx.config();
  const { accepted, refused } = splitProjects(ctx.db, config, visibleProjects(ctx));
  const left_out = refused.map((r) => `${r.id} (${r.reason})`).join(", ") || "-";
  if (accepted.length === 0) return { data: { autonomy: "none", left_out }, hints: [] };
  const form = chatForm(ctx.db, autonomyRef(canonicalTerms(accepted, posture.until)), mergeConfig(config), now);
  recordPending(ctx.db, { session, form, now });
  // Never typed: the autonomy question is answered only through AskUserQuestion.
  const ask = chatAsk(form, false);
  return { data: { autonomy: "ask", ask: form.ref, question: ask.question, left_out }, hints: ask.hints.map((hint) => `ask the user now, before anything else (unattended mode starts only on their answer): ${hint}`) };
}

/** Away rides along with a grant: started, or extended to the grant's end if it ends sooner. Call inside a transaction. */
function awayAlongside(db: Db, until: number, words: string | null, by: string, now: number): AwayPosture {
  return startAway(db, { until, words, by, now, keepLonger: true }).posture;
}

function autonomyStarted(row: AutonomyRow, posture: AwayPosture, now: number): Record<string, unknown> {
  return {
    autonomy: row.id,
    projects: projectsOf(row).join(","),
    until: clockLabel(row.expires_at, now),
    away_until: clockLabel(posture.until, now),
    channel: row.channel,
    reserved: PARKING_CLASSES.join(","),
    words: row.words ?? "-",
  };
}

interface BeginPrepared {
  challenge: { id: string; code: string };
  terms: AutonomyTerms;
}

/**
 * `autonomy.begin` / `autonomy.confirm`: the terminal's two steps of `flowryn away
 * --autonomous` (src/cli/commands/away.ts), like `flowryn approve`: what you would grant,
 * and a code read back from /dev/tty. The challenge binds the exact terms and words shown.
 */
const autonomyBegin: VerbSpec = {
  name: "autonomy.begin",
  summary: "Start a /dev/tty grant of unattended mode: the terms you would grant, and the code to type back",
  positionals: [],
  flags: {
    until: { type: "string", help: "when it ends (at most 7 days)" },
    projects: { type: "string", help: "the projects it covers" },
    "body-file": { type: "string", help: "your words", fileFor: "body" },
    standing: { type: "boolean", help: "the standing consent that every away brings unattended mode (flowryn unattended on), not a grant now" },
  },
  kind: "mutation",
  roles: ["human"],
  // The reply carries the challenge code: never kept in the reply table.
  ephemeral: true,
  async prepare(ctx, args): Promise<BeginPrepared> {
    const now = ctx.now();
    const words = stringArg(args, "body") ?? null;
    if (boolArg(args, "standing")) {
      if (stringArg(args, "until") !== undefined) throw new FlowrynError("bad_args", "the standing consent has no end: each away's own end bounds it; leave out --until");
      const projects = consentProjectsOf(ctx, args);
      const challenge = ctx.delivery.challenges.create({ task: "-", action: "autonomy", ref: unattendedRef(projects), head: "-", allowRed: null, channel: "cli-tty", autonomy: { projects, until: 0, words, standing: true } }, now);
      return { challenge: { id: challenge.id, code: challenge.code }, terms: { projects, until: 0 } };
    }
    const terms = autonomyTermsOf(ctx, args, now);
    const challenge = ctx.delivery.challenges.create({ task: "-", action: "autonomy", ref: autonomyRef(terms), head: "-", allowRed: null, channel: "cli-tty", autonomy: { ...terms, words } }, now);
    return { challenge: { id: challenge.id, code: challenge.code }, terms };
  },
  apply(ctx, args, prepared) {
    const { challenge, terms } = prepared as BeginPrepared;
    const now = ctx.now();
    const shown = { challenge: challenge.id, code: challenge.code, projects: terms.projects.join(", "), reserved: PARKING_CLASSES.join(", "), summary: AUTONOMY_SUMMARY };
    if (boolArg(args, "standing")) return { data: { ...shown, standing: "every away, until that away ends (at most 7 days)" } };
    return { data: { ...shown, until: stampOf(terms.until).replace("T", " "), in: clockLabel(terms.until, now) } };
  },
};

const autonomyConfirm: VerbSpec = {
  name: "autonomy.confirm",
  summary: "Finish a /dev/tty grant of unattended mode: the code you typed back",
  positionals: [],
  flags: {
    challenge: { type: "string", help: "the challenge id" },
    code: { type: "string", help: "the code you typed" },
    actor: { type: "string", help: "who you are ($USER)" },
  },
  kind: "mutation",
  roles: ["human"],
  apply(ctx, args) {
    const now = ctx.now();
    const taken = ctx.delivery.challenges.take(stringArg(args, "challenge") ?? "", stringArg(args, "code") ?? "", now);
    if (taken === "unknown") throw new FlowrynError("challenge_failed", "no such challenge (a daemon restart forgets them)", "run flowryn away --autonomous again");
    if (taken === "expired") throw new FlowrynError("challenge_failed", "the challenge expired; nothing was granted", "run flowryn away --autonomous again");
    if (taken === "wrong") throw new FlowrynError("challenge_failed", "the code does not match; nothing was granted", "run flowryn away --autonomous again");
    if (taken.action !== "autonomy" || !taken.autonomy) throw new FlowrynError("challenge_failed", "that challenge does not start unattended mode; nothing was granted", "run flowryn away --autonomous again");
    const actor = (stringArg(args, "actor") ?? "").replace(/[^A-Za-z0-9._@-]/g, "").slice(0, 64) || "you";
    if (taken.autonomy.standing) {
      checkProjects(ctx.db, ctx.config(), taken.autonomy.projects);
      const consent = giveConsent(ctx.db, { projects: taken.autonomy.projects, channel: "cli-tty", actor: `${actor} (your terminal)`, grant: null, words: taken.autonomy.words, since: now });
      return { data: consentGiven(ctx, consent, now), hints: ["flowryn unattended off revokes it"] };
    }
    const terms = { projects: taken.autonomy.projects, until: taken.autonomy.until };
    checkTerms(ctx.db, ctx.config(), terms, now);
    const row = startAutonomy(ctx.db, { terms, channel: "cli-tty", actor: `${actor} (your terminal)`, grantId: null, words: taken.autonomy.words, now });
    const posture = awayAlongside(ctx.db, row.expires_at, row.words, ctx.caller.role, now);
    return { data: autonomyStarted(row, posture, now), hints: ["flowryn back ends both and prints the return brief", "flowryn show autonomy"] };
  },
  async settle(ctx, result) {
    ctx.attention.bus.notifyAll();
    return result;
  },
};

/** The reply of a consent just given: what stands, and the grant it started at once when an away is on. Call inside the transaction. */
function consentGiven(ctx: HandlerCtx, consent: UnattendedConsent, now: number): Record<string, unknown> {
  const started = followConsent(ctx.db, ctx.config(), now, "cli");
  const live = started ?? liveAutonomy(ctx.db, now);
  return {
    unattended: consentLine(consent, lensFor(ctx.db, ctx.config(), ctx.caller.scope)),
    projects: consent.projects.join(","),
    now: started ? `${started.id} started for the away on now, until ${clockLabel(started.expires_at, now)}` : live ? `${live.id} is live until ${clockLabel(live.expires_at, now)}` : "starts with your next away",
  };
}

/**
 * `flowryn unattended on [--projects a,b]`: the standing consent that every away also starts unattended
 * mode for these projects, until that away ends (docs/notes/2026-12-08-away-brings-unattended-et.md).
 * Like `away --autonomous`, only a human channel makes it: in your terminal the CLI runs `autonomy.begin
 * --standing` / `autonomy.confirm` (a /dev/tty code); the Claude leader needs your answer to the binding
 * chat question for exactly these projects (`flowryn chat-question unattended:<projects>`). Nothing in
 * config.toml makes or widens it.
 */
const unattendedOn: VerbSpec = {
  name: "unattended on",
  summary: "Give the standing consent that every away also starts unattended mode for these projects, until that away ends",
  positionals: [],
  flags: {
    projects: { type: "string", help: "the projects it covers (default: every project with verify steps you see)", placeholder: "a,b" },
    "body-file": { type: "string", help: "the user's words, from a file or - for stdin", fileFor: "body" },
  },
  kind: "mutation",
  roles: ["leader", "human"],
  // Your posture, for every scope; each named project is checked against the caller's scope.
  scope: { kind: "none" },
  async prepare(ctx, args): Promise<{ projects: string[]; grant: string }> {
    const projects = consentProjectsOf(ctx, args);
    const ref = unattendedRef(projects);
    if (ctx.caller.role !== "leader") throw new FlowrynError("approval_required", "the standing consent comes only from your own terminal (a /dev/tty code) or your chat answer to the Claude leader", "in your terminal: flowryn unattended on");
    if (!claudeLeaderSession(ctx)) throw new FlowrynError("approval_required", "only the Claude leader can relay the user's chat answer for the standing consent", "the user runs, in their own terminal: flowryn unattended on");
    const grant = prepareCaptainGrant(ctx, args, { item: ref, choice: "consent" }, null);
    if (!grant) throw new FlowrynError("approval_required", `the standing consent needs the user's own answer for ${ref}`, `ask the user: flowryn chat-question ${ref} (then flowryn grant use <grant>)`);
    return { projects, grant };
  },
  apply(ctx, args, prepared) {
    const now = ctx.now();
    const p = prepared as { projects: string[]; grant: string } | undefined;
    if (!p) throw new FlowrynError("approval_required", "the standing consent needs the user's own answer", "in your terminal: flowryn unattended on");
    checkProjects(ctx.db, ctx.config(), p.projects);
    const ref = unattendedRef(p.projects);
    const used = takeGrant(ctx.db, p.grant, `unattended on ${ref}`, now);
    if (used.item !== ref || used.action !== "unattended") throw new FlowrynError("approval_required", `grant ${used.id} is for ${used.item}, not ${ref}`, `ask the user: flowryn chat-question ${ref}`);
    const words = [used.words?.trim() ?? "", (stringArg(args, "body") ?? "").trim()].filter((w) => w.length > 0).join(" / ") || null;
    const consent = giveConsent(ctx.db, { projects: p.projects, channel: "claude-chat", actor: grantActor(used), grant: used.id, words, since: now });
    return { data: consentGiven(ctx, consent, now), hints: ["flowryn unattended off revokes it"] };
  },
  async settle(ctx, result) {
    ctx.attention.bus.notifyAll();
    return result;
  },
};

/**
 * `flowryn unattended off`: revoke the standing consent; unattended mode it started ends now. It only takes
 * rights away, so the leader may run it on the user's words, as it may run `flowryn back`. A grant the
 * user made directly stays (`flowryn back` ends it).
 */
const unattendedOff: VerbSpec = {
  name: "unattended off",
  summary: "Revoke the standing consent that away brings unattended mode; unattended mode it started ends now",
  positionals: [],
  flags: {},
  kind: "mutation",
  roles: ["leader", "human"],
  scope: { kind: "none" },
  apply(ctx) {
    const now = ctx.now();
    const revoked = revokeConsent(ctx.db, ctx.caller.role, now);
    if (!revoked) throw new FlowrynError("not_found", "no standing consent stands", "flowryn unattended on");
    const live = liveAutonomy(ctx.db, now);
    return {
      data: { unattended: "off", revoked: revoked.consent.projects.join(","), ended: revoked.ended ? `${revoked.ended.id} (revoked)` : "-", ...(live ? { still_live: `${live.id}, your own grant, until ${clockLabel(live.expires_at, now)}` } : {}) },
      hints: live ? ["flowryn back ends it"] : [],
    };
  },
};

/**
 * `flowryn back`: away ends, and you get the return brief. With no away to
 * end, it reprints the last brief for a day after away ended. It ends
 * unattended mode too.
 */
const back: VerbSpec = {
  name: "back",
  summary: "Say you are back: away and unattended mode end and the return brief prints",
  positionals: [],
  flags: {},
  kind: "mutation",
  roles: ["leader", "human"],
  // The return brief it prints is filtered to the caller's scope.
  scope: { kind: "list" },
  apply(ctx) {
    const now = ctx.now();
    const { ended: endedNow, autonomy } = endAwayAsBack(ctx.db, "back", now);
    const ended = endedNow ?? lastAway(ctx.db);
    const schedule = scheduleStatus(awayConfig(ctx.config()).work_hours, now);
    if (!ended || now - ended.ended_at > REPRINT_MS) {
      if (autonomy) return { data: { away: "not away", autonomy: `${autonomy.id} ended (${autonomy.end_reason ?? "back"})`, ...schedule } };
      const hours = schedule ? `; work hours ${schedule.work_hours}, ${schedule.next}` : "";
      throw new FlowrynError("not_away", "you are not away", `flowryn away [--until <time>]${hours}`);
    }
    // An expiry's brief printed here does not ride the next message as well.
    takePendingBrief(ctx.db, now);
    const text = composeReturnBrief(ctx.db, { since: ended.since, until: ended.ended_at, now, ageMs: leaderTiming(ctx.config()).age_ms, reason: ended.reason, lens: lensFor(ctx.db, ctx.config(), ctx.caller.scope) });
    return { data: { away: endedNow ? "ended" : `already ended (${ended.reason})`, ...(autonomy ? { autonomy: `${autonomy.id} ended (${autonomy.end_reason ?? "back"})` } : {}), ...schedule, brief: text.split("\n") } };
  },
};

/**
 * `flowryn notify test` (your terminal only): run `[notify] command` once
 * with a sample, in the daemon, so it gets the environment, cwd and deadline
 * a real send gets (docs/notes/2026-10-25-notifications-that-reach-6f.md).
 */
const notifyTest: VerbSpec = {
  name: "notify test",
  summary: "Run [notify] command once with a sample notification, the way the daemon sends one",
  positionals: [],
  flags: {},
  kind: "mutation",
  roles: ["human"],
  replyMs: 120_000,
  async prepare(ctx) {
    if (!ctx.attention.notifyTest) throw new FlowrynError("not_supported", "this daemon has no notification pump");
    return ctx.attention.notifyTest();
  },
  apply(ctx, _args, prepared) {
    // The pump recorded the run (notification.command) when it ended, so a failure below is kept.
    const { message, outcome } = prepared as { message: CommandMessage; outcome: CommandOutcome };
    const result = outcome.timedOut ? "timed out" : outcome.code === 0 ? "ok" : `exit ${outcome.code}`;
    if (outcome.code !== 0) throw new FlowrynError("notify_failed", `the notify command failed: ${result}${outcome.stderr ? `: ${outcome.stderr}` : ""}`, "it runs as /bin/sh -c '<command>' with the daemon's environment: use full paths");
    return { data: { command: result, away: message.away ? "yes" : "no" }, hints: ["check that the sample reached you"] };
  },
};

export const ATTENTION_VERBS: VerbSpec[] = [brief, reviews, reviewsNext, reviewsPosted, dismiss, away, back, notifyTest, autonomyBegin, autonomyConfirm, unattendedOn, unattendedOff];
