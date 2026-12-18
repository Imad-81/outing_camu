# outing_camu

Automated Camu gate pass (outing) application and parent approval CLI using Camu's internal HTTP JSON APIs directly — no browser, Playwright runtime, or student login required.

> Note: The original Playwright-based script (`outing.js`, `test.js`) is preserved on the `legacy-playwright` git branch.

## Features

- **Parent-only authentication**: logs in once with the parent account (`CAMU_PARENT_EMAIL`/`CAMU_PARENT_PASSWORD`, or fallback `CAMU_EMAIL`/`CAMU_PASSWORD`) to apply outings (`passTy=WEEK_END_PASS`) for the linked student and parent-approve (`prntAp`) them.
- **Full-week default + automatic approval**: running `node src/cli.js` applies and parent-approves outings across all 7 days of the week (`monday`–`sunday`, skipping dates already in the past unless `--include-past` or `--next-week` is passed).
- **Single-date testing command**: `node src/cli.js date <YYYY-MM-DD>` applies and parent-approves a single specific date.
- **Zero dependencies**: uses Node.js built-in `fetch` and `process.loadEnvFile`.
- **Campus timezone & wall-clock formatting**: resolves dates in campus timezone (`CAMU_TIMEZONE_OFFSET=330` for IST) and formats `frdt`/`todt` as literal campus wall-clock ISO timestamps with `Z` (e.g. `2026-12-19T06:00:00Z`).
- **Idempotent & safe**: handles `DUP_GATEPASS_EXISTS` and `DUPLICATE_STATUS` cleanly, never retries failed logins (avoiding Camu's 3-attempt account lock), and strips sensitive PII from login responses.

## Setup

1. Requires **Node.js >= 20** (tested on Node 25).
2. Copy `.env.example` to `.env` and fill in your parent account credentials:

```bash
cp .env.example .env
```

3. Verify parent login & linked student IDs:

```bash
node src/cli.js whoami
```

## Usage

```bash
# Apply + parent-approve default range (monday..sunday, skipping past days)
node src/cli.js

# Apply + parent-approve all 7 days of next week (monday..sunday)
node src/cli.js --next-week

# Test apply + parent-approve for one specific date
node src/cli.js date 2026-12-20
node src/cli.js date 2026-12-20 --dry-run

# Preview full week without making any network/write calls
node src/cli.js --next-week --dry-run --json

# Custom weekday range or explicit dates
node src/cli.js thursday sunday
node src/cli.js apply --tomorrow --from 08:00 --to 20:00 --reason "City visit"

# Parent-approve pending passes (all pending, or filtered by date/--id)
node src/cli.js approve
node src/cli.js approve --date 2026-12-20

# List or cancel passes
node src/cli.js list --pending
node src/cli.js cancel --date 2026-12-20
node src/cli.js cancel --id <passId>
```

> Parent approval sets `prntAp`. Warden/staff approval (`stfAp`) remains with campus staff.

## Scheduling (macOS `launchd` or `cron`)

Run every Sunday at 19:00 IST to apply & parent-approve Monday–Sunday of the upcoming week:

```cron
0 19 * * 0 cd /Users/imadmac/projects/outing_camu && /usr/local/bin/node src/cli.js --next-week --json >> /Users/imadmac/projects/outing_camu/outing.log 2>&1
```

Or run every Monday morning for the current week (Monday–Sunday):

```cron
0 6 * * 1 cd /Users/imadmac/projects/outing_camu && /usr/local/bin/node src/cli.js --json >> /Users/imadmac/projects/outing_camu/outing.log 2>&1
```

## Tests

```bash
npm test
```
