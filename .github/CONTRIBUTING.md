# Contributing to SoroLink

Thank you for helping make Stellar development easier to test and understand.

## Before starting

1. Choose an open, unassigned issue.
2. Read its scope and acceptance criteria completely.
3. Comment with a short implementation plan.
4. Wait for a maintainer to assign the issue.

Do not begin work based only on an issue title. Assignment prevents duplicate
work during time-boxed contribution campaigns.

## Editor setup

The repository includes a root `.editorconfig` file that enforces consistent
formatting across editors (2-space indentation, LF line endings, UTF-8
encoding, trailing-whitespace trimming, and a final newline). Enable
EditorConfig support in your editor — VS Code, WebStorm, Vim, and Emacs all
have plugins or built-in support — so these settings are applied automatically
when you open files in the repository.

## Development workflow

1. Fork the relevant repository.
2. Create a branch such as `feat/scenario-filter` or `fix/report-download`.
3. Make the smallest change that fully meets the acceptance criteria.
4. Add or update automated tests.
5. Run the repository's documented check command.
6. Open a pull request that closes the assigned issue.

## Commit messages and PR titles

Pull request titles must follow
[Conventional Commits](https://www.conventionalcommits.org/). CI checks the
title, and also the commit message when a pull request has a single commit,
because GitHub can use either one as the squash-merge commit message.

```text
<type>(<optional scope>): <description>
```

| Type | Use for |
| --- | --- |
| `feat` | A new user-visible capability |
| `fix` | A bug fix |
| `docs` | Documentation only |
| `test` | Adding or correcting tests only |
| `refactor` | Code changes that do not alter behavior |
| `chore` | Maintenance, including CI, build, and dependency changes |

Examples:

- `feat(cli): add JUnit report output`
- `fix(backend): reject expired idempotency keys`
- `chore(ci): cache node_modules between jobs`

Write the type in lowercase, do not end the description with a period, and keep
the whole line within 120 characters. Mark a breaking change with `!` before the
colon, for example `feat(backend)!: remove the v0 report format`. The rules are
in [`.commitlintrc.json`](../.commitlintrc.json).

## Deterministic backend tests

Regular CI tests must remain network-independent — no Horizon, Friendbot, or
other external calls. Live Testnet access is opt-in only.

- **Ledger gateway boundary** — `LedgerGateway` (`sorolink-backend/src/domain.ts`)
  is the only seam the runner uses to reach the ledger. Inject a fake gateway
  into `RunService`/`buildApp` instead of `StellarTestnetGateway`.
- **Fake clocks** — inject `StellarGatewayOptions.clock` (`monotonicNow`/`isoNow`)
  and the `RunService` `now` function, or use `vi.useFakeTimers()`, so timing
  and timeout tests need no real delays.
- **Mocked network responses** — stub `StellarGatewayOptions.fetch` and `sleep`
  to return synthetic Horizon/Friendbot responses and skip backoff waits.

Include one passing and one expected-failure test. Keep fixtures synthetic and
free of credentials. Full examples and commands are in
[sorolink-backend/README.md](../sorolink-backend/README.md#deterministic-backend-tests).

## Pull requests

- Keep one issue per pull request unless a maintainer approves otherwise.
- Explain the user-visible outcome and how it was verified.
- Include screenshots for visual changes.
- Do not include generated secret keys, `.env` files, credentials, or real funds.
- Respond to review feedback within the campaign window when applicable.
- Maintainers may close abandoned or out-of-scope pull requests.

### PR checklist

Before requesting review, confirm:

- [ ] All acceptance criteria in the linked issue are met
- [ ] Tests added or updated for changed behavior
- [ ] `npm run check` (or the repo's documented check command) passes locally
- [ ] PR is linked to the assigned issue (e.g. "Closes #NNN")
- [ ] No secrets, `.env` files, or Mainnet configuration are included
- [ ] Changes are restricted to Testnet scope (MVP requirement)

### What reviewers look for

Maintainers evaluate pull requests on:

- **Correctness** — does the change fully satisfy the acceptance criteria?
- **Test quality** — are edge cases covered, and do tests actually fail when the code is broken?
- **Scope discipline** — does the PR stay within the issue's stated scope?
- **Engineering rules** — are all rules in the _Engineering rules_ section respected?

### Review response time

Reviewers aim to leave a first response within **7 days** of PR submission.
If you do not hear back after 7 days, leave a comment on the PR to request attention.

### Requesting re-review

After addressing all review feedback:

1. Resolve each conversation you have addressed (click **Resolve conversation**).
2. Leave a brief reply summarising what you changed.
3. Click **Re-request review** next to the reviewer's name in the sidebar.

## Engineering rules

- SoroLink's MVP is restricted to Stellar Testnet.
- Amounts are decimal strings, never floating-point values.
- API and scenario schemas reject unknown properties.
- The backend owns canonical API and scenario schemas.
- Secret keys must never appear in API responses, reports, logs, snapshots, or
  committed fixtures.
- New dependencies require a clear need and must pass the repository audit.
- Dependency licenses must comply with the
  [license policy](../sorolink-docs/LICENSE_COMPLIANCE.md), which CI enforces.
- Accessibility and reduced-motion behavior are required for frontend changes.

## Scenario authoring security

Before writing or editing a scenario definition, read the
[security best practices guide for scenario authors](../sorolink-docs/security-best-practices.md).
It lists prohibited scenario content (secret seeds, Mainnet URLs, real-looking
account IDs, arbitrary command strings), explains the safe alternative for
each, and describes how schema enforcement catches violations.

## Scenario versioning

Every scenario definition carries a semantic `version` string
(`MAJOR.MINOR.PATCH`, for example `1.0.0`). The schema rejects any other format.
Bundled scenarios start at `1.0.0`. When you change a scenario definition, bump
its `version` in the same pull request:

- **PATCH** for changes that do not alter what the scenario checks (for
  example, description or name wording).
- **MINOR** for added steps or assertions that keep existing expectations.
- **MAJOR** for changes that alter or remove existing steps, assertions, or
  expected outcomes.

`GET /api/v1/scenarios` exposes the version, and every run report records the
`scenarioVersion` that was executed, so clients can detect definition changes
and invalidate cached results.

## Issue labels and sizing

Issue forms apply a type label: `bug` or `enhancement`. Maintainers add one or
more area labels: `backend`, `frontend`, `cli`, `scenarios`, `documentation`, or
`testing`.

Difficulty labels describe the expected scope, not contributor ability:

- `trivial`: documentation or a very small isolated correction
- `medium`: a focused feature or fix requiring edge-case and regression coverage
- `hard`: architecture, security, or multi-component integration

Use `good first issue` only for small, well-scoped work; do not apply it
automatically to medium or hard issues. Maintainers have the final say on issue
scope and completion.

## Conduct and security

Participation is governed by the Code of Conduct. Report vulnerabilities
privately according to `SECURITY.md`; do not open public security issues.

