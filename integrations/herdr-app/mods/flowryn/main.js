// Flowryn panel for Herdr Desktop: decisions only you can make, what needs you,
// and the work in flight, from `flowryn brief --json` and `flowryn fleet --json`.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { exec, home, run, theme, props, window, checking } from "herdr";

// Each poll is two daemon reads (brief + fleet); keep them rare beside the workers' traffic.
const POLL_MS = 30000;
const FINISHED = new Set(["cleaned", "cancelled", "landed", "merged"]);
const SPINNER = "mods/workspace-chrome/spinner.svg";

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

// "PR ready: <title> (project), green (13)" → its parts; anything else keeps its whole line.
function parseItem(item) {
  const colon = item.line.indexOf(": ");
  const label = colon > 0 && colon < 40 ? item.line.slice(0, colon) : item.kind.replaceAll("_", " ");
  let rest = colon > 0 && colon < 40 ? item.line.slice(colon + 2) : item.line;
  let checks = null;
  const tail = rest.match(/,\s*(green|pending|red|failing|no checks)\b(.*)$/);
  if (tail) { checks = tail[1]; rest = rest.slice(0, tail.index); }
  let project = null;
  const owner = rest.match(/\s*\(([\w.-]{2,})\)\s*$/);
  if (owner) {
    project = owner[1];
    rest = rest.slice(0, owner.index);
    // Titles often end with the project too: "… (pkgman) (pkgman)".
    if (rest.endsWith(`(${project})`)) rest = rest.slice(0, -project.length - 2);
  }
  return { ...item, label, title: rest.trim(), project, checks };
}

export default class FlowrynPanel extends View {
  init(_props, cx) {
    this.workers = [];
    this.needs = [];
    this.decisions = [];
    this.error = null;
    this.loading = true;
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
        this.needs = (brief.needs ?? []).map(parseItem);
        this.decisions = brief.decisions ?? [];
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

  pill(text, t, color) {
    return div().flex_none().px(6).py(1).rounded(4).bg(t.raised).text_size(10.5).text_color(color ?? t.muted).child(text);
  }

  heading(title, count, t, color) {
    return h_flex().px(8).pt(12).pb(4).gap(6).items_center()
      .child(div().text_size(11).font_medium().text_color(color ?? t.muted).child(title))
      .child(div().text_size(11).text_color(t.dim).child(String(count)));
  }

  card(id, t) {
    return v_flex().id(id).flex_none().px(8).py(6).gap(3).rounded(7).cursor_pointer().hover(s => s.bg(t.hover));
  }

  decisionRow(d, t) {
    return this.card(`decision-${d.id}`, t).tooltip(d.question).on_click(() => this.show(d.id))
      .child(h_flex().gap(6).items_center()
        .child(div().size(6).flex_none().rounded(3).bg(t.accent))
        .child(div().flex_1().min_w(0).truncate().child(d.question)))
      .child(div().pl(12).truncate().text_size(11).text_color(t.dim).child(d.reason ?? d.id));
  }

  needRow(n, t) {
    const checkColor = n.checks === "green" ? t.ansi2 : n.checks === "red" || n.checks === "failing" ? t.ansi1 : t.dim;
    return this.card(`need-${n.id}`, t).tooltip(n.line).on_click(() => this.show(n.id))
      .child(h_flex().gap(6).items_center()
        .child(div().size(6).flex_none().rounded(3).bg(n.lane === "P0" ? t.ansi1 : t.blocked))
        .child(div().flex_1().min_w(0).truncate().child(n.title)))
      .child(h_flex().pl(12).gap(5).items_center()
        .when(n.lane === "P0", el => el.child(this.pill("P0", t, t.ansi1)))
        .child(this.pill(n.label, t))
        .when(Boolean(n.project), el => el.child(div().min_w(0).truncate().text_size(11).text_color(t.dim).child(n.project)))
        .child(div().flex_1())
        .when(Boolean(n.checks), el => el.child(div().flex_none().text_size(11).text_color(checkColor).child(n.checks))));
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

  inFlight(t) {
    const projects = [...new Set(this.workers.map(w => w.project))].sort();
    return v_flex().flex_none()
      .child(this.heading("In flight", this.workers.length, t))
      .children(projects.map(project => v_flex().flex_none()
        .child(div().px(8).pt(6).pb(2).text_size(10.5).text_color(t.dim).child(project))
        .children(this.workers.filter(w => w.project === project).map(w => this.workerRow(w, t)))));
  }

  header(t) {
    const waiting = this.decisions.length + this.needs.length;
    return h_flex().h(32).flex_none().px(14).gap(8).items_center()
      .child(div().font_medium().child("Flowryn"))
      .when(waiting > 0, el => el.child(this.pill(`${waiting} need you`, t, t.blocked)))
      .when(this.workers.length > 0, el => el.child(this.pill(`${this.workers.length} in flight`, t)))
      .child(div().flex_1())
      .child(div().id("flowryn-refresh").size(22).flex().items_center().justify_center().rounded(5).cursor_pointer()
        .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip("Refresh")
        .on_click((_e, cx) => this.refresh(cx))
        .child(this.busy ? svg(SPINNER).size(12).spin(900) : div().text_size(13).child("↻")));
  }

  render() {
    const t = theme(), bare = props()?.bare === true;
    const nothing = !this.decisions.length && !this.needs.length && !this.workers.length;
    const empty = this.error ?? (this.loading ? "Loading…" : nothing ? "Nothing needs you and nothing is in flight" : null);
    return v_flex().id("flowryn").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(12.5)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .child(this.header(t))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("flowryn-list").absolute().inset_0().overflow_y_scroll().px(6).pb(10)
          .when(this.decisions.length > 0, el => el.child(this.heading("Decisions for you", this.decisions.length, t, t.accent))
            .children(this.decisions.map(d => this.decisionRow(d, t))))
          .when(this.needs.length > 0, el => el.child(this.heading("Needs you", this.needs.length, t, t.blocked))
            .children(this.needs.map(n => this.needRow(n, t))))
          .when(this.workers.length > 0, el => el.child(this.inFlight(t)))
          .when(Boolean(empty), el => el.child(div().p(8).text_color(this.error ? t.ansi1 : t.dim).child(empty))))
        .child(Scrollbar.vertical("flowryn-list").absolute().inset_0()));
  }
}
