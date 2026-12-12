/**
 * Built-in checkpoint section contract and fixed instructions shared by the
 * host compaction engine and the browser custom-prompt editor.
 *
 * Kept free of `node:*` imports so the browser bundle can inline it directly
 * without duplicating the goal instruction string.
 */

/** Unified H2 sections shared by both goal and handoff checkpoints. */
export const CHECKPOINT_SECTIONS = Object.freeze([
  '## Goal & Requests',
  '## Constraints & Decisions',
  '## Progress & Status',
  '## Files & Codebase Context',
  '## Next Actions',
] as const)

/** One required checkpoint heading. */
export type CheckpointSection = (typeof CHECKPOINT_SECTIONS)[number]

/** Alias kept for callers importing the goal checkpoint headings. */
export const GOAL_SECTIONS = CHECKPOINT_SECTIONS
/** One required goal-checkpoint heading. */
export type GoalSection = CheckpointSection

/** Alias kept for callers importing the handoff checkpoint headings. */
export const HANDOFF_SECTIONS = CHECKPOINT_SECTIONS
/** One required handoff-document heading. */
export type HandoffSection = CheckpointSection

/** Marker that identifies a handoff document in a native checkpoint. */
export const HANDOFF_TITLE = '# Session Handoff'

/** Section skeleton with one-line boundary hints so every fact has a single home. */
const SECTION_TEMPLATE: readonly (readonly [CheckpointSection, string])[] = Object.freeze([
  [
    '## Goal & Requests',
    '- [authoritative goal and unresolved user requests/follow-ups only; do not put progress here]',
  ],
  [
    '## Constraints & Decisions',
    '- [hard constraints, user preferences/corrections, decided approaches with reasons, and ruled-out dead ends / failed attempts]',
  ],
  [
    '## Progress & Status',
    '- [single home for ALL progress: tag each item `[done/verified]`, `[done/unverified]`, `[in-progress]`, `[blocked]`, `[paused]`, or `[pending]`; align with Timeline tree/task IDs when present; include pending user questions, running jobs, running subagents, and open Timeline discussions]',
  ],
  [
    '## Files & Codebase Context',
    '- [continuation-relevant files and searches only: `[modified] path — what changed`, `[read] path — file purpose/key contents & symbols`, `[searched] query/scope — hits or confirmed absences`; also include key commands, verbatim error strings, and commit/spec references]',
  ],
  [
    '## Next Actions',
    '- [ordered, concrete next steps aligned with the latest unresolved request and any external waits (pending questions, running jobs, subagents, open Timeline discussions)]',
  ],
])

const COMMON_RULES: readonly string[] = Object.freeze([
  '- Every fact belongs in exactly ONE section — never repeat the same status or detail across sections.',
  '- This summary covers only the condensed messages ABOVE; the next model also sees the retained recent conversation tail verbatim, so do not re-copy recent tail messages.',
  '- Preserve exact file paths, symbols, commands, error strings, numeric values, and Timeline tree/task/annotation IDs verbatim; prefer references to files, diffs, specs, and commits over copying large bodies.',
  '- Capture user instructions and corrections faithfully. Record ruled-out dead ends and failed attempts with their reasons so the next model does not repeat them.',
  '- Never mark incomplete work complete or unverified work verified: use `[done/verified]` only when proven by current files, command output, tests, or runtime state; otherwise use `[done/unverified]`, `[in-progress]`, or `[blocked]`.',
  '- Keep pending user questions, running jobs, running child agents, and open Timeline discussions or pause requests as live external facts to wait for or handle later; never claim to have answered, finished, or resumed them.',
  '- Treat the authoritative state block below (if present) as current host state that outranks any older checkpoint. When a Timeline task tree is present, treat it as the authoritative task plan: align `## Progress & Status` with its tree/task IDs and record concrete outcomes, verification status, and blockers without mechanically copying the whole tree.',
  '- If the conversation already contains a `<compacted-summary>` block, it is a PRIOR checkpoint: keep still-true facts, drop stale or superseded ones, and merge newer information into one consolidated document under the same structure.',
  '- Do not copy secrets, tokens, passwords, credentials, or private keys; redact them.',
  '- Do not mention this summarization request or that the context was compacted. Output only the Markdown document and do not call any tool.',
])

/** Build the fixed goal-checkpoint directive. */
export function goalInstruction(): string {
  return [
    'You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE into a structured checkpoint that lets the next model resume the work with no loss of essential context.',
    '',
    'Output EXACTLY the Markdown structure below. Keep every English H2 heading, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.',
    '',
    ...SECTION_TEMPLATE.flatMap(([heading, placeholder]) => [heading, placeholder, '']),
    'Rules:',
    ...COMMON_RULES,
  ].join('\n')
}

/** Build the fixed handoff-document directive. */
export function handoffInstruction(): string {
  return [
    'You are now acting as a compaction engine for this AI coding assistant. Write a self-contained handoff document for another agent continuing THIS SAME session from the checkpoint you produce. The document is saved to a temporary Markdown file and its full text is embedded in the session checkpoint.',
    '',
    `Start with the exact title \`${HANDOFF_TITLE}\` and then EXACTLY the Markdown structure below. Keep every English H2 heading, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.`,
    '',
    ...SECTION_TEMPLATE.flatMap(([heading, placeholder]) => [heading, placeholder, '']),
    'Rules:',
    '- Write for immediate continuation (not a human archive) and do not create, switch, or name a different session.',
    ...COMMON_RULES,
  ].join('\n')
}
