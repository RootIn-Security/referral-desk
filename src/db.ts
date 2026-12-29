import pg from "pg";
import type { Role } from "./workflow.ts";

// Keep DATE as "YYYY-MM-DD". The default turns it into a Date, which can shift by a day.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

export function createPool(connection: pg.PoolConfig, max = 5): pg.Pool {
  return new pg.Pool({ ...connection, max, connectionTimeoutMillis: 5000, statement_timeout: 10_000 });
}

/** Who is asking. The database's row-level security reads these. */
export type Identity = { userId?: string; clinicId?: string; roles?: Role[]; invitation?: string };

export async function identify(client: pg.PoolClient, who: Identity): Promise<void> {
  // "true" limits the values to this transaction, so they can't leak to the next request on this connection.
  await client.query(
    `SELECT set_config('app.user_id', $1, true), set_config('app.clinic_id', $2, true),
            set_config('app.roles', $3, true), set_config('app.invitation', $4, true)`,
    [who.userId ?? "", who.clinicId ?? "", (who.roles ?? []).join(","), who.invitation ?? ""],
  );
}

/** Runs everything in one transaction, as the given person. Any error undoes all of it. */
export async function transaction<T>(pool: pg.Pool, who: Identity, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN");
    await identify(client, who);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    // A connection that can't even roll back must not be reused.
    await client.query("ROLLBACK").catch((failure: Error) => { broken = failure; });
    throw error;
  } finally {
    client.release(broken);
  }
}

/** Refuses to run as a user that row-level security doesn't apply to. That mistake would show every clinic everything. */
export async function assertIsolated(pool: pg.Pool): Promise<void> {
  const { rows } = await pool.query<{ exempt: boolean }>(
    `SELECT rolsuper OR rolbypassrls OR EXISTS (
       SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r' AND pg_has_role(current_user, c.relowner, 'MEMBER')
     ) AS exempt FROM pg_roles WHERE rolname = current_user`,
  );
  if (rows[0]?.exempt !== false) throw new Error("The app's database user bypasses row-level security. Refusing to start.");
}
