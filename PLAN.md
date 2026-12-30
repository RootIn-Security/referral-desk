# Referral Desk: plan

A referral management app for medical clinics, built to test the [RootIn AWS Golden Path](https://github.com/RootIn-Security/rootin-aws-golden-path) with the kind of app a paying client would bring.

**Made-up data only.** The AWS account can't accept the HIPAA agreement (BAA) that real patient data requires.

Based on golden path `v0.2.0`, as of 2026-12-29. The platform gaps below come from reading the code. Numbers 1, 2 and 11 have been reproduced without deploying: 1 and 2 by checking a real `regulated` plan against the policy, 11 on a local PostgreSQL. Numbers 12 and 13 were found while deploying to `dev`.

## The app

A family doctor refers a patient to a specialist. Today that is often a fax: documents get lost, nobody knows whether the patient was seen, and nobody can say who read the file.

1. The referring clinic creates a referral, attaches documents and sends it.
2. The specialist clinic reviews it, then accepts it, declines it or asks for more information.
3. The specialist books the visit. The patient gets an email with no medical details in it.
4. The specialist sends back a report, and the referral closes.
5. Referrals nobody has answered trigger reminders, then escalate to the clinic's admin.

### Why this app

| | Clinic Appointments | Referral Desk | What it tests on the platform |
|---|---|---|---|
| Customers | One clinic | Many clinics, sharing some records | Data isolation, limited database user |
| Users | One staff account | Invitations, roles, MFA, sessions that can be revoked | Secrets, login behind the load balancer |
| Files | None | PDFs and images up to 25 MB | S3, keys, app permissions, WAF |
| Background work | None | Email, file checks, reminders, exports | Workers, scheduled jobs, releases mid-job |
| Outside services | None | Email, signed webhooks | Outbound access, third-party secrets |
| Records | Request logs | Who viewed which patient, and when | The HIPAA gap the platform leaves to the app |
| Environments | `dev` | `dev`, `staging`, and a short `regulated` test | Promotion, approvals, profiles |

### Roles

| Role | Can do |
|---|---|
| Referrer | Create referrals and see those their clinic sent |
| Coordinator | Triage, assign and schedule referrals their clinic received |
| Clinician | Review assigned referrals and write reports |
| Clinic admin | Manage users, read the audit log, export data |

Everyone signs in with MFA.

RootIn support has no access to patient records.

### Not in version 1

Billing, insurance, electronic health record integration, a patient portal, mobile apps, single sign-on and AI features.

## Design

One repository and one container image, with two ways to start it: `web` and `worker`.

| Part | Choice | Why |
|---|---|---|
| App | TypeScript, Fastify, and a React interface served from the same image | Common in client projects, and reuses what worked in Clinic Appointments |
| Database | PostgreSQL with row-level security | A forgotten filter in the code still can't show another clinic's data |
| Jobs | A PostgreSQL table, claimed with `SKIP LOCKED` | A referral and its email are saved together or not at all. No extra service |
| Files | The browser uploads straight to a private S3 bucket through a short-lived link | Large files never pass through the app |
| Sign-in | Passwords, authenticator-app MFA, sessions stored in the database | Signing out really ends a session, which Clinic Appointments can't do |
| Email | Amazon SES | On the free plan. Limited to verified addresses until AWS approves more |

**Main tables:** `clinics`, `users`, `memberships`, `sessions`, `patients`, `referrals`, `referral_events`, `documents`, `messages`, `jobs`, `webhooks`, `audit_log`.

### Rules the app must keep

- A referral is visible to its sending and receiving clinics only. Internal notes are visible only to the clinic that wrote them.
- Every view, download, change and export of a patient record is written to `audit_log`. The app's database user can add rows there, but not change or delete them.
- Files stay in quarantine until checked. Download links last 60 seconds.
- No patient data in URLs, logs, alerts, emails or webhook contents.
- Every job can safely run twice.
- Each request to change a referral names the version it saw, so two people can't overwrite each other.
- `/healthz` doesn't depend on the database. When overloaded, the app answers 503 quickly instead of queueing.

### File checks

GuardDuty's malware scan would be the usual choice, but this type of AWS account doesn't support it. Version 1 checks the size and real file type, and keeps files in quarantine until that passes. A ClamAV scanner comes with the worker, because it needs more memory than a web task has.

## Platform gaps this app should expose

### Likely bugs

| # | Gap | Effect | Proposed fix |
|---|---|---|---|
| 1 | The `regulated` policy checks run only if the app's own Terraform has a variable called `profile`. The guide's example writes the profile directly instead | An app that follows the guide and switches to `regulated` skips those checks silently | Read the profile from the plan itself, and fail if it can't be found |
| 2 | `regulated` requires a customer-managed key on every secret, but the module doesn't output its key. The role that starts tasks can only decrypt with that key | Apps with their own secrets, Clinic Appointments included, fail the policy check | Output `kms_key_arn` |
| 3 | Resources are named `<name>-<profile>` | `staging` and `production`, both on `standard`, collide in one account | Add an `environment` input. Until then, use a different `name` for each |
| 4 | `controls.sh` runs Python code from the sample app, and `load.js` requests its `/page` | The proof scripts don't work on a client's app | Accept a path and a check command |
| 11 | When PostgreSQL rejects a row, it writes that row to its log, and the log is kept for six years in `regulated`. Row-level security prevents it, so Referral Desk isn't affected. Confirmed locally on PostgreSQL 17 | Other apps can put patient data in CloudWatch, which `hipaa.md` says doesn't happen for ordinary queries | Set `log_error_verbosity = terse` in `regulated` |
| 12 | The pull request check needs an image to plan with, but images are only built from `main` | A new app's first pull request always fails "Plan dev", even when everything is set up correctly | Plan with a placeholder when no image exists, and say so in the comment |
| 13 | The firewall blocks ordinary text that looks like an attack, and single rules can't be adjusted. Notes containing `../../` (`GenericLFI_BODY`) or `<script>` (`CrossSiteScripting_BODY`) got a 403 on `dev` | People can't save legitimate text, and trying again never works | An input that lists rules to count instead of block |

### Missing features

| # | Gap | Effect | Proposed fix |
|---|---|---|---|
| 5 | One service, always behind the load balancer | No separate worker, so jobs compete with web requests | A `workers` input |
| 6 | No one-off or scheduled tasks | Long database changes and nightly jobs have nowhere to run. The web app must hold the database's main password | A `release_command` and `schedules` |
| 7 | No file storage | Each client builds their own bucket, and may get it wrong | A `storage` input with safe defaults, plus policy rules for buckets |
| 8 | The alert topic isn't an output | App alarms, such as stuck jobs, can't reach the same people | Output the topic |
| 9 | The deploy pipeline has no approval step | Anyone who can run it can deploy production | Document an approval job that runs first |
| 10 | Scaling follows CPU only | A growing job queue adds no capacity | Scale workers on queue length |

Fix 1 to 4 and 11 to 13 whatever happens with this app. Items 5 to 8 are the main product decisions.

## Tests

Each result is published with its date, like the golden path's own evidence.

| Test | Pass |
|---|---|
| One clinic requests every page, file and API address of another | Nothing returned, enforced by both the app and the database |
| A task is killed during 50 uploads and 200 jobs | No lost referrals and no job lost. Emails may repeat, and repeats are counted |
| A release goes out while jobs run | No failed requests, all jobs finish |
| A broken release | Rolls back on its own, no failed requests |
| A database change with the old version still running | Both versions work |
| Autoscaling to 10 tasks during a release | The database doesn't run out of connections |
| Monday morning: 3x traffic at once | Refusals are measured. The app recovers without help |
| Database restored to an earlier time | Files and records are compared, and every mismatch is listed |
| Email provider down for an hour | Referrals still work, emails go out later |
| Normal use with WAF on, including medical free text and uploads | No false blocks |
| Database password and session secret rotated | No failed requests |
| `controls.sh` on `regulated` | Every check passes except those the free plan prevents |

The connection test matters most on the smallest database: it allows roughly 100 connections, and 10 tasks with 10 each already use them all.

## Steps

1. **Core app, on your computer. Done 2026-12-29.** Clinics, users, MFA, referrals, audit log, isolation tests, and made-up data for 20 clinics and 5,000 referrals.
2. **Deploy to `dev` with golden path `v0.2.0`, unchanged. Done 2026-12-29.** WAF on. Write down every place where the guide falls short.
3. **Files, jobs and email.** Without platform support, jobs run inside the web tasks. Run the job tests here to show what that costs.
4. **Golden path `v0.3.0`.** One pull request per gap, 1 to 8 and 11 to 13, each with tests. Then move jobs to a real worker and use the new release.
5. **`staging` on `standard`.** Add the domain and approval step, then run every test except the last.
6. **`regulated` rehearsal.** Run `controls.sh`, then remove the environment.
7. **Publish.** Results, a case study, and an updated "use it with your own app" guide.

Step 2 comes before any platform change on purpose: it shows what a client would hit today.

## Cost and account limits

It is tested in an AWS account on the free plan.

| Environment | If left on for a month | Per day | Plan |
|---|---|---|---|
| `dev`, with WAF | $61 | About $2 | Remove it when not in use |
| `staging` on `standard` | $213 | About $7 | Only on test days |
| `regulated` | $522 | About $17 | One day or less |

These are the golden path's published estimates, before traffic. The free plan forces a smaller database, so the last two should cost less. Workers and files cost extra.

- **A domain is required for `standard` and `regulated`,** with a Route 53 zone. A subdomain can point there without moving the main site.
- **The free plan allows only the smallest database and one day of backups.** Encryption enforced inside the network can't be tested on it, and the `regulated` policy check fails for that reason. So the rehearsal is deployed from a computer, not the pipeline.
- **SES is in its sandbox:** 200 emails a day, to verified addresses or Amazon's test addresses.
- **The budget alarm defaults to $50 a month.** It sends email and stops nothing.

## Done when

- A new person can clone the repository and deploy it using only the published guides.
- Every test above has a published result, including the ones that failed.
- Each gap is fixed in a golden path release, or listed under its known limits.
