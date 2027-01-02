import postgres from 'postgres';

export type Role = 'normal' | 'admin';
export type Identity = { id: string | null; role: Role };
export type Change =
  | { action: 'create'; role: Role; hash: string }
  | { action: 'update'; role: Role }
  | { action: 'rotate'; hash: string }
  | { action: 'revoke' };

export type Pairing = {
  code: string;
  id: string;
  name: string;
  expiresAt: Date;
  approved: boolean;
  claimed: boolean;
};

export type StoredDevice = {
  id: string;
  role: Role;
  createdAt: Date | string;
  lastSeenAt: Date | string | null;
  revokedAt: Date | string | null;
};
export type Store = {
  pairing: {
    begin(code: string, hash: string, id: string, name: string): Promise<Pairing | undefined>;
    inspect(code: string): Promise<Pairing | undefined>;
    approve(code: string): Promise<Pairing | undefined>;
    claim(code: string, hash: string): Promise<Pairing | 'conflict' | undefined>;
  };
  authenticate(hash: string): Promise<Identity | undefined>;
  devices(scope: string | null): Promise<StoredDevice[]>;
  change(id: string, change: Change): Promise<StoredDevice | undefined>;
  seen(ids: string[]): Promise<void>;
  close(): Promise<void>;
};

export async function database(url: string, pairing: boolean): Promise<Store> {
  if (url.startsWith('sqlite:')) {
    const { sqliteStore } = await import('./sqlite-store.ts');
    return sqliteStore(url);
  }
  const store = postgresStore(url);
  try {
    await store.check();
    if (pairing) await store.pairing.check();
    return store;
  } catch {
    await store.close();
    throw Error('PostgreSQL unavailable or missing CoCell schema');
  }
}

function postgresStore(url: string) {
  const sql = postgres(url, {
    max: 5,
    connect_timeout: 5,
    idle_timeout: 30,
    connection: { statement_timeout: 5000, application_name: 'cocell' },
  });
  const fields = sql`id, role, created_at as "createdAt", last_seen_at as "lastSeenAt", revoked_at as "revokedAt"`;
  const pairingFields = sql`code, device_id as id, device_name as name, expires_at as "expiresAt", approved, claimed`;
  return {
    async check() {
      await sql`select ${fields}, token_hash from devices limit 0`;
    },
    pairing: {
      async check() {
        await sql`select ${pairingFields}, token_hash from device_pairings limit 0`;
      },
      begin(code: string, hash: string, id: string, name: string) {
        return sql.begin(async (tx) => {
          // Serialize admission so parallel requests cannot exceed the pending limit.
          await tx`select pg_advisory_xact_lock(641776201)`;
          await tx`delete from device_pairings where expires_at <= now()`;
          const [existing] = await tx<Pairing[]>`select ${pairingFields} from device_pairings where token_hash = ${hash}`;
          if (existing) return existing;
          const [row] = await tx<Pairing[]>`insert into device_pairings(code, token_hash, device_id, device_name, expires_at)
            select ${code}, ${hash}, ${id}, ${name}, now() + interval '10 minutes'
            where (select count(*) from device_pairings) < 256
            on conflict do nothing returning ${pairingFields}`;
          return row;
        });
      },
      async inspect(code: string) {
        const [row] = await sql<Pairing[]>`select ${pairingFields} from device_pairings
          where code = ${code} and expires_at > now()`;
        return row;
      },
      async approve(code: string) {
        const [row] = await sql<Pairing[]>`update device_pairings set approved = true
          where code = ${code} and expires_at > now() returning ${pairingFields}`;
        return row;
      },
      claim(code: string, hash: string) {
        return sql.begin(async (tx) => {
          const [row] = await tx<Pairing[]>`select ${pairingFields} from device_pairings
            where code = ${code} and token_hash = ${hash} and expires_at > now() for update`;
          if (!row || !row.approved) return row;
          if (row.claimed) {
            const [active] = await tx`select id from devices where id = ${row.id} and token_hash = ${hash} and revoked_at is null`;
            return active ? row : undefined;
          }
          const [device] = await tx`insert into devices(id, role, token_hash)
            values (${row.id}, 'normal', ${hash}) on conflict do nothing returning id`;
          if (!device) return 'conflict' as const;
          await tx`update device_pairings set claimed = true where code = ${code}`;
          return { ...row, claimed: true };
        });
      },
    },
    async authenticate(hash: string) {
      const [row] = await sql<
        Identity[]
      >`select id, role from devices where token_hash=${hash} and revoked_at is null`;
      return row;
    },
    async devices(scope: string | null) {
      return sql<StoredDevice[]>`select ${fields} from devices
        where revoked_at is null and (${scope}::text is null or id=${scope}) order by id`;
    },
    async change(id: string, change: Change) {
      if (change.action === 'create') {
        const [row] = await sql<StoredDevice[]>`insert into devices(id, role, token_hash)
          values (${id}, ${change.role}, ${change.hash}) on conflict (id) do nothing returning ${fields}`;
        return row;
      }
      const set =
        change.action === 'update'
          ? sql`role=${change.role}`
          : change.action === 'rotate'
            ? sql`token_hash=${change.hash}, revoked_at=null`
            : sql`token_hash=null, revoked_at=coalesce(revoked_at,now())`;
      const [row] = await sql<StoredDevice[]>`update devices set ${set} where id=${id} returning ${fields}`;
      return row;
    },
    async seen(ids: string[]) {
      if (ids.length) await sql`update devices set last_seen_at=now() where id in ${sql(ids)}`;
    },
    close: () => sql.end({ timeout: 3 }),
  };
}
