import { stringify as stringifyYaml } from "yaml";
import type { ScenarioDefinition, ScenarioSummary, ValidatedScenario } from "./domain.js";
import type { Database, Queryable } from "./database.js";
import { canonicalJson, contentHash, prepareScenario, type ScenarioRegistry } from "./scenario-loader.js";
import { validateScenarioDefinition } from "./scenario-schema.js";

export interface ScenarioVersionSummary {
  version: number;
  schemaVersion: 1;
  contentHash: string;
  createdAt: string;
}

/**
 * Issue #254: lightweight catalogue fingerprint metadata. Contains no
 * scenario definitions — only a deterministic fingerprint derived from the
 * canonicalized published catalogue plus version metadata.
 */
export interface CatalogueFingerprint {
  fingerprint: string;
  catalogueVersion: string;
  scenarioCount: number;
  generatedAt: string;
}

export interface CatalogueFingerprintEntry {
  id: string;
  version: string;
  contentHash: string;
}

/**
 * Issue #254: compute a deterministic fingerprint for a set of catalogue
 * entries. Entries are sorted by scenario id (then version) before
 * canonicalization so the result is independent of input ordering, and the
 * same canonicalJson/contentHash primitives used for scenario ETags and
 * content hashes are reused so any definition change alters the result.
 */
export function computeCatalogueFingerprint(
  entries: readonly CatalogueFingerprintEntry[],
  generatedAt: string = new Date().toISOString(),
): CatalogueFingerprint {
  const sorted = [...entries].sort((a, b) => {
    if (a.id !== b.id) return a.id < b.id ? -1 : 1;
    if (a.version !== b.version) return a.version < b.version ? -1 : 1;
    return a.contentHash < b.contentHash ? -1 : a.contentHash > b.contentHash ? 1 : 0;
  });
  const canonical = canonicalJson(sorted.map((entry) => ({ id: entry.id, version: entry.version, contentHash: entry.contentHash })));
  const fingerprint = contentHash(canonical as unknown as ScenarioDefinition);
  return {
    fingerprint,
    catalogueVersion: fingerprint,
    scenarioCount: sorted.length,
    generatedAt,
  };
}

/**
 * Issue #254: build the fingerprint for a registry of bundled fixtures
 * (used when the service runs in bundled mode without a database).
 */
export function fingerprintRegistry(registry: ScenarioRegistry, generatedAt?: string): CatalogueFingerprint {
  const entries: CatalogueFingerprintEntry[] = registry.list().map((summary) => ({
    id: summary.id,
    version: summary.version,
    contentHash: summary.contentHash,
  }));
  return computeCatalogueFingerprint(entries, generatedAt);
}

/**
 * Issue #81: thrown by hydrate() when a persisted scenario_versions row
 * fails re-verification (schema validation or a recomputed content hash /
 * version mismatch) before being exposed for execution. The message is
 * intentionally generic — no row contents, hashes, or identifiers are
 * included — so it is safe to surface directly to API clients.
 *
 * Operator recovery path: this error means the specific scenario_versions
 * row backing the request is no longer trustworthy (for example, it was
 * edited outside the normal reconciliation path, or its JSON payload was
 * corrupted at rest). Do not patch the row in place — rows are immutable
 * by design (see migrations/002_scenario_catalogue.sql) and silently
 * rewriting one would hide the underlying cause. Instead: identify the
 * affected scenario_id/version_number pair, compare the stored definition
 * against the bundled fixture (or an audited backup) to confirm it is
 * actually corrupt, and remove it through the audited maintenance path
 * (sorolink_maintenance role + cleanup_audit, see database/bootstrap-roles.sql)
 * so reconciliation can re-publish a clean version from the bundled
 * fixture on the next run.
 */
export class ScenarioIntegrityError extends Error {
  constructor() {
    super("Published scenario catalogue failed an integrity check.");
    this.name = "ScenarioIntegrityError";
  }
}

/** Issue #80: one scenario's predicted outcome from a dry-run reconciliation. */
export interface FixtureDryRunEntry {
  id: string;
  /** "unchanged": no version would be written. "new"/"changed": reconciliation would insert a new version. */
  status: "unchanged" | "new" | "changed";
  currentVersion?: number;
  proposedVersion: number;
}

