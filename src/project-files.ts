import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';

export const projectFileLimit = 12 << 20;
export const projectFileTimeout = 20000;
export const projectFileStderrLimit = 64 << 10;

export type ProjectFileOutput = {
  start(status: number, headers: OutgoingHttpHeaders): void;
  write(bytes: Buffer, signal: AbortSignal): Promise<void>;
};

export function validProjectFilePath(path: unknown, download: boolean): path is string {
  if (typeof path !== 'string' || path.length > 4096 ||
    /[\\\x00-\x1f\x7f]/.test(path)) return false;
  const relative = path.startsWith('/') ? path.slice(1) : path;
  return relative ? !relative.split('/').some((part) => !part || part === '.' || part === '..') : !download;
}

export function relativeProjectFilePath(path: string, root: string) {
  if (!path.startsWith('/')) return path;
  if (path === root) return '';
  const prefix = root.endsWith('/') ? root : root + '/';
  if (path.startsWith(prefix)) return path.slice(prefix.length);
}

export function attachment(path: string) {
  return "attachment; filename*=UTF-8''" + encodeURIComponent(path.split('/').at(-1)!).replace(
    /[!'()*]/g, (value) => '%' + value.charCodeAt(0).toString(16).toUpperCase(),
  );
}

function selectHeaders(headers: IncomingHttpHeaders, names: string[]) {
  return Object.fromEntries(names.filter((key) => headers[key] !== undefined).map((key) => [key, headers[key]]));
}

export function fileRequestHeaders(headers: IncomingHttpHeaders) {
  return selectHeaders(headers, [
    'range', 'if-range', 'if-match', 'if-unmodified-since', 'if-none-match', 'if-modified-since',
  ]);
}

export function fileResponseHeaders(headers: IncomingHttpHeaders) {
  return selectHeaders(headers, [
    'content-type', 'content-disposition', 'content-length', 'content-range', 'content-encoding',
    'accept-ranges', 'cache-control', 'etag', 'last-modified', 'expires', 'vary', 'x-content-type-options',
  ]);
}

export function fileDownloadHeaders(path: string) {
  return {
    'content-type': 'application/octet-stream',
    'content-disposition': attachment(path),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  };
}
