import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { PassThrough } from 'node:stream';
import { WebSocket } from 'ws';
import type { Driver, Project } from './drivers/driver.ts';
import { workspacesDir } from './config.ts';
import { deviceAcpTarget, validName } from './transport.ts';

const maxMessageBytes = 16 << 20;

export function acpCommands(project: Project, device?: ReadonlyMap<string, string>) {
  const status = project.lifecycle?.status;
  if (status && status !== 'active' && status !== 'completed') return new Map<string, string>();
  const mappings = new Map(device);
  for (const [name, path] of project.commands) mappings.set(name, path);
  return new Map([...mappings].filter(([name, path]) =>
    validName(name) && /^(?:acp|[\w.-]+-acp)$/.test(name) && isAbsolute(path) && !path.includes('\0'),
  ));
}

export function deviceAcpWorkspace(device?: ReadonlyMap<string, string>, create = false): Project | undefined {
  if (!device?.size || !isAbsolute(workspacesDir)) return;
  const workspace: Project = { name: deviceAcpTarget, cwd: workspacesDir, commands: new Map() };
  workspace.commands = acpCommands(workspace, device);
  if (!workspace.commands.size) return;
  try {
    if (create) mkdirSync(workspacesDir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(workspacesDir);
    if (stat.isDirectory() && stat.uid === process.getuid?.() && !(stat.mode & 0o077) &&
        realpathSync(workspacesDir) === workspacesDir) return workspace;
  } catch {
    // An unavailable default directory does not withdraw registered projects.
  }
}

export async function launchAcp(socket: WebSocket, driver: Driver, project: Project, path: string, sendReady = true) {
  const abort = new AbortController();
  const stdin = new PassThrough();
  let pending: Buffer[] = [];
  let pendingLength = 0;
  function stop() {
    abort.abort('SIGTERM');
    stdin.destroy();
  }
  socket.once('close', stop);
  socket.on('message', (data: Buffer, binary) => {
    if (binary || data.length > maxMessageBytes) return socket.close(1003, 'Expected ACP text');
    // JSON can contain formatting newlines in a WebSocket frame. stdio uses one line per message.
    let message = data.toString('utf8');
    if (/[\r\n]/.test(message)) {
      try { message = JSON.stringify(JSON.parse(message)); }
      catch { return socket.close(1007, 'Invalid ACP message'); }
    }
    if (!stdin.write(message + '\n')) {
      socket.pause();
      stdin.once('drain', () => { if (socket.readyState === WebSocket.OPEN) socket.resume(); });
    }
  });
  async function output(fd: 1 | 2, chunk: Buffer) {
    if (fd !== 1 || socket.readyState !== WebSocket.OPEN) return;
    let offset = 0;
    while (offset < chunk.length) {
      const end = chunk.indexOf(10, offset);
      const next = end < 0 ? chunk.length : end;
      if (pendingLength + next - offset > maxMessageBytes) {
        stop();
        socket.close(1009, 'ACP message too large');
        return;
      }
      const piece = chunk.subarray(offset, next);
      if (end < 0) {
        pending.push(piece);
        pendingLength += piece.length;
        return;
      }
      const line = pending.length ? Buffer.concat([...pending, piece], pendingLength + piece.length) : piece;
      pending = [];
      pendingLength = 0;
      offset = end + 1;
      const frame = line.toString('utf8').trimEnd();
      if (frame) {
        await new Promise<void>((resolve) => socket.send(frame, { binary: false }, (error) => {
          if (error) socket.terminate();
          resolve();
        }));
        if (socket.readyState !== WebSocket.OPEN) return;
      }
    }
  }
  if (sendReady) socket.send('ready', (error) => { if (error) socket.terminate(); });
  let code = 1;
  try { code = await driver.exec(project, path, [], { stdin, output, signal: abort.signal }); }
  catch { stop(); }
  finally {
    socket.off('close', stop);
    stdin.destroy();
  }
  if (socket.readyState === WebSocket.OPEN)
    socket.close(code === 0 && !pendingLength ? 1000 : 1011, 'ACP agent exited');
}
