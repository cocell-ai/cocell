import { request as http, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import { request as https } from 'node:https';
import type { Duplex } from 'node:stream';
import { connectionOptions, token, validExecTarget, validName, type RemoteConnection } from './transport.ts';
import { loadClientConfig } from './client.ts';
import { centerPreviewTarget, proxyDaemonService } from './daemon-preview.ts';
import { Problem } from './management.ts';
import { fileRequestHeaders } from './project-files.ts';
import { validPort, validServicePath } from './preview-stream.ts';
export { openDeviceExec, openExec } from './client.ts';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function requestApi(
  path: string,
  method = 'GET',
  data?: object,
  signal?: AbortSignal,
  timeout = 20000,
  socketPath?: string,
  connection?: RemoteConnection,
  extraHeaders?: OutgoingHttpHeaders,
  streamResponse = false,
) {
  const body = data ? JSON.stringify(data) : undefined;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Problem(504, 'CoCell response timed out')), timeout).unref();
  const endpoint = '/v1/' + path;
  return new Promise<IncomingMessage>((resolve, reject) => {
    const options = { method, signal: signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal };
    const headers = {
      'Content-Type': 'application/json',
      ...(body !== undefined && { 'Content-Length': Buffer.byteLength(body) }),
      ...extraHeaders,
    };
    function response(res: IncomingMessage) {
      if (streamResponse) clearTimeout(timer);
      res.on('error', reject);
      resolve(res);
    }
    let req;
    if (socketPath !== undefined) {
      if (!socketPath) throw Error('Expected a Connector socket path');
      req = http({ ...options, socketPath, path: endpoint, headers }, response);
    } else {
      if (!connection) loadClientConfig();
      const { url, tls } = connectionOptions(endpoint, connection);
      const secure = url.protocol === 'wss:';
      url.protocol = secure ? 'https:' : 'http:';
      const credential = connection?.credential ?? token(
        process.env.COCELL_DEVICE_TOKEN !== undefined ? 'COCELL_DEVICE_TOKEN' : 'COCELL_WEB_TOKEN',
      );
      req = (secure ? https : http)(url, {
        ...options,
        ...tls,
        headers: { ...headers, Authorization: 'Bearer ' + credential },
      }, response);
    }
    req.on('error', (error: NodeJS.ErrnoException) => {
      if (socketPath && (error.code === 'ECONNREFUSED' || error.code === 'ENOENT'))
        reject(Error('Local Connector is offline. Check ' + socketPath + ' and start cocell connector.'));
      else reject(deadline.signal.aborted && streamResponse ? new ApiError(504, 'CoCell response timed out') : error);
    });
    req.once('close', () => clearTimeout(timer));
    req.end(body);
  });
}

