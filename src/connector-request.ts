import { METHODS, validateHeaderName, validateHeaderValue, type IncomingHttpHeaders } from 'node:http';
import { isAbsolute } from 'node:path';
import { validProjectFilePath } from './project-files.ts';
import { isProjectAction, type ProjectOperation } from './project-operation.ts';
import { validPort, validServicePath, type PreviewRequest } from './preview-stream.ts';
import { validName, type FileReader } from './transport.ts';

type ProjectPath = { project: string; cwd: string; path: string };
type FilePath = ProjectPath & { download: boolean };
type HostFile = FilePath & { kind: 'hostFile'; reader: FileReader };
export type PreviewOpen = (FilePath & { kind: 'driverFile' }) | (ProjectPath & { kind: 'service'; port: number });
export type ConnectorRequest =
  | { kind: 'exec'; project: string; command: string }
  | HostFile
  | PreviewOpen
  | ({ kind: 'projectOperation' } & ProjectOperation);

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function readConnectorRequest(text: string): (ConnectorRequest & { ticket: string }) | undefined {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return; }
  if (!object(value)) return;
  const { kind, ticket, project, ...payload } = value;
  if (!validName(ticket) || !validName(project)) return;
  const fields = Object.keys(payload).length;
  if (kind === 'exec' && fields === 1 && validName(payload.command))
    return { kind, ticket, project, command: payload.command };
  if (kind === 'projectOperation' && fields === 1 && isProjectAction(payload.action))
    return { kind, ticket, project, action: payload.action };

  const { cwd, path, download, port, reader } = payload;
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.includes('\0')) return;
  if (kind === 'service' && fields === 3 && validPort(port) && typeof path === 'string' && validServicePath(path))
    return { kind, ticket, project, cwd, path, port };
  if (typeof download !== 'boolean' || !validProjectFilePath(path, download)) return;
  if (kind === 'driverFile' && fields === 3)
    return { kind, ticket, project, cwd, path, download };
  if (kind === 'hostFile' && fields === 4 && (reader === 'cocell-read' || reader === 'cocell-admin-read'))
    return { kind, ticket, project, cwd, path, download, reader };
}

export function hostFileFrame(file: HostFile) {
  return JSON.stringify([file.download ? 'read' : 'list', file.path || '.']);
}

function validHeaders(headers: unknown): headers is IncomingHttpHeaders {
  if (!object(headers) || (headers.connection !== undefined && typeof headers.connection !== 'string')) return false;
  for (const [name, raw] of Object.entries(headers)) {
    validateHeaderName(name);
    for (const value of Array.isArray(raw) ? raw : [raw]) {
      if (typeof value !== 'string') return false;
      validateHeaderValue(name, value);
    }
  }
  return true;
}

export function readPreviewFrame(text: string, request: PreviewOpen): PreviewRequest | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (!object(value)) return;
    const { method, path, headers, upgrade } = value;
    if (path !== request.path || typeof method !== 'string' || !METHODS.includes(method) || !validHeaders(headers)) return;
    if (upgrade !== undefined && upgrade !== true) return;
    if (request.kind === 'driverFile' && (method !== 'GET' || upgrade)) return;
    return { method, path: request.path, headers, upgrade };
  } catch {}
}
