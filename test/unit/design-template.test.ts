import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DESIGN_ANSWERS_HEADING,
  DESIGN_ANSWERS_SECTION,
  DESIGN_PLACEHOLDERS,
  DESIGN_SECTIONS,
  DESIGN_TEMPLATE,
  DESIGN_TEMPLATE_FILE,
  DESIGN_TLDR_WORDS_MAX,
  DESIGN_VISIBLE_WORDS_MAX,
  designPageProblems,
} from "../../src/skills/design-template.ts";
import { STAGE_SKILLS } from "../../src/skills/stages.ts";
import { DESIGN_GAP_CHECK, DESIGN_GAP_CHECK_FILE, DESIGN_GAP_CHECKS } from "../../src/skills/design-gap-check.ts";
import { cleanGapCheck, filledDesignPage } from "../helpers/design-page.ts";

/** The design page of the task that brought in this standard: the first page written to it. */
const GOOD = readFileSync(join(import.meta.dir, "..", "..", "fixtures", "design-page", "good.html"), "utf8");

function filled(overrides: Record<string, string> = {}): string {
  let page = DESIGN_TEMPLATE;
  const fills: Record<string, string> = { "{{GAPS}}": cleanGapCheck(), ...overrides };
  for (const slot of DESIGN_PLACEHOLDERS) page = page.replaceAll(slot, fills[slot] ?? "Said in plain words.");
  return page;
}

const words = (n: number): string => Array.from({ length: n }, () => "word").join(" ");

describe("the design page template", () => {
  test("carries the seven parts in order, then the folded detail, and ships beside the design skill", () => {
    for (const slot of DESIGN_PLACEHOLDERS) expect(DESIGN_TEMPLATE).toContain(slot);
    const at = DESIGN_SECTIONS.map((s) => DESIGN_TEMPLATE.indexOf(`data-section="${s}"`));
    expect(at.every((i, n) => i > 0 && (n === 0 || i > at[n - 1]!))).toBe(true);
    expect(DESIGN_TEMPLATE.indexOf('<details data-section="detail">')).toBeGreaterThan(at[at.length - 1]!);
    const skill = STAGE_SKILLS.find((s) => s.name === "flowryn-design")!;
    expect(skill.files?.[DESIGN_TEMPLATE_FILE]).toBe(DESIGN_TEMPLATE);
    expect(skill.body).toContain(DESIGN_TEMPLATE_FILE);
  });

  test("unfilled, it is refused, naming every blank slot", () => {
    const problems = designPageProblems(DESIGN_TEMPLATE);
    expect(problems).toHaveLength(1);
    for (const slot of DESIGN_PLACEHOLDERS) expect(problems[0]).toContain(slot);
  });

  test("filled in plain words, it passes; so does the fake worker's page, with and without the question widget", () => {
    expect(designPageProblems(filled())).toEqual([]);
    expect(designPageProblems(filledDesignPage())).toEqual([]);
    expect(designPageProblems(filledDesignPage({ widget: true }), { widget: true })).toEqual([]);
  });

  test("the first page written to the standard passes it", () => {
    expect(designPageProblems(GOOD)).toEqual([]);
  });
});

/** A revision page that skipped its answers part after the user commented (flowryn-design-a-ek). */
const REVISION_NO_ANSWERS = readFileSync(join(import.meta.dir, "..", "..", "fixtures", "design-page", "revision-no-answers.html"), "utf8");
const ANSWERS = `<section data-section="${DESIGN_ANSWERS_SECTION}">\n<h2>${DESIGN_ANSWERS_HEADING}</h2>\n<ul><li>“Fold the file list.” Done: it is in the folded detail.</li></ul>\n</section>\n`;
const NO_ANSWERS = `this page revises a design the user commented on: answer each of their suggestions first, in <section data-section="answers"> headed "Answers to your words", right after "What I need from you" (the template carries it, commented out)`;

/** The page with the answers part placed before the given part's opening tag. */
function withAnswers(page: string, before = '<section data-section="change">', part = ANSWERS): string {
  return page.replace(before, `${part}${before}`);
}

