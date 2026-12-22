import { METHODS, validateHeaderName, validateHeaderValue, type IncomingHttpHeaders } from 'node:http';
import { isAbsolute } from 'node:path';
import { validProjectFilePath } from './project-files.ts';
import { isProjectAction, type ProjectOperation } from './project-operation.ts';
import { validPort, validServicePath, type PreviewRequest } from './preview-stream.ts';
import { deviceAcpTarget, validExecTarget, validName } from './transport.ts';

type ProjectPath = { project: string; cwd: string; path: string };
export type PreviewOpen = (ProjectPath & { kind: 'file'; download: boolean }) |
  (ProjectPath & { kind: 'service'; port: number });
export type ConnectorRequest =
  | { kind: 'exec'; project: string; command: string }
  | { kind: 'acp'; project: string; cwd: string; agent: string }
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
  if (!validName(ticket)) return;
  const fields = Object.keys(payload).length;
  if (kind === 'exec' && fields === 1 && validExecTarget(project) && validName(payload.command))
    return { kind, ticket, project, command: payload.command };
  if (kind === 'acp' && (project === deviceAcpTarget || validName(project)) && fields === 2 &&
      validName(payload.agent) && typeof payload.cwd === 'string' && isAbsolute(payload.cwd) && !payload.cwd.includes('\0'))
    return { kind, ticket, project, cwd: payload.cwd, agent: payload.agent };
  if (!validName(project)) return;
  if (kind === 'projectOperation' && fields === 1 && isProjectAction(payload.action))
    return { kind, ticket, project, action: payload.action };

  const { cwd, path, download, port } = payload;
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.includes('\0')) return;
  if (kind === 'service' && fields === 3 && validPort(port) && typeof path === 'string' && validServicePath(path))
    return { kind, ticket, project, cwd, path, port };
  if (kind === 'file' && fields === 3 && typeof download === 'boolean' && validProjectFilePath(path, download))
    return { kind, ticket, project, cwd, path, download };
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
    if (request.kind === 'file' && (method !== 'GET' || upgrade)) return;
    return { method, path: request.path, headers, upgrade };
  } catch {}
}
