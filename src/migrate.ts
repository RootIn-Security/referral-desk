import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { appDatabasePassword, ownerDatabase } from "./config.ts";
import { scramVerifier } from "./crypto.ts";
import { createPool } from "./db.ts";

const folder = new URL("../migrations/", import.meta.url);

/** Applies new migrations in order and sets up the app's own login. Safe to run from several places at once. */
export async function migrate(owner: pg.PoolConfig, appPassword: string): Promise<string[]> {
  const pool = createPool(owner, 1);
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(727002)");
    await client.query(
      "CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const { rows } = await client.query<{ name: string }>("SELECT name FROM migrations");
    const done = new Set(rows.map((row) => row.name));
    for (const name of (await readdir(folder)).filter((file) => file.endsWith(".sql")).sort()) {
      if (done.has(name)) continue;
      await client.query(await readFile(new URL(name, folder), "utf8"));
      await client.query("INSERT INTO migrations (name) VALUES ($1)", [name]);
      applied.push(name);
    }

    const login = pg.escapeIdentifier(`${owner.database}_app`);
    const { rowCount } = await client.query("SELECT FROM pg_roles WHERE rolname = $1", [`${owner.database}_app`]);
    if (!rowCount) await client.query(`CREATE ROLE ${login} LOGIN IN ROLE referral_app`);
    // Every time, so changing the setting changes the password.
    await client.query(`ALTER ROLE ${login} PASSWORD ${pg.escapeLiteral(scramVerifier(appPassword))}`);
    await client.query("COMMIT");
    return applied;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

if (import.meta.main) {
  const applied = await migrate(ownerDatabase(), appDatabasePassword());
  console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Database is up to date");
}
