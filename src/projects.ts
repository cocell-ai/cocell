import { existsSync, lstatSync, mkdirSync, realpathSync, rmdirSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { deviceExecTarget, validName } from './transport.ts';
import { DriverError, type Driver, type Project } from './drivers/driver.ts';
import { openProjectState, type ProjectState } from './project-state.ts';
import type { ProjectLifecycle } from './api.ts';
import type { ProjectOperation } from './project-operation.ts';

const day = 86400000;
const busy = () => new DriverError('Project busy or unavailable');

export async function lifecycle(device: string | undefined, base: Driver, dir: string, workspaces = join(dir, 'workspaces')): Promise<Driver & {
  close(): void;
  unregisterProject(name: string): boolean;
  forgetRegistration(name: string): void;
}> {
  if (!isAbsolute(dir)) throw Error('COCELL_PROJECT_DIR must be absolute and private to this device');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const root = realpathSync(dir);
  const stat = statSync(root);
  if (stat.mode & 0o077 || stat.uid !== process.getuid?.())
    throw Error('Use an owner-only lifecycle directory (0700)');
  if (!isAbsolute(workspaces)) throw Error('COCELL_WORKSPACES_DIR must be an absolute path');
  const data = resolve(workspaces);
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const dataStat = lstatSync(data, { bigint: true });
  if (!dataStat.isDirectory() || realpathSync(data) !== data ||
      dataStat.uid !== BigInt(process.getuid?.() ?? -1) || dataStat.mode & 0o077n)
    throw Error('Use an owner-only workspace directory (0700)');
  const archives = process.env.COCELL_ARCHIVE_DIR ?? join(root, 'archives');
  const state = await openProjectState(root, device, archives, (value) => {
    const p = value as ProjectState;
    if (!p || !validName(p.name) || typeof p.managed !== 'boolean' ||
        typeof p.cwd !== 'string' || !isAbsolute(p.cwd) ||
        !Array.isArray(p.commands) || !p.commands.every((entry) =>
          Array.isArray(entry) && entry.length === 2 && validName(entry[0]) &&
          typeof entry[1] === 'string' && isAbsolute(entry[1])) ||
        (p.job !== undefined && !['create', 'archive', 'restore'].includes(p.job)))
      throw Error('Invalid project manifest');
    // Legacy records can contain commands inherited from a registration template.
    return { ...p, commands: [] };
  });
  const { records } = state;
  const counts = new Map<string, number>();
  let closing = false;
  let registered: Project[] = [];
  const current = (name: string) => registered.find((p) => p.name === name);
  function accessible(p: ProjectState) {
    try {
      return statSync(p.cwd).isDirectory() && realpathSync(p.cwd) === p.cwd;
    } catch {
      return false;
    }
  }

  function projectLifecycle(p: ProjectState): ProjectLifecycle {
    const status = p.failed ? 'failed' : p.job ? 'pending' : p.archived ? 'archived'
      : p.completedAt != null ? 'completed' : 'active';
    return { status, completedAt: p.completedAt ?? null, managed: p.managed };
  }

  function change({ action, project: name }: ProjectOperation): ProjectLifecycle {
    if (closing) throw busy();
    const existing = current(name);
    let p = records.get(name);
    let created: { path: string; dev: bigint; ino: bigint } | undefined;
    if (action === 'create') {
      const cwd = join(data, name);
      if (existing || p || existsSync(cwd) || !/^[a-z0-9](?:[a-z0-9-]{0,42}[a-z0-9])?$/.test(name))
        throw busy();
      const currentData = lstatSync(data, { bigint: true });
      if (!currentData.isDirectory() || currentData.dev !== dataStat.dev || currentData.ino !== dataStat.ino ||
          realpathSync(data) !== data) throw busy();
      mkdirSync(cwd, { mode: 0o700 });
      const directory = lstatSync(cwd, { bigint: true });
      created = { path: cwd, dev: directory.dev, ino: directory.ino };
      p = { name, cwd: realpathSync(cwd), commands: [], managed: true };
    } else {
      if (p && !p.managed && existing && existing.cwd !== p.cwd) p = undefined;
      if (p) p = { ...p };
      else if (existing) p = { name, cwd: existing.cwd, commands: [], managed: false };
      if (!p || (!p.managed && existing?.cwd !== p.cwd)) throw busy();
      if (action === 'restore') {
        if (!accessible(p)) throw new DriverError('Project directory unavailable');
        delete p.failed;
        delete p.job;
        delete p.archived;
        delete p.completedAt;
      } else if (action === 'archive') {
        delete p.failed;
        delete p.job;
        p.archived = true;
      } else {
        if (p.job || p.failed || p.archived) throw busy();
        p.completedAt ??= Date.now();
      }
    }
    try {
      state.save(p);
    } catch (error) {
      if (created) {
        try {
          const directory = lstatSync(created.path, { bigint: true });
          if (directory.isDirectory() && directory.dev === created.dev && directory.ino === created.ino)
            rmdirSync(created.path);
        } catch {
          // Keep a directory that changed or acquired content while the save failed.
        }
      }
      throw error;
    }
    records.set(name, p);
    return projectLifecycle(p);
  }

  async function occupy<T>(project: Project, run: () => Promise<T>) {
    if (closing) throw busy();
    const p = records.get(project.name);
    if (p?.managed) {
      if (p.job || p.failed || p.archived || p.cwd !== project.cwd || !accessible(p)) throw busy();
    } else if (current(project.name)?.cwd !== project.cwd ||
        (p?.cwd === project.cwd && (p.job || p.failed || p.archived))) throw busy();
    counts.set(project.name, (counts.get(project.name) ?? 0) + 1);
    try {
      return await run();
    } finally {
      const next = counts.get(project.name)! - 1;
      if (next) counts.set(project.name, next);
      else counts.delete(project.name);
    }
  }

  return {
    supportsPty: base.supportsPty,
    localFiles: base.localFiles,
    deviceCommands: base.deviceCommands,
    preview: base.preview,
    readFile: base.readFile,
    changeProject: change,
    unregisterProject(name) {
      const p = records.get(name);
      if (!p?.managed) return false;
      if (counts.has(name)) throw busy();
      state.remove(name);
      records.delete(name);
      return true;
    },
    forgetRegistration(name) {
      const p = records.get(name);
      if (p && !p.managed) {
        state.remove(name);
        records.delete(name);
      }
    },
    close() {
      if (!closing) {
        closing = true;
        state.close();
      }
    },
    async list() {
      registered = await base.list();
      if (closing) throw busy();
      if (registered.some((p) => records.get(p.name)?.managed))
        throw new DriverError('Project name already exists in lifecycle storage');
      for (const p of records.values()) {
        if (!p.archived && !p.job && !p.failed && p.completedAt != null &&
            Date.now() - p.completedAt >= day &&
            (p.managed || current(p.name)?.cwd === p.cwd)) {
          const archived = { ...p, archived: true };
          state.save(archived);
          records.set(p.name, archived);
        }
      }
      const items = registered.map((p) => {
        const record = records.get(p.name);
        if (record && record.cwd === p.cwd) return { ...p, lifecycle: projectLifecycle(record) };
        return { ...p, lifecycle: p.lifecycle ?? { status: 'active' as const, managed: false, completedAt: null } };
      });
      for (const p of records.values()) {
        if (p.managed) {
          const lifecycle = projectLifecycle(p);
          if (!accessible(p) && !p.archived) lifecycle.status = 'failed';
          items.push({ name: p.name, cwd: p.cwd, commands: new Map([['pwd', '/bin/pwd']]), lifecycle });
        }
      }
      return items;
    },
    async exec(project, path, args, io) {
      if (closing) throw busy();
      if (!project) return base.exec(undefined, path, args, io);
      if (project.name === deviceExecTarget) {
        if (project.cwd !== data) throw busy();
        return base.exec(project, path, args, io);
      }
      return occupy(project, () => base.exec(project, path, args, io));
    },
  };
}