/** Issue #80: machine- and human-readable summary of a dry-run reconciliation. */
export interface FixtureDryRunReport {
  generatedAt: string;
  entries: FixtureDryRunEntry[];
  summary: { unchanged: number; new: number; changed: number };
}

interface VersionRow {
  version_number: number;
  schema_version: 1;
  content_hash: string;
  definition: ValidatedScenario;
  created_at: Date | string;
}

export class PublishedScenarioRepository {
  private integrityFailure: ScenarioIntegrityError | undefined;

  constructor(private readonly database: Database) {}

  /**
   * Issue #249: once a catalogue integrity check has failed, the repository
   * fails closed — it refuses to serve any catalogue data (including a
   * partial list) until the process is restarted with a clean catalogue.
   */
  private assertHealthy(): void {
    if (this.integrityFailure) throw this.integrityFailure;
  }

  private failClosed(error: unknown): never {
    const integrityError = error instanceof ScenarioIntegrityError ? error : new ScenarioIntegrityError();
    this.integrityFailure = integrityError;
    throw integrityError;
  }

  /**
   * Issue #249: verify the whole published catalogue up front so that
   * duplicate identifiers, invalid version history, and content-hash
   * mismatches fail closed at startup instead of surfacing later as a
   * silently partial scenario list.
   */
  async verifyCatalogue(): Promise<void> {
    this.assertHealthy();
    try {
      await this.verifyAllRows();
    } catch (error) {
      this.failClosed(error);
    }
  }

  private async verifyAllRows(): Promise<void> {
    const rows = await this.database.query<VersionRow & { scenario_id: string; public_slug: string }>(`SELECT
      s.id AS scenario_id, s.public_slug, sv.version_number, sv.schema_version, sv.content_hash, sv.definition, sv.created_at
      FROM scenarios s JOIN scenario_versions sv ON sv.scenario_id = s.id
      WHERE s.visibility = 'published' AND s.status = 'active'
      ORDER BY s.public_slug, sv.version_number DESC`);
    const seenSlugs = new Set<string>();
    const seenScenarioIds = new Set<string>();
    let previous: { slug: string; scenarioId: string; version: number } | undefined;
    for (const row of rows.rows) {
      if (seenSlugs.has(row.public_slug) || seenScenarioIds.has(row.scenario_id)) {
        // Duplicate published identifier (or a scenario with more than one
        // published row) — the catalogue cannot be resolved unambiguously.
        if (previous && previous.slug === row.public_slug) throw new ScenarioIntegrityError();
      }
      if (previous && previous.slug === row.public_slug) {
        // Version history must be strictly descending and contiguous.
        if (row.version_number >= previous.version || row.version_number !== previous.version - 1) {
          throw new ScenarioIntegrityError();
        }
      } else if (row.version_number < 1) {
        throw new ScenarioIntegrityError();
      }
      verifyIntegrity(row);
      seenSlugs.add(row.public_slug);
      seenScenarioIds.add(row.scenario_id);
      previous = { slug: row.public_slug, scenarioId: row.scenario_id, version: row.version_number };
    }
  }

  async reconcile(registry: ScenarioRegistry): Promise<void> {
    this.assertHealthy();
    for (const summary of registry.list()) {
      const fixture = registry.find(summary.id);
      if (fixture) await this.database.transaction((client) => reconcileFixture(client, fixture));
    }
  }

  /**
   * Issue #80: preview what `reconcile()` would do without writing
   * anything. Uses the exact same version-insensitive comparison
   * (`comparable()`) as real reconciliation, so predictions here are
   * guaranteed to match a subsequent real run as long as the catalogue
   * and bundled fixtures have not changed in between.
   */
  async dryRunReconcile(registry: ScenarioRegistry): Promise<FixtureDryRunReport> {
    this.assertHealthy();
    const entries: FixtureDryRunEntry[] = [];
    for (const summary of registry.list()) {
      const fixture = registry.find(summary.id);
      if (fixture) entries.push(await previewFixture(this.database, fixture));
    }
    return {
      generatedAt: new Date().toISOString(),
      entries,
      summary: {
        unchanged: entries.filter((entry) => entry.status === "unchanged").length,
        new: entries.filter((entry) => entry.status === "new").length,
        changed: entries.filter((entry) => entry.status === "changed").length,
      },
    };
  }

