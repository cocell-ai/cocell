import { statfsSync } from 'node:fs';
import { open, opendir, stat, type FileHandle } from 'node:fs/promises';
import type { IncomingHttpHeaders } from 'node:http';
import { resolve } from 'node:path';
import { addAbortSignal, Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import send from '@fastify/send';
import type { Driver } from './drivers/driver.ts';
import { Problem } from './management.ts';
import { fileDownloadHeaders, type ProjectFileOutput } from './project-files.ts';

const descriptors = '/proc/self/fd';
// Linux O_PATH pins the inode without opening pipes or devices for I/O.
const openPath = 0o10000000;
const descriptorPath = (handle: FileHandle) => `${descriptors}/${handle.fd}`;
const unavailable = () => new Problem(404, 'File unavailable');
const missing = (error: unknown) => ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM', 'ENAMETOOLONG']
  .includes((error as NodeJS.ErrnoException)?.code ?? '');

export function supportsHostFileReading() {
  if (process.platform !== 'linux') return false;
  try {
    return statfsSync(descriptors).type === 0x9fa0; // PROC_SUPER_MAGIC
  } catch {
    return false;
  }
}

async function listDirectory(handle: FileHandle, out: ProjectFileOutput, signal: AbortSignal) {
  const path = descriptorPath(handle);
  const directory = await opendir(path);
  try {
    signal.throwIfAborted();
    out.start(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    let batch = '[';
    let separator = '';
    for (let entry = await directory.read(); entry; entry = await directory.read()) {
      signal.throwIfAborted();
      const candidate = path + '/' + entry.name;
      try {
        const entryStat = await stat(candidate);
        if (!entryStat.isDirectory() && !entryStat.isFile()) continue;
        batch += separator + JSON.stringify({ name: entry.name, directory: entryStat.isDirectory(), size: entryStat.size });
        separator = ',';
        if (batch.length >= 64 << 10) {
          await out.write(Buffer.from(batch), signal);
          batch = '';
        }
      } catch (error) {
        if (!missing(error)) throw error;
      }
    }
    signal.throwIfAborted();
    await out.write(Buffer.from(batch + ']'), signal);
  } finally {
    await directory.close();
  }
}

async function downloadFile(handle: FileHandle, path: string, request: IncomingHttpHeaders,
  out: ProjectFileOutput, signal: AbortSignal) {
  signal.throwIfAborted();
  // This endpoint doesn't issue validators for If-Range. Send the full file when one is supplied.
  const range = request['if-range'] === undefined && /^bytes=(\d*)-(\d*)$/i.exec(request.range?.trim() ?? '');
  const headers = range && (range[1] || range[2]) ? { range: `bytes=${range[1]}-${range[2]}` } : {};
  const input = Object.assign(Readable.from([]), { method: 'GET', headers });
  // Send opens the pinned descriptor so it reads the same inode if the path changes.
  const { statusCode, headers: responseHeaders, stream, type } = await send(input, String(handle.fd), {
    root: descriptors,
    index: false,
    contentType: false,
    cacheControl: false,
    etag: false,
    lastModified: false,
    onFile(_path, stat) {
      if (!stat.isFile()) throw unavailable();
      // A suffix longer than the file starts at byte zero.
      if (range && !range[1] && Number(range[2]) > stat.size) headers.range = 'bytes=0-';
    },
  });
  const closed = finished(stream, { cleanup: true }).catch(() => {});
  try {
    addAbortSignal(signal, stream);
    signal.throwIfAborted();
    if (statusCode === 416) {
      out.start(416, { ...fileDownloadHeaders(path), 'accept-ranges': 'bytes',
        'content-range': responseHeaders['Content-Range'], 'content-length': 0 });
      return;
    }
    if (type === 'directory' || statusCode === 404) throw unavailable();
    if (type === 'error') throw new Problem(502, 'File read failed');
    out.start(statusCode, { ...responseHeaders, ...fileDownloadHeaders(path) });
    for await (const bytes of stream) await out.write(bytes, signal);
  } finally {
    stream.destroy();
    await closed;
  }
}

export const readHostFile: NonNullable<Driver['readFile']> = async (project, path, download, headers, out, signal) => {
  signal.throwIfAborted();
  try {
    const handle = await open(resolve(project.cwd, path), openPath);
    try {
      signal.throwIfAborted();
      if (download) await downloadFile(handle, path, headers, out, signal);
      else await listDirectory(handle, out, signal);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (missing(error)) throw unavailable();
    throw error;
  }
};
