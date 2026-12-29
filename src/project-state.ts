import { closeSync, lstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { readPrivate } from './config.ts';
import { validName } from './transport.ts';

export type Job = 'create' | 'archive' | 'restore';
export type ProjectState = {
  name: string;
  cwd: string;
  commands: [string, string][];
  // No ownership is inferred from paths, names, or existing Box registrations.
  managed: boolean;
  identity?: string;
  completedAt?: number;
  archived?: boolean;
  job?: Job;
  failed?: boolean;
  snapshot?: unknown;
};

export function privateDatabase(path: string, purpose = 'lifecycle') {
  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077)
    throw Error(`Use an owner-only ${purpose} database (0600)`);
}

export async function openProjectState(
  root: string,
  device: string | undefined,
  archives: string,
  validate: (record: unknown) => ProjectState,
) {
  const { DatabaseSync } = await import('node:sqlite');
  const path = join(root, 'projects.sqlite');
  const lockPath = join(root, 'projects-owner.sqlite');
  privateDatabase(path);
  privateDatabase(lockPath);
  const db = new DatabaseSync(path);
  let lock: InstanceType<typeof DatabaseSync> | undefined;
  try {
    // Serialize Connector ownership without locking out device-local readers and writers.
    const ownerLock = lock = new DatabaseSync(lockPath);
    ownerLock.exec('BEGIN EXCLUSIVE');
    db.exec('PRAGMA busy_timeout = 1500; BEGIN IMMEDIATE');
    db.exec(`
      CREATE TABLE IF NOT EXISTS lifecycle (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        device TEXT NOT NULL,
        archives TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS projects (
        name TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK (json_valid(state))
      ) STRICT;
    `);
    const owner = db.prepare('SELECT device, archives FROM lifecycle WHERE singleton = 1').get();
    const rows = db.prepare('SELECT name, state FROM projects ORDER BY rowid').all();
    const upsert = db.prepare(`
      INSERT INTO projects (name, state) VALUES (?, ?)
      ON CONFLICT (name) DO UPDATE SET state = excluded.state
    `);
    const records = new Map<string, ProjectState>();
    function save(project: ProjectState) {
      upsert.run(project.name, JSON.stringify(project));
    }
    function load(value: unknown, name?: string) {
      const project = validate(value);
      if ((name !== undefined && project.name !== name) || records.has(project.name))
        throw Error('Invalid project manifest');
      // Persist the failed status without replaying any interrupted operation.
      const interrupted = project.job && !project.failed;
      if (interrupted) project.failed = true;
      if (!owner || interrupted) save(project);
      records.set(project.name, project);
    }
    function checkOwner(previousDevice: unknown, previousArchives: unknown) {
      if (!validName(previousDevice) || (device !== undefined && previousDevice !== device)) throw Error('Lifecycle directory belongs to another device');
      if (previousArchives !== undefined && previousArchives !== archives)
        throw Error('Archive location changed');
    }
    let ownerDevice = device ?? 'local';
    if (owner) {
      checkOwner(owner.device, owner.archives);
      for (const row of rows) load(JSON.parse(row.state as string), row.name as string);
    } else {
      if (rows.length) throw Error('Lifecycle database is missing its device identity');
      const contents = readPrivate(join(root, 'projects.json'));
      if (contents !== undefined) {
        let manifest;
        try {
          manifest = JSON.parse(contents);
        } catch {
          throw Error('Invalid project manifest');
        }
        if (!Array.isArray(manifest?.projects)) throw Error('Invalid project manifest');
        checkOwner(manifest.device, manifest.archives);
        ownerDevice = manifest.device;
        for (const value of manifest.projects) load(value);
      }
      // The metadata row is also the migration marker. Commit it together with every project.
      db.prepare('INSERT INTO lifecycle VALUES (1, ?, ?)').run(ownerDevice, archives);
    }
    db.exec('COMMIT');
    return {
      records,
      save,
      remove: (name: string) => db.prepare('DELETE FROM projects WHERE name = ?').run(name),
      close() {
        try { db.close(); }
        finally { ownerLock.close(); }
      },
    };
  } catch (error) {
    try {
      if (db.isTransaction) db.exec('ROLLBACK');
    } finally {
      try { db.close(); }
      finally { lock?.close(); }
    }
    if ((error as { errcode?: number }).errcode === 5)
      throw Error('Lifecycle directory is already in use by another Connector');
    throw error;
  }
}
