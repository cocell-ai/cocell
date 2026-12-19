import { request as http, type IncomingMessage } from 'node:http';
import { request as https } from 'node:https';
import { connectionOptions, token, validName } from './transport.ts';
import { loadClientConfig } from './client.ts';
export { openExec } from './client.ts';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function requestApi(path: string, method = 'GET', data?: object, signal?: AbortSignal, timeout = 20000) {
  loadClientConfig();
  const { url, tls } = connectionOptions('/v1/' + path);
  const secure = url.protocol === 'wss:';
  url.protocol = secure ? 'https:' : 'http:';
  const credential = token(
    process.env.COCELL_DEVICE_TOKEN !== undefined ? 'COCELL_DEVICE_TOKEN' : 'COCELL_WEB_TOKEN',
  );
  const body = data ? JSON.stringify(data) : undefined;
  const deadline = AbortSignal.timeout(timeout);
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = (secure ? https : http)(
      url,
      {
        ...tls,
        method,
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        headers: { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' },
      },
      (res) => {
        res.on('error', reject);
        resolve(res);
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

async function readJson<T>(res: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res) {
    if ((size += chunk.length) > (16 << 20)) throw Error('Response too large');
    chunks.push(chunk);
  }
  let result;
  try {
    result = JSON.parse(Buffer.concat(chunks, size).toString());
  } catch {
    throw Error('Unexpected Server response: ' + res.statusCode);
  }
  if (res.statusCode !== 200)
    throw new ApiError(res.statusCode || 502, result?.error || 'Request failed');
  return result;
}

export async function api<T = any>(path: string, method = 'GET', data?: object, signal?: AbortSignal) {
  return readJson<T>(await requestApi(path, method, data, signal));
}

export type DeviceRole = 'normal' | 'admin';
export type ClientIdentity =
  | { kind: 'web'; id: null; role: 'admin' }
  | { kind: 'device'; id: string; role: DeviceRole };
export interface DeviceRecord {
  id: string;
  role: DeviceRole;
  createdAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
}
export type DeviceInfo = DeviceRecord & { online: boolean };
export interface ProjectLifecycle {
  status: 'active' | 'completed' | 'archived' | 'pending' | 'failed';
  managed: boolean;
  completedAt: number | null;
  sandbox?: { box: string; volumeId: string; remote: true };
}
export interface ProjectInfo {
  device: string;
  project: string;
  cwd: string;
  commands: string[];
  online: boolean;
  lifecycle?: ProjectLifecycle;
  capabilities?: { files?: true; ports?: true };
}
export type ProjectChange = 'create' | 'complete' | 'archive' | 'restore';
export interface FileEntry {
  name: string;
  directory: boolean;
  size: number;
}

export function whoAmI() {
  return api<ClientIdentity>('me');
}

export function listDevices() {
  return api<DeviceInfo[]>('devices');
}

export function createDevice(id: string, role?: DeviceRole) {
  return api<DeviceRecord & { token: string }>('devices', 'POST', { id, role });
}

function devicePath(id: string) {
  if (!validName(id)) throw Error('Expected a device name');
  return 'devices/' + id;
}

export function updateDevice(id: string, role: DeviceRole) {
  return api<DeviceRecord>(devicePath(id), 'PATCH', { role });
}

export function rotateDevice(id: string) {
  return api<DeviceRecord & { token: string }>(devicePath(id) + '/rotate', 'POST');
}

export function revokeDevice(id: string) {
  return api<DeviceRecord>(devicePath(id) + '/token', 'DELETE');
}

export function listProjects() {
  return api<ProjectInfo[]>('projects');
}

function projectTarget(target: string) {
  const parts = target.split('/');
  if (parts.length !== 2 || !parts.every(validName)) throw Error('Expected DEVICE/PROJECT');
  return parts;
}

export function inspectProject(target: string) {
  projectTarget(target);
  return api<ProjectInfo>('projects/' + target);
}

export function changeProject(target: string, action: ProjectChange) {
  const [device, name] = projectTarget(target);
  if (action === 'create') return api<ProjectLifecycle>('projects', 'POST', { device, name });
  return api<ProjectLifecycle>('projects/' + target + '/' + action, 'POST');
}

export function listProjectFiles(target: string, path = '', signal?: AbortSignal) {
  projectTarget(target);
  const endpoint = 'projects/' + target + '/files?' + new URLSearchParams({ path });
  return api<FileEntry[]>(endpoint, 'GET', undefined, signal);
}

export async function openProjectFile(target: string, path: string, signal?: AbortSignal) {
  projectTarget(target);
  const endpoint = 'projects/' + target + '/files/content?' + new URLSearchParams({ path });
  const response = await requestApi(endpoint, 'GET', undefined, signal, 25000);
  if (response.statusCode !== 200) await readJson(response);
  return response;
}
