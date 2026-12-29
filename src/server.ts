import { buildApp } from "./app.ts";
import { appDatabase, appDatabasePassword, appKey, demoPassword, migrateOnStart, ownerDatabase, host, poolSize, port } from "./config.ts";
import { assertIsolated, createPool } from "./db.ts";
import { loadDemo } from "./demo.ts";
import { migrate } from "./migrate.ts";

const owner = ownerDatabase();
const password = appDatabasePassword();
const applied = migrateOnStart ? await migrate(owner, password) : [];

const demo = demoPassword();
const demoLoaded = demo ? await loadDemo(owner, demo) : false;

const pool = createPool(appDatabase(owner, password), poolSize);
await assertIsolated(pool);
const app = await buildApp({ pool, appKey: appKey(), logger: true });
if (applied.length) app.log.info({ applied }, "database updated");
if (demoLoaded) app.log.info("demo data added");

// Without this handler, a dropped idle connection would crash the app.
pool.on("error", (error) => app.log.error({ code: (error as { code?: string }).code }, "idle database connection failed"));

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, async () => {
    await app.close();
    await pool.end();
  });
}

await app.listen({ port, host });