  async list(): Promise<ScenarioSummary[]> {
    this.assertHealthy();
    const result = await this.database.query<VersionRow & { public_slug: string }>(`SELECT
      s.public_slug, sv.version_number, sv.content_hash, sv.definition, sv.schema_version, sv.created_at
      FROM scenarios s JOIN LATERAL (
        SELECT version_number, content_hash, definition, schema_version, created_at
        FROM scenario_versions WHERE scenario_id = s.id ORDER BY version_number DESC LIMIT 1
      ) sv ON true
      WHERE s.visibility = 'published' AND s.status = 'active'
      ORDER BY s.public_slug`);
    // Issue #249: never serve a partial catalogue — every row is verified
    // before any summary is returned.
    const seen = new Set<string>();
    for (const row of result.rows) {
      if (seen.has(row.public_slug)) this.failClosed(new ScenarioIntegrityError());
      seen.add(row.public_slug);
      try {
        verifyIntegrity(row);
      } catch (error) {
        this.failClosed(error);
      }
    }
    return result.rows.map((row) => ({ id: row.public_slug, version: semanticVersionOf(row.definition), name: row.definition.name, description: row.definition.description, contentHash: row.content_hash }));
  }

  async latest(slug: string): Promise<ValidatedScenario | undefined> {
    this.assertHealthy();
    const result = await this.database.query<VersionRow>(`${versionSelect} WHERE s.public_slug = $1 AND s.visibility = 'published' AND s.status = 'active' ORDER BY sv.version_number DESC LIMIT 1`, [slug]);
    return this.hydrateOrFail(result.rows[0]);
  }

  async version(slug: string, version: number): Promise<ValidatedScenario | undefined> {
    this.assertHealthy();
    const result = await this.database.query<VersionRow>(`${versionSelect} WHERE s.public_slug = $1 AND s.visibility = 'published' AND sv.version_number = $2`, [slug, version]);
    return this.hydrateOrFail(result.rows[0]);
  }

  private hydrateOrFail(row: VersionRow | undefined): ValidatedScenario | undefined {
    try {
      return hydrate(row);
    } catch (error) {
      this.failClosed(error);
    }
  }

  /**
   * Issue #42: resolve the newest published row whose definition carries the
   * requested semantic version. Rows published before semver versions
   * (integer `version` N) are matched as "N.0.0".
   */
  async semanticVersion(slug: string, version: string): Promise<ValidatedScenario | undefined> {
    this.assertHealthy();
    const result = await this.database.query<VersionRow>(`${versionSelect} WHERE s.public_slug = $1 AND s.visibility = 'published'
      AND (sv.definition->>'version' = $2 OR (jsonb_typeof(sv.definition->'version') = 'number' AND (sv.definition->>'version') || '.0.0' = $2))
      ORDER BY sv.version_number DESC LIMIT 1`, [slug, version]);
    return this.hydrateOrFail(result.rows[0]);
  }

  async history(slug: string, limit: number, cursor?: number): Promise<{ items: ScenarioVersionSummary[]; nextCursor?: number }> {
    this.assertHealthy();
    const values: unknown[] = [slug, limit + 1];
    const cursorClause = cursor === undefined ? "" : "AND sv.version_number < $3";
    if (cursor !== undefined) values.push(cursor);
    const result = await this.database.query<VersionRow>(`${versionSelect} WHERE s.public_slug = $1 AND s.visibility = 'published' ${cursorClause} ORDER BY sv.version_number DESC LIMIT $2`, values);
    const hasMore = result.rows.length > limit;
    const rows = result.rows.slice(0, limit);
    const items = rows.map((row) => ({ version: row.version_number, schemaVersion: row.schema_version, contentHash: row.content_hash, createdAt: new Date(row.created_at).toISOString() }));
    return { items, ...(hasMore && items.length ? { nextCursor: items[items.length - 1]!.version } : {}) };
  }