async function readJson<T>(res: IncomingMessage, limit = 16 << 20): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res) {
    if ((size += chunk.length) > limit) throw Error('Response too large');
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

export function centerApi<T>(connection: RemoteConnection, path: string, method = 'GET', data?: object, signal?: AbortSignal) {
  return requestApi(path, method, data, signal, 20000, undefined, connection).then(readJson<T>);
}

export function daemonApi<T>(socketPath: string, path: string, method = 'GET', data?: object) {
  return requestApi(path, method, data, undefined, 20000, socketPath).then(readJson<T>);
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
export type DeviceInfo = DeviceRecord & { online: boolean; commands?: string[] };
export interface ProjectLifecycle {
  status: 'active' | 'completed' | 'archived' | 'pending' | 'failed';
  managed: boolean;
  completedAt: number | null;
}
export interface ProjectInfo {
  device: string;
  project: string;
  cwd: string;
  aliasFor?: string;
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

export function listDevices(socketPath?: string) {
  return businessApi<DeviceInfo[]>('devices', socketPath);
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

function businessApi<T>(path: string, socketPath?: string, method = 'GET', data?: object) {
  return requestApi(path, method, data, undefined, 20000, socketPath).then(readJson<T>);
}

export function listProjects(socketPath?: string) {
  return businessApi<ProjectInfo[]>('projects', socketPath);
}

export function listDeviceProjects(device: string, socketPath?: string) {
  if (!validName(device)) throw Error('Expected a device name');
  return businessApi<ProjectInfo[]>('projects/' + device, socketPath);
}

function projectTarget(target: string) {
  const parts = target.split('/');
  if (parts.length !== 2 || !parts.every(validName)) throw Error('Expected DEVICE/PROJECT');
  return parts;
}

export function inspectProject(target: string, socketPath?: string) {
  const parts = target.split('/');
  if (parts.length !== 2 || !validName(parts[0]) || !validExecTarget(parts[1]))
    throw Error('Expected DEVICE/PROJECT');
  return businessApi<ProjectInfo>('projects/' + target, socketPath);
}

export function changeProject(target: string, action: ProjectChange, socketPath?: string) {
  const [device, name] = projectTarget(target);
  if (action === 'create') return businessApi<ProjectLifecycle>('projects', socketPath, 'POST', { device, name });
  return businessApi<ProjectLifecycle>('projects/' + target + '/' + action, socketPath, 'POST');
}

function fileEndpoint(target: string, path: string, download: boolean) {
  projectTarget(target);
  return 'projects/' + target + (download ? '/files/content?' : '/files?') + new URLSearchParams({ path });
}

export function centerProjectFile(
  connection: RemoteConnection, target: string, path: string, download: boolean,
  headers: OutgoingHttpHeaders, signal: AbortSignal,
) {
  return requestApi(fileEndpoint(target, path, download), 'GET', undefined, signal, 25000, undefined, connection, headers, true);
}

export async function openProjectDirectory(target: string, path = '', signal?: AbortSignal, socketPath?: string) {
  const response = await requestApi(fileEndpoint(target, path, false), 'GET', undefined, signal, 25000, socketPath,
    undefined, undefined, true);
  if (response.statusCode !== 200) await readJson(response);
  return response;
}

export function listProjectFiles(target: string, path = '', signal?: AbortSignal, socketPath?: string) {
  return openProjectDirectory(target, path, signal, socketPath).then((response) => readJson<FileEntry[]>(response, Infinity));
}

export async function openProjectFile(target: string, path: string, signal?: AbortSignal, socketPath?: string,
  headers: IncomingHttpHeaders = {}) {
  const response = await requestApi(fileEndpoint(target, path, true), 'GET', undefined, signal, 25000, socketPath,
    undefined, fileRequestHeaders(headers), true);
  if (response.statusCode !== 200 && response.statusCode !== 206 && response.statusCode !== 416) await readJson(response);
  return response;
}

export type ProjectServiceOptions = {
  socketPath?: string;
  path?: string;
  head?: Buffer;
  signal?: AbortSignal;
  responseHeaders?: (headers: IncomingHttpHeaders, status: number) => IncomingHttpHeaders;
};

export async function proxyProjectService(target: string, port: number, req: IncomingMessage,
  out: ServerResponse | Duplex, options: ProjectServiceOptions = {}) {
  projectTarget(target);
  const { socketPath, head, signal, responseHeaders, path = req.url ?? '' } = options;
  if (!validPort(port) || !validServicePath(path)) throw new ApiError(400, 'Invalid project service route');
  const upgrade = head !== undefined;
  if (upgrade === ('writeHead' in out) || (upgrade && req.headers.upgrade?.toLowerCase() !== 'websocket'))
    throw new ApiError(400, 'Expected WebSocket upgrade');
  const endpoint = '/v1/projects/' + target + '/services/' + port + path;
  const exchange = { req, out, head, signal, responseHeaders };
  try {
    if (socketPath !== undefined) {
      if (!socketPath) throw Error('Expected a Connector socket path');
      return await proxyDaemonService(exchange, { socketPath, path: endpoint });
    }
    loadClientConfig();
    return await proxyDaemonService(exchange, centerPreviewTarget(endpoint));
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Problem) throw new ApiError(error.status, error.message);
    throw error;
  }
}
