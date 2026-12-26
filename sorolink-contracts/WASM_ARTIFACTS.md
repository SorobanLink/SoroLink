# WASM Artifact Handling Design

**Status:** Proposed. Design only: nothing here is implemented, and schema v1
scenarios are unaffected.

This document decides how a contract scenario names the WASM it deploys. It
expands the "Contract Artifact Handling" section of the
[Soroban contract testing proposal](./PROPOSAL.md).

## Recommendation

Scenarios reference a **reviewed artifact by name, version, and SHA-256
digest**. The backend resolves the name through an allowlist that ships with
it, then verifies the digest before any network call. Scenarios never carry
WASM bytes, file paths, or URLs.

```yaml
contracts:
  - id: token
    artifact: sorolink-fixtures/token@1.0.0
    sha256: 9f2c...e41b # 64 lowercase hex characters; shortened here
```

## Constraints

- **Testnet only.** [ADR-0001](../sorolink-docs/adr/0001-testnet-only-boundary.md)
  applies to contracts without exception.
- **Scenarios are declarative data.** The v1 validator already rejects URLs,
  secret seeds, and keys such as `script`, `url`, and `xdr`. Contract support
  must not weaken this.
- **Definitions are small.** A definition is limited to 16,384 bytes
  (`SCENARIO_LIMITS.definitionBytes`).
- **Runs are reproducible.** The scenario content hash must identify what was
  executed, including the contract code.

One Soroban property shapes the choice: the network stores uploaded code under
the SHA-256 hash of the WASM. The digest in a scenario is therefore also the
on-chain code identifier, so a single value can be checked in the registry,
before upload, and on the deployed contract.

## Approaches considered

| Approach | Reproducible | Who controls the code | Usability | Main problem |
|----------|--------------|-----------------------|-----------|--------------|
| A. Inline base64 | Yes | Scenario author | Self-contained, unreadable diffs | Unreviewed code; does not fit the size limit |
| B. File path | No | Whoever controls the host's disk | Good for local work | Path traversal; meaningless to a remote backend |
| C. Content hash only | Yes | Whoever uploaded the code | Opaque to readers | Says nothing about origin; code may not be on Testnet |
| D. Remote URL | Only with a digest | Remote host | Familiar | SSRF; availability depends on a third party |
| **E. Registry reference and digest** | **Yes** | **SoroLink reviewers** | **Readable; new fixtures need review** | **Publication work for maintainers** |

### A. Inline base64

```yaml
wasm: AGFzbQEAAAAB...
```

The scenario is self-contained and the content hash covers the code. However,
base64 grows data by a third, so the 16 KiB definition limit leaves room for
less than 12 KiB of WASM. Raising the limit would increase request, database,
and report-export exposure for every scenario. Reviewers cannot read the diff,
and any caller of the run endpoint could submit arbitrary programs.

### B. File path

```yaml
wasm: ./target/wasm32v1-none/release/token.wasm
```

This suits a local edit-build-test loop. It does not suit an HTTP backend: the
path refers to the server's disk, not the author's, which invites traversal and
symlink attacks. The same scenario also runs different code on different
machines without its content hash changing.

### C. Content hash only

```yaml
wasmHash: 9f2c...e41b
```

This is minimal and exact, and needs no artifact storage if the code is already
uploaded. But a bare hash does not tell a reader what the contract is or whether
anyone reviewed it, because anyone can upload code to Testnet. Testnet resets
also remove uploaded code, after which the runner would have nothing to upload.

### D. Remote URL

```yaml
wasm: https://example.com/token.wasm
```

The backend would have to fetch caller-chosen addresses, creating a
server-side request forgery path and an outbound dependency in every run.
Content can change or disappear. Pinning a digest fixes integrity, but not
SSRF, availability, or the absence of review. It would also need an exception
to the existing rule that scenarios contain no URLs.

### E. Registry reference and digest (recommended)

The reference names reviewed code for people, and the digest pins it for
machines. This combines the exactness of C with a known origin, and needs no
caller-controlled input beyond choosing from a list.

The cost is that contributors cannot test an arbitrary contract by editing a
scenario. That is deliberate: the [design gate](./DESIGN.md) requires review
before a contract is added.

## Recommended design

### Registry entry

