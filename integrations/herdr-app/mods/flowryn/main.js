// Flowryn panel for Herdr Desktop: what needs you and the work in flight,
// from `flowryn fleet --json`, beside Files and Changes.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { exec, home, run, theme, props, window, checking } from "herdr";

const POLL_MS = 10000;
const FINISHED = new Set(["cleaned", "cancelled", "landed", "merged"]);

async function fleet() {
  const args = ["fleet", "--json"];
  let result;
  try {
    result = await exec("flowryn", args, { timeout: 15000 });
  } catch {
    // Finder-launched apps may lack the shell PATH: fall back to the leader install.
    result = await exec(`${home()}/.flowryn/leader/bin/flowryn`, args, { timeout: 15000 });
  }
  const reply = JSON.parse(result.stdout);
  if (!reply.ok) throw new Error(reply.error?.message ?? "flowryn fleet failed");
  return reply.data.fleet;
}

const needsYou = w => w.needs && w.needs !== "-";

export default class FlowrynPanel extends View {
  init(_props, cx) {
    this.workers = [];
    this.error = null;
    this.loading = true;
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(POLL_MS, cx => { if (window()?.visible !== false) this.refresh(cx); });
  }

  refresh(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async cx => {
      try {
        this.workers = (await fleet()).filter(w => !FINISHED.has(w.state));
        this.error = null;
      } catch (error) {
        this.error = `Can't read the fleet: ${error?.message ?? error}`;
      } finally {
        this.busy = false;
        this.loading = false;
        cx.notify();
      }
    });
  }

  row(w, t) {
    const busy = w.live === "busy";
    const right = needsYou(w) ? w.needs : w.stage;
    return h_flex().id(`worker-${w.id}`).h(40).flex_none().px(8).gap(8).items_center().rounded(7)
      .cursor_pointer().hover(s => s.bg(t.hover)).tooltip(`flowryn show ${w.id}`)
      .on_click(() => run("tab.new", { name: w.id, argv: ["flowryn", "show", w.id] }))
      .child(div().size(6).flex_none().rounded(3).bg(needsYou(w) ? t.blocked : busy ? t.working : t.idle))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().child(w.id))
        .child(div().truncate().text_size(11).text_color(t.dim).child(`${w.project} · ${w.kind}`)))
      .child(v_flex().flex_none().items_end()
        .child(div().text_size(11).text_color(needsYou(w) ? t.blocked : t.muted).child(right))
        .child(div().text_size(11).text_color(t.dim).child(w.age)));
  }

  section(title, workers, t) {
    return v_flex().flex_none().gap(1)
      .child(div().px(8).pt(8).pb(4).text_size(11).font_medium().text_color(t.muted).child(`${title} · ${workers.length}`))
      .children(workers.map(w => this.row(w, t)));
  }

  render() {
    const t = theme(), bare = props()?.bare === true;
    const waiting = this.workers.filter(needsYou), moving = this.workers.filter(w => !needsYou(w));
    const empty = this.error ?? (this.loading ? "Loading the fleet…" : this.workers.length ? null : "Nothing in flight");
    return v_flex().id("flowryn").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(12.5)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .child(h_flex().h(32).flex_none().px(14).gap(8).items_center()
        .child(div().font_medium().child("Flowryn"))
        .child(div().flex_1())
        .child(div().id("flowryn-refresh").text_size(11).text_color(t.dim).cursor_pointer().hover(s => s.text_color(t.foreground))
          .on_click((_e, cx) => this.refresh(cx)).child(this.busy ? "Refreshing…" : "Refresh")))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("flowryn-list").absolute().inset_0().overflow_y_scroll().px(6).pb(6)
          .when(waiting.length > 0, el => el.child(this.section("Needs you", waiting, t)))
          .when(moving.length > 0, el => el.child(this.section("In flight", moving, t)))
          .when(Boolean(empty), el => el.child(div().p(8).text_color(this.error ? t.blocked : t.dim).child(empty))))
        .child(Scrollbar.vertical("flowryn-list").absolute().inset_0()));
  }
}
