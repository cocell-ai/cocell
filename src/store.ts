import postgres from 'postgres';

export type Role = 'normal' | 'admin';
export type Identity = { id: string | null; role: Role };
export type Change =
  | { action: 'create'; role: Role; hash: string }
  | { action: 'update'; role: Role }
  | { action: 'rotate'; hash: string }
  | { action: 'revoke' };

export function database(url: string) {
  const sql = postgres(url, {
    max: 5,
    connect_timeout: 5,
    idle_timeout: 30,
    connection: { statement_timeout: 5000, application_name: 'cocell' },
  });
  const fields = sql`id, role, created_at as "createdAt", last_seen_at as "lastSeenAt", revoked_at as "revokedAt"`;
  return {
    async check() {
      await sql`select ${fields}, token_hash from devices limit 0`;
      await sql`select device_id, name, details from projects limit 0`;
    },
    async authenticate(hash: string) {
      const [row] = await sql<
        Identity[]
      >`select id, role from devices where token_hash=${hash} and revoked_at is null`;
      return row;
    },
    async devices(scope: string | null) {
      return sql`select ${fields} from devices where (${scope}::text is null or id=${scope}) order by id`;
    },
    async change(id: string, change: Change) {
      if (change.action === 'create') {
        const [row] = await sql`insert into devices(id, role, token_hash)
          values (${id}, ${change.role}, ${change.hash}) on conflict (id) do nothing returning ${fields}`;
        return row;
      }
      const set =
        change.action === 'update'
          ? sql`role=${change.role}`
          : change.action === 'rotate'
            ? sql`token_hash=${change.hash}, revoked_at=null`
            : sql`token_hash=null, revoked_at=coalesce(revoked_at,now())`;
      const [row] = await sql`update devices set ${set} where id=${id} returning ${fields}`;
      return row;
    },
    async projects(scope: string | null) {
      return sql`select device_id as device, name as project, details from projects
        where (${scope}::text is null or device_id=${scope}) order by device_id, name`;
    },
    async publish(device: string, projects: Map<string, object>) {
      // Commit one complete snapshot. Connector registrations are already deduplicated.
      const snapshot = JSON.stringify(Object.fromEntries(projects));
      await sql.begin(async (tx) => {
        await tx`update devices set last_seen_at=now() where id=${device}`;
        await tx`delete from projects where device_id=${device}
          and not (${snapshot}::text::jsonb ? name)`;
        await tx`insert into projects(device_id, name, details)
          select ${device}, key, value from jsonb_each(${snapshot}::text::jsonb)
          on conflict (device_id, name) do update set details=excluded.details
          where projects.details is distinct from excluded.details`;
      });
    },
    async seen(ids: string[]) {
      if (ids.length) await sql`update devices set last_seen_at=now() where id in ${sql(ids)}`;
    },
    close: () => sql.end({ timeout: 3 }),
  };
}
export type Store = ReturnType<typeof database>;
