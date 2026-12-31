import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { workspacesDir } from './config.ts';
import { deviceExecTarget } from './transport.ts';
import type { Project } from './drivers/driver.ts';

export function deviceWorkspace(create = false): Project | undefined {
  if (!isAbsolute(workspacesDir)) return;
  try {
    if (create) mkdirSync(workspacesDir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(workspacesDir);
    if (stat.isDirectory() && stat.uid === process.getuid?.() && !(stat.mode & 0o077) &&
        realpathSync(workspacesDir) === workspacesDir)
      return { name: deviceExecTarget, cwd: workspacesDir, commands: new Map() };
  } catch {
    // An unavailable default directory does not withdraw registered projects.
  }
}
