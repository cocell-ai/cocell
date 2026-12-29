import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { CronExpressionParser } from 'cron-parser';
import type { DatabaseSync } from 'node:sqlite';
import { configDir } from './config.ts';
import { privateDatabase } from './project-state.ts';

export type Schedule = { at: string } | { cron: string; timezone: string };
type JobSpec = { name?: string; target: string; argv: string[]; schedule: Schedule; timeoutSeconds: number };
type Job = JobSpec & { id: string; next: number | null; canceled: boolean };
export type Run = JobSpec & { id: string; jobId: string };
export type Outcome = {
  status: 'succeeded' | 'failed' | 'timed_out';
  exitCode: number | null;
  output: Buffer;
  truncated: boolean;
};

const maxActive = 8;
const retainedRuns = 10;

export function nextCron(schedule: Extract<Schedule, { cron: string }>, now: number) {
  return CronExpressionParser.parse(schedule.cron, { tz: schedule.timezone, currentDate: new Date(now) })
    .next().getTime();
}

function decodeJob(row: Record<string, unknown>): Job {
  return {
    ...JSON.parse(row.spec as string) as JobSpec,
    id: row.id as string,
    next: row.next_run as number | null,
    canceled: row.canceled === 1,
  };
}

function runSummary(row: Record<string, unknown>) {
  return {
    id: row.id as string,
    status: row.status as string,
    scheduledAt: new Date(row.scheduled as number).toISOString(),
    startedAt: new Date(row.started as number).toISOString(),
    finishedAt: row.finished === null ? null : new Date(row.finished as number).toISOString(),
    exitCode: row.exit_code as number | null,
    truncated: row.truncated === 1,
  };
}

export async function openJobs() {
  const dir = join(configDir, 'jobs');
  if (!isAbsolute(dir)) throw Error('The CoCell jobs directory must be absolute');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077)
    throw Error('Use an owner-only CoCell jobs directory (0700)');
  const path = join(dir, 'jobs.sqlite');
  privateDatabase(path, 'jobs');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, spec TEXT NOT NULL, next_run INTEGER,
        canceled INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id),
        scheduled INTEGER NOT NULL, started INTEGER NOT NULL, deadline INTEGER NOT NULL,
        status TEXT NOT NULL, finished INTEGER, exit_code INTEGER,
        output BLOB, truncated INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE INDEX IF NOT EXISTS runs_by_job ON runs(job_id, started DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS one_running_job ON runs(job_id) WHERE status = 'running';
    `);
    return jobStore(db);
  } catch (error) {
    db.close();
    throw error;
  }
}

function jobStore(db: DatabaseSync) {
  function transaction<T>(run: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function load(id: string) {
    const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
    if (!row) throw Error('Unknown job ID');
    return decodeJob(row);
  }

  function runs(id: string) {
    return db.prepare(`
      SELECT id, scheduled, started, status, finished, exit_code, truncated
      FROM runs WHERE job_id = ? ORDER BY started DESC, rowid DESC
    `).all(id).map(runSummary);
  }

  function summary(job: Job) {
    const { id, name, target, schedule, timeoutSeconds, next, canceled, argv } = job;
    return {
      id, name: name ?? null, target, command: argv[0], schedule, timeoutSeconds,
      nextRunAt: next === null ? null : new Date(next).toISOString(),
      canceled, lastRun: runs(id)[0] ?? null,
    };
  }

  function skipOverlap(job: Job, finished: number) {
    if (job.next !== null && job.next <= finished && 'cron' in job.schedule)
      db.prepare('UPDATE jobs SET next_run = ? WHERE id = ?').run(nextCron(job.schedule, finished), job.id);
  }

  function trimRuns(id: string) {
    db.prepare(`DELETE FROM runs WHERE job_id = ? AND id NOT IN (
      SELECT id FROM runs WHERE job_id = ? ORDER BY started DESC, rowid DESC LIMIT ?
    )`).run(id, id, retainedRuns);
  }

  return {
    close: () => db.close(),
    create(spec: JobSpec, next: number, register: () => void) {
      return transaction(() => {
        const id = randomUUID();
        register();
        db.prepare('INSERT INTO jobs (id, spec, next_run) VALUES (?, ?, ?)').run(id, JSON.stringify(spec), next);
        return summary(load(id));
      });
    },
    list() {
      return db.prepare('SELECT * FROM jobs ORDER BY rowid').all().map(decodeJob).map(summary);
    },
    get(id: string) {
      const job = load(id);
      return { ...summary(job), argv: job.argv, runs: runs(id) };
    },
    cancel(id: string) {
      load(id);
      db.prepare('UPDATE jobs SET canceled = 1, next_run = NULL WHERE id = ?').run(id);
    },
    logs(id: string, runId?: string) {
      load(id);
      const row = runId === undefined
        ? db.prepare(`SELECT output, truncated FROM runs WHERE job_id = ? AND status <> 'running'
            ORDER BY started DESC, rowid DESC LIMIT 1`).get(id)
        : db.prepare(`SELECT output, truncated FROM runs WHERE job_id = ? AND status <> 'running' AND id = ?`)
            .get(id, runId);
      if (!row) throw Error('No matching finished run');
      return { output: row.output as Uint8Array | null, truncated: row.truncated === 1 };
    },
    claim(now: number): Run[] {
      return transaction(() => {
        // An interrupted worker may have started the command before it died. Never replay that run.
        const expired = db.prepare(`
          UPDATE runs SET status = 'interrupted', finished = ?
          WHERE status = 'running' AND deadline <= ? RETURNING job_id
        `).all(now, now);
        for (const row of expired) {
          const id = row.job_id as string;
          skipOverlap(load(id), now);
          trimRuns(id);
        }
        const active = db.prepare("SELECT count(*) AS count FROM runs WHERE status = 'running'").get()!.count as number;
        const due = db.prepare(`
          SELECT * FROM jobs WHERE next_run <= ? AND NOT EXISTS (
            SELECT 1 FROM runs WHERE job_id = jobs.id AND status = 'running'
          ) ORDER BY next_run, rowid LIMIT ?
        `).all(now, maxActive - active).map(decodeJob);
        return due.map((job) => {
          const id = randomUUID();
          const next = 'cron' in job.schedule ? nextCron(job.schedule, now) : null;
          db.prepare('UPDATE jobs SET next_run = ? WHERE id = ?').run(next, job.id);
          db.prepare(`
            INSERT INTO runs (id, job_id, scheduled, started, deadline, status)
            VALUES (?, ?, ?, ?, ?, 'running')
          `).run(id, job.id, job.next, now, now + job.timeoutSeconds * 1000 + 60_000);
          return { ...job, id, jobId: job.id };
        });
      });
    },
    finish(run: Run, outcome: Outcome) {
      transaction(() => {
        const finished = Date.now();
        const result = db.prepare(`
          UPDATE runs SET status = ?, finished = ?, exit_code = ?, output = ?, truncated = ?
          WHERE id = ? AND status = 'running'
        `).run(outcome.status, finished, outcome.exitCode, outcome.output, Number(outcome.truncated), run.id);
        if (result.changes) skipOverlap(load(run.jobId), finished);
        trimRuns(run.jobId);
      });
    },
  };
}