describe("the answers part of a revision", () => {
  test("assumption: a revision page without its answers part is refused", () => {
    expect(designPageProblems(REVISION_NO_ANSWERS, { revision: true })).toEqual([NO_ANSWERS]);
    expect(designPageProblems(filled(), { revision: true })).toEqual([NO_ANSWERS]);
  });

  test("assumption: a first page, with no words from the user, needs no answers part", () => {
    expect(designPageProblems(REVISION_NO_ANSWERS)).toEqual([]);
    expect(designPageProblems(GOOD, { revision: false })).toEqual([]);
  });

  test("a revision that answers first passes", () => {
    expect(designPageProblems(withAnswers(REVISION_NO_ANSWERS), { revision: true })).toEqual([]);
    expect(designPageProblems(withAnswers(filled()), { revision: true })).toEqual([]);
  });

  test("assumption: the template's commented-out answers part never counts", () => {
    expect(DESIGN_TEMPLATE).toContain(`<!-- A revision after the user wrote on the review needs this part here`);
    expect(DESIGN_TEMPLATE).toContain(`<section data-section="${DESIGN_ANSWERS_SECTION}">\n<h2>${DESIGN_ANSWERS_HEADING}</h2>`);
    expect(designPageProblems(filled(), { revision: true })).toEqual([NO_ANSWERS]);
    const uncommented = filled().replace(/<!-- A revision after the user wrote[^\n]*\n([\s\S]*?)-->\n/, "$1");
    expect(uncommented).not.toContain("<!-- A revision after");
    expect(designPageProblems(uncommented, { revision: true })).toEqual([]);
  });

  test("an empty or misplaced answers part is named, revision or not", () => {
    const empty = `<section data-section="${DESIGN_ANSWERS_SECTION}"><h2>${DESIGN_ANSWERS_HEADING}</h2><ul><li> </li></ul></section>`;
    expect(designPageProblems(withAnswers(filled(), undefined, empty), { revision: true })).toEqual(['the "answers" part is empty; answer each of the user\'s suggestions in words']);
    const misplaced = 'the "answers" part goes right after "What I need from you" and before "What changes for you"';
    expect(designPageProblems(withAnswers(filled(), '<section data-section="how">'), { revision: true })).toEqual([misplaced]);
    expect(designPageProblems(withAnswers(filled(), '<section data-section="ask">'))).toEqual([misplaced]);
    const inside = filled().replace('<section id="flowryn-questions">', `${ANSWERS}<section id="flowryn-questions">`);
    expect(designPageProblems(inside, { revision: true })).toEqual([misplaced]);
  });

  test("the answers part is above the fold: plain words and the word budget apply", () => {
    const coded = ANSWERS.replace("Fold the file list.", "Rename pr_ready.");
    expect(designPageProblems(withAnswers(filled(), undefined, coded), { revision: true })).toEqual([
      'code names above the fold: "pr_ready"; say it in words, move it into the folded detail, or define it with <dfn>',
    ]);
    const long = ANSWERS.replace("Fold the file list.", words(DESIGN_VISIBLE_WORDS_MAX));
    expect(designPageProblems(withAnswers(filled(), undefined, long), { revision: true })[0]).toMatch(/^the page shows \d+ words before anything is unfolded/);
  });

  test("the skill and the gap check carry the three rules", () => {
    const skill = STAGE_SKILLS.find((s) => s.name === "flowryn-design")!;
    expect(skill.body).toContain(`a revision answers each suggestion first, in the template's "${DESIGN_ANSWERS_HEADING}" part; Flowryn refuses one without it`);
    expect(skill.body).toContain("A recommendation revised in review becomes a question here, never only prose");
    expect(skill.body).toContain("Other ways (beyond the brief's own, doing nothing included; why your pick is the most maintainable)");
    expect(DESIGN_GAP_CHECKS[0].ask).toContain("beyond the brief's own idea, doing nothing included, and does it make the maintainability case");
    expect(DESIGN_GAP_CHECKS[2].ask).toContain("is every recommendation you changed a question in questions.json");
    expect(DESIGN_TEMPLATE).toContain("ALTERNATIVES the other ways, beyond the brief's own and doing nothing included");
  });
});

