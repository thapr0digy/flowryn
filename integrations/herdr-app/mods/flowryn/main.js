// Flowryn panel for Herdr Desktop: what needs you, in lanes by what you do next, and the
// work in flight, from `flowryn brief --json` and `flowryn fleet --json`. A row opens its
// page (review, PR or Jira ticket) in the browser; its ›_ button opens `flowryn show`.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { exec, home, run, theme, props, window, checking } from "herdr";

// Each poll is two daemon reads (brief + fleet); keep them rare beside the workers' traffic.
const POLL_MS = 30000;
const FINISHED = new Set(["cleaned", "cancelled", "landed", "merged"]);
const SPINNER = "mods/workspace-chrome/spinner.svg";
const FOLDS_KEY = "flowryn.panel.folds";

// Items that wait on your words: a worker's question, a review, a report to read.
const ANSWER_KINDS = new Set([
  "worker_question_blocking", "worker_question", "gate_ready", "pass_requested", "review_channel",
  "review_feedback", "review_summary", "answer_ready", "report_ready", "worker_report",
]);
// Items that are a delivery waiting for your approval; their check state picks the lane.
const DELIVERY_KINDS = new Set(["pr_ready", "sensitive_action_waiting"]);

// Lanes by what you do next, top to bottom. `color` is a theme token; `folded` the default.
const LANES = [
  { id: "answer", title: "Your answer", color: "accent" },
  { id: "credential", title: "Only you can set", color: "blocked", hint: "credentials" },
  { id: "look", title: "Needs a look", color: "ansi1" },
  { id: "merge", title: "Ready to merge", color: "ansi2", hint: "approve in your terminal" },
  { id: "waiting", title: "Waiting on checks", color: "muted", folded: true },
  { id: "flight", title: "In flight", color: "muted" },
];

async function flowryn(args) {
  let result;
  try {
    result = await exec("flowryn", [...args, "--json"], { timeout: 15000 });
  } catch {
    // Finder-launched apps may lack the shell PATH: fall back to the leader install.
    result = await exec(`${home()}/.flowryn/leader/bin/flowryn`, [...args, "--json"], { timeout: 15000 });
  }
  const reply = JSON.parse(result.stdout);
  if (!reply.ok) throw new Error(reply.error?.message ?? `flowryn ${args[0]} failed`);
  return reply.data;
}

// The delivery's check words, as the daemon writes them: "green (13)", "pending: ci, …",
// "red: …", "no checks" or "checks unknown". A local-only branch, sensitive or not, carried or not,
// is named by its prefix and may end with its commit count.
const CHECKS = /,\s*(green|pending|red|failing|no checks|checks unknown)\b(.*)$/;
const LOCAL_PREFIX = /^(Branch ready|Sensitive local-only branch)\b/;
const LOCAL_COMMITS = /,\s*(?:local-only,\s*)?\d+ commit\(s\)$/;

function checkSummary(state, tail) {
  const detail = tail.split(";")[0];
  if (state === "green") {
    const count = detail.match(/\((\d+)\)/)?.[1];
    return count ? `${count} checks green` : "checks green";
  }
  if (state === "local-only") return "local branch";
  if (state === "pending" || state === "red" || state === "failing") return `${state}${detail}`.trim();
  return state;
}

// "PR ready: <title> (project), green (13)" → its parts; anything else keeps its whole line.
function parseItem(item) {
  const colon = item.line.indexOf(": ");
  let rest = colon > 0 && colon < 60 ? item.line.slice(colon + 2) : item.line;
  let checks = null;
  let summary = null;
  const local = LOCAL_PREFIX.test(item.line);
  const tail = local ? null : rest.match(CHECKS);
  if (local) {
    checks = "local-only";
    summary = checkSummary(checks, "");
    rest = rest.replace(LOCAL_COMMITS, "");
  } else if (tail) {
    checks = tail[1];
    summary = checkSummary(tail[1], tail[2]);
    rest = rest.slice(0, tail.index);
  }
  let project = null;
  const owner = rest.match(/\s*\(([\w.-]{2,})\)\s*(?:;.*)?$/);
  if (owner) {
    project = owner[1];
    rest = rest.slice(0, owner.index);
    // Titles often end with the project too: "… (pkgman) (pkgman)".
    if (rest.endsWith(`(${project})`)) rest = rest.slice(0, -project.length - 2);
  }
  return { ...item, title: rest.trim(), project, checks, summary, lane: laneOfItem(item.kind, checks), p0: item.lane === "P0" };
}

function laneOfItem(kind, checks) {
  if (ANSWER_KINDS.has(kind)) return "answer";
  if (!DELIVERY_KINDS.has(kind)) return "look";
  if (checks === "green" || checks === "no checks" || checks === "local-only") return "merge";
  if (checks === "red" || checks === "failing") return "look";
  return "waiting";
}

function decisionRow(d) {
  const credential = (d.reason ?? "").startsWith("credential");
  return { id: d.id, title: d.question, line: d.question, url: d.url ?? null, note: [d.reason, d.id].filter(Boolean).join(" · "), lane: credential ? "credential" : "answer" };
}