  async export(slug: string, version: number, format: "json" | "yaml"): Promise<string | undefined> {
    this.assertHealthy();
    const scenario = await this.version(slug, version);
    if (!scenario) return undefined;
    const { contentHash: _contentHash, ...definition } = scenario;
    return format === "json" ? `${JSON.stringify(definition, null, 2)}\n` : stringifyYaml(definition, { sortMapEntries: true });
  }

  /**
   * Issue #254: deterministic fingerprint of the active published catalogue.
   * Returns only fingerprint and version metadata — never definitions.
   */
  async fingerprint(generatedAt?: string): Promise<CatalogueFingerprint> {
    const result = await this.database.query<VersionRow & { public_slug: string }>(`SELECT
      s.public_slug, sv.version_number, sv.content_hash, sv.definition, sv.schema_version, sv.created_at
      FROM scenarios s JOIN LATERAL (
        SELECT version_number, content_hash, definition, schema_version, created_at
        FROM scenario_versions WHERE scenario_id = s.id ORDER BY version_number DESC LIMIT 1
      ) sv ON true
      WHERE s.visibility = 'published' AND s.status = 'active'
      ORDER BY s.public_slug`);
    const entries: CatalogueFingerprintEntry[] = result.rows.map((row) => ({
      id: row.public_slug,
      version: semanticVersionOf(row.definition),
      contentHash: row.content_hash,
    }));
    return computeCatalogueFingerprint(entries, generatedAt);
  }
}

const versionSelect = `SELECT sv.version_number, sv.schema_version, sv.content_hash, sv.definition, sv.created_at
  FROM scenarios s JOIN scenario_versions sv ON sv.scenario_id = s.id`;

export async function reconcileFixture(client: Queryable, fixture: ValidatedScenario): Promise<void> {
  // Issue #249: refuse to publish a fixture whose own identity is invalid.
  try {
    verifyIntegrity({ version_number: 1, schema_version: 1, content_hash: fixture.contentHash, definition: fixture, created_at: new Date() });
  } catch {
    throw new ScenarioIntegrityError();
  }
  const scenario = await client.query<{ id: string }>(`INSERT INTO scenarios(public_slug, origin, visibility, status)
    VALUES ($1, 'bundled', 'published', 'active')
    ON CONFLICT (public_slug) DO UPDATE SET public_slug = EXCLUDED.public_slug
    WHERE scenarios.origin = 'bundled'
    RETURNING id`, [fixture.id]);
  if (!scenario.rowCount) throw new Error("Published scenario identity belongs to a different origin");
  const scenarioId = scenario.rows[0]!.id;
  await client.query("SELECT id FROM scenarios WHERE id = $1 FOR UPDATE", [scenarioId]);
  const latest = await client.query<VersionRow>("SELECT version_number, schema_version, content_hash, definition, created_at FROM scenario_versions WHERE scenario_id = $1 ORDER BY version_number DESC LIMIT 1", [scenarioId]);
  const existing = latest.rows[0];
  if (existing) {
    // Issue #249: never build on top of a corrupt version history.
    try {
      verifyIntegrity(existing);
    } catch {
      throw new ScenarioIntegrityError();
    }
  }
  if (existing && comparable(existing.definition) === comparable(fixture)) return;
  const version = (existing?.version_number ?? 0) + 1;
  // Issue #42: the fixture's own semantic version is published as-is;
  // version_number is only the internal publication sequence.
  const candidate = prepareScenario(stripHash(fixture));
  await client.query(`INSERT INTO scenario_versions(scenario_id, version_number, schema_version, content_hash, definition, source_format)
    VALUES ($1, $2, $3, $4, $5::jsonb, 'json') ON CONFLICT (scenario_id, content_hash) DO NOTHING`,
  [scenarioId, version, candidate.schemaVersion, candidate.contentHash, JSON.stringify(stripHash(candidate))]);
}

/**
 * Issue #80: read-only counterpart to reconcileFixture(). Performs no
 * writes and takes no row lock — it only reports what reconciliation
 * would do, using the identical comparable() rule so dry-run predictions
 * and real reconciliation outcomes never diverge for the same inputs.
 */
