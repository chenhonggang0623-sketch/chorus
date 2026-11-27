import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A brief counts as a confirmed 任务书 once this marker file exists; without it the task is still a draft.
 * Both the console and the CLI gate on the same file so a draft cannot be started either way.
 */
export function confirmMarkerPath(tasksRoot: string, id: string): string {
  return join(tasksRoot, id, 'confirmed');
}

export function hasConfirmMarker(tasksRoot: string, id: string): boolean {
  return existsSync(confirmMarkerPath(tasksRoot, id));
}

export function setConfirmMarker(tasksRoot: string, id: string, confirmed: boolean): void {
  const marker = confirmMarkerPath(tasksRoot, id);
  if (confirmed) writeFileSync(marker, `${new Date().toISOString()}\n`);
  else if (existsSync(marker)) rmSync(marker);
}
