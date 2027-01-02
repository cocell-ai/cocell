import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { privateDatabase } from './project-state.ts';
import type { Identity, Pairing, Store, StoredDevice } from './store.ts';

const deviceFields = 'id, role, created_at AS createdAt, last_seen_at AS lastSeenAt, revoked_at AS revokedAt';
const pairingFields = 'code, device_id AS id, device_name AS name, expires_at, approved, claimed';

function pairingRow(row?: Record<string, SQLOutputValue>): Pairing | undefined {
  if (!row) return;
  return {
    code: String(row.code), id: String(row.id), name: String(row.name),
    expiresAt: new Date(Number(row.expires_at)), approved: row.approved === 1, claimed: row.claimed === 1,
  };
}

export function sqliteStore(url: string): Store {
  if (!/^sqlite:\/\/\/[^/?#][^?#]*$/.test(url))
    throw Error('Expected sqlite:///absolute/path/core.sqlite');
  const file = fileURLToPath('file:' + url.slice('sqlite:'.length));
  privateDatabase(file, 'server');
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      PRAGMA busy_timeout = 250;
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY, role TEXT NOT NULL CHECK (role IN ('normal','admin')),
        token_hash TEXT UNIQUE, created_at TEXT NOT NULL, last_seen_at TEXT, revoked_at TEXT,
        CHECK ((token_hash IS NULL) = (revoked_at IS NOT NULL))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS device_pairings (
        code TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
        device_id TEXT NOT NULL, device_name TEXT NOT NULL, expires_at INTEGER NOT NULL,
        approved INTEGER NOT NULL DEFAULT 0 CHECK (approved IN (0,1)),
        claimed INTEGER NOT NULL DEFAULT 0 CHECK (claimed IN (0,1) AND claimed <= approved)
      ) STRICT;
      SELECT ${deviceFields}, token_hash FROM devices LIMIT 0;
      SELECT ${pairingFields}, token_hash FROM device_pairings LIMIT 0;
    `);
  } catch (error) {
    db.close();
    throw error;
  }

  // Take the write lock before checking limits or consuming an approval.
  function write<T>(run: () => T): T {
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

  function changeDevice(statement: string, ...values: string[]) {
    return db.prepare(statement + ' RETURNING ' + deviceFields).get(...values) as StoredDevice | undefined;
  }

  return {
    pairing: {
      async begin(code: string, hash: string, id: string, name: string) {
        return write(() => {
          const now = Date.now();
          db.prepare('DELETE FROM device_pairings WHERE expires_at <= ?').run(now);
          const existing = db.prepare(`SELECT ${pairingFields} FROM device_pairings WHERE token_hash = ?`).get(hash);
          if (existing) return pairingRow(existing);
          return pairingRow(db.prepare(`INSERT INTO device_pairings(code, token_hash, device_id, device_name, expires_at)
            SELECT ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM device_pairings) < 256
            ON CONFLICT DO NOTHING RETURNING ${pairingFields}`).get(code, hash, id, name, now + 600_000));
        });
      },
      async inspect(code: string) {
        return pairingRow(db.prepare(`SELECT ${pairingFields} FROM device_pairings WHERE code = ? AND expires_at > ?`)
          .get(code, Date.now()));
      },
      async approve(code: string) {
        return pairingRow(db.prepare(`UPDATE device_pairings SET approved = 1
          WHERE code = ? AND expires_at > ? RETURNING ${pairingFields}`).get(code, Date.now()));
      },
      async claim(code: string, hash: string) {
        return write(() => {
          const row = pairingRow(db.prepare(`SELECT ${pairingFields} FROM device_pairings
            WHERE code = ? AND token_hash = ? AND expires_at > ?`).get(code, hash, Date.now()));
          if (!row?.approved) return row;
          if (row.claimed) {
            const active = db.prepare('SELECT 1 FROM devices WHERE id = ? AND token_hash = ? AND revoked_at IS NULL')
              .get(row.id, hash);
            return active ? row : undefined;
          }
          const created = db.prepare(`INSERT INTO devices(id, role, token_hash, created_at)
            VALUES (?, 'normal', ?, ?) ON CONFLICT DO NOTHING`).run(row.id, hash, new Date().toISOString());
          if (!created.changes) return 'conflict' as const;
          db.prepare('UPDATE device_pairings SET claimed = 1 WHERE code = ?').run(code);
          return { ...row, claimed: true };
        });
      },
    },
    async authenticate(hash: string) {
      return db.prepare('SELECT id, role FROM devices WHERE token_hash = ? AND revoked_at IS NULL')
        .get(hash) as Identity | undefined;
    },
    async devices(scope: string | null) {
      return db.prepare(`SELECT ${deviceFields} FROM devices WHERE revoked_at IS NULL
        AND (? IS NULL OR id = ?) ORDER BY id`).all(scope, scope) as StoredDevice[];
    },
    async change(id, change) {
      switch (change.action) {
        case 'create':
          return changeDevice(`INSERT INTO devices(id, role, token_hash, created_at) VALUES (?, ?, ?, ?)
            ON CONFLICT(id) DO NOTHING`, id, change.role, change.hash, new Date().toISOString());
        case 'update':
          return changeDevice('UPDATE devices SET role = ? WHERE id = ?', change.role, id);
        case 'rotate':
          return changeDevice('UPDATE devices SET token_hash = ?, revoked_at = NULL WHERE id = ?', change.hash, id);
        case 'revoke':
          return changeDevice('UPDATE devices SET token_hash = NULL, revoked_at = coalesce(revoked_at, ?) WHERE id = ?',
            new Date().toISOString(), id);
      }
    },
    async seen(ids: string[]) {
      if (!ids.length) return;
      const now = new Date().toISOString();
      const update = db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?');
      write(() => {
        for (const id of ids) update.run(now, id);
      });
    },
    async close() { db.close(); },
  };
}
