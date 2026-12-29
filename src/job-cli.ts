import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { openExec } from './client.ts';
import { configDir } from './config.ts';
import { jobHelp } from './job-help.ts';
import { nextCron, openJobs, type Outcome, type Run, type Schedule } from './job-store.ts';
import { localClientSocket } from './local-socket.ts';
import { validName } from './transport.ts';

const outputLimit = 256 * 1024;
const jsonOption = { json: { type: 'boolean' } } as const;

function cronQuote(value: string) {
  if (/[\x00-\x1f\x7f%]/.test(value)) throw Error('Unsupported character in the CoCell cron install path');
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function registerCron() {
  if (process.platform !== 'linux') throw Error('CoCell jobs require Linux cron');
  const args = [
    'env', 'HOME=' + homedir(), 'XDG_CONFIG_HOME=' + (process.env.XDG_CONFIG_HOME ?? ''),
    process.execPath, '--disable-warning=ExperimentalWarning', resolve(process.argv[1]), 'job', 'tick',
  ].map(cronQuote);
  const marker = '# cocell jobs ' + Buffer.from(configDir).toString('base64url');
  const entry = '* * * * * ' + args.join(' ') + ' ' + marker;
  const options = { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, timeout: 3000 } as const;
  const current = spawnSync('crontab', ['-l'], options);
  if (current.error) throw Error('Cannot read crontab: ' + current.error.message);
  if (current.status !== 0 && !(current.status === 1 && /^no crontab for [^\r\n]+\s*$/.test(current.stderr)))
    throw Error('Cannot read the current user crontab');
  const existing = current.stdout;
  const lines = existing.split('\n');
  const previous = lines.filter((line) => line.startsWith('* * * * * ') && line.endsWith(' ' + marker));
  if (previous.length === 1 && previous[0] === entry) return;
  const kept = lines.filter((line) => !previous.includes(line)).join('\n');
  const install = spawnSync('crontab', ['-'], {
    ...options, input: entry + '\n' + kept + (kept && !kept.endsWith('\n') ? '\n' : ''),
  });
  if (install.error || install.status !== 0) throw Error('Cannot install the CoCell entry in the current user crontab');
}

function onceAt(value: string, now: number) {
  const format = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;
  const offset = format.exec(value)?.[1];
  const time = Date.parse(value);
  if (!offset || !Number.isFinite(time))
    throw Error('--at requires an RFC 3339 time with an explicit time zone, such as 2026-12-30T09:00:00+08:00');
  const minutes = offset === 'Z' ? 0
    : (offset[0] === '-' ? -1 : 1) * (Number(offset.slice(1, 3)) * 60 + Number(offset.slice(4)));
  if (new Date(time + minutes * 60000).toISOString().slice(0, 19) !== value.slice(0, 19))
    throw Error('--at is not a valid calendar date');
  if (time <= now) throw Error('--at must be in the future');
  return time;
}

function timeoutSeconds(value: string) {
  const match = /^(\d+)([smh]?)$/.exec(value);
  const multipliers: Record<string, number> = { '': 1, s: 1, m: 60, h: 3600 };
  const seconds = match ? Number(match[1]) * multipliers[match[2]] : 0;
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 86400)
    throw Error('--timeout must be between 1s and 24h');
  return seconds;
}

function parseCreate(args: string[]) {
  const separator = args.indexOf('--');
  if (separator === -1) throw Error(jobHelp);
  const argv = args.slice(separator + 1);
  const { values, positionals } = parseArgs({
    args: args.slice(0, separator), allowPositionals: true,
    options: {
      at: { type: 'string' }, cron: { type: 'string' }, timezone: { type: 'string' },
      name: { type: 'string' }, timeout: { type: 'string', default: '30m' }, ...jsonOption,
    },
  });
  const [target] = positionals;
  const parts = target?.split('/');
  if (positionals.length !== 1 || parts?.length !== 2 || !parts.every(validName) || !validName(argv[0]))
    throw Error('Expected DEVICE/PROJECT -- COMMAND [ARG ...]');
  if ((values.at === undefined) === (values.cron === undefined)) throw Error('Choose either --at or --cron');
  if (values.timezone !== undefined && values.cron === undefined) throw Error('--timezone requires --cron');
  if (values.name !== undefined && (!values.name.trim() || /[\x00-\x1f\x7f]/.test(values.name)))
    throw Error('Expected a nonempty, single-line job name');
  const now = Date.now();
  let schedule: Schedule;
  let next: number;
  if (values.at !== undefined) {
    next = onceAt(values.at, now);
    schedule = { at: new Date(next).toISOString() };
  } else {
    const cron = values.cron!.trim();
    if (cron.split(/\s+/).length !== 5 || /\bH\b/i.test(cron))
      throw Error('--cron requires a five-field cron expression');
    const timezone = values.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    // Validate the time zone and expression before persisting either.
    new Intl.DateTimeFormat('en', { timeZone: timezone });
    schedule = { cron, timezone };
    next = nextCron(schedule, now);
  }
  const spec = { target, argv, schedule, name: values.name, timeoutSeconds: timeoutSeconds(values.timeout) };
  return { spec, next, json: values.json };
}

