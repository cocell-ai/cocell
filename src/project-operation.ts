import type { ProjectChange, ProjectLifecycle } from './api.ts';
import type { Driver } from './drivers/driver.ts';

export type ProjectOperation = { project: string; action: ProjectChange };
export type ProjectResult =
  | { ok: true; lifecycle: ProjectLifecycle }
  | { ok: false; error: 'unavailable' | 'conflict' };

export function isProjectAction(value: unknown): value is ProjectChange {
  return value === 'create' || value === 'complete' || value === 'archive' || value === 'restore';
}

export function performProjectOperation(driver: Driver, operation: ProjectOperation): ProjectResult {
  if (!driver.changeProject) return { ok: false, error: 'unavailable' };
  try {
    return { ok: true, lifecycle: driver.changeProject(operation) };
  } catch {
    return { ok: false, error: 'conflict' };
  }
}

export function readProjectResult(text: string): ProjectResult | undefined {
  try {
    const value = JSON.parse(text);
    if (value?.ok === false && (value.error === 'unavailable' || value.error === 'conflict'))
      return value;
    const l = value?.lifecycle;
    if (value?.ok === true && l &&
        ['active', 'completed', 'archived', 'pending', 'failed'].includes(l.status) &&
        typeof l.managed === 'boolean' &&
        (l.completedAt === null || Number.isSafeInteger(l.completedAt)))
      return { ok: true, lifecycle: { status: l.status, managed: l.managed, completedAt: l.completedAt } };
  } catch {}
}
