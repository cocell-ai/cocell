import { mkdirSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { lifecycleDir } from './config.ts';
import { DriverError, type IO, type Project } from './drivers/driver.ts';
import { privateDatabase } from './project-state.ts';
import { validName } from './transport.ts';

export const recentsCommand = 'cocell-recents';

type Recent = {
  id: string;
  target: string;
  cwd: string;
  agent: string;
  sid: string;
  title: string;
  created?: number;
  updated: number;
};

function sessionId(device: string, value: unknown) {
  if (typeof value !== 'string' || value.length > 6200) return;
  const [namespace, owner, agent, encodedSid, ...rest] = value.split('/');
  if (namespace !== 's' || owner !== device || !validName(agent) || !encodedSid || rest.length) return;
  try {
    const sid = decodeURIComponent(encodedSid);
    if (sid && sid.length <= 512 && encodeURIComponent(sid) === encodedSid) return { sid, agent };
  } catch {}
}

function validTime(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export async function execRecents(device: string, currentProjects: () => Iterable<Project> | Promise<Iterable<Project>>,
  args: string[], io: IO) {
  const invalid = () => new DriverError('Invalid recent-session request');
  if (io.tty || args.length !== 2 || args[1].length > 32768) throw invalid();
  const [operation, raw] = args;
  if (operation !== 'list' && operation !== 'find' && operation !== 'save') throw invalid();
  let input;
  try { input = JSON.parse(raw); } catch { throw invalid(); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid();
  const { DatabaseSync } = await import('node:sqlite');
  const projects = await currentProjects();
  io.signal.throwIfAborted();
  const projectsByTarget = new Map(Array.from(projects, (project) => [device + '/' + project.name, project]));
  function permitted(row: Pick<Recent, 'target' | 'cwd'>, allowCompleted = true) {
    const project = projectsByTarget.get(row.target);
    const status = project?.lifecycle?.status;
    return project?.cwd === row.cwd && (!status || status === 'active' || (allowCompleted && status === 'completed'));
  }
  if (!isAbsolute(lifecycleDir)) throw new DriverError('Recent-session database unavailable');
  mkdirSync(lifecycleDir, { recursive: true, mode: 0o700 });
  const owner = statSync(lifecycleDir);
  if (owner.uid !== process.getuid?.() || owner.mode & 0o077)
    throw new DriverError('Recent-session database directory must be private');
  const file = join(lifecycleDir, 'projects.sqlite');
  privateDatabase(file);
  const db = new DatabaseSync(file);
  let result: object;
  try {
    db.exec(`
      PRAGMA busy_timeout = 1500;
      CREATE TABLE IF NOT EXISTS web_recent_sessions (
        id TEXT PRIMARY KEY,
        target TEXT NOT NULL,
        cwd TEXT NOT NULL,
        agent TEXT NOT NULL,
        sid TEXT NOT NULL,
        title TEXT NOT NULL,
        created INTEGER NOT NULL,
        updated INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS web_recents_by_update ON web_recent_sessions (updated DESC, id);
      CREATE INDEX IF NOT EXISTS web_recents_by_creation ON web_recent_sessions (created DESC, id);
    `);
    const find = (id: unknown) => {
      if (!sessionId(device, id)) throw invalid();
      const row = db.prepare('SELECT * FROM web_recent_sessions WHERE id = ?').get(id as string) as Recent | undefined;
      const parsed = sessionId(device, row?.id);
      return row && parsed && parsed.sid === row.sid && permitted(row) ? { ...row, agent: parsed.agent } : undefined;
    };
    if (operation === 'find') {
      result = { row: find(input.id) };
    } else if (operation === 'list') {
      const { sort, limit, selected } = input;
      if ((sort !== 'created' && sort !== 'updated') || !Number.isSafeInteger(limit) || limit < 1 || limit > 4096)
        throw invalid();
      const visible = Array.from(projectsByTarget, ([target, { cwd }]) => ({ target, cwd }))
        .filter((entry) => permitted(entry, false));
      const hasProjectState = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'projects'").get();
      const compatibleLifecycle = hasProjectState ? `
        LEFT JOIN projects AS p ON p.name = substr(r.target, instr(r.target, '/') + 1)
          AND json_extract(p.state, '$.cwd') = r.cwd
        WHERE json_extract(p.state, '$.completedAt') IS NULL
          AND coalesce(json_extract(p.state, '$.archived'), 0) = 0` : '';
      const rows = db.prepare(`
        SELECT r.* FROM web_recent_sessions AS r
        JOIN json_each(?) AS visible
          ON r.target = json_extract(visible.value, '$.target') AND r.cwd = json_extract(visible.value, '$.cwd')
        ${compatibleLifecycle}
        ORDER BY r.${sort} DESC, r.id LIMIT ?
      `).all(JSON.stringify(visible), limit + 1);
      const visibleRows = (rows as Recent[]).flatMap((row) => {
        const parsed = sessionId(device, row.id);
        return parsed && parsed.sid === row.sid ? [{ ...row, agent: parsed.agent }] : [];
      });
      result = { rows: visibleRows.slice(0, limit), more: rows.length > limit,
        row: selected === undefined ? undefined : find(selected) };
    } else {
      const row = input.row as Recent | undefined;
      if (!row || typeof row !== 'object' || typeof row.sid !== 'string' ||
          sessionId(device, row.id)?.sid !== row.sid || sessionId(device, row.id)?.agent !== row.agent ||
          typeof row.target !== 'string' ||
          typeof row.cwd !== 'string' || !validName(row.agent) ||
          typeof row.title !== 'string' || row.title.length > 4096 ||
          !validTime(row.updated) || (row.created !== undefined && !validTime(row.created))) throw invalid();
      if (!permitted(row)) throw new DriverError('Recent session project unavailable');
      const saved = db.prepare(`
        INSERT INTO web_recent_sessions (id,target,cwd,agent,sid,title,created,updated)
        VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT (id) DO UPDATE SET
          title = CASE WHEN excluded.updated >= web_recent_sessions.updated OR web_recent_sessions.title = ''
            THEN coalesce(nullif(excluded.title, ''), web_recent_sessions.title) ELSE web_recent_sessions.title END,
          agent = excluded.agent,
          created = min(excluded.created, web_recent_sessions.created),
          updated = max(excluded.updated, web_recent_sessions.updated)
        WHERE excluded.target = web_recent_sessions.target AND excluded.cwd = web_recent_sessions.cwd
          AND excluded.sid = web_recent_sessions.sid
      `).run(row.id, row.target, row.cwd, row.agent, row.sid, row.title, row.created ?? row.updated, row.updated);
      if (!saved.changes) throw new DriverError('Native session is already bound to another project');
      result = {};
    }
  } finally {
    db.close();
  }
  const data = Buffer.from(JSON.stringify(result));
  for (let offset = 0; offset < data.length; offset += 65536) {
    io.signal.throwIfAborted();
    await io.output(1, data.subarray(offset, offset + 65536));
  }
  return 0;
}