async function execute(run: Run): Promise<Outcome> {
  const chunks: Buffer[] = [];
  let length = 0;
  let truncated = false;
  function append(chunk: Buffer) {
    const remaining = outputLimit - length;
    if (chunk.length > remaining) truncated = true;
    if (remaining <= 0) return;
    const kept = Buffer.from(chunk.subarray(0, remaining));
    chunks.push(kept);
    length += kept.length;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(Error('Job exceeded its timeout')), run.timeoutSeconds * 1000);
  let status: Outcome['status'] = 'failed';
  let exitCode: number | null = null;
  try {
    const [command, ...args] = run.argv;
    const exec = openExec(run.target, command, args, controller.signal, localClientSocket());
    exec.stdout.on('data', append);
    exec.stderr.on('data', append);
    exec.stdin.end();
    exitCode = await exec.done;
    status = exitCode === 0 ? 'succeeded' : 'failed';
  } catch (error) {
    status = controller.signal.aborted ? 'timed_out' : 'failed';
    const cause = controller.signal.reason ?? error;
    append(Buffer.from('\nCoCell: ' + (cause instanceof Error ? cause.message : 'Job execution failed') + '\n'));
  } finally {
    clearTimeout(timer);
  }
  return { status, exitCode, output: Buffer.concat(chunks, length), truncated };
}

export async function jobs(args: string[]) {
  const [action, ...rest] = args;
  if (!action || (rest.length === 1 && rest[0] === '--help')) {
    console.log(jobHelp);
    return;
  }
  if (action === 'create') {
    const { spec, next, json } = parseCreate(rest);
    const store = await openJobs();
    try {
      const job = store.create(spec, next, registerCron);
      console.log(json ? JSON.stringify(job) : `${job.id}  ${job.nextRunAt}  ${job.target}`);
    } finally {
      store.close();
    }
    return;
  }

  if (!['list', 'get', 'logs', 'cancel', 'tick'].includes(action)) throw Error(jobHelp);
  const { values, positionals } = parseArgs({
    args: rest, allowPositionals: true,
    options: action === 'logs' ? { run: { type: 'string' } }
      : action === 'list' || action === 'get' ? jsonOption : {},
  });
  const [id] = positionals;
  if (positionals.length !== (['get', 'logs', 'cancel'].includes(action) ? 1 : 0)) throw Error(jobHelp);
  const store = await openJobs();
  try {
    switch (action) {
      case 'tick': {
        const finished = await Promise.allSettled(store.claim(Date.now()).map(async (run) =>
          store.finish(run, await execute(run))));
        const failed = finished.find((result) => result.status === 'rejected');
        if (failed) throw failed.reason;
        break;
      }
      case 'list': {
        const entries = store.list();
        if (values.json) console.log(JSON.stringify(entries));
        else for (const job of entries) console.log(
          `${job.id}  ${job.target}  ${job.nextRunAt ?? (job.canceled ? 'canceled' : job.lastRun?.status ?? '-')}  ${job.name ?? ''}`.trimEnd(),
        );
        break;
      }
      case 'get':
        console.log(JSON.stringify(store.get(id), null, values.json ? undefined : 2));
        break;
      case 'logs': {
        const { output, truncated } = store.logs(id, typeof values.run === 'string' ? values.run : undefined);
        if (output) process.stdout.write(output);
        if (truncated) process.stderr.write('\nJob output was truncated.\n');
        break;
      }
      case 'cancel':
        store.cancel(id);
        console.log(id);
        break;
    }
  } finally {
    store.close();
  }
}
