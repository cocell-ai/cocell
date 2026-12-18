import {
  closeSync,
  existsSync,
  statSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { validName } from './transport.ts';
import { readPrivate } from './config.ts';
import { DriverError, type Driver, type Project } from './drivers/driver.ts';
import { identity, recover, release, snapshot, type Snapshot } from './drivers/archive.ts';
import { backupBox, boxPlan, provision, releaseBox, type BoxPlan } from './drivers/cellbox.ts';

type Job = 'create' | 'archive' | 'restore';
type ProjectState = {
  name: string;
  cwd: string;
  commands: [string, string][];
  // No ownership is inferred from paths, names, or existing Box registrations.
  managed: boolean;
  identity?: string;
  completedAt?: number;
  archived?: boolean;
  job?: Job;
  failed?: boolean;
  snapshot?: Snapshot;
  box?: BoxPlan;
  candidate?: BoxPlan;
};

const control = 'cocell-projects';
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

export function lifecycle(device: string, base: Driver, dir: string, fixed?: string): Driver {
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
  const file = join(root, 'projects.json');
  const contents = readPrivate(file);
  const state = contents === undefined ? { device, projects: [] } : JSON.parse(contents);
  if (state.archives && state.archives !== archives) throw Error('Archive location changed');
  if (state.device !== device) throw Error('Lifecycle directory belongs to another device');
  const records = new Map<string, ProjectState>();
  for (const p of state.projects as ProjectState[]) {
    if (!validName(p.name) || records.has(p.name) || (p.managed && p.cwd !== join(data, p.name)))
      throw Error('Invalid project manifest');
    if (p.name === fixed) throw Error('Fixed project conflicts with lifecycle storage');
    if (p.job) p.failed = true; // Do not repeat an interrupted destructive operation.
    records.set(p.name, p);
  }
  const persist = () => save(file, { device, archives, projects: [...records.values()] });
  const counts = new Map<string, number>();
  let running = false;
  let registered: Project[] = [];
  const current = (name: string) => registered.find((p) => p.name === name);
  const template = process.env.COCELL_PROJECT_TEMPLATE;
  const revision = process.env.COCELL_PROJECT_REVISION;
  const bindings = process.env.CELLBOX_PROJECTS_FILE;
  if (bindings) process.env.CELLBOX_PROJECTS_FILE = join(root, 'bindings.json');
  let published = '';
  function publishBindings(items: Project[]) {
    if (!bindings) return;
    const config = JSON.parse(readFileSync(bindings, 'utf8'));
    if (config.device !== undefined && config.device !== device) throw busy();
    const projects = [
      ...config.projects,
      ...items
        .filter((p) => p.lifecycle?.sandbox)
        .map((p) => ({ name: p.name, cwd: p.cwd, sandbox: p.lifecycle!.sandbox })),
    ];
    const text = JSON.stringify(projects);
    if (published !== text) {
      save(join(root, 'bindings.json'), { device, projects });
      published = text;
    }
  }

  function view(p: ProjectState): Project {
    const status = p.failed
      ? 'failed'
      : p.job
        ? 'pending'
        : p.archived
          ? 'archived'
          : p.completedAt != null
            ? 'completed'
            : 'active';
    const sandbox =
      p.box && !p.archived && !p.job
        ? { box: p.box.box, volumeId: p.box.volumes[1].volumeId, remote: true as const }
        : undefined;
    return {
      name: p.name,
      cwd: p.cwd,
      commands: new Map(p.commands),
      lifecycle: { status, completedAt: p.completedAt ?? null, managed: p.managed, sandbox },
    };
  }

  async function perform(p: ProjectState, job: Job) {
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
      if (revision) {
        p.box = await boxPlan(revision);
        persist();
        await provision(p.box);
      }
    } else if (job === 'archive') {
      if (!p.identity || identity(p.cwd) !== p.identity) throw busy();
      const generation = p.box && (await backupBox(p.box));
      p.snapshot = await snapshot(p.cwd, archives);
      persist();
      if (identity(archives) !== archiveKey) throw Error('Archive storage changed');
      if (p.box && generation) await releaseBox(p.box, generation);
      await release(p.cwd, p.identity, archives, p.snapshot);
      p.archived = true;
    } else if (p.archived) {
      if (!p.snapshot) throw busy();
      if (p.box) {
        p.candidate = await boxPlan(p.box.revisionId, p.box);
        persist();
        await provision(p.candidate, p.box);
      }
      p.identity = await recover(p.cwd, archives, p.snapshot);
      if (p.candidate) p.box = p.candidate;
      delete p.candidate;
      p.archived = false;
    }
  }

  function start(p: ProjectState, job: Job) {
    if (running || counts.has(p.name) || p.job) throw busy();
    p.job = job;
    try {
      persist();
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
        console.error('Project operation failed; inspect manifest:', device, p.name, job);
      })
      .finally(() => {
        persist();
        running = false;
      });
  }

  function change(action: string, name: string) {
    if (
      !validName(name) ||
      name === control ||
      name === fixed ||
      running ||
      !['complete', 'create', 'archive', 'restore'].includes(action)
    )
      throw busy();
    const existing = current(name);
    let p = records.get(name);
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
      if (bindings && !revision) throw new DriverError('Set COCELL_PROJECT_REVISION for Cellbox');
      p = {
        name,
        cwd: join(data, name),
        commands: source ? [...source.commands] : [['pwd', '/bin/pwd']],
        managed: true,
      };
      records.set(name, p);
      start(p, 'create');
    } else {
      if (p && !p.managed && existing && existing.cwd !== p.cwd) p = undefined;
      if (!p && existing) {
        p = { name, cwd: existing.cwd, commands: [...existing.commands], managed: false };
        records.set(name, p);
      }
      if (!p || (!p.managed && existing?.cwd !== p.cwd)) throw busy();
      // A failed local snapshot can be cancelled only while the original directory is intact.
      if (
        p.failed &&
        p.job === 'archive' &&
        !p.box &&
        action === 'restore' &&
        identity(p.cwd) === p.identity
      ) {
        delete p.failed;
        delete p.job;
      }
      if (p.job) throw busy();
      if (action === 'complete' && !p.archived) p.completedAt ??= Date.now();
      else if (action === 'archive' && !p.archived && p.completedAt != null) start(p, 'archive');
      else if (action === 'restore') {
        if (p.archived) {
          if (p.managed && existsSync(p.cwd))
            throw new DriverError('Restore target already exists');
          start(p, 'restore');
        } else delete p.completedAt;
      } else throw busy();
      persist();
    }
    return view(p).lifecycle;
  }

  return {
    supportsPty: base.supportsPty,
    async list() {
      registered = await base.list();
      if (
        current(control) ||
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
          !counts.has(p.name) &&
          (p.managed || current(p.name)?.cwd === p.cwd)
        )
          start(p, 'archive');
        if (p.managed) items.push(view(p));
      }
      publishBindings(items);
      items.push({
        name: control,
        cwd: root,
        commands: new Map([['project', 'internal']]),
        internal: true,
      });
      return items;
    },
    async exec(project, path, args, io) {
      if (project.name === control) {
        if (args.length !== 2 || io.tty) throw busy();
        const result = change(args[0], args[1]);
        await io.output(1, Buffer.from(JSON.stringify(result) + '\n'));
        return 0;
      }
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
