// The Herdr Desktop panel (integrations/herdr-app/mods/flowryn/main.js) run as Herdr loads it, against
// small stand-ins for the `gpui-kit`, `gpui-base` and `herdr` modules it imports. No Herdr, no daemon.
import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from "bun:test";
import { LEADER_TIMEOUTS, READ_ONLY_BANNER } from "../../src/cli/client.ts";

type ElementNode = { tag: string; kids: unknown[]; props: Record<string, unknown> };
type ExecCall = { cmd: string; verb: string; timeout: number | undefined };
type Answer = (cmd: string, args: string[]) => Promise<{ stdout: string }>;

// gpui-kit's chained builders: every call returns the element; children and a few props are kept.
function element(tag: string): unknown {
  const node: ElementNode = { tag, kids: [], props: {} };
  const proxy: unknown = new Proxy(node, {
    get(target, key) {
      if (key === "__node") return target;
      if (typeof key === "symbol" || key === "then") return undefined;
      if (key === "child") return (kid: unknown) => (target.kids.push(kid), proxy);
      if (key === "children") return (kids: unknown[]) => (target.kids.push(...kids), proxy);
      if (key === "when") {
        return (cond: unknown, build: (el: unknown) => unknown) => {
          if (cond) build(proxy);
          return proxy;
        };
      }
      return (...args: unknown[]) => {
        target.props[key] = args[0];
        return proxy;
      };
    },
  });
  return proxy;
}

function nodeOf(el: unknown): ElementNode | null {
  const node = (el as { __node?: ElementNode } | null)?.__node;
  return node ?? null;
}

function texts(el: unknown): string[] {
  const node = nodeOf(el);
  return node ? node.kids.flatMap(texts) : [String(el)];
}

function tooltips(el: unknown): string[] {
  const node = nodeOf(el);
  if (!node) return [];
  const own = typeof node.props.tooltip === "string" ? [node.props.tooltip] : [];
  return [...own, ...node.kids.flatMap(tooltips)];
}

const host = {
  visible: true,
  calls: [] as ExecCall[],
  answer: (async () => ({ stdout: "" })) as Answer,
};

mock.module("gpui-kit", () => ({ View: class {}, div: () => element("div"), svg: (src: string) => element(`svg:${src}`) }));
mock.module("gpui-base", () => ({ v_flex: () => element("v_flex"), h_flex: () => element("h_flex"), Scrollbar: { vertical: () => element("scrollbar") } }));
mock.module("herdr", () => ({
  exec: (cmd: string, args: string[], options?: { timeout?: number }) => {
    host.calls.push({ cmd, verb: args[0] ?? "", timeout: options?.timeout });
    return host.answer(cmd, args);
  },
  home: () => "/h",
  run: () => null,
  theme: () => ({}),
  props: () => ({ bare: true }),
  window: () => ({ visible: host.visible }),
  checking: () => false,
}));

const MAIN = "../../integrations/herdr-app/mods/flowryn/main.js";
const { default: FlowrynPanel } = await import(MAIN);
const LEADER_BIN = "/h/.flowryn/leader/bin/flowryn";

function reply(verb: string, workers: number, banner?: string): string {
  const fleet = Array.from({ length: workers }, (_, i) => ({ id: `w${i}`, state: "running", live: "busy", stage: "build", age: "1m", project: "p", model: "m" }));
  return JSON.stringify({ ok: true, data: verb === "fleet" ? { fleet } : { decisions: [], needs: [], posts: [] }, banner });
}

const answersWith = (workers: number): Answer => async (_cmd, args) => ({ stdout: reply(args[0] ?? "", workers) });
const savedState = (workers: number): Answer => async (_cmd, args) => ({ stdout: reply(args[0] ?? "", workers, READ_ONLY_BANNER) });
const rejects: Answer = async cmd => {
  throw new Error(`${cmd} timed out`);
};

