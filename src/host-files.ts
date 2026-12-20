import { constants, statfsSync } from 'node:fs';
import { lstat, open, opendir, readlink, type FileHandle } from 'node:fs/promises';
import type { IncomingHttpHeaders } from 'node:http';
import { addAbortSignal, Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import send from '@fastify/send';
import type { Driver } from './drivers/driver.ts';
import { Problem } from './management.ts';
import { fileDownloadHeaders, relativeProjectFilePath, type ProjectFileOutput } from './project-files.ts';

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

async function openWithinProject(candidate: string, root: string) {
  const handle = await open(candidate, openPath);
  try {
    // Check the file actually opened by the kernel, then use this descriptor for all I/O.
    const openedPath = await readlink(descriptorPath(handle));
    if (!openedPath.startsWith('/') || relativeProjectFilePath(openedPath, root) === undefined)
      throw unavailable();
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function listDirectory(handle: FileHandle, root: string, out: ProjectFileOutput, signal: AbortSignal) {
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
        let stat = await lstat(candidate);
        if (stat.isSymbolicLink()) {
          const linked = await openWithinProject(candidate, root);
          try {
            stat = await linked.stat();
          } finally {
            await linked.close();
          }
        }
        if (!stat.isDirectory() && !stat.isFile()) continue;
        batch += separator + JSON.stringify({ name: entry.name, directory: stat.isDirectory(), size: stat.size });
        separator = ',';
        if (batch.length >= 64 << 10) {
          await out.write(Buffer.from(batch), signal);
          batch = '';
        }
      } catch (error) {
        if (!missing(error) && !(error instanceof Problem && error.status === 404)) throw error;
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
  // Send opens the descriptor path of the file already resolved within the project.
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
    const root = await open(project.cwd, openPath | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      if (await readlink(descriptorPath(root)) !== project.cwd) throw unavailable();
      const handle = path ? await openWithinProject(descriptorPath(root) + '/' + path, project.cwd) : root;
      try {
        signal.throwIfAborted();
        if (download) await downloadFile(handle, path, headers, out, signal);
        else await listDirectory(handle, project.cwd, out, signal);
      } finally {
        if (handle !== root) await handle.close();
      }
    } finally {
      await root.close();
    }
  } catch (error) {
    if (missing(error)) throw unavailable();
    throw error;
  }
};
