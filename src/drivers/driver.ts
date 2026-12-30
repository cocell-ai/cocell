import { isAbsolute } from 'node:path';
import type { PassThrough } from 'node:stream';
import { validName } from '../transport.ts';
import type { PreviewTarget } from '../preview-stream.ts';
import type { ProjectLifecycle } from '../api.ts';
import type { ProjectOperation } from '../project-operation.ts';
import type { IncomingHttpHeaders } from 'node:http';
import type { ProjectFileOutput } from '../project-files.ts';

export interface Project {
  name: string;
  cwd: string;
  aliasFor?: string;
  internal?: true;
  commands: Map<string, string>;
  lifecycle?: ProjectLifecycle;
}

export interface TerminalSize {
  cols: number;
  rows: number;
}

export interface IO {
  tty?: TerminalSize & { onResize(listener: (size: TerminalSize) => void): void };
  stdin: PassThrough;
  output(fd: 1 | 2, chunk: Buffer): Promise<void>;
  signal: AbortSignal;
}

export interface Driver {
  supportsPty?: boolean;
  localFiles?: true;
  deviceCommands?: ReadonlyMap<string, string>;
  preview?: {
    ports(project: Project): true | undefined;
    service(project: Project, port: number, path: string): PreviewTarget | undefined;
    file?(project: Project, path: string, download: boolean): PreviewTarget | undefined;
  };
  list(): Promise<Project[]>;
  exec(project: Project | undefined, path: string, args: string[], io: IO): Promise<number>;
  readFile?(project: Project, path: string, download: boolean, headers: IncomingHttpHeaders,
    out: ProjectFileOutput, signal: AbortSignal): Promise<void>;
  changeProject?(operation: ProjectOperation): ProjectLifecycle;
}

export function projectCommand(project: Project, name: string, configured?: ReadonlyMap<string, string>) {
  return project.commands.get(name) ?? (project.lifecycle?.managed ? configured?.get(name) : undefined) ?? name;
}

export function deviceCommands(projects: Iterable<Project>, configured?: ReadonlyMap<string, string>) {
  const paths = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const project of projects) {
    const status = project.lifecycle?.status;
    if (status && status !== 'active' && status !== 'completed') continue;
    for (const [name, path] of project.commands) {
      if (paths.has(name) && paths.get(name) !== path) conflicts.add(name);
      paths.set(name, path);
    }
  }
  for (const name of conflicts) paths.delete(name);
  for (const [name, path] of configured ?? []) paths.set(name, path);
  return paths;
}

export function commands(items: unknown) {
  if (!Array.isArray(items)) throw new Error('Expected commands');
  const paths = new Map<string, string>();
  for (const item of items) {
    if (
      !validName(item?.name) ||
      paths.has(item.name) ||
      typeof item.path !== 'string' ||
      !isAbsolute(item.path) ||
      item.path.includes('\0')
    )
      throw new Error('Expected unique command name and absolute executable path');
    paths.set(item.name, item.path);
  }
  return paths;
}

// Only sanitized driver diagnostics may be sent to the caller.
export class DriverError extends Error {}