// Only a web page Flowryn named goes to the browser (open_url refuses anything else too).
function webUrl(url) {
  return typeof url === "string" && /^https?:\/\/[^/\s]+/.test(url) ? url : null;
}

// What the row's link is, in a word: "#2920", "SEC-174", "review page".
function linkLabel(url) {
  if (!url) return null;
  const pr = url.match(/\/pull\/(\d+)\/?$/);
  if (pr) return `#${pr[1]}`;
  const ticket = url.match(/\/browse\/([A-Z][A-Z0-9]+-\d+)\/?$/);
  if (ticket) return ticket[1];
  return /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url) ? "review page" : null;
}

function readFolds() {
  try {
    const stored = JSON.parse(localStorage.getItem(FOLDS_KEY) ?? "{}");
    return stored && typeof stored === "object" ? stored : {};
  } catch {
    return {};
  }
}

export default class FlowrynPanel extends View {
  init(_props, cx) {
    this.workers = [];
    this.rows = [];
    this.error = null;
    this.loading = true;
    this.folds = readFolds();
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(POLL_MS, cx => { if (window()?.visible !== false) this.refresh(cx); });
  }

  refresh(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const [fleet, brief] = await Promise.all([flowryn(["fleet"]), flowryn(["brief"])]);
        this.workers = fleet.fleet.filter(w => !FINISHED.has(w.state));
        this.rows = [...(brief.decisions ?? []).map(decisionRow), ...(brief.needs ?? []).map(parseItem)];
        this.error = null;
      } catch (error) {
        this.error = `Can't read Flowryn: ${error?.message ?? error}`;
      } finally {
        this.busy = false;
        this.loading = false;
        cx.notify();
      }
    });
  }

  show(id) {
    run("tab.new", { name: id, argv: ["flowryn", "show", id] });
  }

  open(row, cx) {
    const url = webUrl(row.url);
    if (url) cx.open_url(url);
    else this.show(row.id);
  }

  folded(lane) {
    return this.folds[lane.id] ?? lane.folded === true;
  }

  toggle(lane, cx) {
    this.folds = { ...this.folds, [lane.id]: !this.folded(lane) };
    try {
      localStorage.setItem(FOLDS_KEY, JSON.stringify(this.folds));
    } catch (error) {
      console.warn(`flowryn panel: folds not saved: ${error?.message ?? error}`);
    }
    cx.notify();
  }

  lane(id) {
    return id === "flight" ? this.workers : this.rows.filter(r => r.lane === id);
  }

  pill(text, t, color) {
    return div().flex_none().px(6).py(1).rounded(4).bg(t.raised).text_size(10.5).text_color(color ?? t.muted).child(text);
  }

  laneHeader(lane, count, hint, t) {
    const folded = this.folded(lane);
    return h_flex().id(`lane-${lane.id}`).px(8).pt(12).pb(4).gap(6).items_center().rounded(6).cursor_pointer()
      .tooltip(folded ? "Show" : "Fold").on_click((_e, cx) => this.toggle(lane, cx))
      .child(div().w(10).flex_none().text_size(9).text_color(t.dim).child(folded ? "▸" : "▾"))
      .child(div().text_size(11).font_semibold().text_color(t[lane.color] ?? t.muted).child(lane.title))
      .child(div().text_size(11).text_color(t.dim).child(String(count)))
      .child(div().flex_1())
      .when(Boolean(hint), el => el.child(div().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(hint)));
  }

  showButton(id, t) {
    return div().id(`show-${id}`).flex_none().w(22).h(20).flex().items_center().justify_center().rounded(5)
      .text_size(10).text_color(t.dim).cursor_pointer().tooltip(`flowryn show ${id}`)
      .hover(s => s.bg(t.raised).text_color(t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); this.show(id); })
      .child("›_");
  }

  row(r, dot, t) {
    const url = webUrl(r.url);
    const ref = linkLabel(url);
    const summaryColor = r.checks === "green" ? t.ansi2 : r.checks === "red" || r.checks === "failing" ? t.ansi1 : t.dim;
    return h_flex().id(`row-${r.id}`).flex_none().px(8).py(5).gap(6).items_start().rounded(7).cursor_pointer()
      .hover(s => s.bg(t.hover)).tooltip(url ? `${r.line}\n${url}` : r.line)
      .on_click((_e, cx) => this.open(r, cx))
      .child(div().mt(6).size(6).flex_none().rounded(3).bg(r.p0 ? t.ansi1 : dot))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(div().truncate().child(r.title))
        .child(h_flex().gap(6).items_center().text_size(11).text_color(t.dim)
          .when(r.p0 === true, el => el.child(this.pill("P0", t, t.ansi1)))
          .when(Boolean(r.project), el => el.child(div().flex_none().child(r.project)))
          .when(Boolean(r.project && ref), el => el.child(div().flex_none().child("·")))
          .when(Boolean(ref), el => el.child(div().flex_none().child(ref)))
          .when(Boolean(r.note), el => el.child(div().min_w(0).truncate().child(r.note)))
          .child(div().flex_1())
          .when(Boolean(r.summary), el => el.child(div().min_w(0).truncate().text_color(summaryColor).child(r.summary)))))
      .child(div().w(14).flex_none().text_size(11).text_color(t.dim).text_center().child(url ? "↗" : ""))
      .child(this.showButton(r.id, t));
  }

  workerRow(w, t) {
    const busy = w.live === "busy";
    return h_flex().id(`worker-${w.id}`).h(30).flex_none().px(8).gap(8).items_center().rounded(7)
      .cursor_pointer().hover(s => s.bg(t.hover)).tooltip(`${w.id} · ${w.model}`).on_click(() => this.show(w.id))
      .child(div().w(12).flex_none().flex().items_center().justify_center()
        .child(busy ? svg(SPINNER).size(11).text_color(t.working).spin(900) : div().size(6).rounded(3).bg(t.idle)))
      .child(div().flex_1().min_w(0).truncate().child(w.id))
      .child(this.pill(w.stage, t))
      .child(div().w(28).flex_none().text_size(11).text_color(t.dim).text_right().child(w.age));
  }

  // Rows under project subheads, for a lane that spans projects (each name once, by count).
  byProject(rows) {
    const counts = new Map();
    for (const r of rows) counts.set(r.project ?? "other", (counts.get(r.project ?? "other") ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }

  laneHint(lane, rows) {
    if (lane.id !== "waiting") return lane.hint ?? null;
    const projects = this.byProject(rows);
    if (projects.length === 0) return null;
    const [top, more] = [projects[0], projects.length - 1];
    return more > 0 ? `${top[0]} ${top[1]} · ${more} more` : `${top[0]} ${top[1]}`;
  }

  laneBody(lane, rows, t) {
    const dot = t[lane.color] ?? t.dim;
    if (lane.id === "flight") {
      const projects = [...new Set(rows.map(w => w.project))].sort();
      return v_flex().flex_none().children(projects.map(project => v_flex().flex_none()
        .child(div().px(8).pl(24).pt(6).pb(2).text_size(10.5).text_color(t.dim).child(project))
        .children(rows.filter(w => w.project === project).map(w => this.workerRow(w, t)))));
    }
    const projects = this.byProject(rows);
    if (lane.id !== "waiting" || projects.length < 2) return v_flex().flex_none().children(rows.map(r => this.row(r, dot, t)));
    return v_flex().flex_none().children(projects.map(([project, count]) => v_flex().flex_none()
      .child(div().pl(24).pt(6).pb(2).text_size(10.5).text_color(t.dim).child(`${project} ${count}`))
      .children(rows.filter(r => (r.project ?? "other") === project).map(r => ({ ...r, project: null })).map(r => this.row(r, dot, t)))));
  }

  lanes(t) {
    return LANES.flatMap(lane => {
      const rows = this.lane(lane.id);
      if (rows.length === 0) return [];
      return [v_flex().flex_none()
        .child(this.laneHeader(lane, rows.length, this.laneHint(lane, rows), t))
        .when(!this.folded(lane), el => el.child(this.laneBody(lane, rows, t)))];
    });
  }

  header(t) {
    const count = id => this.lane(id).length;
    const chips = [
      [count("answer") + count("credential"), "yours", t.blocked],
      [count("look"), "to look at", t.ansi1],
      [count("merge"), "to merge", t.ansi2],
      [count("waiting"), "waiting", null],
      [count("flight"), "in flight", null],
    ].filter(([n]) => n > 0);
    return h_flex().h(32).flex_none().px(14).gap(6).items_center().overflow_hidden()
      .child(div().flex_none().font_medium().mr(2).child("Flowryn"))
      .children(chips.map(([n, label, color]) => this.pill(`${n} ${label}`, t, color)))
      .child(div().flex_1())
      .child(div().id("flowryn-refresh").flex_none().size(22).flex().items_center().justify_center().rounded(5).cursor_pointer()
        .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip("Refresh")
        .on_click((_e, cx) => this.refresh(cx))
        .child(this.busy ? svg(SPINNER).size(12).spin(900) : div().text_size(13).child("↻")));
  }

  render() {
    const t = theme(), bare = props()?.bare === true;
    const nothing = !this.rows.length && !this.workers.length;
    const empty = this.error ?? (this.loading ? "Loading…" : nothing ? "Nothing needs you and nothing is in flight" : null);
    return v_flex().id("flowryn").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(12.5)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .child(this.header(t))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("flowryn-list").absolute().inset_0().overflow_y_scroll().px(6).pb(10)
          .children(this.lanes(t))
          .when(Boolean(empty), el => el.child(div().p(8).text_color(this.error ? t.ansi1 : t.dim).child(empty))))
        .child(Scrollbar.vertical("flowryn-list").absolute().inset_0()));
  }
}
