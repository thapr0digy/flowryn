import PLAYBOOK from "./pstack/bug-fix.txt" with { type: "text" };
import PSTACK_LICENSE from "./pstack/LICENSE.txt" with { type: "text" };

/**
 * The `fix` workflow's build stage (docs/notes/2026-12-28-reproduce-first-fix.md): pstack's bug-fix playbook, copied
 * unchanged from github.com/cursor/plugins, pstack/skills/poteto-mode/playbooks/bug-fix.md at commit
 * 2f87c854fe3e2fcda44ca86b46ede35aad3c46b7. MIT, copyright 2026 Lauren Tan; the notice ships beside SKILL.md.
 * Only the parts around it are Flowryn's: what its terms mean here, and the handoff src/lifecycle/repro.ts checks.
 */

export const BUG_FIX_SKILL_NAME = "flowryn-bug-fix";
export const BUG_FIX_DESCRIPTION = "Flowryn build stage of the fix workflow: reproduce the bug, find its cause, fix it, and show the repro before and after. Use when your Flowryn stage is build and names this skill.";
export const BUG_FIX_PLAYBOOK = PLAYBOOK;
export const PSTACK_LICENSE_FILE = "LICENSE-pstack";
export const BUG_FIX_FILES: Record<string, string> = { [PSTACK_LICENSE_FILE]: PSTACK_LICENSE };

const IN_FLOWRYN = `# Flowryn bug fix stage

Goal: see the bug happen, fix its cause, and see it gone on the same surface. This stage has no review gate: finish it on your own.

Not every task here is a bug. A feature, a refactor or a docs change: skip the playbook, build it with tests, and say \`Not a bug:\` in the handoff. Never invent a repro.

The playbook below is pstack's, unchanged. Where it differs, this part wins:

- "The control skill (Non-negotiables)": the project's \`.claude/skills/verify-*/\` when it has one, else the way its README runs it. Bind to 127.0.0.1 on a free port from 8082 to 8089, never 8081.
- "Ask the user": \`$FLOWRYN_BIN ask\`.
- Subagents are optional; do the work yourself when that is simpler. Ignore the model it names.
- **why**, \`architect\`, \`interrogate\`, **tdd**, **sequence-verifiable-units** and Cursor's loop command are not available: do what the sentence describes yourself.
- Skipping the test: verify still refuses a code change with no test file that fails at the merge base.
- "Run **Opening a PR**": follow your stage's own steps instead. New commits only; never rebase, amend or force-push.
- "Reply": that is your handoff, below.
`;

const FINISH = `## Finish

Commit everything, run the tests your change affects, the type checker and the linters. Then write the handoff (\`$FLOWRYN_BIN template handoff\`: ## Done, ## Deviations, ## Risks) and add a \`## Repro\` section in one of three forms. Flowryn refuses the call without it.

Reproduced, with the same command before and after the fix:

\`\`\`\`markdown
## Repro
Command: <what you ran>
Before:
\`\`\`
<the lines that show the bug>
\`\`\`
After:
\`\`\`
<the same lines, now right>
\`\`\`
\`\`\`\`

Or one line: \`Not reproduced: <what you tried, and the closest check you ran instead>\`
Or one line: \`Not a bug: <what the task is>\`

Paste real output, only the lines that matter (the whole handoff is capped at 8 KB), and cut out secrets. Sent back later: run it again at your new head.

Then run the command your stage steps give, with \`--handoff-file <file>\`, and go on in the same turn. End your turn only on stage_waiting.
`;

export const BUG_FIX_BODY = `${IN_FLOWRYN}\n${PLAYBOOK}\n${FINISH}`;
