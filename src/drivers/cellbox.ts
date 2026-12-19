import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ProjectState, ProjectStorageFactory } from '../projects.ts';
import { relativeProjectFilePath } from '../project-files.ts';
import { validName } from '../transport.ts';
import { DriverError, type Driver, type Project } from './driver.ts';
import { host } from './host.ts';

type Volume = { volumeId: string; mountPath: string; backupId?: string };
type BoxPlan = {
  box: string;
  clientId: string;
  revisionId: string;
  profileId: string;
  ownerKey: string;
  volumes: Volume[];
};
type CellboxProject = ProjectState & { box?: BoxPlan; candidate?: BoxPlan };
type Operation = { id: string; status: string; result?: { backupId?: string } };
type Box = Omit<BoxPlan, 'volumes'> & {
  id: string;
  mounts: Volume[];
  generation: number;
  phase: string;
  operationId?: string;
};
const id = () => 'cc-' + randomUUID();
const home = '/home/agent';
const workspace = home + '/workspace';

export function cellbox(
  device: string,
  file: string,
  load: () => Project[],
): Driver & { projectStorage?: ProjectStorageFactory } {
  if (!process.env.CELLBOX_CLIENT_ID || !process.env.CELLBOX_API_URL)
    throw Error('Cellbox requires CELLBOX_CLIENT_ID and CELLBOX_API_URL');
  const dir = process.env.COCELL_PROJECT_DIR;
  const revision = process.env.COCELL_PROJECT_REVISION;
  if (Boolean(dir) !== Boolean(revision))
    throw Error('Set COCELL_PROJECT_DIR and COCELL_PROJECT_REVISION together for managed Cellbox projects');
  const bindings = resolve(process.env.CELLBOX_PROJECTS_FILE ?? file);
  process.env.CELLBOX_PROJECTS_FILE = bindings;
  const client = process.env.CELLBOX_CLIENT_ID;
  const bearer = process.env.CELLBOX_CLIENT_TOKEN;
  const url = new URL(process.env.CELLBOX_API_URL);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      (bearer && url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    throw Error('Invalid Cellbox API origin or bearer transport');
  const prefix = url.pathname.replace(/\/$/, '') + '/v1/boxes/';
  const headers = { 'x-cellbox-client-id': client };
  let configured = new Map<string, { cwd: string; box: string }>();
  let managed = new Map<string, { cwd: string; box: string }>();
  function boxFor(project: Project) {
    const binding = (project.lifecycle?.managed ? managed : configured).get(project.name);
    if (binding?.cwd === project.cwd) return binding.box;
  }

  // The connector starts local processes even when their project has a Box binding.
  const processDriver: Driver = {
    ...host(load, false),
    localFiles: undefined,
    async list() {
      const items = load();
      const config = JSON.parse(readFileSync(bindings, 'utf8'));
      if (config.device !== undefined && config.device !== device)
        throw new DriverError('Project binding device mismatch');
      const next = new Map<string, { cwd: string; box: string }>();
      for (const binding of config.projects) {
        if (!validName(binding?.name) || !validName(binding.sandbox?.box) || typeof binding.cwd !== 'string') continue;
        const project = items.find((item) => item.name === binding.name);
        if (!project || realpathSync(binding.cwd) !== project.cwd) continue;
        if (next.has(binding.name)) throw new DriverError('Duplicate project binding');
        next.set(binding.name, { cwd: project.cwd, box: binding.sandbox.box });
      }
      configured = next;
      return items;
    },
    preview: {
      ports(project) {
        if (!bearer && boxFor(project)) return true;
      },
      service(project, port, path) {
        const box = boxFor(project);
        // An authenticating gateway would need a separate credential channel to preserve application Authorization.
        if (box && !bearer && port !== 40000 && port !== 44772)
          return { url, path: prefix + encodeURIComponent(box) + '/services/' + port + path, headers };
      },
      file(project, path, download) {
        const box = boxFor(project);
        if (!box) return;
        const relative = relativeProjectFilePath(path, project.cwd) ?? relativeProjectFilePath(path, workspace);
        if (relative === undefined || (download && !relative)) return;
        const query = new URLSearchParams({ path: relative || '.' });
        if (!download) query.set('list', '1');
        return {
          url,
          path: prefix + encodeURIComponent(box) + '/files?' + query,
          headers: bearer ? { ...headers, authorization: 'Bearer ' + bearer } : headers,
        };
      },
    },
  };
  return revision
    ? { ...processDriver, projectStorage: projectStorage(device, bindings, revision, (items) => { managed = items; }) }
    : processDriver;
}

function projectStorage(device: string, bindings: string, revision: string,
  update: (items: Map<string, { cwd: string; box: string }>) => void): ProjectStorageFactory {
  return (root, save) => {
    const file = join(root, 'bindings.json');
    process.env.CELLBOX_PROJECTS_FILE = file;
    let published = '';
    return {
      async create(p: CellboxProject, persist) {
        const plan = await boxPlan(revision);
        p.box = plan;
        persist();
        await provision(plan);
      },
      async prepareArchive(p: CellboxProject) {
        const plan = p.box;
        if (!plan) return;
        const generation = await backupBox(plan);
        return () => releaseBox(plan, generation);
      },
      async prepareRestore(p: CellboxProject, persist) {
        if (!p.box) return;
        const candidate = await boxPlan(p.box.revisionId, p.box);
        p.candidate = candidate;
        persist();
        await provision(candidate, p.box);
      },
      finishRestore(p: CellboxProject) {
        if (p.candidate) p.box = p.candidate;
        delete p.candidate;
      },
      publish(records: Iterable<CellboxProject>) {
        const config = JSON.parse(readFileSync(bindings, 'utf8'));
        if (config.device !== undefined && config.device !== device)
          throw new DriverError('Project busy or unavailable');
        const items = [];
        const next = new Map<string, { cwd: string; box: string }>();
        for (const { name, cwd, box, archived, job, failed } of records) {
          if (!box || archived || job || failed) continue;
          items.push({ name, cwd, sandbox: { box: box.box, volumeId: box.volumes[1].volumeId, remote: true } });
          next.set(name, { cwd, box: box.box });
        }
        const projects = [...config.projects, ...items];
        const text = JSON.stringify(projects);
        if (published !== text) {
          save(file, { device, projects });
          published = text;
        }
        update(next);
      },
    };
  };
}

function ensure(ok: unknown): asserts ok {
  if (!ok) throw Error('Cellbox identity or backup check failed');
}

async function boxPlan(revisionId: string, source?: BoxPlan): Promise<BoxPlan> {
  const clientId = process.env.CELLBOX_CLIENT_ID;
  ensure(clientId && validName(revisionId) && (!source || source.clientId === clientId));
  const revision = await get<{ id: string; status: string; profileId: string }>(
    clientId,
    'template-revisions/' + revisionId,
  );
  ensure(revision.id === revisionId && revision.status === 'active' && revision.profileId);
  ensure(!source || source.profileId === revision.profileId);
  return {
    clientId,
    revisionId,
    box: id(),
    ownerKey: source?.ownerKey ?? id(),
    profileId: revision.profileId,
    volumes: [home, workspace].map((mountPath) => ({ volumeId: id(), mountPath })),
  };
}

async function request(client: string, path: string, method = 'GET', data?: unknown) {
  const base = process.env.CELLBOX_API_URL;
  ensure(base && client === process.env.CELLBOX_CLIENT_ID);
  const headers: Record<string, string> = {
    'X-Cellbox-Client-ID': client,
    'Content-Type': 'application/json',
  };
  if (process.env.CELLBOX_CLIENT_TOKEN) {
    const url = new URL(base);
    ensure(url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
    headers.Authorization = 'Bearer ' + process.env.CELLBOX_CLIENT_TOKEN;
  }
  const r = await fetch(base.replace(/\/$/, '') + '/v1/' + path, {
    method,
    headers,
    redirect: 'error',
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(path.endsWith('/export') ? 900000 : 30000),
  });
  if (!r.ok) {
    await r.body?.cancel();
    throw Error('Cellbox HTTP ' + r.status);
  }
  return r;
}

async function get<T>(client: string, path: string): Promise<T> {
  return (await request(client, path)).json() as Promise<T>;
}

// Never replay a mutation after a timeout. Persist the plan before sending it.
async function submit(plan: BoxPlan, path: string, data?: unknown) {
  const client = plan.clientId;
  let op = (await (
    await request(client, path, data === undefined ? 'DELETE' : 'POST', data)
  ).json()) as Operation;
  const deadline = Date.now() + 900000;
  const opId = op.id;
  while (['queued', 'running', 'cancelling'].includes(op.status)) {
    ensure(opId && Date.now() < deadline);
    await sleep(300);
    op = await get<Operation>(client, 'operations/' + encodeURIComponent(opId) + '?waitMs=8000');
    ensure(op.id === opId);
  }
  ensure(op.status === 'succeeded');
  return op.result;
}

async function checkVolume(plan: BoxPlan, volume: Volume) {
  const v = await get<{
    id: string;
    ownerKey: string;
    profileId: string;
    phase: string;
    operationId?: string;
  }>(plan.clientId, 'volumes/' + volume.volumeId);
  ensure(
    v.id === volume.volumeId &&
      v.ownerKey === plan.ownerKey &&
      v.profileId === plan.profileId &&
      v.phase === 'available' &&
      !v.operationId,
  );
}

async function checkBox(p: BoxPlan) {
  const b = await get<Box>(p.clientId, 'boxes/' + p.box);
  ensure(
    b.id === p.box &&
      b.ownerKey === p.ownerKey &&
      b.revisionId === p.revisionId &&
      b.profileId === p.profileId &&
      b.generation > 0 &&
      !b.operationId &&
      b.mounts.length === 2 &&
      p.volumes.length === 2 &&
      p.volumes.every((v) =>
        b.mounts.some((m) => m.mountPath === v.mountPath && m.volumeId === v.volumeId),
      ),
  );
  return b;
}

async function provision(p: BoxPlan, source?: BoxPlan) {
  for (const v of p.volumes) {
    const old = source?.volumes.find((m) => m.mountPath === v.mountPath);
    if (source) {
      ensure(old?.backupId);
      await submit(p, 'volumes:restore', {
        id: v.volumeId,
        sourceVolumeId: old.volumeId,
        backupId: old.backupId,
        ownerKey: p.ownerKey,
      });
    } else {
      await submit(p, 'volumes', { id: v.volumeId, profileId: p.profileId, ownerKey: p.ownerKey });
    }
    await checkVolume(p, v);
  }
  await submit(p, 'boxes', {
    id: p.box,
    ownerKey: p.ownerKey,
    revisionId: p.revisionId,
    mounts: p.volumes,
  });
  ensure((await checkBox(p)).phase === 'running');
}

async function backupBox(p: BoxPlan) {
  ensure((await get<{ enabled: boolean }>(p.clientId, 'backup-policy')).enabled);
  let b = await checkBox(p);
  if (b.phase === 'running') {
    await submit(p, 'boxes/' + p.box + ':suspend', { expectedGeneration: b.generation });
    b = await checkBox(p);
  }
  ensure(b.phase === 'suspended');
  for (const v of p.volumes) {
    await checkVolume(p, v);
    const path = 'volumes/' + v.volumeId + '/backups';
    const backupId = (await submit(p, path, {}))?.backupId;
    ensure(backupId && /^[a-f0-9]{64}$/.test(backupId));
    const backup = path + '/' + backupId;
    const record = await get<{ id: string; volumeId: string; ownerKey: string }>(
      p.clientId,
      backup,
    );
    ensure(
      record.id === backupId && record.volumeId === v.volumeId && record.ownerKey === p.ownerKey,
    );
    // Read the actual backup, not just its index, before releasing either disk.
    const stream = await request(p.clientId, backup + '/export');
    ensure(stream.body && stream.status === 200);
    const sha = createHash('sha256');
    let size = 0;
    const reader = stream.body.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      sha.update(value);
    }
    ensure(size > 0 && sha.digest('hex') === stream.headers.get('x-cellbox-export-sha256'));
    v.backupId = backupId;
  }
  return b.generation;
}

async function releaseBox(p: BoxPlan, generation: number) {
  const b = await checkBox(p);
  ensure(
    b.phase === 'suspended' && b.generation === generation && p.volumes.every((v) => v.backupId),
  );
  await submit(p, 'boxes/' + p.box + ':destroy', { expectedGeneration: generation });
  for (const v of p.volumes) {
    await checkVolume(p, v);
    await submit(p, 'volumes/' + v.volumeId);
  }
}
