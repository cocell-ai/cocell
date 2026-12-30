import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { configDir, readPrivate, workspacesDir, writePrivate } from './config.ts';
import { registerProject, setWorkspaceRegistration } from './device.ts';
import { statPath } from './local-socket.ts';

const settings = join(configDir, 'weekly-workspace.json');
const root = join(workspacesDir, '.weekly');
const weekName = /^week-\d{4}-w\d{2}$/;
const day = 86_400_000;
const calendar = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai',
  year: 'numeric', month: '2-digit', day: '2-digit' });

function nameOfWeek(date: number) {
  const thursday = new Date(date);
  thursday.setUTCDate(thursday.getUTCDate() + 3 - (thursday.getUTCDay() + 6) % 7);
  const year = thursday.getUTCFullYear();
  const week = 1 + Math.floor((thursday.getTime() - Date.UTC(year, 0, 1)) / (7 * day));
  return `week-${year}-w${String(week).padStart(2, '0')}`;
}

function privateDirectory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || realpathSync(path) !== path)
    throw Error('Weekly workspaces require private, real directories');
}

function updateLink(name: string, target: string) {
  const path = join(root, name);
  const stat = statPath(path);
  if (stat) {
    const previous = stat.isSymbolicLink() && stat.uid === process.getuid?.() ? readlinkSync(path) : '';
    if (!weekName.test(previous)) throw Error(`Refusing to replace ${name} in the weekly workspace directory`);
    if (previous === target) return;
  }
  const temporary = join(root, '.' + randomUUID());
  symlinkSync(target, temporary);
  try {
    renameSync(temporary, path);
  } finally {
    if (statPath(temporary)) unlinkSync(temporary);
  }
}

export function weeklyWorkspace() {
  const stored = readPrivate(settings);
  let enabled = stored === undefined ? false : JSON.parse(stored).enabled === true;
  let current: string | undefined;
  let previous: string | undefined;
  let error: string | undefined;
  let nextCheck = 0;

  function sync(now: number) {
    const date = Date.parse(calendar.format(now) + 'T00:00:00Z');
    const next = nameOfWeek(date);
    if (next === current) return;
    const before = nameOfWeek(date - 7 * day);
    privateDirectory(root);
    for (const [alias, name] of [['pre-week', before], ['cur-week', next]]) {
      const directory = join(root, name);
      privateDirectory(directory);
      updateLink(alias, name);
      registerProject({ name: alias, cwd: join(root, alias) }, { name, cwd: directory });
      // Earlier releases registered the directory separately. Keep those IDs available for existing conversations.
      setWorkspaceRegistration(name, directory, true, now);
    }
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !weekName.test(entry.name) || entry.name >= before) continue;
      const cwd = join(root, entry.name);
      registerProject({ name: entry.name, cwd });
      setWorkspaceRegistration(entry.name, cwd, false, now);
    }
    current = next;
    previous = before;
  }

  const status = () => ({ enabled, current, previous, error });
  return {
    status,
    set(value: boolean) {
      if (value) {
        current = undefined;
        sync(Date.now());
      }
      writePrivate(settings, JSON.stringify({ enabled: value }) + '\n');
      enabled = value;
      error = undefined;
      nextCheck = 0;
      return status();
    },
    refresh() {
      const now = Date.now();
      if (!enabled || now < nextCheck) return;
      nextCheck = now + 60_000;
      try {
        sync(now);
        error = undefined;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : 'Weekly workspace update failed';
        if (error !== message) console.warn('Weekly workspace update failed:', message);
        error = message;
      }
    },
  };
}
