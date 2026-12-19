import type { ProjectChange } from './api.ts';
import type { Driver, Project } from './drivers/driver.ts';
import { validName } from './transport.ts';

export type ProjectOperation = { project: string; action: ProjectChange };
export type ProjectLifecycle = NonNullable<Project['lifecycle']>;
export type ProjectResult =
  | { ok: true; lifecycle: ProjectLifecycle }
  | { ok: false; error: 'unavailable' | 'conflict' };

export function isProjectAction(value: unknown): value is ProjectChange {
  return value === 'create' || value === 'complete' || value === 'archive' || value === 'restore';
}

export function parseProjectOperation(value: unknown): ProjectOperation | undefined {
  if (!value || typeof value !== 'object' || !('project' in value) || !('action' in value)) return;
  if (validName(value.project) && isProjectAction(value.action))
    return { project: value.project, action: value.action };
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
        (l.completedAt === null || Number.isSafeInteger(l.completedAt)) &&
        (l.sandbox === undefined || (validName(l.sandbox?.box) && validName(l.sandbox?.volumeId) &&
          l.sandbox.remote === true)))
      return value;
  } catch {}
}
