# Referral Desk

Medical clinics use it to refer patients to specialists and follow what happens next.

**This is a demo. Don't put real patient information in it.** It is being built to test the [RootIn AWS Golden Path](https://github.com/RootIn-Security/rootin-aws-golden-path) with an app closer to what a client would bring. [The plan](PLAN.md) says what's next.

## Run it locally

You need Node.js 24 or later and Docker.

```
npm ci
docker compose up -d --wait
cp .env.example .env
npm run build
npm run seed
npm start
```

On Windows, if PowerShell blocks `npm`, type `npm.cmd` instead.

Open http://localhost:8080. The demo data has 20 clinics and 5,000 made-up referrals. Everyone's password is `local-demo-password`:

| Sign in as | To |
|---|---|
| `referrer@riverside.example` | Send referrals |
| `coordinator@riverside-specialists.example` | Review, assign and schedule them |
| `clinician@riverside-specialists.example` | See assigned patients and write reports |
| `admin@riverside.example` | Manage the team and read the audit log |

The first time each person signs in, the app asks them to set up MFA with an authenticator app.

To start over, stop the app and run `docker compose down -v`, `docker compose up -d --wait`, `npm run seed` and `npm start`.

## Who can see what

| Role | Sees |
|---|---|
| Referrer | Referrals their clinic sent, and its patients |
| Coordinator | Referrals their clinic received |
| Clinician | Received referrals assigned to them |
| Admin | The team and the audit log. No patients, unless they also have another role |

PostgreSQL enforces this with [row-level security](migrations/001_initial.sql), not only the app. Every request tells the database who is asking, and the app signs in as a limited user that can't skip the rules. It refuses to start as one that can.

Every view of a patient is recorded, in the same transaction, so nothing is shown that wasn't logged. The app can add to the audit log but not change it. Whoever holds the database's main password still can.

## Settings

| Variable | Needed | What it is |
|---|---|---|
| `DATABASE_URL` | Yes, or `DB_*` | The database's main user, used only for migrations |
| `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` | Instead of `DATABASE_URL` | Always connects with TLS and checks the server's certificate |
| `DB_CA_FILE` | No | Certificate authorities to trust with `DB_*` |
| `APP_DB_PASSWORD` | Yes | Password for the limited user, which migrations create. At least 24 characters |
| `APP_KEY` | Yes | Encrypts MFA secrets. At least 32 characters. If it changes, everyone must set up MFA again |
| `MIGRATE_ON_START` | No | `true` updates the database before the app starts serving |
| `DB_POOL_SIZE` | No | Database connections per copy of the app. Default `5` |
| `DEMO_DATA`, `DEMO_PASSWORD` | No | `true` fills an empty database with made-up data, where everyone has that password. At least 24 characters |
| `PORT` | No | Default `8080` |
| `HOST` | No | Address to listen on. Default `0.0.0.0`, which containers need. `.env.example` limits it to your computer |

`GET /healthz` returns 200 while the app is running. It doesn't check the database.

## Test

```
npm run typecheck
npm test
```

The tests need the local database, and use their own `referral_desk_test` inside it.

## Limits

- No email yet. Admins send invitation links themselves, so nothing proves that an invited person owns their address.
- A forgotten password can't be reset, and a clinic's only admin can't have their MFA reset.
- Patient details can't be corrected after they're saved.
- Limits on requests per address are counted by each copy of the app separately. The lock after five failed sign-ins is shared.
- New clinics can only be added in the database.

## License

[Apache 2.0](LICENSE)
