import {
  closeSync,
  existsSync,
  statSync,
  fsyncSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { validName } from './transport.ts';
import { DriverError, type Driver, type Project } from './drivers/driver.ts';
import { identity, recover, release, snapshot } from './drivers/archive.ts';
import { openProjectState, type Job, type ProjectState } from './project-state.ts';
import type { ProjectLifecycle, ProjectOperation } from './project-operation.ts';
export type { ProjectState } from './project-state.ts';

interface ProjectStorage {
  create(project: ProjectState, persist: () => void): Promise<void>;
  prepareArchive(project: ProjectState): Promise<(() => Promise<void>) | undefined>;
  prepareRestore(project: ProjectState, persist: () => void): Promise<void>;
  finishRestore(project: ProjectState): void;
  sandbox(project: ProjectState): NonNullable<Project['lifecycle']>['sandbox'];
  publish(items: Project[]): void;
}

export type ProjectStorageFactory = (root: string, write: typeof save) => ProjectStorage;

const day = 86400000;
const busy = () => new DriverError('Project busy or unavailable');
function save(file: string, value: unknown) {
  const temp = file + '.' + randomUUID();
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx', flush: true });
  renameSync(temp, file);
  const fd = openSync(dirname(file), 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// Preserve the original serialized format without interpreting another driver's plans.
function hasDriverState(project: ProjectState) {
  return ('box' in project && !!project.box) || ('candidate' in project && !!project.candidate);
}

export async function lifecycle(
  device: string,
  base: Driver,
  dir: string,
  fixed?: string,
  createStorage?: ProjectStorageFactory,
): Promise<Driver & { close(): void }> {
  if (!isAbsolute(dir))
    throw Error('COCELL_PROJECT_DIR must be absolute and private to this device');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const root = realpathSync(dir);
  const stat = statSync(root);
  if (stat.mode & 0o077 || stat.uid !== process.getuid?.())
    throw Error('Use an owner-only lifecycle directory (0700)');
  const data = join(root, 'workspaces');
  const archives = process.env.COCELL_ARCHIVE_DIR ?? join(root, 'archives');
  mkdirSync(data, { recursive: true, mode: 0o700 });
  identity(data);
  if (!process.env.COCELL_ARCHIVE_DIR) mkdirSync(archives, { recursive: true, mode: 0o700 });
  const archiveKey = identity(archives);
  if (archives === data || archives.startsWith(data + '/') || statSync(archives).mode & 0o077)
    throw Error('Use a separate, private archive directory (0700)');
  const state = await openProjectState(root, device, archives, (value) => {
    const p = value as ProjectState;
    if (
      !p ||
      !validName(p.name) ||
      typeof p.managed !== 'boolean' ||
      typeof p.cwd !== 'string' ||
      !isAbsolute(p.cwd) ||
      (p.managed && p.cwd !== join(data, p.name)) ||
      !Array.isArray(p.commands) ||
      !p.commands.every((entry) => Array.isArray(entry) && entry.length === 2 &&
        validName(entry[0]) && typeof entry[1] === 'string' && isAbsolute(entry[1])) ||
      (p.job !== undefined && !['create', 'archive', 'restore'].includes(p.job))
    )
      throw Error('Invalid project manifest');
    if (p.name === fixed) throw Error('Fixed project conflicts with lifecycle storage');
    if (!createStorage && hasDriverState(p))
      throw Error('Lifecycle directory requires its original project driver');
    return p;
  });
  const { records } = state;
  let storage: ProjectStorage | undefined;
  try {
    storage = createStorage?.(root, save);
  } catch (error) {
    state.close();
    throw error;
  }
  const counts = new Map<string, number>();
  let running = false;
  let closing = false;
  let registered: Project[] = [];
  const current = (name: string) => registered.find((p) => p.name === name);
  const template = process.env.COCELL_PROJECT_TEMPLATE;

  function view(p: ProjectState): Project & { lifecycle: ProjectLifecycle } {
    const status = p.failed
      ? 'failed'
      : p.job
        ? 'pending'
        : p.archived
          ? 'archived'
          : p.completedAt != null
            ? 'completed'
            : 'active';
    return {
      name: p.name,
      cwd: p.cwd,
      commands: new Map(p.commands),
      lifecycle: {
        status,
        completedAt: p.completedAt ?? null,
        managed: p.managed,
        sandbox: storage?.sandbox(p),
      },
    };
  }

  async function perform(p: ProjectState, job: Job) {
    const persist = () => state.save(p);
    if (!p.managed) {
      if (job === 'archive') p.archived = true;
      else {
        if (current(p.name)?.cwd !== p.cwd) throw busy();
        p.archived = false;
      }
      return;
    }
    if (identity(archives) !== archiveKey) throw Error('Archive storage changed');
    if (job === 'create') {
      mkdirSync(p.cwd, { mode: 0o700 });
      p.identity = identity(p.cwd);
      if (storage) await storage.create(p, persist);
    } else if (job === 'archive') {
      if (!p.identity || identity(p.cwd) !== p.identity) throw busy();
      const releaseStorage = storage && (await storage.prepareArchive(p));
      p.snapshot = await snapshot(p.cwd, archives);
      persist();
      if (identity(archives) !== archiveKey) throw Error('Archive storage changed');
      if (releaseStorage) await releaseStorage();
      await release(p.cwd, p.identity, archives, p.snapshot);
      p.archived = true;
    } else if (p.archived) {
      if (!p.snapshot) throw busy();
      if (storage) await storage.prepareRestore(p, persist);
      p.identity = await recover(p.cwd, archives, p.snapshot);
      storage?.finishRestore(p);
      p.archived = false;
    }
  }

  function start(p: ProjectState, job: Job) {
    if (closing || running || p.job || (job !== 'archive' && counts.has(p.name))) throw busy();
    p.job = job;
    try {
      state.save(p);
    } catch (error) {
      delete p.job;
      throw error;
    }
    running = true;
    void perform(p, job)
      .then(() => {
        delete p.job;
        if (job === 'restore') delete p.completedAt;
      })
      .catch(() => {
        p.failed = true;
        console.error('Project operation failed; inspect lifecycle state:', device, p.name, job);
      })
      .finally(() => {
        try {
          state.save(p);
        } catch {
          // Keep blocking operations if the last durable state still holds the job.
          p.job = job;
          p.failed = true;
          console.error('Could not save project operation result:', device, p.name, job);
        } finally {
          running = false;
          if (closing) state.close();
        }
      });
  }

  function change({ action, project: name }: ProjectOperation): ProjectLifecycle {
    if (name === fixed || closing || running) throw busy();
    const existing = current(name);
    let p = records.get(name);
    let job: Job | undefined;
    if (action === 'create') {
      const source = current(template ?? '');
      if (
        existing ||
        p ||
        existsSync(join(data, name)) ||
        !/^[a-z0-9](?:[a-z0-9-]{0,42}[a-z0-9])?$/.test(name)
      )
        throw busy();
      if (template && (!source || source.name === fixed))
        throw new DriverError('Unknown COCELL_PROJECT_TEMPLATE');
      p = {
        name,
        cwd: join(data, name),
        commands: source ? [...source.commands] : [['pwd', '/bin/pwd']],
        managed: true,
      };
      job = 'create';
    } else {
      if (p && !p.managed && existing && existing.cwd !== p.cwd) p = undefined;
      if (p) p = { ...p };
      else if (existing)
        p = { name, cwd: existing.cwd, commands: [...existing.commands], managed: false };
      if (!p || (!p.managed && existing?.cwd !== p.cwd)) throw busy();
      // A failed local snapshot can be cancelled only while the original directory is intact.
      if (
        p.failed &&
        p.job === 'archive' &&
        !hasDriverState(p) &&
        action === 'restore' &&
        identity(p.cwd) === p.identity
      ) {
        delete p.failed;
        delete p.job;
      }
      if (p.job) throw busy();
      if (action === 'complete' && !p.archived) p.completedAt ??= Date.now();
      else if (action === 'archive' && !p.archived && p.completedAt != null) job = 'archive';
      else if (action === 'restore') {
        if (p.archived) {
          if (p.managed && existsSync(p.cwd))
            throw new DriverError('Restore target already exists');
          job = 'restore';
        } else delete p.completedAt;
      } else throw busy();
    }
    if (job) start(p, job);
    else state.save(p);
    records.set(name, p);
    return view(p).lifecycle;
  }

  return {
    supportsPty: base.supportsPty,
    localFiles: base.localFiles,
    preview: base.preview,
    changeProject: change,
    close() {
      if (closing) return;
      closing = true;
      if (!running) state.close();
    },
    async list() {
      registered = await base.list();
      if (closing) throw busy();
      if (
        registered.some(
          (p) =>
            [root, archives].some(
              (path) =>
                p.cwd === path || p.cwd.startsWith(path + '/') || path.startsWith(p.cwd + '/'),
            ) ||
            p.cwd === '/' ||
            records.get(p.name)?.managed,
        )
      )
        throw new DriverError('Project registration overlaps lifecycle storage');
      const items = registered.map((p) => {
        const state = records.get(p.name);
        if (state && state.cwd === p.cwd) return { ...view(state), commands: p.commands };
        return {
          ...p,
          lifecycle: { status: 'active' as const, managed: false, completedAt: null },
        };
      });
      for (const p of records.values()) {
        if (
          !running &&
          !p.archived &&
          !p.job &&
          p.completedAt != null &&
          Date.now() - p.completedAt >= day &&
          (p.managed || current(p.name)?.cwd === p.cwd)
        )
          start(p, 'archive');
        if (p.managed) items.push(view(p));
      }
      storage?.publish(items);
      return items;
    },
    async exec(project, path, args, io) {
      if (closing) throw busy();
      const p = records.get(project.name);
      if (p?.managed) {
        if (p.job || p.archived || p.cwd !== project.cwd || identity(p.cwd) !== p.identity)
          throw busy();
      } else if (
        current(project.name)?.cwd !== project.cwd ||
        (p?.cwd === project.cwd && (p.job || p.archived))
      )
        throw busy();
      counts.set(project.name, (counts.get(project.name) ?? 0) + 1);
      try {
        return await base.exec(project, path, args, io);
      } finally {
        const next = counts.get(project.name)! - 1;
        if (next) counts.set(project.name, next);
        else counts.delete(project.name);
      }
    },
  };
}
