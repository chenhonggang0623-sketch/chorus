export type SlotKind = 'normal' | 'human';

export interface SlotInput {
  /** Running dev sessions, counted across processes. */
  occupied: number;
  max: number;
  /** Human-driven work (resume, manual audit) may take one slot past the limit. */
  human: boolean;
}

/**
 * Which concurrency slot a caller may take, or null when it has to wait.
 * One extra slot is reserved for a person: new work must never block a human
 * from continuing a task that is already running.
 */
export function slotFor(input: SlotInput): SlotKind | null {
  if (input.occupied < input.max) return 'normal';
  if (input.human && input.occupied < input.max + 1) return 'human';
  return null;
}

/** One wording for the HTTP layer and the CLI, so the advice never drifts. */
export function slotRefusal(input: SlotInput): string {
  const extra = input.human ? ' (the human slot is taken too)' : '';
  return `concurrency limit reached: ${input.occupied} dev sessions running, limit ${input.max}${extra}; stop one with \`chorus stop <id>\` or wait for it to finish`;
}
