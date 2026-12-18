import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { validName } from '../transport.ts';

type Volume = { volumeId: string; mountPath: string; backupId?: string };
export type BoxPlan = {
  box: string;
  clientId: string;
  revisionId: string;
  profileId: string;
  ownerKey: string;
  volumes: Volume[];
};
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

function ensure(ok: unknown): asserts ok {
  if (!ok) throw Error('Cellbox identity or backup check failed');
}

export async function boxPlan(revisionId: string, source?: BoxPlan): Promise<BoxPlan> {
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
    volumes: [home, home + '/workspace'].map((mountPath) => ({ volumeId: id(), mountPath })),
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

export async function provision(p: BoxPlan, source?: BoxPlan) {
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

export async function backupBox(p: BoxPlan) {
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

export async function releaseBox(p: BoxPlan, generation: number) {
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
