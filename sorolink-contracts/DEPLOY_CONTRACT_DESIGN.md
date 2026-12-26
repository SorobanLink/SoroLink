# `deployContract` Step Design

**Status:** Proposed, awaiting maintainer review. Nothing here is implemented.

This document designs the `deployContract` step for scenario schema v2. It
refines the [Soroban contract testing proposal](./PROPOSAL.md). The
[token invocation design](./TOKEN_INVOCATION_DESIGN.md) and the
[event assertion design](./EVENT_ASSERTION_DESIGN.md) build on the contract
aliases and typed values defined here. Every fixture must still pass the
[design gate](./DESIGN.md).

## Proposed YAML

```yaml
schemaVersion: 2
id: deploy-token
version: 1.0.0
name: Deploy a token fixture
description: Deploys the reviewed token fixture with a generated admin.
network: testnet
accounts:
  - { id: admin, generate: true, fund: true }
assets:
  - { id: xlm, type: native }
steps:
  - id: deploy-token
    type: deployContract
    contract: token
    deployer: admin
    wasmReference: sorolink-fixtures/token@1.0.0
    constructorArgs:
      - { name: admin, type: address, value: "account:admin" }
      - { name: decimal, type: u32, value: 7 }
      - { name: name, type: string, value: Example Token }
      - { name: symbol, type: string, value: EXT }
    expectedContractId: derived
assertions:
  - { type: stepSucceeded, step: deploy-token }
  - { type: transactionConfirmed, step: deploy-token }
```

The fixture name and constructor are illustrative; no fixture is approved yet.

### Fields

Scenario schema fields are camelCase, so the names in the issue map as follows.

| Field | Name in the issue | Required | Meaning |
| --- | --- | --- | --- |
| `id` | | Yes | Step ID, with the existing ID pattern |
| `type` | | Yes | `deployContract` |
| `contract` | | Yes | New alias for the deployed instance, used by later steps and assertions |
| `deployer` | | Yes | Funded scenario account that signs and pays |
| `wasmReference` | `wasm_reference` | Yes | Allowlisted artifact as `<namespace>/<name>@<major.minor.patch>` |
| `constructorArgs` | `constructor_args` | No | Ordered typed arguments, default `[]` |
| `expectedContractId` | `expected_contract_id` | No | Contract ID check, described below |

[PROPOSAL.md](./PROPOSAL.md) sketched a top-level `contracts` entry holding the
artifact and an author-supplied `salt`. This design replaces both:

