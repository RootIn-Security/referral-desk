// Fills an empty local database with the demo data.
import { appDatabasePassword, ownerDatabase } from "./config.ts";
import { loadDemo } from "./demo.ts";
import { migrate } from "./migrate.ts";

const PASSWORD = "local-demo-password";
const owner = ownerDatabase();
// This password is published, so it must never reach a real environment.
if (!["localhost", "127.0.0.1", "::1"].includes(String(owner.host))) throw new Error("This is only for a local database.");

await migrate(owner, appDatabasePassword());
if (!(await loadDemo(owner, PASSWORD))) throw new Error("The database already has data. To start over: docker compose down -v");
console.log(`Created 20 clinics, 100 people and 5,000 referrals. Everyone's password: ${PASSWORD}`);
for (const [email, what] of [
  ["referrer@riverside.example", "sends referrals"],
  ["coordinator@riverside-specialists.example", "triages and schedules"],
  ["clinician@riverside-specialists.example", "sees patients and reports"],
  ["admin@riverside.example", "manages the team"],
]) console.log(`  ${email}  ${what}`);
