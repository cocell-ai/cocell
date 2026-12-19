import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';
import { attachment } from './preview-http.ts';

export const projectFileLimit = 12 << 20;
export const projectFileTimeout = 20000;
export const projectFileStderrLimit = 64 << 10;

export type ProjectFileOutput = {
  start(status: number, headers: OutgoingHttpHeaders): void;
  write(bytes: Buffer, signal: AbortSignal): Promise<void>;
};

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
