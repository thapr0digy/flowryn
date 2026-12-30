import { FlowrynError } from "../api/errors.ts";
import type { FlowrynConfig } from "../config/config.ts";
import { table } from "../config/config.ts";
import { checkUsd } from "../config/ask.ts";

/**
 * Which decisions only the user may answer (cutover C1). The leader decides
 * everything else and records why. A source's own reason wins; otherwise the
 * text is matched against USER_ONLY_PATTERNS: an action that cannot be taken
 * back, not a word that sounds like one.
 * The leader may add a reason later but never remove one.
 */

export const RESERVED_CLASSES = ["merge", "destructive", "irreversible", "security", "credential", "outward"] as const;
export type ReservedClass = (typeof RESERVED_CLASSES)[number];

/**
 * The broad patterns: any mention of a class. They guard the paths where the daemon answers
 * without judgement (deadlines, unattended mode, the validator, no-mistakes rules).
 */
export const RESERVED_PATTERNS: Readonly<Record<Exclude<ReservedClass, "merge">, RegExp>> = {
  irreversible: /\b(force[- ]push|rewrite (the )?history|irreversibl\w*|cannot be undone|permanent(ly)?)\b/i,
  destructive: /\b(delete|drop|destroy|wipe|purge|erase|truncate|discard|remove (the )?(data|rows|bucket|database))\b/i,
  credential: /\b(credential|secret|api[- ]?key|token|password|signing key|private key|rotate (the )?key|revoke)\b/i,
  security: /\b(disable (tls|ssl|auth|mfa|2fa|verification)|loosen|weaken|allow ?list|permission(s)? (to|for) all|public(ly)? (bucket|access)|security (exception|risk))\b/i,
  outward: /\b(publish|announce|post (to|on)|email (the )?(client|customer)|tweet|press release|send to (the )?(client|customer))\b/i,
};

const DATA = "(?:data|rows?|records|tables?|columns?|databases?|db|dbs|buckets?|s3|gcs|storage|disks?|clusters?|logs|history|backups?|volumes?|snapshots?|accounts?|users|customers?|tenants?|production|prod|remote branch(?:es)?|(?:uncommitted|unpushed|unlanded) \\w+)";
const SECRET = "(?:credentials?|secrets?|api[- ]?keys?|tokens?|passwords?|signing keys?|private keys?)";
const NEAR = "\\b[^.?!\\n]{0,60}\\b";

/**
 * The narrow patterns: what the leader, who can judge, still brings to the user
 * (docs/notes/2026-12-29-less-rigid-rules.md). Each names the irreversible act and its object, so
 * "drop the users table" is the user's and "delete the unreachable branch" of an if is not.
 */
