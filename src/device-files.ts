import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { WebSocket } from 'ws';
import type { Driver, Project } from './drivers/driver.ts';
import { Problem, type ProjectFile } from './management.ts';
import { sendBytes } from './preview-stream.ts';
import { fileDownloadHeaders, relativeProjectFilePath, projectFileLimit, projectFileStderrLimit, projectFileTimeout,
  type ProjectFileOutput } from './project-files.ts';

export function registeredFileReader(driver: Driver, project: Project) {
  if (driver.localFiles) return project.commands.get('cocell-read');
}

export function deviceFileCapabilities(driver: Driver, project: Project): { files: true; fileTimeout?: number } | undefined {
  if (registeredFileReader(driver, project)) return { files: true, fileTimeout: projectFileTimeout };
  if (driver.preview?.file?.(project, '', false)) return { files: true };
}

export async function readHostProjectFile(driver: Driver, project: Project, file: ProjectFile,
  out: ProjectFileOutput, signal: AbortSignal) {
  const reader = registeredFileReader(driver, project);
  const status = project.lifecycle?.status;
  if (!reader || (status && status !== 'active' && status !== 'completed'))
    throw new Problem(409, 'Project file access unavailable');
  const path = relativeProjectFilePath(file.path, project.cwd);
  if (path === undefined || (file.download && !path)) throw new Problem(404, 'File unavailable');
  signal.throwIfAborted();
  const controller = new AbortController();
  let failure: Problem | undefined;
  const abort = () => controller.abort('SIGTERM');
  function cancel() {
    if (signal.reason instanceof Problem) failure ??= signal.reason;
    abort();
  }
  signal.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => {
    failure ??= new Problem(504, 'File read timed out');
    abort();
  }, projectFileTimeout);
  const stdin = new PassThrough();
  stdin.end();
  const chunks: Buffer[] = [];
  let size = 0;
  let stderr = 0;
  let started = false;
  let running = true;
  function start() {
    if (!started) out.start(200, fileDownloadHeaders(file.path));
    started = true;
  }
  try {
    const code = await driver.exec(project, reader, [file.download ? 'read' : 'list', path || '.'], {
      stdin, signal: controller.signal,
      async output(fd, bytes) {
        controller.signal.throwIfAborted();
        if (fd === 2) {
          if ((stderr += bytes.length) > projectFileStderrLimit)
            throw new Problem(502, 'Invalid file response');
          return;
        }
        if (!bytes.length) return;
        if ((size += bytes.length) > projectFileLimit)
          throw new Problem(413, 'File or directory exceeds limit');
        if (file.download) {
          start();
          await out.write(bytes, controller.signal);
        } else chunks.push(bytes);
      },
    });
    running = false;
    controller.signal.throwIfAborted();
    if (code === 3) throw new Problem(404, 'File unavailable');
    if (code === 4) throw new Problem(413, 'File or directory exceeds limit');
    if (code !== 0) throw new Problem(502, 'File read failed');
    if (file.download) return start();
    let entries;
    try {
      entries = JSON.parse(Buffer.concat(chunks, size).toString());
    } catch {
      throw new Problem(502, 'Invalid directory response');
    }
    if (!Array.isArray(entries)) throw new Problem(502, 'Invalid directory response');
    out.start(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    await out.write(Buffer.from(JSON.stringify(entries)), controller.signal);
  } catch (error) {
    if (running) abort();
    throw failure ?? (error instanceof Problem ? error : new Problem(502, 'File read failed'));
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    stdin.destroy();
  }
}

export async function streamHostProjectFile(channel: WebSocket, driver: Driver, project: Project,
  file: ProjectFile, controller: AbortController) {
  const body = new PassThrough();
  let started = false;
  function disconnected() {
    controller.abort();
    body.destroy();
  }
  channel.once('close', disconnected);
  body.once('end', sendBytes(channel, body));
  try {
    await readHostProjectFile(driver, project, file, {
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
