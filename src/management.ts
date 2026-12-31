import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Change, Identity, Store } from './store.ts';
import { validExecTarget, validName, validToken } from './transport.ts';
import { isProjectAction, type ProjectOperation, type ProjectResult } from './project-operation.ts';
import { validProjectFilePath } from './project-files.ts';

export class Problem extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
export function digest(secret: string) {
  return createHash('sha256').update(secret).digest('hex');
}

export function scope(actor: Identity) {
  return actor.role === 'admin' ? null : actor.id;
}

export function authorization(store: Store, webToken: string) {
  const web = Buffer.from(digest(webToken));
  return async (req: IncomingMessage, preview = false): Promise<Identity> => {
    if (!preview && req.headers.origin !== undefined) throw new Problem(403, 'Use a trusted API client');
    const auth = preview ? req.headers['x-cocell-authorization'] : req.headers.authorization;
    const value = typeof auth === 'string' && auth.startsWith('Bearer ') && auth.slice(7);
    if (!validToken(value)) throw new Problem(401, 'Missing credential');
    const hash = digest(value);
    if (timingSafeEqual(web, Buffer.from(hash))) return { id: null, role: 'admin' };
    const actor = await store.authenticate(hash);
    if (!actor) throw new Problem(401, 'Invalid credential');
    return actor;
  };
}

export async function input(req: IncomingMessage) {
  let text = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 4096) throw new Problem(413, 'Request too large');
  }
  if (!text) return {};
  try {
    const data = JSON.parse(text);
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch {}
  throw new Problem(400, 'Expected a JSON object');
}

export function reply(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

export type ProjectFile = { path: string; download: boolean };

export function projectOperationValue(result: ProjectResult) {
  if (result.ok) return result.lifecycle;
  throw new Problem(409, result.error === 'unavailable' ? 'Lifecycle unavailable' : 'Project busy, invalid or unavailable');
}

type ProjectOperations = {
  projects(scope: string | null, name?: string): { device: string; project: string }[] | Promise<{ device: string; project: string }[]>;
  project(id: string, operation: ProjectOperation, res: ServerResponse): Promise<unknown>;
  file?(id: string, name: string, file: ProjectFile, res: ServerResponse): Promise<void>;
};

type Operations = ProjectOperations & {
  deviceStatus(id: string): { online: boolean; commands?: string[] };
  change(id: string, change: Change): Promise<unknown>;
};

export async function manageProjects(
  req: IncomingMessage,
  res: ServerResponse,
  scopeId: string | null,
  ops: ProjectOperations,
) {
  const url = req.url!;
  const queryAt = url.indexOf('?');
  const parts = url.slice(1, queryAt < 0 ? undefined : queryAt).split('/');
  const [version, resource, id, name, action] = parts;
  const method = req.method;
  const count = parts.length;
  const missing = new Problem(404, 'Unknown endpoint');
  if (version !== 'v1' || resource !== 'projects' || !parts.every((part, index) => index === 3 && method === 'GET' ? validExecTarget(part) : validName(part))) throw missing;
  if (
    method === 'GET' &&
    action === 'files' &&
    (count === 5 || (count === 6 && parts[5] === 'content'))
  ) {
    if (!ops.file) throw missing;
    if (scopeId && scopeId !== id) throw new Problem(403, 'Outside device scope');
    const query = new URLSearchParams(queryAt < 0 ? '' : url.slice(queryAt + 1));
    const paths = query.getAll('path');
    const path = paths[0] ?? '';
    const download = count === 6;
    if (
      [...query.keys()].some((key) => key !== 'path') ||
      paths.length > 1 ||
      !validProjectFilePath(path, download)
    )
      throw new Problem(400, 'Invalid project file path');
    return ops.file(id, name, { path, download }, res);
  }
  if (queryAt >= 0) throw missing;
  if (method === 'GET' && (count === 2 || count === 3 || count === 4)) {
    if (id && scopeId && scopeId !== id) throw new Problem(403, 'Outside device scope');
    const items = (await ops.projects(id || scopeId, name)).map((project) => ({ ...project, online: true }));
    if (!name) return items.sort((a, b) => a.device.localeCompare(b.device) || a.project.localeCompare(b.project));
    const item = items.find((p) => p.project === name);
    if (!item) throw new Problem(404, 'Unknown project');
    return item;
  }
  if (method !== 'POST') throw missing;
  let target = id;
  let operation: ProjectOperation;
  if (count === 2) {
    const body = await input(req);
    target = body.device;
    if (!validName(target) || !validName(body.name))
      throw new Problem(400, 'Expected device and name');
    operation = { project: body.name, action: 'create' };
  } else {
    if (count !== 5 || !isProjectAction(action) || action === 'create') throw missing;
    operation = { project: name, action };
  }
  if (scopeId && scopeId !== target) throw new Problem(403, 'Outside device scope');
  return ops.project(target, operation, res);
}

export async function management(
  req: IncomingMessage,
  res: ServerResponse,
  store: Store,
  actor: Identity,
  ops: Operations,
) {
  const url = req.url!;
  const scopeId = scope(actor);
  if (/^\/v1\/projects(?:[/?]|$)/.test(url)) return manageProjects(req, res, scopeId, ops);
  const parts = url.slice(1).split('/');
  const [version, resource, id, name] = parts;
  const method = req.method;
  const count = parts.length;
  const missing = new Problem(404, 'Unknown endpoint');
  if (version !== 'v1' || !parts.every(validName)) throw missing;
  if (method === 'GET' && resource === 'me' && count === 2)
    return { kind: actor.id ? 'device' : 'web', ...actor };
  if (resource !== 'devices') throw missing;
  if (method === 'GET' && count === 2) {
    const rows = await store.devices(scopeId);
    return rows.map((d) => ({ ...d, ...ops.deviceStatus(d.id) }));
  }
  if (actor.role !== 'admin') throw new Problem(403, 'Admin required');
  const create = method === 'POST' && count === 2;
  const update = method === 'PATCH' && count === 3;
  const rotate = method === 'POST' && count === 4 && name === 'rotate';
  const revoke = method === 'DELETE' && count === 4 && name === 'token';
  if (!create && !update && !rotate && !revoke) throw missing;
  const body = await input(req);
  const device = create ? body.id : id;
  if (!validName(device)) throw new Problem(400, 'Invalid device ID');
  if (create && device === 'local') throw new Problem(400, 'local is reserved for the local daemon');
  const role = create && body.role === undefined ? 'normal' : body.role;
  if ((create || update) && role !== 'normal' && role !== 'admin')
    throw new Problem(400, 'Expected normal or admin');
  const secret = create || rotate ? randomBytes(32).toString('hex') : undefined;
  const change: Change = create
    ? { action: 'create', role, hash: digest(secret!) }
    : rotate
      ? { action: 'rotate', hash: digest(secret!) }
      : update
        ? { action: 'update', role }
        : { action: 'revoke' };
  const row = await ops.change(device, change);
  if (!row) throw new Problem(create ? 409 : 404, create ? 'Device exists' : 'Unknown device');
  return { ...row, token: secret };
}