export const USER_ONLY_PATTERNS: typeof RESERVED_PATTERNS = {
  irreversible: /\b(force[- ]push\w*|rewrit(e|es|ing) (the |pushed |published )*history|irreversibl\w*|(cannot|can't) be undone|permanently (delet|remov|eras|destroy|los)\w*)\b/i,
  destructive: new RegExp(
    `\\b(?:delet\\w*|drop(?:s|ped|ping)?|destroy\\w*|wip(?:e|es|ed|ing)|purg\\w*|eras\\w*|truncat\\w*|discard\\w*|remov\\w*|reset\\w*|overwrit\\w*|los(?:e|es|ing))${NEAR}${DATA}\\b|\\b${DATA}${NEAR}(?:deleted|dropped|destroyed|wiped|purged|erased|truncated|lost)\\b`,
    "i",
  ),
  credential: new RegExp(
    `\\b(?:rotat\\w*|revok\\w*|regenerat\\w*|expos\\w*|leak\\w*|shar(?:e|es|ed|ing)|commit(?:s|ted|ting)?|print(?:s|ed|ing)?|log(?:s|ged|ging)?|hard-?cod\\w*)${NEAR}${SECRET}\\b|\\b${SECRET}${NEAR}(?:rotated|revoked|exposed|leaked|shared|committed|printed|logged|hard-?coded)\\b`,
    "i",
  ),
  security: new RegExp(`${RESERVED_PATTERNS.security.source}|\\b(?:disabl\\w*|turn(?:s|ed|ing)? off|skip\\w*|bypass\\w*|remov\\w*)${NEAR}(?:auth\\w*|tls|ssl|mfa|2fa|csrf|cors|sandbox|signature checks?|permission checks?)\\b`, "i"),
  outward: /\b(publish\w*\b[^.?!\n]{0,40}\b(release|package|npm|registry|blog|site|app|store|marketplace|announcement|publicly)|announc(e|es|ing|ement)|(post|send|message|email)\w* (to |on |it to )?(the |a |our )?(clients?|customers?|twitter|linkedin|slack|mailing list)|tweet|press release)\b/i,
};

/**
 * Where a no-mistakes finding's file sits against the branch's own diff
 * (src/policy/nomistakes-rules.ts): the branch added the file; the finding's
 * line is one the branch added or changed; the file is in the diff but the
 * line is not (or there is no line); the file is not in the diff; no file.
 */
export const FILE_CLASSES = ["added", "diff-line", "touched", "outside", "none"] as const;
export type FileClass = (typeof FILE_CLASSES)[number];
export const RULE_ANSWERS = ["fix", "approve", "skip"] as const;
export type RuleAnswer = (typeof RULE_ANSWERS)[number];

/** One row of `[decisions] nomistakes_rules`: a gate step, a severity and file classes settle an ask-user finding with an answer. */
export interface NmRule {
  id: string;
  step: string;
  severity: string;
  file: FileClass[];
  answer: RuleAnswer;
}

/** The user's ruling (2026-10-22): fix lint warnings in files the branch added, and review warnings inside its own diff. */
export const DEFAULT_NM_RULES: readonly NmRule[] = [
  { id: "lint-warning-added", step: "lint", severity: "warning", file: ["added"], answer: "fix" },
  { id: "review-warning-diff", step: "review", severity: "warning", file: ["added", "diff-line"], answer: "fix" },
];

/** What no rule may settle, whatever the config says: CI gates, errors, and findings outside the branch's diff. */
export const NM_FLOOR = { steps: ["ci"], severities: ["error"], files: ["outside", "none"] as FileClass[] } as const;

const RULE_KEYS = ["id", "step", "severity", "file", "answer"];
const RULE_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
const RULE_WORD = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * Deadline defaults (docs/notes/2026-10-30-deadline-defaults-for-gg.md): the kinds of reserved
 * question `[decisions] default_classes` may opt in. A run-scoped question records its kind
 * (`decisions.reserved_class`) when it opens; only these two may ever be answered by deadline.
 */
export const DEADLINE_CLASSES = ["ci-wait", "nomistakes"] as const;
export type DeadlineClass = (typeof DEADLINE_CLASSES)[number];
/** Never answered by deadline, whatever the config says: every keyword class. */
export const DEADLINE_FLOOR: readonly string[] = RESERVED_CLASSES;
/** Answers a deadline never takes: keep-waiting changes nothing, and skipping CI is the user's. */
export const DEADLINE_REFUSED_ANSWERS: readonly string[] = ["accept-without-ci", "keep-waiting"];
/** `[decisions] default_after_h` reaches at most a week. */
export const DEADLINE_MAX_H = 168;
/**
 * The review gates `[decisions] default_gates` may opt in to the validator
 * (docs/notes/2026-11-08-unattended-loops-answer-4y.md): a design review and a QA review, by stage.
 */
export const VALIDATOR_GATES = ["design", "qa"] as const;
export type ValidatorGate = (typeof VALIDATOR_GATES)[number];
/** `[decisions] validator_rounds` reaches at most this many per gate per away. */
export const VALIDATOR_MAX_ROUNDS = 5;
/**
 * `[decisions] unattended_findings` (docs/notes/2026-11-10-unattended-mode-decide-8k.md): which protected
 * classes unattended mode may decide when the daemon's own no-mistakes record shows a keyword misfire.
 */
export const UNATTENDED_FINDINGS_MODES = ["off", "credential", "by-answer"] as const;
export type UnattendedFindingsMode = (typeof UNATTENDED_FINDINGS_MODES)[number];
const DECISIONS_KEYS = ["reserved_classes", "nomistakes_rules", "default_after_h", "default_classes", "default_gates", "validator_max_usd", "validator_rounds", "unattended_findings"];

export interface DecisionsConfig {
  reserved_classes: string[];
  nomistakes_rules: NmRule[];
  /** Hours a reserved question waits before a deadline may answer it. */
  default_after_h: number;
  /** The opted-in kinds (empty: deadline defaults are off). */
  default_classes: DeadlineClass[];
  /** The review gates the validator may judge, by stage (empty: the validator is off). */
  default_gates: ValidatorGate[];
  /** The spend cap of one validator call, in dollars. */
  validator_max_usd: number;
  /** Validator rounds (passes, changes and failures) per gate per away. */
  validator_rounds: number;
  /** Off by default: the finding rule of unattended mode (src/attention/real-actions.ts). */
  unattended_findings: UnattendedFindingsMode;
}

export function decisionsConfig(config: FlowrynConfig): DecisionsConfig {
  const raw = table(config.extra.decisions, "[decisions]");
  for (const key of Object.keys(raw)) if (!DECISIONS_KEYS.includes(key)) throw new FlowrynError("config_invalid", `[decisions] ${key} is not a known setting`);
  const classes = raw.reserved_classes ?? [...RESERVED_CLASSES];
  if (!Array.isArray(classes) || classes.some((c) => typeof c !== "string")) throw new FlowrynError("config_invalid", "[decisions] reserved_classes must be a list of class names");
  const unknown = (classes as string[]).filter((c) => !(RESERVED_CLASSES as readonly string[]).includes(c));
  if (unknown.length > 0) throw new FlowrynError("config_invalid", `[decisions] reserved_classes: ${unknown.join(", ")} is not one of ${RESERVED_CLASSES.join(", ")}`);
  const rules = raw.nomistakes_rules === undefined ? DEFAULT_NM_RULES.map((r) => ({ ...r, file: [...r.file] })) : nmRules(raw.nomistakes_rules);
  return {
    reserved_classes: classes as string[],
    nomistakes_rules: rules,
    default_after_h: afterHours(raw.default_after_h),
    default_classes: deadlineClasses(raw.default_classes),
    default_gates: validatorGates(raw.default_gates),
    validator_max_usd: raw.validator_max_usd === undefined ? 1 : checkUsd(raw.validator_max_usd, "[decisions] validator_max_usd"),
    validator_rounds: validatorRounds(raw.validator_rounds),
    unattended_findings: unattendedFindings(raw.unattended_findings),
  };
}

/** `[decisions] default_gates`: stages from VALIDATOR_GATES; anything else is refused. */
function validatorGates(value: unknown): ValidatorGate[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((g) => typeof g !== "string")) throw new FlowrynError("config_invalid", "[decisions] default_gates must be a list of review stages");
  const unknown = (value as string[]).filter((g) => !(VALIDATOR_GATES as readonly string[]).includes(g));
  if (unknown.length > 0) throw new FlowrynError("config_invalid", `[decisions] default_gates: ${unknown.join(", ")} is not one of ${VALIDATOR_GATES.join(", ")}`);
  return [...new Set(value as ValidatorGate[])];
}

function unattendedFindings(value: unknown): UnattendedFindingsMode {
  if (value === undefined) return "off";
  if (typeof value !== "string" || !(UNATTENDED_FINDINGS_MODES as readonly string[]).includes(value)) throw new FlowrynError("config_invalid", `[decisions] unattended_findings must be one of ${UNATTENDED_FINDINGS_MODES.join(", ")}`);
  return value as UnattendedFindingsMode;
}

function validatorRounds(value: unknown): number {
  if (value === undefined) return 2;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > VALIDATOR_MAX_ROUNDS) throw new FlowrynError("config_invalid", `[decisions] validator_rounds must be a whole number from 1 to ${VALIDATOR_MAX_ROUNDS}`);
  return value;
}