- The artifact reference sits on the step, so one definition fully describes a
  deployment. A top-level `contracts` list remains only for
  [pre-deployed contracts](./TOKEN_INVOCATION_DESIGN.md#pre-deployed-contract-or-deployment-per-run).
  Both kinds of alias share one namespace and must be unique.
- The runner generates a random 32-byte salt per step. Authors gain nothing from
  choosing it, because the deployer address already differs on every run.

### Typed values

Constructor arguments, invocation arguments, and expected results use the same
explicit `{ type, value }` form. Types are never guessed from YAML.

| `type` | `value` |
| --- | --- |
| `bool` | Boolean |
| `u32`, `i32` | Integer within the type's range |
| `u64`, `i64`, `u128`, `i128` | Decimal string, because JSON numbers lose precision above 2^53 |
| `symbol` | String matching `^[A-Za-z0-9_]{1,32}$` |
| `string` | Printable UTF-8, at most 256 bytes |
| `bytes` | Lowercase hex, at most 256 bytes |
| `address` | `account:<account id>` or `contract:<alias>`; never a literal address |

Integer amounts are raw contract units. `"10000000"` with seven decimals is one
token, unlike the decimal `amount` strings in classic steps.

Vectors, maps, and structs are excluded as arguments from the first version.

### Expected contract ID

A contract ID is the hash of the network ID, deployer address, and salt. The
WASM and constructor arguments do not affect it. Scenario accounts are random
per run, so an author cannot know the ID in advance, and a literal `C...` value
could never match.

The first version therefore accepts only `expectedContractId: derived`. The
runner computes the ID before submission, compares it with the ID returned by the
confirmed transaction, and fails the step if they differ. If the field is
omitted, the run report still records the returned ID.

A literal ID is rejected at validation with a message explaining why. It becomes
meaningful only if a later schema adds fixed deployer accounts and salts, which
would require key management that SoroLink deliberately avoids.

## Artifact resolution

`wasmReference` is a lookup key, not a location. The backend ships an allowlist,
reviewed like code, with one entry per reference:

- The SHA-256 digest of the WASM, which is also its on-chain code hash
- The WASM file, packaged with the backend and never fetched during a run
- Interface metadata: constructor, functions, events, and readable state keys
- The source commit and build toolchain that produced it

The backend verifies the digest when it loads the allowlist and refuses to enable
v2 if any file does not match. A published version is never rebuilt or
overwritten; a change requires a new version. Reports record the reference and
digest, never the WASM.

## Validation rules

All of these run before any network call. Failures use the existing
`ScenarioValidationError` issue list.

**No arbitrary code**

1. `wasmReference` must match
   `^[a-z][a-z0-9-]{0,63}/[a-z][a-z0-9-]{0,63}@(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$`.
   This rejects every URL scheme, including `ipfs:` and `data:`, as well as
   absolute and relative paths, and floating tags such as `latest`.
2. The reference must exist in the allowlist. Syntax alone is not enough.
3. Unknown properties are rejected (`additionalProperties: false`), so inline
   WASM, XDR, code hashes, RPC endpoints, and registry overrides have no field.

**No secrets**

4. The existing recursive check continues to reject Stellar secret seeds, URLs,
   and forbidden keys anywhere in the definition, including argument values.
5. `deployer` and `address` values refer to generated accounts or aliases.
   Authors cannot supply keys, signatures, or authorization entries.
6. A raw key encoded as `bytes` cannot be recognized reliably. Documentation
   must warn authors, and reports must show `bytes` arguments only as a length.

**References and bounds**

7. `deployer` must exist and have `fund: true`.
8. `contract` must be unique and can be used only by later steps. A
   `contract:<alias>` argument must refer to an earlier deployment or a
   pre-deployed contract.
9. `constructorArgs` must match the artifact's constructor exactly in count,
   order, name, and type. An artifact without a constructor accepts none.
10. A scenario may contain at most 3 deployments, each with at most 10 arguments.
    The existing limits of 20 steps and 16,384 definition bytes still apply.

## Interaction with the classic execution model

Today the gateway generates accounts, runs `fund-accounts`, records initial
balances, executes steps sequentially, and evaluates assertions at the end.
`deployContract` fits into that loop as one more step.

1. **Generate, fund, and snapshot.** Unchanged.
2. **Upload if needed.** Check whether the code hash is already on the ledger. If
   not, submit an upload transaction signed by the deployer. Code is shared by
   all Testnet users, so this is usually skipped.
3. **Simulate creation.** Simulation supplies the footprint, resource fee, and
   authorization. Reject the step if it exceeds the configured resource or fee
   ceiling, or needs a signer other than the deployer.
4. **Submit and confirm.** Sign in memory, submit once, and poll by hash until a
   final result or the step timeout.
5. **Bind the alias.** Check `expectedContractId`, then store the alias and ID for
   this run only.

| Concern | Behavior |
| --- | --- |
| Mixing steps | Classic and contract steps can be interleaved and keep definition order. |
| Transactions | Classic steps submit one transaction. A deployment submits one or two, strictly in sequence because they share the deployer's sequence number. |
| Step result | One result per definition. `transactionHash` and `ledger` describe the creation. New optional fields: `contractId`, `wasmReference`, `wasmHash`, `uploadTransactionHash`. |
| Fees | `feeCharged` is the total for both transactions, so `feeAwareNativeBalanceDelta` stays correct for the deployer. `baseFeeStroops` sets only the inclusion fee; the resource fee comes from simulation. |
| Failure | An unexpected failure stops the run, as today. Later steps never see an unbound alias. |
| Partial failure | If the upload succeeds but creation fails, the step fails. Uploaded code is harmless and can be reused. The report still includes the upload hash and its fee. |
| `stepFailedWith` | Applies only to transactions that reached the ledger. Simulation failures have no transaction or operation codes, so they need a separate assertion (open question). |
| Timeouts | The default 30-second step timeout covers both transactions and may need a separate setting. The 120-second run timeout is unchanged. |
| Retries | Reads may be retried. After an ambiguous submission, poll the same hash; never rebuild and resubmit. |
| Cancellation | Stops before the next transaction. A submitted one cannot be recalled. |
| Cleanup | None. The instance remains until its entries expire or Testnet resets. |

A new Soroban RPC client is required because Horizon cannot simulate. Its
endpoint is operator configuration, locked to Testnet as described in the
[token invocation design](./TOKEN_INVOCATION_DESIGN.md#testnet-only-constraint).

Schema v1 is unchanged and continues to reject `deployContract`.

## Security summary

Scenario authors can choose only which reviewed artifact to deploy and with which
bounded arguments. The remaining risk is abuse of the runner's resources and of
Testnet. The deployment cap, resource and fee ceilings, and existing run
concurrency and rate limits address it.

## Open questions

1. Should the allowlist ship in the backend package or in a separately versioned
   artifact package published from this directory?
2. What resource and fee ceilings should apply? They should be measured against
   the first approved fixture.
3. How should a scenario expect a simulation or contract error? One option is a
   `contractFailedWith` assertion with a numeric contract error code.
4. Are 30 seconds enough for upload plus creation, or is a separate deployment
   timeout needed?
5. Should contracts without constructors be supported through an initialize
   invocation? Constructors are safer because initialization is atomic.

## Out of scope

- Implementation, backend changes, and any contract source or WASM
- User-supplied WASM, contract upgrades, and Mainnet
- Factory contracts that deploy other contracts

## Review

- [ ] Reviewed by a maintainer
