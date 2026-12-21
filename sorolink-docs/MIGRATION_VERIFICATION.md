# PostgreSQL migration verification runbook

This runbook covers verifying SoroLink's PostgreSQL migrations, diagnosing
checksum mismatches, and repairing migration state **forward** without editing
migration files that have already been applied.

Every command below targets a **disposable local database**. Never point these
examples at a shared, staging, or production database, and never paste real
credentials into a shell history or a file in this repository.

## 1. Role separation

SoroLink uses two distinct connection roles (see
[Database bootstrap](./DATABASE_BOOTSTRAP.md) and
[Persistence contract](./PERSISTENCE.md)):

| Env var | Group role | Permissions |
|---------|------------|-------------|
| `DATABASE_URL` | `sorolink_application` | `SELECT`, `INSERT`, `UPDATE`, `DELETE` on runtime tables |
| `DATABASE_MIGRATION_URL` | `sorolink_migrations` | `CREATE`, `ALTER`, `DROP`, schema-level grants |

Verification and migration commands run as `sorolink_migrations` through
`DATABASE_MIGRATION_URL`. The running backend receives only `DATABASE_URL`, so a
compromised runtime credential cannot perform DDL. Keep the two URLs separate in
every environment; a verification run that needs DDL privileges is a signal that
the roles are misconfigured, not a reason to merge them.

## 2. Backup expectations before production changes

Before applying, repairing, or rolling back migrations on any non-disposable
database:

1. Take a full logical backup (`pg_dump --format=custom`) and record its
   timestamp and the migration version it was taken at.
2. Confirm the backup restores into a scratch database before you need it.
3. Announce a maintenance window: `db:migrate` takes a transaction-scoped
   advisory lock, so concurrent migration runs block rather than interleave.
4. Never edit an applied migration file as part of a repair — see
   [Forward-repair policy](#5-forward-repair-policy).

The rehearsal in [Persistence contract](./PERSISTENCE.md#backup-and-restore-rehearsal)
exercises backup and restore against two disposable local databases.

## 3. Migration status checks

From `sorolink-backend/`, point both URLs at a disposable local database:

```bash
export DATABASE_URL="postgresql://sorolink_application:local_dev_password@localhost:5432/sorolink_verify"
export DATABASE_MIGRATION_URL="postgresql://sorolink_migrations:local_dev_password@localhost:5432/sorolink_verify"
```

Apply pending migrations, then read the status report:

```bash
npm run db:migrate
npm run migrate:status
```

`migrate:status` is read-only: it runs `SELECT` queries against
`schema_migrations` and prints a JSON report with four arrays:

| Field | Meaning |
|-------|---------|
| `applied` | Versions on disk whose filename and checksum match the recorded row |
| `pending` | Versions on disk that have not been applied yet |
| `unexpected` | Versions recorded as applied with no matching file on disk |
| `mismatched` | Versions applied with a filename or checksum that no longer matches the file on disk |

Exit codes:

- `0` — in sync, or pending-only (pending migrations are normal work still to do).
- `1` — incompatible state: at least one `unexpected` or `mismatched` version.
- `2` — the status check itself failed (for example, the database is unreachable).

The backend performs the same comparison at startup via
`assertMigrationsCurrent` and refuses readiness when the database is stale or
incompatible.

## 4. Checksum mismatch diagnosis

A mismatch means a file under `sorolink-backend/migrations/` no longer matches
the `filename`/`checksum` recorded in `schema_migrations` when it was applied.
`runMigrations` throws `Migration <version> checksum mismatch` and
`assertMigrationsCurrent` throws the same error, so the backend will not start.

Diagnose without changing anything:

```bash
# What the database recorded for each applied version
psql "$DATABASE_MIGRATION_URL" \
  -c "SELECT version, filename, checksum, applied_at FROM schema_migrations ORDER BY version;"

# What is on disk right now
ls sorolink-backend/migrations

# Compare a single file against the recorded checksum
sha256sum sorolink-backend/migrations/004_optimistic_concurrency.sql
```

The recorded checksum is stored as `sha256:<64 hex chars>`; the digest printed
by `sha256sum` is the same value without the prefix. A mismatch has one of two
causes:

- **The file was edited after being applied.** This is the common case and is
  what the forward-repair policy exists to prevent.
- **The wrong file is deployed.** The filename recorded in `schema_migrations`
  differs from the file on disk, or a migration is missing entirely (which also
  shows up as `unexpected`).

## 5. Forward-repair policy

**Never edit, rename, or delete a migration file that has already been applied
to a database you care about.** Editing it makes every environment that applied
the old version fail its checksum check, and there is no supported way to
"un-apply" it.

Repair forward instead:

1. Restore the original file from git history so the checksum matches again:

   ```bash
   git show HEAD:sorolink-backend/migrations/004_optimistic_concurrency.sql \
     > sorolink-backend/migrations/004_optimistic_concurrency.sql
   ```

2. Add a **new** migration with the next free numeric prefix that expresses the
   intended change (for example `006_fix_optimistic_concurrency.sql`). New files
   are applied in numeric order and never invalidate earlier checksums.
3. Re-run `npm run db:migrate` and `npm run migrate:status` and confirm the
   report shows no `mismatched` or `unexpected` entries.
4. If a database was already corrupted by an edited file, restore it from the
   backup taken before the edit, then apply the new forward migration.

For a disposable local database only, the fastest reset is to drop and recreate
it and re-run `npm run db:migrate`:

```bash
dropdb --if-exists sorolink_verify
createdb sorolink_verify
npm run db:migrate
npm run migrate:status
```

## 6. Verification checklist

- [ ] `npm run migrate:status` exits `0` with empty `mismatched` and `unexpected`.
- [ ] `npm run db:reconcile` succeeds (verifies runtime grants from
      `002_role_privileges.sql`).
- [ ] The backend starts with `persistence: published` and passes readiness.
- [ ] No applied migration file differs from the version recorded in
      `schema_migrations`.
- [ ] All commands were run against a disposable local database with synthetic
      credentials.
