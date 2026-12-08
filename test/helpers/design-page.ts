import { DESIGN_PANEL_LENSES } from "../../src/config/workflows.ts";
import { DESIGN_GAP_CHECKS } from "../../src/skills/design-gap-check.ts";
import { DESIGN_ANSWERS_HEADING, DESIGN_ANSWERS_SECTION, DESIGN_PLACEHOLDERS, DESIGN_TEMPLATE } from "../../src/skills/design-template.ts";

const WIDGET = '<section id="flowryn-questions"></section><script src="flowryn-questions.js"></script>';

/** A gaps part's content for a clean gap check: the verdict and every check, each "none". */
export function cleanGapCheck(verdict = "ready"): string {
  const rows = DESIGN_GAP_CHECKS.map((c, i) => `<tr><td>${i + 1}</td><td>${c.name}</td><td>none</td></tr>`).join("");
  return `<p>Verdict: ${verdict}</p><table>${rows}</table>`;
}

/**
 * A design page that passes the design stage's check: the template with
 * every slot filled in plain words and a clean gap check, on one line so a
 * FAKE: write step can carry it. `widget` mounts the question widget in
 * "What I need from you". `answers` adds the answers part a revision needs once the user wrote on the review.
 */
export function filledDesignPage(opts: { widget?: boolean; answers?: boolean } = {}): string {
  let page = DESIGN_TEMPLATE.replace("{{ASK}}", opts.widget ? `Answer the questions below. ${WIDGET}` : "Approve, or send changes.").replace("{{GAPS}}", cleanGapCheck());
  if (opts.answers) page = page.replace('<section data-section="change">', `<section data-section="${DESIGN_ANSWERS_SECTION}"><h2>${DESIGN_ANSWERS_HEADING}</h2><p>Kept the table: rows compare.</p></section>\n<section data-section="change">`);
  for (const slot of DESIGN_PLACEHOLDERS) page = page.replaceAll(slot, "Filled by the fake worker.");
  return page.replace(/\s*\n\s*/g, " ");
}

/**
 * A built-in feature-ui design stage has the design panel (docs/notes/2026-11-29-phase-a-design-9b.md): brief lines
 * that script each design lens to find nothing (test/helpers/fake-ask.ts), so a fake worker's design goes to review
 * after one round. Its script then finishes the design twice: once to send it, once (after the steer) to open the review.
 */
export const QUIET_DESIGN_PANEL: readonly string[] = DESIGN_PANEL_LENSES.map((lens) => `ASK[${lens}]: reply {"findings": []}`);

/** A fake worker's design finish under a design panel: the stage-done that sends it, then the one that opens its review. */
export function designFinish(line: string): string[] {
  return [line, line];
}