export async function previewFixture(client: Queryable, fixture: ValidatedScenario): Promise<FixtureDryRunEntry> {
  const scenario = await client.query<{ id: string }>(
    "SELECT id FROM scenarios WHERE public_slug = $1 AND origin = 'bundled'",
    [fixture.id],
  );
  if (!scenario.rowCount) return { id: fixture.id, status: "new", proposedVersion: 1 };
  const scenarioId = scenario.rows[0]!.id;
  const latest = await client.query<VersionRow>(
    "SELECT version_number, schema_version, content_hash, definition, created_at FROM scenario_versions WHERE scenario_id = $1 ORDER BY version_number DESC LIMIT 1",
    [scenarioId],
  );
  const existing = latest.rows[0];
  if (existing && comparable(existing.definition) === comparable(fixture)) {
    return { id: fixture.id, status: "unchanged", currentVersion: existing.version_number, proposedVersion: existing.version_number };
  }
  return {
    id: fixture.id,
    status: existing ? "changed" : "new",
    ...(existing && { currentVersion: existing.version_number }),
    proposedVersion: (existing?.version_number ?? 0) + 1,
  };
}

function comparable(value: ValidatedScenario): string {
  // Issue #42: the semantic version is part of the definition, so a version
  // bump publishes a new row even when nothing else changed.
  return canonicalJson(stripHash(value));
}

/** Issue #42: legacy rows stored an integer version N; expose it as "N.0.0". */
function semanticVersionOf(definition: { version: unknown }): string {
  return typeof definition.version === "number" ? `${definition.version}.0.0` : String(definition.version);
}

function stripHash(value: ValidatedScenario): Omit<ValidatedScenario, "contentHash"> {
  const { contentHash: _contentHash, ...definition } = value;
  return structuredClone(definition);
}

function hydrate(row: VersionRow | undefined): ValidatedScenario | undefined {
  return row ? verifyIntegrity(row) : undefined;
}

/**
 * Issue #81: verify a persisted row's canonical identity before exposing
 * it for execution. Previously hydrate() trusted the stored
 * definition/version/content-hash tuple as internally consistent without
 * recomputing anything. This re-validates the stored definition against
 * the canonical scenario schema and recomputes its content hash; any
 * mismatch is rejected with ScenarioIntegrityError rather than being
 * passed through to a caller (and, eventually, the ledger gateway).
 */
function verifyIntegrity(row: VersionRow): ValidatedScenario {
  // Issue #42: rows published before semantic versions carry the integer
  // publication number as `version`; their content hash covers that integer.
  const legacyVersion = (row.definition as { version: unknown }).version;
  const isLegacy = typeof legacyVersion === "number";
  if (isLegacy && legacyVersion !== row.version_number) throw new ScenarioIntegrityError();
  let validated: ScenarioDefinition;
  try {
    validated = validateScenarioDefinition(isLegacy ? { ...row.definition, version: semanticVersionOf(row.definition) } : row.definition);
  } catch {
    throw new ScenarioIntegrityError();
  }
  const hashed = isLegacy ? ({ ...validated, version: legacyVersion } as unknown as ScenarioDefinition) : validated;
  if (contentHash(hashed) !== row.content_hash) {
    throw new ScenarioIntegrityError();
  }
  return { ...validated, contentHash: row.content_hash };
}

/**
 * Issue #249: verify a full version history for a single scenario. The
 * history must be contiguous, strictly descending, and every row must pass
 * integrity verification; otherwise the catalogue fails closed.
 */
export function verifyVersionHistory(rows: VersionRow[]): void {
  let previous: number | undefined;
  for (const row of rows) {
    if (!Number.isInteger(row.version_number) || row.version_number < 1) throw new ScenarioIntegrityError();
    if (previous !== undefined && row.version_number >= previous) throw new ScenarioIntegrityError();
    if (previous !== undefined && row.version_number !== previous - 1) throw new ScenarioIntegrityError();
    verifyIntegrity(row);
    previous = row.version_number;
  }
}