function afterHours(value: unknown): number {
  if (value === undefined) return 4;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > DEADLINE_MAX_H) throw new FlowrynError("config_invalid", `[decisions] default_after_h must be a number of hours above 0, at most ${DEADLINE_MAX_H}`);
  return value;
}

/** `[decisions] default_classes`: a floor class is refused outright, never dropped. */
function deadlineClasses(value: unknown): DeadlineClass[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((c) => typeof c !== "string")) throw new FlowrynError("config_invalid", "[decisions] default_classes must be a list of kinds");
  const floored = (value as string[]).filter((c) => DEADLINE_FLOOR.includes(c));
  if (floored.length > 0) throw new FlowrynError("config_invalid", `[decisions] default_classes: ${floored.join(", ")} is always the user's; no deadline may answer it`);
  const unknown = (value as string[]).filter((c) => !(DEADLINE_CLASSES as readonly string[]).includes(c));
  if (unknown.length > 0) throw new FlowrynError("config_invalid", `[decisions] default_classes: ${unknown.join(", ")} is not one of ${DEADLINE_CLASSES.join(", ")}`);
  return [...new Set(value as DeadlineClass[])];
}

/** `[decisions] nomistakes_rules`, checked whole: a rule the floor forbids is refused, never silently dropped. */
function nmRules(value: unknown): NmRule[] {
  const where = "[decisions] nomistakes_rules";
  if (!Array.isArray(value)) throw new FlowrynError("config_invalid", `${where} must be a list of { id, step, severity, file, answer } tables`);
  const seen = new Set<string>();
  return value.map((entry, i) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) throw new FlowrynError("config_invalid", `${where}[${i}] must be a table`);
    const rule = entry as Record<string, unknown>;
    const at = `${where}[${i}]`;
    for (const key of Object.keys(rule)) if (!RULE_KEYS.includes(key)) throw new FlowrynError("config_invalid", `${at}: ${key} is not one of ${RULE_KEYS.join(", ")}`);
    const { id, step, severity, answer } = rule;
    if (typeof id !== "string" || !RULE_ID.test(id)) throw new FlowrynError("config_invalid", `${at}: id must be lowercase letters, digits and dashes`);
    if (seen.has(id)) throw new FlowrynError("config_invalid", `${at}: id ${id} is used twice`);
    seen.add(id);
    if (typeof step !== "string" || !RULE_WORD.test(step)) throw new FlowrynError("config_invalid", `${at} (${id}): step must be a no-mistakes step name, such as lint or review`);
    if ((NM_FLOOR.steps as readonly string[]).includes(step)) throw new FlowrynError("config_invalid", `${at} (${id}): a ${step} gate is always the user's; no rule may settle it`);
    if (typeof severity !== "string" || !RULE_WORD.test(severity)) throw new FlowrynError("config_invalid", `${at} (${id}): severity must be a no-mistakes severity, such as warning`);
    if ((NM_FLOOR.severities as readonly string[]).includes(severity)) throw new FlowrynError("config_invalid", `${at} (${id}): an ${severity} finding is always the user's; no rule may settle it`);
    const files = typeof rule.file === "string" ? [rule.file] : rule.file;
    if (!Array.isArray(files) || files.length === 0 || files.some((f) => typeof f !== "string" || !(FILE_CLASSES as readonly string[]).includes(f))) throw new FlowrynError("config_invalid", `${at} (${id}): file must list classes from ${FILE_CLASSES.join(", ")}`);
    const floored = (files as FileClass[]).filter((f) => NM_FLOOR.files.includes(f));
    if (floored.length > 0) throw new FlowrynError("config_invalid", `${at} (${id}): file class ${floored.join(", ")} is outside the branch's diff, always the user's`);
    if (typeof answer !== "string" || !(RULE_ANSWERS as readonly string[]).includes(answer)) throw new FlowrynError("config_invalid", `${at} (${id}): answer must be one of ${RULE_ANSWERS.join(", ")}`);
    return { id, step, severity, file: [...new Set(files as FileClass[])], answer: answer as RuleAnswer };
  });
}

