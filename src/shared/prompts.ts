/**
 * Shared compaction instructions, handoff framing prefix, and agentic nudges
 * used by both the host compaction engine and the browser custom-prompt editor.
 *
 * Kept free of `node:` imports and host-only packages so the browser bundle can
 * inline it directly with no drift.
 */

/**
 * Default framing prefix placed before `<compacted-summary>` in handoff checkpoints.
 * Adapted from `openai/codex` (Apache-2.0; see `third-party/NOTICE`).
 */
export const SUMMARY_PREFIX =
  'Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has already been done and avoid duplicating work. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:'

/** Opening delimiter wrapping every handoff checkpoint summary. */
export const SUMMARY_OPEN_TAG = '<compacted-summary>'

/** Closing delimiter wrapping every handoff checkpoint summary. */
export const SUMMARY_CLOSE_TAG = '</compacted-summary>'

/** Minimal text content block shape compatible with `@deepseek-ai/dsh-llm` `ContentBlock`. */
export interface SummaryTextBlock {
  type: 'text'
  text: string
}

/**
 * Wrap summary content blocks with the handoff prefix and `<compacted-summary>` tags.
 *
 * @param summary - summary content blocks (text and/or image blocks).
 * @param prefix - optional custom prefix; omitted or blank falls back to {@link SUMMARY_PREFIX}.
 * @returns framed content blocks: `[openingText, ...summary, closingText]`.
 */
export function frameHandoffSummary<T extends { readonly type: string } = SummaryTextBlock>(
  summary: readonly T[],
  prefix?: string,
): (T | SummaryTextBlock)[] {
  const resolvedPrefix = typeof prefix === 'string' && prefix.trim().length > 0 ? prefix.trim() : SUMMARY_PREFIX
  return [
    { type: 'text', text: `${resolvedPrefix}\n\n${SUMMARY_OPEN_TAG}` },
    ...summary,
    { type: 'text', text: SUMMARY_CLOSE_TAG },
  ]
}

/**
 * Build the one-shot handoff compaction instruction (used by `handoff` and `pre-handoff`).
 * Adapted from `openai/codex` (Apache-2.0; see `third-party/NOTICE`).
 */
export function handoffInstruction(): string {
  return [
    'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.',
    '',
    'Include:',
    '- Current progress and key decisions made',
    '- Important context, constraints, or user preferences',
    '- What remains to be done (clear next steps)',
    '- Any critical data, examples, or references needed to continue',
    '',
    'Be concise, structured, and focused on helping the next LLM seamlessly continue the work.',
    '',
    '- Output only the checkpoint text: do not call any tool.',
    '- If the conversation contains an earlier <compacted-summary> block, preserve facts that are still true and merge newer information into this summary instead of copying it forward.',
  ].join('\n')
}

/**
 * Build the agentic handoff compaction instruction (used by `agentic-handoff` and
 * `agentic-pre-handoff`). Adapted from `mattpocock/skills`
 * `skills/productivity/handoff/SKILL.md` (see `third-party/NOTICE`).
 *
 * @param targetPath - exact handoff file path the sidechat agent must write to.
 * @param nowIso - optional ISO timestamp (or placeholder like `{{date}}`); defaults to now.
 */
export function agenticHandoffInstruction(targetPath: string, nowIso?: string): string {
  const timestamp =
    typeof nowIso === 'string' && nowIso.trim().length > 0 ? nowIso.trim() : new Date().toISOString()
  return [
    'You are performing an AGENTIC CONTEXT CHECKPOINT COMPACTION. Create a self-contained handoff document summarising the current conversation so a fresh LLM or agent can seamlessly continue the work.',
    '',
    `Save the handoff document to the EXACT file path: \`${targetPath}\``,
    '- Do NOT save it in the current workspace or modify any other file — only inspect or read state as needed to verify facts, then write the handoff document to that exact path.',
    '',
    'Guidelines:',
    `- Start the document with the date and time written (${timestamp}) and tell the next agent that every claim was true then but may have moved on: check any state (branches, PRs, files, tests, issues) before acting on it.`,
    '- Include:',
    '  - Current progress and key decisions made',
    '  - Important context, constraints, or user preferences',
    '  - What remains to be done (clear next steps)',
    '  - Any critical data, examples, commands, file paths, or references needed to continue',
    '  - A "Suggested skills" section if any relevant skills apply to the remaining work',
    '- Do not duplicate large content already captured in other artifacts (specs, plans, commits, diffs, files) — reference them by path or URL instead.',
    '- If the conversation contains an earlier <compacted-summary> block, preserve facts that are still true and merge newer information into this summary instead of copying it forward.',
    '',
    `Be concise, structured, and focused on helping the next LLM seamlessly continue the work. Write the completed handoff document to \`${targetPath}\` once you have verified what you need.`,
  ].join('\n')
}

/**
 * First nudge injected at step 10 of an agentic compaction run.
 *
 * @param targetPath - exact handoff file path the sidechat agent must write to.
 */
export function agenticNudgeFirst(targetPath: string): string {
  return [
    `Please wrap up your investigation and write the handoff document to \`${targetPath}\` now.`,
    'Write only to that exact path and do not modify workspace files.',
  ].join(' ')
}

/**
 * Final warning injected at step 12 before an agentic compaction run is terminated.
 *
 * @param targetPath - exact handoff file path the sidechat agent must write to.
 */
export function agenticNudgeFinal(targetPath: string): string {
  return [
    'FINAL WARNING: Execution will be terminated immediately after this step.',
    `Write the handoff document to \`${targetPath}\` immediately so your summary is preserved.`,
  ].join(' ')
}