describe("the design page check", () => {
  test("a page shaped like the old ones fails on outline, budget and code names", () => {
    const old = `<html><body><h1>Wake the idle leader</h1><h2>What changes</h2><table>${Array.from({ length: 60 }, (_, i) => `<tr><td>src/attention/items.ts</td><td>LEADER_WAKE_KINDS gains pr_ready; awayWakeSql and p0Candidate change ${i}</td></tr>`).join("")}</table></body></html>`;
    const problems = designPageProblems(old);
    expect(problems[0]).toContain("does not follow the design outline");
    expect(problems.some((p) => p.startsWith("the page shows") && p.includes(`keep it to ${DESIGN_VISIBLE_WORDS_MAX}`))).toBe(true);
    const named = problems.find((p) => p.startsWith("code names above the fold"))!;
    for (const term of ["src/attention/items.ts", "LEADER_WAKE_KINDS", "pr_ready", "awayWakeSql", "p0Candidate"]) expect(named).toContain(`"${term}"`);
  });

  test("a missing part, an empty one, and parts out of order are each named", () => {
    const missing = filled().replace(/<section data-section="alternatives">[\s\S]*?<\/section>/, "");
    expect(designPageProblems(missing)).toEqual(['the page is missing <section data-section="alternatives">; every part of design-template.html is required']);
    const empty = filled({ "{{RISKS}}": "<ul><li> </li></ul>" });
    expect(designPageProblems(empty)).toEqual(['the "risks" part is empty; say it in words']);
    expect(designPageProblems(filled({ "{{BEFORE_AFTER}}": "" }))).toEqual(['the "change" part is empty; say it in words']);
    expect(designPageProblems(filled({ "{{GOALS}}": "", "{{NON_GOALS}}": "" }))).toEqual(['the "goals" part is empty; say it in words']);
    expect(designPageProblems(filled({ "{{GOALS}}": "" }))).toEqual(['the "Goals." line in the "goals" part is empty; say it in words']);
    expect(designPageProblems(filled({ "{{NON_GOALS}}": "" }))).toEqual(['the "Not goals." line in the "goals" part is empty; say it in words']);
    expect(designPageProblems(filled({ "{{GOALS}}": "<strong>A cart page that loads.</strong>" }))).toEqual([]);
    expect(designPageProblems(filled({ "{{GOALS}}": "<ul><li><p>The cart page loads.</p></li></ul>" }))).toEqual([]);
    expect(designPageProblems(filled({ "{{GOALS}}": "</p><ul><li>The cart page loads.</li></ul><p>", "{{NON_GOALS}}": "</p><ul><li>Checkout.</li></ul><p>" }))).toEqual([]);
    expect(designPageProblems(filled({ "{{ASK}}": "<p><strong>Approve, or send changes.</strong></p>" }))).toEqual([]);
    expect(designPageProblems(filled({ "{{BEFORE_AFTER}}": "<tr><th>The cart</th><th>No page</th><th>A page</th></tr>" }))).toEqual([]);
    const goals = /<section data-section="goals">[\s\S]*?<\/section>\n/.exec(filled())![0];
    const swapped = filled().replace(goals, "").replace('<section data-section="ask">', `${goals}<section data-section="ask">`);
    expect(designPageProblems(swapped)).toEqual([`the parts must come in this order: ${DESIGN_SECTIONS.join(", ")}`]);
  });

  test("nothing but the title and a subtitle may come before the summary", () => {
    const leading = filled().replace('<p class="sub">', "<table><tr><td>File</td></tr></table><p class=\"sub\">");
    expect(designPageProblems(leading)).toEqual(["only the title and one subtitle line may come before the summary (tldr)"]);
    const commented = filled().replace('<p class="sub">', "<!-- was a <table> --><p class=\"sub\">");
    expect(designPageProblems(commented)).toEqual([]);
    const bodiless = filled().replace(/<body\b[^>]*>/, "");
    expect(bodiless).not.toMatch(/<body\b/);
    expect(designPageProblems(bodiless)).toEqual([]);
    expect(designPageProblems(bodiless.replace('<p class="sub">', "<table><tr><td>File</td></tr></table><p class=\"sub\">"))).toEqual(["only the title and one subtitle line may come before the summary (tldr)"]);
  });

  test("the summary and the visible part have word budgets; folded text and diagrams do not count", () => {
    expect(designPageProblems(filled({ "{{TLDR}}": words(DESIGN_TLDR_WORDS_MAX) }))).toEqual([]);
    expect(designPageProblems(filled({ "{{TLDR}}": words(DESIGN_TLDR_WORDS_MAX + 1) }))).toEqual([`the summary (tldr) is ${DESIGN_TLDR_WORDS_MAX + 1} words; keep it to ${DESIGN_TLDR_WORDS_MAX}`]);
    const over = designPageProblems(filled({ "{{HOW}}": words(DESIGN_VISIBLE_WORDS_MAX) }));
    expect(over).toHaveLength(1);
    expect(over[0]).toMatch(/^the page shows \d+ words before anything is unfolded; keep it to 500/);
    const folded = filled({ "{{DETAIL}}": `${words(3000)} src/x.ts LEADER_WAKE_KINDS <code>a_b</code><details><summary>more</summary>${words(500)}</details>` });
    expect(designPageProblems(folded)).toEqual([]);
    const diagram = filled({ "{{DIAGRAM}}": `<svg viewBox="0 0 10 10"><text>${words(800)}</text></svg>` });
    expect(designPageProblems(diagram)).toEqual([]);
  });

  test('"How it works" needs a figure', () => {
    const none = filled().replace(/<figure>[\s\S]*?<\/figure>/, "");
    expect(designPageProblems(none)).toEqual(['"How it works" needs a diagram: a <figure> holding an inline <svg>, an <img> or a drawn <pre>']);
  });

  test("the detail must be folded, closed and last", () => {
    const unfolded = filled().replace(/<details data-section="detail">[\s\S]*?<\/details>/, "<p>Files.</p>");
    expect(designPageProblems(unfolded)).toEqual(['the implementation detail must be folded, last: <details data-section="detail">']);
    expect(designPageProblems(filled().replace('<details data-section="detail">', '<details data-section="detail" open>'))).toEqual(["the implementation detail must start folded: drop open from its <details>"]);
    const risks = /<section data-section="risks">[\s\S]*?<\/section>\n/.exec(filled())![0];
    const early = filled().replace(risks, "").replace("</body>", `${risks}</body>`);
    expect(designPageProblems(early)).toEqual(["the folded implementation detail must come after every other part", "the folded gaps part must come after every other part and before the implementation detail"]);
    const trailing = filled().replace("</body>", "<p>Appendix in plain words.</p></body>");
    expect(designPageProblems(trailing)).toEqual(["nothing a reader sees may follow the folded implementation detail: move it into the detail or above it"]);
    const scripted = filled().replace("</body>", '<!-- a note --><script src="extra.js"></script>\n</body>');
    expect(designPageProblems(scripted)).toEqual([]);
    const wrapped = filled().replace("<body>", "<body><main>").replace("</body>", "</main></body>");
    expect(designPageProblems(wrapped)).toEqual([]);
    expect(designPageProblems(filled().replace("</body>", ""))).toEqual([]);
    expect(designPageProblems(filled().replace("</body>", "<div><p></p></div></body>"))).toEqual([]);
    expect(designPageProblems(filled().replace("</body>", '<img src="extra.png"></body>'))).toEqual(["nothing a reader sees may follow the folded implementation detail: move it into the detail or above it"]);
    const unclosed = filled().replace("</details>\n</body>", "\n</body>");
    expect(designPageProblems(unclosed)).toEqual(["the implementation detail's <details> is never closed: end it with </details>"]);
  });

  test("assumption: stage done refuses a page without the gap check's folded part", () => {
    const without = filled().replace(/<details data-section="gaps">[\s\S]*?<\/details>\n/, "");
    expect(without).not.toContain('data-section="gaps"');
    expect(designPageProblems(without)).toEqual([
      `the gap check's findings must be on the page, folded: <details data-section="gaps"> before the implementation detail; run the gap check in ${DESIGN_GAP_CHECK_FILE} (beside the flowryn-design skill)`,
    ]);
  });

  test("assumption: an empty gaps part is refused; a clean check still names every check", () => {
    expect(designPageProblems(filled({ "{{GAPS}}": "<p> </p>" }))).toEqual([
      `the gaps part is empty; run the gap check in ${DESIGN_GAP_CHECK_FILE} (beside the flowryn-design skill) and record it, every check included ("none" when clean)`,
    ]);
    const skipped = filled({ "{{GAPS}}": cleanGapCheck().replace("<td>Reference parity</td>", "<td></td>").replace("<td>Stale data</td>", "<td></td>") });
    expect(designPageProblems(skipped)).toEqual(['the gaps part skips checks: "Stale data", "Reference parity"; name every check, with "none" when clean']);
    const notSimplest = filled({ "{{GAPS}}": cleanGapCheck().replace("<td>Simplest secure option</td>", "<td></td>") });
    expect(designPageProblems(notSimplest)).toEqual(['the gaps part skips checks: "Simplest secure option"; name every check, with "none" when clean']);
    expect(designPageProblems(filled({ "{{GAPS}}": "<p>Verdict: ready. Nothing found.</p>" }))[0]).toStartWith(`the gaps part skips checks: ${DESIGN_GAP_CHECKS.map((c) => `"${c.name}"`).join(", ")}`);
  });

  test("assumption: the gaps part needs a verdict, and one asking for another pass is refused", () => {
    expect(designPageProblems(filled({ "{{GAPS}}": cleanGapCheck().replace("Verdict: ready", "All good") }))).toEqual([
      'the gaps part needs its verdict line: "Verdict: ready", "Verdict: ready with the fixes below", "Verdict: needs another design pass"',
    ]);
    expect(designPageProblems(filled({ "{{GAPS}}": cleanGapCheck("needs another design pass") }))).toEqual([
      "the gap check says the design needs another design pass: revise the page and spec, check again, then run stage done",
    ]);
    const findings = `${cleanGapCheck("<strong>Ready with the fixes below</strong>")}<h3>Gaps</h3><ol><li>No exceptions panel. Evidence: the rules mockup. Folded into phase 2.</li></ol><p>Not copying: none.</p>`;
    expect(designPageProblems(filled({ "{{GAPS}}": findings }))).toEqual([]);
  });

  test("assumption: hard-wrapped check names and verdicts still count", () => {
    const wrap = (html: string) => html.replace(/ /g, "\n    ");
    expect(designPageProblems(filled({ "{{GAPS}}": wrap(cleanGapCheck()) }))).toEqual([]);
    expect(designPageProblems(filled({ "{{GAPS}}": wrap(cleanGapCheck("needs another design pass")) }))).toEqual([
      "the gap check says the design needs another design pass: revise the page and spec, check again, then run stage done",
    ]);
  });

  test("assumption: the gaps part is folded, between the risks part and the detail", () => {
    expect(designPageProblems(filled().replace('<details data-section="gaps">', '<details data-section="gaps" open>'))).toEqual(["the gaps part must start folded: drop open from its <details>"]);
    const gaps = /<details data-section="gaps">[\s\S]*?<\/details>\n/.exec(filled())![0];
    const after = filled().replace(gaps, "").replace("</body>", `${gaps}</body>`);
    expect(designPageProblems(after)).toEqual([
      "nothing a reader sees may follow the folded implementation detail: move it into the detail or above it",
      "the folded gaps part must come after every other part and before the implementation detail",
    ]);
  });

  test("the gap check ships beside the design skill, names every check, and the skill runs it before hosting", () => {
    const skill = STAGE_SKILLS.find((s) => s.name === "flowryn-design")!;
    expect(skill.files?.[DESIGN_GAP_CHECK_FILE]).toBe(DESIGN_GAP_CHECK);
    expect(DESIGN_GAP_CHECKS).toHaveLength(14);
    expect(DESIGN_GAP_CHECKS[0].name).toBe("Simplest secure option");
    expect(DESIGN_GAP_CHECK).toContain("| 1 | Simplest secure option | Is there a simpler design that is still security conscious?");
    expect(skill.body).toContain("prefer the simplest security-conscious design");
    for (const check of DESIGN_GAP_CHECKS) expect(DESIGN_GAP_CHECK).toContain(`| ${check.name} |`);
    expect(DESIGN_GAP_CHECK).not.toContain("~/.claude");
    const lines = skill.body.split("\n");
    const check = lines.findIndex((l) => l.includes(DESIGN_GAP_CHECK_FILE));
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(lines.findIndex((l) => l.includes("lavish-axi --no-open")));
    expect(check).toBeLessThan(lines.findIndex((l) => l.includes("stage done --review")));
  });

  test("code names above the fold are named; a <dfn> term, <kbd> text and product names pass", () => {
    const named = designPageProblems(filled({ "{{HOW}}": "The leaderPush call reads pr_ready from src/attention/items.ts, runs check() and takes --page; also MAX_WAKES and config.toml." }));
    expect(named).toEqual([`code names above the fold: "leaderPush", "pr_ready", "src/attention/items.ts", "check()", "--page", "MAX_WAKES", "config.toml"; say it in words, move it into the folded detail, or define it with <dfn>`]);
    const svg = designPageProblems(filled({ "{{DIAGRAM}}": "<svg><text>awayWakeSql</text></svg>" }));
    expect(svg[0]).toContain('"awayWakeSql"');
    const fine = filled({
      "{{HOW}}": "A <dfn>pr_ready</dfn> item means a pull request is ready; each pr_ready item wakes the leader. Run <kbd>flowryn approve --gate design</kbd>. It works on macOS, with GitHub, JavaScript and Node.js, before/after, e.g. today.",
    });
    expect(designPageProblems(fine)).toEqual([]);
    expect(designPageProblems(filled({ "{{HOW}}": "See https://example.com and github.com/org/repo for the docs." }))).toEqual([]);
    expect(designPageProblems(filled({ "{{HOW}}": "See src/x.ts and github.com/org/repo/notes.md." }))).toEqual([`code names above the fold: "src/x.ts", "github.com/org/repo/notes.md"; say it in words, move it into the folded detail, or define it with <dfn>`]);
  });

  test("an open <details> above the fold is checked like the rest of the page, and a folded one's summary is too", () => {
    const shown = filled({ "{{HOW}}": "<details open><summary>Files</summary><p>It reads pr_ready and runs <code>stage done</code>.</p></details>" });
    expect(designPageProblems(shown)).toEqual([
      'code names above the fold: "pr_ready"; say it in words, move it into the folded detail, or define it with <dfn>',
      '<code> or <pre> above the fold: "stage done"; move it into the folded detail',
    ]);
    expect(designPageProblems(filled({ "{{HOW}}": `<details open><summary>More</summary>${words(DESIGN_VISIBLE_WORDS_MAX)}</details>` }))[0]).toMatch(/^the page shows \d+ words before anything is unfolded/);
    expect(designPageProblems(filled({ "{{HOW}}": "<details><summary>About pr_ready</summary><p>It reads pr_ready.</p></details>" }))).toEqual([
      'code names above the fold: "pr_ready"; say it in words, move it into the folded detail, or define it with <dfn>',
    ]);
  });

  test("<code> and <pre> above the fold are refused outside the figure", () => {
    expect(designPageProblems(filled({ "{{HOW}}": "<p>It runs <code>stage done</code>.</p>" }))).toEqual(['<code> or <pre> above the fold: "stage done"; move it into the folded detail']);
    expect(designPageProblems(filled({ "{{DIAGRAM}}": "<pre>worker -&gt; flowryn -&gt; you</pre>" }))).toEqual([]);
  });

  test("with questions, the widget must sit in What I need from you", () => {
    const widget = '<section id="flowryn-questions"></section><script src="flowryn-questions.js"></script>';
    // The template mounts it in What I need from you; move it below.
    const below = filled({ "{{RISKS}}": `Said in plain words. ${widget}` }).replace(widget, "");
    expect(designPageProblems(below, { widget: true })).toEqual(['the question widget (<section id="flowryn-questions">) belongs in "What I need from you"']);
    expect(designPageProblems(filled({ "{{ASK}}": `Answer the questions below. ${widget}` }), { widget: true })).toEqual([]);
    const widgetFirst = filled().replace(/<h2>What I need from you<\/h2>\n\{\{ASK\}\}|<h2>What I need from you<\/h2>\n[^\n]*/, `<h2>What I need from you</h2>${widget}<p>Approve, or send changes; look at the retry choice.</p>`);
    expect(widgetFirst).toContain(`${widget}<p>Approve`);
    expect(designPageProblems(widgetFirst, { widget: true })).toEqual([]);
  });
});
