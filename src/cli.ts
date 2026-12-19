#!/usr/bin/env node
import { readFileSync } from 'node:fs';

const clientHelp = `Start cocelld to use the CLI. For remote operations, run cocell login --server URL.
Use a device token for its permitted scope or a Web token for global administration.`;
const help = new Map([
  [
    'login',
    `cocell login --server URL [--token -]

Enter a Web or Device token via hidden prompt or stdin. Replaces client.env after verification.
Set both COCELL_CLIENT_CERT and COCELL_CLIENT_KEY when mutual TLS is required.`,
  ],
  [
    'whoami',
    `cocell whoami

${clientHelp}`,
  ],
  [
    'device',
    `cocell device list
cocell device create NAME [--role normal|admin] [--out NEW_FILE]
cocell device update NAME --role normal|admin
cocell device rotate NAME [--out NEW_FILE]
cocell device revoke NAME

Admin only for changes. Create and rotate return a token once. Use --out for a private file.
Rotation reactivates a revoked device. ${clientHelp}`,
  ],
  [
    'serve',
    `cocell serve

Set COCELL_WEB_TOKEN and COCELL_DATABASE_URL. Initialize PostgreSQL with sql/schema.sql.
For browser pairing, apply sql/device-pairings.sql and set COCELL_PAIRING_WEB_ORIGIN.
Default listener: 127.0.0.1:7310 (COCELL_BIND, COCELL_PORT).`,
  ],
  [
    'connect',
    `cocell connect [--server URL] [--token TOKEN|-] [--background] [--preview-ports|--no-preview-ports]
cocell connect [--driver host|cellbox] CONFIG.json

connect  Supply --server URL to pair a new device in the Web UI, or --token - to read an existing device token.
The Server resolves the device ID from its token. After device login, connect can reuse that token.
With no URL override, use the address and TLS paths from client.env when available.
--background saves private device settings and enables the Linux systemd user service.
An explicit CONFIG.json uses COCELL_DEVICE_TOKEN and its own project list.
Host port preview connects to this device's 127.0.0.1 and is enabled by default.
Use --no-preview-ports or top-level previewPorts: false to disable it on the next Connector start.
Project processes inherit the device token and client TLS paths for same-device list and exec.
Host CONFIG.json (default)
{
  "projects": [
    { "name": "app", "cwd": "./app", "commands": [{ "name": "pwd", "path": "/bin/pwd" }] },
    { "name": "api", "cwd": "./api", "commands": [{ "name": "cat", "path": "/bin/cat" }] }
  ]
}
Relative directories resolve from the Connector's working directory.`,
  ],
  [
    'project',
    `cocell project add DIR [--name NAME] [--command NAME=/absolute/path ...]
cocell project remove NAME
cocell project create|inspect|complete|archive|restore DEVICE/NAME

Normal devices manage their own projects. Admin devices and Web credentials can manage all.
Use local/NAME for the Host Connector on this machine.
Set COCELL_PROJECT_DIR to an absolute, private persistent directory on the Connector.
COCELL_ARCHIVE_DIR may point to an existing private backup mount (default PROJECT_DIR/archives).
Use COCELL_PROJECT_TEMPLATE to inherit an existing project's commands (default pwd).
Use --driver cellbox and set COCELL_PROJECT_REVISION for managed Cellbox projects.
Completion archives idle projects after 24 hours. Archive runs early after completion.
Only created projects release storage. Restore reactivates an archived or completed project.

Register existing Host directories. Changes reload automatically.
The default alias is pwd. Explicit aliases replace the default. PATH commands remain available.
Removing a registration leaves files intact.`,
  ],
  [
    'list',
    `cocell list

Print online projects as JSON.
${clientHelp}`,
  ],
  [
    'file',
    `cocell file list DEVICE/PROJECT [PATH]
cocell file download DEVICE/PROJECT PATH

Use paths relative to the project. List writes JSON. Download writes file bytes to stdout.`,
  ],
  [
    'exec',
    `cocell exec [-it] DEVICE/PROJECT -- COMMAND [ARG ...]

Use a device/project returned by cocell list. Pass separate arguments.
Use local/PROJECT for the Host Connector registered on this machine with the current Server.
Configured command aliases take priority over executables on the Connector PATH.
-it requests a Host PTY with interactive stdin and merged output. Requires a local terminal.
Example: cocell exec laptop/app -- pwd
${clientHelp}`,
  ],
]);
const usage =
  [...help.values()].map((text) => text.split('\n\n')[0]).join('\n') +
  '\nStart cocelld before running CLI operations.' +
  '\ncocell --version\nRun cocell COMMAND --help for details.';

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help') return console.log(usage);
  if (command === '--version' && !args.length) {
    const file = new URL('../package.json', import.meta.url);
    return console.log(JSON.parse(readFileSync(file, 'utf8')).version);
  }
  if (args.length === 1 && args[0] === '--help' && help.has(command))
    return console.log(help.get(command));
  if (command === 'serve' && !args.length) return (await import('./server.ts')).serve();
  if (
    ['device', 'login', 'whoami', 'list', 'file'].includes(command) ||
    (command === 'project' &&
      ['create', 'complete', 'archive', 'restore', 'inspect'].includes(args[0]))
  ) {
    const socketPath = (await import('./local-socket.ts')).localClientSocket();
    return (await import('./manage-cli.ts')).manage(command, args, socketPath);
  }
  if (command === 'project' && args[0] === 'register') args[0] = 'add';
  if (command === 'project')
    return (await import('./device.ts')).project(args, (await import('./local-socket.ts')).localClientSocket());
  if (
    command === 'connect' &&
    (!args.length || (args[0].startsWith('-') && args[0] !== '--driver'))
  )
    return (await import('./device.ts')).device(args);
  if (command === 'connect' && args.length === 1)
    return (await import('./connector.ts')).connect(args[0]);
  if (command === 'connect' && args.length === 3 && args[0] === '--driver')
    return (await import('./connector.ts')).connect(args[2], args[1]);
  if (command === 'exec') {
    const tty = args[0] === '-it';
    if (tty) args.shift();
    if (args[1] === '--' && args[2]) {
      const socketPath = (await import('./local-socket.ts')).localClientSocket();
      return (await import('./client.ts')).exec(args[0], args[2], args.slice(3), tty, socketPath);
    }
  }
  throw new Error(help.get(command) ?? usage);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