Each reviewed fixture release has one immutable entry in a manifest, published
with the WASM file from `sorolink-contracts` and bundled into the backend at
build time:

```json
{
  "artifact": "sorolink-fixtures/token@1.0.0",
  "sha256": "9f2c...e41b",
  "sizeBytes": 8192,
  "sourceCommit": "<git commit>",
  "toolchain": "<rustc and soroban-sdk versions>",
  "functions": ["initialize", "transfer", "balance"]
}
```

Bundling avoids a runtime fetch. A changed contract needs a new version;
existing entries are never edited.

### Resolution

All checks before step 5 happen without a network call.

1. Validate the syntax: a known namespace, an exact `MAJOR.MINOR.PATCH` version,
   and 64 lowercase hex characters. Reject ranges and tags such as `latest`.
2. Look up the exact reference in the manifest. Treat it as a map key, never as
   part of a file path.
3. Require the scenario's `sha256` to equal the manifest's.
4. Read the bundled file, check its size, and hash its bytes. Require the hash
   to match.
5. Simulate on Testnet and enforce the resource policy. Upload the code only if
   the network does not already have it, then deploy.
6. Check that the deployed contract's code hash equals the same digest.

| Failure | When | Category |
|---------|------|----------|
| Unknown or revoked artifact | Validation | `validation` |
| Scenario digest differs from manifest | Validation | `validation` |
| Bundled bytes differ from manifest | Before any network call | `internal` |
| Resource policy exceeded | Simulation | `validation` |
| Deployed code hash differs | After deployment | `internal` |

Reports record the artifact reference, digest, and deployed contract ID, but
never the WASM bytes.

### Local development

Contract authors should test unreleased code with Rust unit tests and the
Soroban SDK's local test environment, then submit the fixture for review. If
demand appears for running local builds, it should be a separate, explicitly
enabled CLI design, not a scenario field the hosted backend could receive.

## Security analysis

The backend does not execute WASM. Contract code runs in Soroban's metered host
on Testnet validators and, during simulation, on the RPC server. The main risk
is therefore what SoroLink can be made to **submit, pay for, trust, and
display**, rather than code execution on the backend host.

| Risk | Mitigation |
|------|------------|
| A caller uses SoroLink to publish arbitrary or abusive code | Allowlist only; no scenario field accepts bytes, paths, or URLs |
| An artifact is replaced after review | Digest is checked against the scenario, manifest, file, and deployed code |
| Malicious code passes review | Reviewed source, recorded commit and toolchain, and an independent rebuild that reproduces the digest |
| A contract consumes excessive resources | Simulate first; cap instructions, memory, footprint, fees, and wall-clock time; rate-limit runs |
| A contract abuses a signer's authorization | Generated per-run accounts only; reject authorization entries the scenario did not declare |
| Contract output attacks the dashboard or logs | Treat events, return values, and state as untrusted; bound sizes and escape on display |
| Parsing hostile WASM compromises the backend | Hash the bytes only; do not compile, instantiate, or inspect them in the backend |
| A fixture is later found to be unsafe | Mark its entry revoked; validation then fails, while old reports remain readable |

Residual risk: an approved fixture can still contain bugs, and the digest
proves identity, not safety. Passing on Testnet is not a security audit.

## Keeping the Testnet-only boundary

- Schema v2 keeps `network: { const: "testnet" }`. Neither a scenario nor a
  manifest entry can name a network, passphrase, or RPC endpoint.
- The runner signs with the Testnet passphrase as a constant, so its signatures
  are not valid on another network.
- At startup, the runner asks the configured RPC server for its network and
  refuses contract runs if the passphrase is not Testnet's.
- Signers are generated per run and funded by Friendbot, as in v1.
- A digest is network-independent, so the same WASM could be deployed elsewhere
  by someone else. SoroLink offers no path to do so.

## Open questions

- Should `sha256` be required in the scenario, as recommended, or optional and
  filled in by tooling?
- Which signing or provenance scheme should cover the manifest itself?
- Which initial size and resource ceilings should apply? They should be set
  from measurements of the first approved fixture.

## Out of scope

- Implementing the registry, schema v2, or the runner
- User-uploaded contracts
- Mainnet, Futurenet, or custom networks