// A cx as Herdr hands it out: spawned tasks and timers are kept so the test runs them.
function context() {
  const tasks: unknown[] = [];
  const every: Array<(cx: unknown) => void> = [];
  const after: Array<(cx: unknown) => void> = [];
  const cx = {
    notify() {},
    spawn(body: (cx: unknown) => unknown) {
      tasks.push(body(cx));
      return {};
    },
    timer: {
      every(_ms: number, handler: (cx: unknown) => void) {
        every.push(handler);
        return {};
      },
      after(_ms: number, handler: (cx: unknown) => void) {
        after.push(handler);
        return {};
      },
    },
  };
  return {
    cx,
    after,
    async settle() {
      await Promise.all(tasks.splice(0));
    },
    async tick() {
      for (const handler of every) handler(cx);
      await Promise.all(tasks.splice(0));
    },
    async fireAfter() {
      for (const handler of after.splice(0)) handler(cx);
      await Promise.all(tasks.splice(0));
    },
  };
}

// The header (it does not scroll) and the scrolling list, as drawn.
function draw(panel: { render(cx: unknown): unknown }, cx: unknown) {
  const root = nodeOf(panel.render(cx));
  const header = root?.kids[0];
  const list = nodeOf(root?.kids[1])?.kids[0];
  return { header: texts(header).join(" "), headerTips: tooltips(header), list: texts(list) };
}

async function mounted(answer: Answer) {
  host.answer = answer;
  const panel = new FlowrynPanel();
  const run = context();
  panel.init({}, run.cx);
  await run.settle();
  return { panel, run };
}

beforeEach(() => {
  host.visible = true;
  host.calls = [];
  setSystemTime(new Date(2026, 11, 29, 10, 7, 30));
});

afterEach(() => {
  setSystemTime();
});

