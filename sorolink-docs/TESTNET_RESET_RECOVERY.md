# Testnet Reset Recovery Runbook

When the Stellar Testnet undergoes a reset or network downtime, historical transaction links and generated accounts may become unavailable. This runbook explains how to recognize network-related failures and safely recover by rerunning scenarios with fresh accounts.

## Symptoms of different failure types

### Network reset
A network reset clears all Testnet ledger state, account balances, and transaction history. You may observe:
- Friendbot funding fails with "no such account" or "account not found"
- Previously funded accounts report zero balances
- Transaction lookups return "not found" on Horizon
- New account generation works, but old accounts cannot be reused
- Error logs reference account or transaction state that no longer exists

Recovery action: [Rerun scenarios with fresh accounts](#rerunning-scenarios-with-fresh-accounts)

### Backend restart without network reset
The SoroLink backend or Horizon service may restart independently. You may observe:
- Transient connection timeouts or "service unavailable" errors
- Existing accounts and transactions remain available
- Retrying the same run with the same account succeeds
- Network state is consistent within a few seconds after restart

Recovery action: Wait briefly and [retry the run](#retrying-failed-runs); no fresh accounts needed.

### Report retention expiration
SoroLink reports are retained for a configured duration (default: 1 hour). You may observe:
- Run reports return `409 CONFLICT` or "not complete" on download
- Recent transaction lookups on Horizon succeed (the network did not reset)
- The run ID is correct but the report is no longer available locally
- The transaction hash still resolves on Horizon

Recovery action: The run itself is finished; no recovery is needed. Save reports immediately after runs complete, or configure a longer `RUN_RETENTION_MS` in the backend if you need longer access.

## Official network status

Testnet network resets are announced on the [Stellar Community Forum](https://stellar.community/) and the [Stellar Status page](https://stellar.status.io/). Before declaring a network reset:

1. Check the [Testnet Horizon health endpoint](https://horizon-testnet.stellar.org/health)
2. Visit the Stellar Community Forum and search for recent reset announcements
3. Verify your own Friendbot requests against a fresh generated account

Do not hardcode reset schedules or monitor dates in your code. Always consult the official sources above.

## Detecting that a reset has occurred

A reset is confirmed when **all** of the following are true. Run these checks in order; stop as soon as one fails, because that points to a different failure type (see [Symptoms of different failure types](#symptoms-of-different-failure-types)).

1. **Horizon is reachable but the ledger is new.** The Horizon health endpoint responds, yet the latest ledger sequence is far lower than the sequence you recorded during your last successful run:

   ```bash
   curl -s https://horizon-testnet.stellar.org/health
   curl -s "https://horizon-testnet.stellar.org/ledgers?order=desc&limit=1" \
     | grep -o '"sequence":[0-9]*'
   ```

   Compare the returned sequence with the `ledger` value stored in your last saved report. A large drop (or a ledger close time that is only minutes old) indicates a reset.

2. **Previously funded accounts are gone.** Look up an account that was funded before the suspected reset:

   ```bash
   curl -s -o /dev/null -w "%{http_code}\n" \
     https://horizon-testnet.stellar.org/accounts/<OLD_ACCOUNT_ID>
   ```

   A `404` for an account that previously had a balance confirms the ledger state was cleared.

3. **Old transaction hashes no longer resolve.** A transaction hash from a saved report returns `404` on `/transactions/<HASH>` even though Horizon is healthy.

4. **Friendbot funds a brand-new account.** Generate a fresh keypair and request funding; if that succeeds while old accounts are missing, the network is up and only the historical state was wiped.

Record the new ledger sequence and the reset timestamp in your team notes so the next detection is a simple comparison.

## Clearing stale run data

After a reset, run records and reports created before the reset reference accounts and transactions that no longer exist. Clear them so the backend does not serve misleading data.

### In-memory run store

If the backend is running with the default in-memory store, restarting the process clears all run state:

```bash
# Stop the backend (Ctrl+C or your process manager), then start it again
cd sorolink-backend
npm run start
```

Restarting also resets the retention timer, so any runs still in memory are discarded immediately rather than waiting for `RUN_RETENTION_MS` to elapse.

### PostgreSQL run store

If the backend is configured with a PostgreSQL database, delete the stale rows instead of dropping the schema:

```bash
psql "$DATABASE_URL" -c "DELETE FROM runs;"
```

If your deployment stores reports in a separate table, clear it as well:

```bash
psql "$DATABASE_URL" -c "DELETE FROM reports;"
```

> **Warning:** These statements are destructive. Back up the database first (`pg_dump "$DATABASE_URL" > pre-reset-backup.sql`) if you need to keep pre-reset run history for auditing. Offline report JSON files you already downloaded are unaffected.

If you prefer to keep history, add a `created_at` filter instead of deleting everything:

```bash
psql "$DATABASE_URL" -c \
  "DELETE FROM runs WHERE created_at < '2024-01-01T00:00:00Z';"
```

Replace the timestamp with the reset time you recorded during detection.

## Re-applying database fixtures

If your environment relies on seed data (for example, demo scenarios, sample users, or reference accounts), re-apply the fixtures after clearing stale run data. Fixtures that reference pre-reset account IDs must be regenerated, since those accounts no longer exist on Testnet.

1. **Check whether fixtures are configured.** Look for a fixtures or seed script in the backend, typically `sorolink-backend/db/seed.sql` or an npm script such as `npm run seed`.
2. **Regenerate any hardcoded account IDs.** Replace pre-reset public keys in fixture files with freshly generated ones, or switch the fixture to use `generate: true` so accounts are created at run time.
3. **Apply the fixtures:**

   ```bash
   cd sorolink-backend
   npm run seed
   ```

   Or, if applying SQL directly:

   ```bash
   psql "$DATABASE_URL" -f db/seed.sql
   ```

4. **Verify the fixtures loaded.** Confirm the expected rows exist:

   ```bash
   psql "$DATABASE_URL" -c "SELECT count(*) FROM scenarios;"
   ```

If your deployment does not use fixtures, skip this section — SoroLink scenarios generate their own accounts on every run.

## Verifying backend health after a reset

Before resubmitting real scenarios, confirm the backend is healthy and connected to the reset network.

1. **Liveness check** — the process is running:

   ```bash
   curl -s https://sorolink.onrender.com/health
   ```

   Expect a `200` response with a healthy status payload.

2. **Readiness check** — the backend can reach its dependencies (Horizon, database if configured):

   ```bash
   curl -s https://sorolink.onrender.com/ready
   ```

   Expect a `200` response. A `503` means a dependency is unreachable; check the [Stellar Status page](https://stellar.status.io/) and your database connection string before continuing.

3. **Confirm the backend sees the new ledger.** Create a trivial run and check that its transaction resolves on Horizon. If the backend caches ledger state, restart it once more after the reset is confirmed.

## Quick-verify checklist

Use this checklist after every reset recovery. All three items must pass before you consider the environment restored.

- [ ] `GET /health` returns `200` — backend process is alive
- [ ] `GET /ready` returns `200` — backend can reach Horizon (and PostgreSQL, if configured)
- [ ] First run succeeds end to end — submit a simple bundled scenario (for example `xlm-payment`) and confirm:
  - [ ] The run reaches `completed` status
  - [ ] Fresh accounts were funded by Friendbot
  - [ ] Transaction links resolve on Horizon
  - [ ] The report downloads via `GET /api/v1/runs/{runId}/report`

If any item fails, work through [Troubleshooting](#troubleshooting) before retrying larger scenarios.

## Rerunning scenarios with fresh accounts

When you confirm a network reset has occurred, reruns are safe and expected:

1. **Retrieve your scenario definition**: If you saved the scenario YAML/JSON file, reuse the exact same file. If you lost the definition, recreate it from your requirements.
2. **Generate fresh accounts**: SoroLink scenarios always use `generate: true` for accounts, so each run automatically creates fresh accounts. No manual account creation is needed.
3. **Resubmit the scenario**: POST to `/api/v1/runs` or use the CLI with your scenario definition.
4. **Verify transaction links**: After the run completes, check that new transaction links resolve on Horizon. If they do not, the network reset may still be in progress; wait and retry.
5. **Save the report immediately**: Use `GET /api/v1/runs/{runId}/report` to download the sanitized report before the retention window expires.

Example using the CLI:

```bash
cd sorolink-cli
npm ci
npm run build
node dist/cli.js run ./my-scenario.yaml --output json > report-after-reset.json
```

## Preserving offline reports

SoroLink reports are JSON documents and can be safely stored offline:

1. Download the report from `GET /api/v1/runs/{runId}/report` immediately after a run completes.
2. Save it as a JSON file in your version-control system, artifact store, or documentation.
3. Offline reports do not expire and can be shared, analyzed, or reaudited later.
4. Transaction links in old reports may stop resolving on Horizon after a network reset, but the historical data in the report itself remains valid.

Example saving a report:

```bash
curl https://sorolink.onrender.com/api/v1/runs/abc123/report > historical-report.json
```

## Troubleshooting

### "Friendbot unavailable" errors
Friendbot (the Testnet faucet) may be temporarily down independently of a network reset. Verify:
- Recent transaction lookups on Horizon work (network is online)
- New accounts generate successfully (your code runs)
- Fresh Friendbot requests on simple accounts succeed (faucet is available)

If Friendbot is down, wait 5-10 minutes and retry with a fresh run. If the issue persists, check the [Stellar Community Forum](https://stellar.community/) for status updates.

### "Transaction not found" on Horizon
After a run succeeds, transaction links may fail to resolve if:
- The network reset after the transaction was confirmed (expected, see [Network reset](#network-reset))
- Report retention expired and the run record was deleted from SoroLink (your local copy, if saved, is still accurate)
- A rare network synchronization issue occurred (wait a minute and retry the link)

If a recent transaction link does not resolve but Horizon is online, consult the [Stellar Status page](https://stellar.status.io/) and wait for network synchronization.

### Multiple failed runs
If several consecutive runs fail with consistent network errors:
1. Verify the backend is online: `curl https://sorolink.onrender.com/health`
2. Check the [Stellar Status page](https://stellar.status.io/) for ongoing incidents
3. Wait 10-15 minutes, as Testnet may be recovering from an outage
4. Retry a simple bundled scenario like `xlm-payment` to isolate your scenario definition from network issues

## See also

- [Scenario Schema](./SCENARIOS.md) — Scenario definition format and validation
- [Backend API](./API.md) — Run creation, status polling, and report endpoints
- [System Architecture](./ARCHITECTURE.md) — How SoroLink runs scenarios and persists reports
