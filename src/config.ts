import { readFileSync } from "node:fs";
import type { PoolConfig } from "pg";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** The database's main user, for migrations. One DATABASE_URL, or the separate DB_* settings some platforms provide. */
export function ownerDatabase(): PoolConfig {
  if (process.env.DATABASE_URL) {
    const url = new URL(process.env.DATABASE_URL);
    return {
      host: url.hostname,
      port: Number(url.port || 5432),
      database: url.pathname.slice(1),
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
    };
  }
  if (!process.env.DB_HOST) throw new Error("Set DATABASE_URL, or DB_HOST and the other DB_* settings");
  return {
    host: required("DB_HOST"),
    port: Number(process.env.DB_PORT ?? 5432),
    database: required("DB_NAME"),
    user: required("DB_USER"),
    password: required("DB_PASSWORD"),
    // Encrypted, and only to a server whose certificate and name check out.
    ssl: { ca: readFileSync(process.env.DB_CA_FILE ?? "/app/rds-ca.pem", "utf8") },
  };
}

/** The limited user the app runs as. Row-level security applies to it, and not to the main user. */
export function appDatabase(owner: PoolConfig, password: string): PoolConfig {
  return { ...owner, user: `${owner.database}_app`, password };
}

export function appDatabasePassword(): string {
  const password = required("APP_DB_PASSWORD");
  if (password.length < 24) throw new Error("APP_DB_PASSWORD must be at least 24 characters");
  return password;
}

/** Encrypts MFA secrets. Changing it means everyone sets up MFA again. */
export function appKey(): string {
  const key = required("APP_KEY");
  if (key.length < 32) throw new Error("APP_KEY must be at least 32 characters");
  return key;
}

/** Set only where made-up data belongs. Fills an empty database, and everyone in it gets this password. */
export function demoPassword(): string | null {
  if (process.env.DEMO_DATA !== "true") return null;
  const password = required("DEMO_PASSWORD");
  if (password.length < 24) throw new Error("DEMO_PASSWORD must be at least 24 characters");
  return password;
}

export const migrateOnStart = process.env.MIGRATE_ON_START === "true";
export const host = process.env.HOST ?? "0.0.0.0";
export const port = Number(process.env.PORT ?? 8080);
/** Per copy of the app. All copies together must stay under the database's limit, also during a release. */
export const poolSize = Number(process.env.DB_POOL_SIZE ?? 5);