describe("Herdr panel refresh", () => {
  test("a failed refresh after a good read marks the header with the last good read's time and keeps the rows", async () => {
    const { panel, run } = await mounted(answersWith(2));
    setSystemTime(new Date(2026, 11, 29, 10, 9, 0));
    host.answer = rejects;
    host.calls = [];
    await run.tick();

    const shown = draw(panel, run.cx);
    expect(shown.header).toContain("as of 10:07");
    expect(shown.headerTips.some(tip => tip.includes("timed out"))).toBe(true);
    expect(shown.list).toContain("w0");
    expect(shown.list).toContain("w1");
    const error = shown.list.findIndex(s => s.startsWith("Can't read Flowryn"));
    expect(error).toBeGreaterThanOrEqual(0);
    expect(error).toBeLessThan(shown.list.indexOf("In flight"));
    // A command that has worked is not retried through the leader path: one pair of processes.
    expect(host.calls.map(c => `${c.cmd} ${c.verb}`)).toEqual(["flowryn fleet", "flowryn brief"]);

    host.answer = answersWith(5);
    await run.tick();
    const fresh = draw(panel, run.cx);
    expect(fresh.list).toContain("w4");
    expect(fresh.header).not.toContain("as of");
    expect(fresh.list.some(s => s.startsWith("Can't read Flowryn"))).toBe(false);
  });

  test("when the first command cannot start, the leader path is used and kept for the next tick", async () => {
    const leaderOnly: Answer = async (cmd, args) => {
      if (cmd !== LEADER_BIN) throw new Error(`spawn ${cmd} ENOENT`);
      return { stdout: reply(args[0] ?? "", 1) };
    };
    const { panel, run } = await mounted(leaderOnly);
    expect(draw(panel, run.cx).list).toContain("w0");

    host.calls = [];
    await run.tick();
    expect(host.calls.map(c => `${c.cmd} ${c.verb}`)).toEqual([`${LEADER_BIN} fleet`, `${LEADER_BIN} brief`]);
  });

  test("a first read that times out is reported, not retried through the leader path", async () => {
    const { panel, run } = await mounted(async cmd => {
      setSystemTime(new Date(Date.now() + (host.calls.at(-1)?.timeout ?? 0)));
      throw new Error(`${cmd} timed out`);
    });
    expect(host.calls.map(c => `${c.cmd} ${c.verb}`)).toEqual(["flowryn fleet", "flowryn brief"]);
    expect(draw(panel, run.cx).list.some(s => s.startsWith("Can't read Flowryn"))).toBe(true);
  });

  test("once one read of the first refresh has worked, the other's failure is not retried through the leader path", async () => {
    const { panel, run } = await mounted(async (cmd, args) => {
      if (args[0] === "fleet") return { stdout: reply("fleet", 1) };
      await Bun.sleep(1);
      throw new Error(`${cmd} failed`);
    });
    expect(host.calls.map(c => `${c.cmd} ${c.verb}`)).toEqual(["flowryn fleet", "flowryn brief"]);
    expect(draw(panel, run.cx).list.some(s => s.startsWith("Can't read Flowryn"))).toBe(true);
  });

  test("a saved-state answer (daemon down) draws its rows and marks the header until a live read", async () => {
    const { panel, run } = await mounted(answersWith(1));
    setSystemTime(new Date(2026, 11, 29, 10, 9, 0));
    host.answer = savedState(3);
    await run.tick();

    const saved = draw(panel, run.cx);
    expect(saved.list).toContain("w2");
    expect(saved.header).toContain("daemon down · as of 10:07");
    expect(saved.headerTips).toContain(READ_ONLY_BANNER);
    expect(saved.list.some(s => s.startsWith("Can't read Flowryn"))).toBe(false);

    host.answer = answersWith(1);
    await run.tick();
    const live = draw(panel, run.cx);
    expect(live.header).not.toContain("daemon down");
    expect(live.headerTips).not.toContain(READ_ONLY_BANNER);
  });

  test("a saved-state answer before any live read is marked without a time", async () => {
    const { panel, run } = await mounted(savedState(1));
    const shown = draw(panel, run.cx);
    expect(shown.list).toContain("w0");
    expect(shown.header).toContain("daemon down");
    expect(shown.header).not.toContain("as of");
  });

  test("exec outwaits the CLI's own connect and reply limits", async () => {
    await mounted(answersWith(1));
    expect(host.calls.length).toBeGreaterThan(0);
    for (const call of host.calls) expect(call.timeout).toBeGreaterThan(LEADER_TIMEOUTS.connectMs + LEADER_TIMEOUTS.replyMs);
  });

  test("a tick skipped while hidden is made up once when the window is drawn again", async () => {
    const { panel, run } = await mounted(answersWith(1));
    draw(panel, run.cx);
    expect(run.after.length).toBe(0);

    host.visible = false;
    host.calls = [];
    await run.tick();
    expect(host.calls.length).toBe(0);

    host.visible = true;
    draw(panel, run.cx);
    await run.fireAfter();
    expect(host.calls.length).toBe(2);

    draw(panel, run.cx);
    await run.fireAfter();
    expect(host.calls.length).toBe(2);
  });

  test("a skipped tick is still made up when the window returns during a slow read that then fails", async () => {
    const { panel, run } = await mounted(answersWith(1));
    const slow = Promise.withResolvers<{ stdout: string }>();
    host.answer = () => slow.promise;
    const slowTick = run.tick();
    host.visible = false;
    await run.tick();

    host.visible = true;
    host.calls = [];
    draw(panel, run.cx);
    await run.fireAfter();
    await run.tick();
    expect(host.calls.length).toBe(0);

    slow.reject(new Error("flowryn timed out"));
    await slowTick;
    host.answer = answersWith(4);
    draw(panel, run.cx);
    await run.fireAfter();
    expect(host.calls.length).toBe(2);
    expect(draw(panel, run.cx).list).toContain("w3");
  });
});