/** The text names a history rewrite or another irreversible step: no rule settles such a finding. */
export function irreversibleText(text: string): boolean {
  return RESERVED_PATTERNS.irreversible.test(text);
}

export interface ReservedInput {
  question: string;
  context: string | null;
  /** The source's own reason (ask --reserved, a report's Reserved: line). */
  sourceReason: string | null;
  /** The decision blocks a task that merges only with a human record (yolo off, or sensitive). */
  blocksYoloOff: boolean;
}

/** The keyword class a reserved reason names, or null for a source's own words. */
export function keywordClass(reason: string | null): ReservedClass | null {
  return reason !== null && (RESERVED_CLASSES as readonly string[]).includes(reason) ? (reason as ReservedClass) : null;
}

/** Every keyword class the text names, in the order reservedReason checks them. */
export function keywordClasses(text: string): Exclude<ReservedClass, "merge">[] {
  return (["irreversible", "destructive", "credential", "security", "outward"] as const).filter((klass) => RESERVED_PATTERNS[klass].test(text));
}

/**
 * The reason only the user may answer, or null when the leader may. A caller that would answer
 * without judgement, or asks about a sensitive task, passes the broad RESERVED_PATTERNS.
 */
export function reservedReason(input: ReservedInput, cfg: Pick<DecisionsConfig, "reserved_classes">, patterns: typeof RESERVED_PATTERNS = USER_ONLY_PATTERNS): string | null {
  if (input.sourceReason && input.sourceReason.trim().length > 0) return input.sourceReason.trim().slice(0, 200);
  const enabled = new Set(cfg.reserved_classes);
  if (input.blocksYoloOff && enabled.has("merge")) return "merge";
  const text = `${input.question}\n${input.context ?? ""}`;
  for (const klass of ["irreversible", "destructive", "credential", "security", "outward"] as const) {
    if (enabled.has(klass) && patterns[klass].test(text)) return klass;
  }
  return null;
}
