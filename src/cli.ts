#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { jobHelp } from './job-help.ts';

const clientHelp = `Start cocell connector to use the CLI. For remote operations, run cocell login --server URL.
Use a device token for its permitted scope or a Web token for global administration.`;
const help = new Map([
  [
    'login',
    `cocell login --server URL [--token -] [--insecure]

Enter a Web or Device token via hidden prompt or stdin. Replaces client.env after verification.
--insecure saves permission to use HTTP/WS for this login on a trusted network.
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
    `cocell serve [--insecure]

Set COCELL_WEB_TOKEN and COCELL_DATABASE_URL. Use sqlite:///absolute/path/core.sqlite
in a private directory for one server, or initialize PostgreSQL with sql/schema.sql.
For browser pairing, set COCELL_PAIRING_WEB_ORIGIN and, on PostgreSQL, apply sql/device-pairings.sql.
--insecure or COCELL_INSECURE=true enables plaintext pairing on a shared Web/Server address
and disables port previews. Use only on a trusted network.
Default listener: 127.0.0.1:7310 (COCELL_BIND, COCELL_PORT).`,
  ],
  [
    'connector',
    `cocell connector [--server URL] [--pair | --token -] [--background] [--insecure] [--preview-ports|--no-preview-ports]
cocell connector --config CONFIG.json [--insecure]

Provides discovery and remote command execution.
Run without arguments to use the local Connector and any saved Server registration.
Use --server URL --pair to register a device or --server URL --token - to read an existing device token.
--insecure permits plaintext HTTP/WS on a trusted network and disables port previews.
Saved registrations remember this choice. HTTPS/WSS still verify certificates.
--background enables cocell-connector.service on Linux user systemd.
An explicit CONFIG.json uses COCELL_DEVICE_TOKEN and its own project list.
Host port preview connects to this device's 127.0.0.1 and is enabled by default.
Register device commands and project directories to make them available remotely.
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
Managed workspaces default to ~/.cocell/workspaces. Set COCELL_WORKSPACES_DIR to an absolute, private directory for new projects.
Managed projects use the built-in pwd alias and the device's configured commands.
Completed projects archive automatically after 24 hours. Use archive to archive immediately.
Archive changes registration status and retains project files. Restore requires the directory to exist.

Register existing Host directories. Changes reload automatically.
Registered Host projects support built-in file preview on Linux and WSL.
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
  ['manager', `cocell manager enable [--files] [--terminal]
cocell manager disable

Managed Linux installations enable maintenance for the Web administrator by default.
Use disable to opt out across upgrades. Enable resets file and terminal access to the flags supplied.
Run cocell restart after changing the registration. Disabling leaves scheduled updates in place.`],
  ['update', `cocell update [RELEASE_SHA]

Install the latest published CLI or switch to a specific release using its full 40-character SHA.
Run cocell restart when the Connector is idle.`],
  ['restart', `cocell restart

Restart the local Connector managed by Linux user systemd.`],
  ['workspace', `cocell workspace weekly enable|disable|status

Manage weekly workspaces on the running local Connector. Weeks start Monday in Asia/Shanghai.`],
  ['job', jobHelp],
]);
const usage =
  [...help.values()].map((text) => text.split('\n\n')[0]).join('\n') +
  '\nStart cocell connector before running local CLI operations.' +
  '\ncocell --version\nRun cocell COMMAND --help for details.';

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help') return console.log(usage);
  if (command === '--version' && !args.length) {
    const file = new URL('../package.json', import.meta.url);
    const build = new URL('./build.json', import.meta.url);
    const revision = existsSync(build) ? JSON.parse(readFileSync(build, 'utf8')).revision : 'local';
    return console.log(JSON.parse(readFileSync(file, 'utf8')).version + '+' + revision);
  }
  if (args.length === 1 && args[0] === '--help' && help.has(command))
    return console.log(help.get(command));
  if (command === 'serve' && (!args.length || (args.length === 1 && args[0] === '--insecure')))
    return (await import('./server.ts')).serve(args.length ? true : undefined);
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
  if (command === 'connector') return (await import('./connector-command.ts')).connector(args);
  if (command === 'manager') return (await import('./manager/main.ts')).manager(args);
  if (command === 'update' && args.length <= 1) return (await import('./cli-update.ts')).updateCli(args[0]);
  if (command === 'restart' && !args.length) return (await import('./device.ts')).restartConnector();
  if (command === 'workspace' && args.length === 2 && args[0] === 'weekly' &&
      ['enable', 'disable', 'status'].includes(args[1])) {
    const socket = (await import('./local-socket.ts')).localClientSocket();
    const { daemonApi } = await import('./api.ts');
    const endpoint = 'local/workspace/weekly';
    const status = args[1] === 'status' ? await daemonApi(socket, endpoint)
      : await daemonApi(socket, endpoint, 'POST', { enabled: args[1] === 'enable' });
    console.log(JSON.stringify(status, null, 2));
    return;
  }
  if (command === 'job') return (await import('./job-cli.ts')).jobs(args);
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
