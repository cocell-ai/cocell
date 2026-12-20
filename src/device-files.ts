import { once } from 'node:events';
import type { IncomingHttpHeaders } from 'node:http';
import { PassThrough } from 'node:stream';
import { WebSocket } from 'ws';
import type { Driver, Project } from './drivers/driver.ts';
import { Problem, type ProjectFile } from './management.ts';
import { sendBytes } from './preview-stream.ts';
import { relativeProjectFilePath, validProjectFilePath, projectFileTimeout,
  type ProjectFileOutput } from './project-files.ts';

export function hostFileReader(driver: Driver, project: Project) {
  const status = project.lifecycle?.status;
  if (!status || status === 'active' || status === 'completed') return driver.readFile;
}

export function deviceFileCapabilities(driver: Driver, project: Project): { files: true } | undefined {
  if (hostFileReader(driver, project)) return { files: true };
  if (driver.preview?.file?.(project, '', false)) return { files: true };
}

export async function readHostProjectFile(driver: Driver, project: Project, file: ProjectFile,
  headers: IncomingHttpHeaders, out: ProjectFileOutput, signal: AbortSignal) {
  const reader = hostFileReader(driver, project);
  if (!reader) throw new Problem(409, 'Project file access unavailable');
  if (!validProjectFilePath(file.path, file.download)) throw new Problem(400, 'Invalid project file path');
  const path = relativeProjectFilePath(file.path, project.cwd);
  if (path === undefined || (file.download && !path)) throw new Problem(404, 'File unavailable');
  signal.throwIfAborted();
  const deadline = new AbortController();
  const transfer = AbortSignal.any([signal, deadline.signal]);
  const timer = setTimeout(() => deadline.abort(new Problem(504, 'File read timed out')), projectFileTimeout);
  try {
    await reader(project, path, file.download, headers, {
      start(status, headers) {
        clearTimeout(timer);
        transfer.throwIfAborted();
        out.start(status, headers);
      },
      write: out.write,
    }, transfer);
  } catch (error) {
    if (transfer.reason instanceof Problem) throw transfer.reason;
    throw error instanceof Problem ? error : new Problem(502, 'File read failed');
  } finally {
    clearTimeout(timer);
  }
}

export async function streamHostProjectFile(channel: WebSocket, driver: Driver, project: Project,
  file: ProjectFile, headers: IncomingHttpHeaders) {
  const controller = new AbortController();
  const body = new PassThrough();
  let started = false;
  function disconnected() {
    controller.abort();
    body.destroy();
  }
  channel.once('close', disconnected);
  body.once('end', sendBytes(channel, body));
  try {
    await readHostProjectFile(driver, project, file, headers, {
      start(status, headers) {
        channel.send(JSON.stringify({ status, headers }));
        started = true;
      },
      async write(bytes, signal) {
        signal.throwIfAborted();
        if (!body.write(bytes)) await once(body, 'drain', { signal });
      },
    }, controller.signal);
    body.end();
  } catch (error) {
    if (channel.readyState !== WebSocket.OPEN) return;
    if (started) return channel.terminate();
    const problem = error instanceof Problem ? error : new Problem(502, 'File read failed');
    channel.send(JSON.stringify({ status: problem.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } }));
    body.end(JSON.stringify({ error: problem.message }));
  }
}
