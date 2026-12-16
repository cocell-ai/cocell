import { randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { token, validName, validToken } from './transport.ts';

interface Project {
  cwd: string;
  commands: string[];
}

interface Device {
  socket: WebSocket;
  projects: Map<string, Project>;
  clients: Set<WebSocket>;
}

function deviceTokens(operator: string) {
  const invalid = new Error(
    'Set COCELL_DEVICE_TOKENS to a JSON object of device names and distinct tokens',
  );
  let config;
  try {
    config = JSON.parse(process.env.COCELL_DEVICE_TOKENS ?? '');
  } catch {
    throw invalid;
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw invalid;
  const tokens = new Map<string, string>();
  const used = new Set([operator]);
  for (const [device, value] of Object.entries(config)) {
    if (!validName(device) || !validToken(value) || used.has(value)) throw invalid;
    tokens.set(device, value);
    used.add(value);
  }
  if (!tokens.size) throw invalid;
  return tokens;
}

function parseProjects(raw: string) {
  let items;
  try {
    items = JSON.parse(raw);
  } catch {
    return;
  }
  if (!Array.isArray(items)) return;
  const projects = new Map<string, Project>();
  for (const item of items) {
    if (
      !validName(item?.name) ||
      projects.has(item.name) ||
      typeof item.cwd !== 'string' ||
      !item.cwd ||
      !Array.isArray(item.commands) ||
      !item.commands.length ||
      !item.commands.every(validName) ||
      new Set(item.commands).size !== item.commands.length
    )
      return;
    projects.set(item.name, { cwd: item.cwd, commands: item.commands });
  }
  return projects;
}

export function serve() {
  const operator = token();
  const credentials = deviceTokens(operator);
  const devices = new Map<string, Device>();
  const waiting = new Map<string, { device: Device; client: WebSocket }>();
  const server = new WebSocketServer({
    host: process.env.COCELL_BIND ?? '127.0.0.1',
    port: Number(process.env.COCELL_PORT ?? 7310),
    maxPayload: 16 << 20,
    verifyClient: ({ req }: { req: import('node:http').IncomingMessage }) => {
      if (req.headers.origin !== undefined || !req.url?.startsWith('/')) return false;
      const parts = req.url.slice(1).split('/');
      if (!parts.every(validName)) return false;
      const [route, id] = parts;
      const cli =
        (route === 'list' && parts.length === 1) || (route === 'open' && parts.length === 4);
      const connector =
        (route === 'register' && parts.length === 2) || (route === 'attach' && parts.length === 3);
      const expected = cli ? operator : connector ? credentials.get(id) : undefined;
      return expected !== undefined && req.headers.authorization === 'Bearer ' + expected;
    },
  });

  const alive = new WeakSet<WebSocket>();
  const heartbeat = setInterval(() => {
    for (const socket of server.clients) {
      if (!alive.delete(socket)) socket.terminate();
      else socket.ping();
    }
  }, 15000);
  server.on('close', () => clearInterval(heartbeat));
  server.on('connection', (socket, req) => {
    socket.on('error', () => socket.terminate());
    alive.add(socket);
    socket.on('pong', () => alive.add(socket));
    const [, route, id, target, name] = req.url!.split('/');
    if (route === 'list') {
      const items = Array.from(devices, ([device, host]) =>
        Array.from(host.projects, ([project, info]) => ({ device, project, ...info })),
      ).flat();
      socket.send(JSON.stringify(items));
      return socket.close();
    }
    if (route === 'register') {
      const timer = setTimeout(() => socket.terminate(), 15000);
      socket.once('close', () => clearTimeout(timer));
      socket.on('message', (raw, binary) => {
        clearTimeout(timer);
        const projects = !binary && parseProjects(raw.toString());
        const current = devices.get(id);
        if (!projects || (current && current.socket !== socket))
          return socket.close(1008, 'Invalid projects or duplicate device');
        if (current) {
          current.projects = projects;
          return;
        }
        const device: Device = { socket, projects, clients: new Set() };
        devices.set(id, device);
        socket.once('close', () => {
          devices.delete(id);
          for (const client of device.clients) client.terminate();
        });
      });
      return;
    }
    if (route === 'open') {
      const project = target;
      const device = devices.get(id);
      if (!device?.projects.get(project)?.commands.includes(name))
        return socket.close(1008, 'Unknown device, project or command');
      const ticket = randomUUID();
      waiting.set(ticket, { device, client: socket });
      device.clients.add(socket);
      const timeout = setTimeout(() => {
        if (waiting.delete(ticket)) socket.close(1011, 'Command connection timed out');
      }, 10000);
      socket.once('close', () => {
        clearTimeout(timeout);
        waiting.delete(ticket);
        device.clients.delete(socket);
      });
      device.socket.send(JSON.stringify({ ticket, project, name }));
      return;
    }
    // An attach must come from the device registration that received the ticket.
    const ticket = target;
    const pending = waiting.get(ticket);
    if (
      !pending ||
      pending.device !== devices.get(id) ||
      pending.client.readyState !== WebSocket.OPEN
    )
      return socket.close(1008, 'Unknown ticket');
    waiting.delete(ticket);
    relay(pending.client, socket);
    relay(socket, pending.client);
    pending.client.send('ready');
  });
}

// Preserve message boundaries and frame types without interpreting the payload.
function relay(source: WebSocket, destination: WebSocket) {
  source.on('message', (data, binary) => {
    source.pause();
    destination.send(data, { binary }, (error) => {
      if (error) source.terminate();
      else source.resume();
    });
  });
  source.once('close', () => destination.close());
}
