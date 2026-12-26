# Changelog

All notable changes to SoroLink will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- `status` filter for run-history exports
- Resumable run-history exports with signed, expiring cursors (`includeCursor`, `cursor`, `EXPORT_CURSOR_SECRET`)
- `TRUSTED_PROXIES` setting for rate limiting by client address behind a reverse proxy
- Dashboard shows only the latest version of each scenario by default, with a "Show all versions" toggle
- Dashboard shows a live elapsed time counter while a run is in progress
- Design documents for Soroban WASM artifact handling and the `contractState` assertion

### Security
- CSV run exports neutralize text cells that spreadsheets could evaluate as formulas

## [0.2.0] - 2026-10-07

### Added
- CLI package (`sorolink-cli`) for terminal and CI usage with commands: `list`, `validate`, `run`
- JSON output format for CLI (`--output json`) for CI integration
- 7 new Testnet scenarios: insufficient-xlm-balance, payment-with-memo, multi-operation-transaction, trustline-limit-exceeded, trustline-already-exists, minimum-xlm-payment, basic-payment-with-checks
- Stellar error interpretation system with 30+ error codes including plain-English explanations, causes, and suggestions
- Comprehensive CI integration guide with GitHub Actions, GitLab CI, and CircleCI examples
- Error retryability detection based on Stellar error types

### Changed
- Documentation consistently uses "SoroLink" product name throughout
- CLI runs from source (not yet published to npm)
- Error messages now include developer-friendly interpretations alongside technical codes

### Fixed
- TypeScript compilation errors in CLI package
- Test expectations updated to handle dynamic scenario count (≥10 scenarios)

## [0.1.0] - 2024-08-09

### Added
- Initial MVP release
- Testnet-only Stellar scenario runner with dashboard
- 3 bundled scenarios: xlm-payment, issued-asset-payment, missing-trustline
- Next.js frontend dashboard
- Fastify backend API with scenario validation
- Declarative JSON/YAML scenario schema (v1)
- Optional PostgreSQL persistence for scenario catalog
- OpenAPI 3.1 specification
- Comprehensive documentation (API, Architecture, Scenarios, Persistence)
- Monorepo CI with backend and frontend checks
- Security: rejects Mainnet config, secret seeds, arbitrary code

### Security
- Testnet-only enforcement
- Scenario validation rejects secrets, URLs, XDR
- Ephemeral generated keys (never persisted)
- Sanitized error messages

[Unreleased]: https://github.com/SoroLinkorg/SoroLink/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/SoroLinkorg/SoroLink/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/SoroLinkorg/SoroLink/releases/tag/v0.1.0
