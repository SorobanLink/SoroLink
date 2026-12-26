# Token Contract Invocation Scenario Design

**Status:** Proposed, awaiting maintainer review. Nothing here is implemented.

This document designs scenarios that call `transfer`, `balance`, and `mint` on a
Soroban token contract. It refines the
[Soroban contract testing proposal](./PROPOSAL.md) and depends on the
[`deployContract` design](./DEPLOY_CONTRACT_DESIGN.md) for deployment and typed
values, and on the [event assertion design](./EVENT_ASSERTION_DESIGN.md).

## Functions under test

[SEP-41](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0041.md)
is the standard token interface.

| Function | In SEP-41 | Authorized by | Returns | Event |
| --- | --- | --- | --- | --- |
| `balance(id)` | Yes | Nobody | `i128` | None |
| `transfer(from, to, amount)` | Yes | `from` | Nothing | `transfer` |
| `mint(to, amount)` | No | Contract admin | Nothing | `mint` |

Two consequences shape the design:

- SEP-41 defines a mint event but not a `mint` function. The signature above is
  the common convention, also used by the Stellar Asset Contract. Scenarios can
  therefore call `mint` only if the fixture's interface metadata declares it.
- `transfer` returns nothing. The sketch in [PROPOSAL.md](./PROPOSAL.md) that
  expects `true` from a transfer is incorrect for SEP-41; the expected result is
  `void`.

## Scenario structure

```yaml
schemaVersion: 2
id: token-mint-and-transfer
version: 1.0.0
name: Mint and transfer a Soroban token
description: Mints to Alice, transfers part to Bob, and verifies result, event, and state.
network: testnet
accounts:
  - { id: admin, generate: true, fund: true }
  - { id: alice, generate: true, fund: true }
  - { id: bob, generate: true, fund: false }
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
  - id: mint
    type: invokeContract
    contract: token
    source: admin
    function: mint
    args:
      - { name: to, type: address, value: "account:alice" }
      - { name: amount, type: i128, value: "100" }
  - id: transfer
    type: invokeContract
    contract: token
    source: alice
    function: transfer
    args:
      - { name: from, type: address, value: "account:alice" }
      - { name: to, type: address, value: "account:bob" }
      - { name: amount, type: i128, value: "10" }
  - id: read-bob
    type: invokeContract
    contract: token
    source: alice
    function: balance
    mode: read
    args:
      - { name: id, type: address, value: "account:bob" }
assertions:
  - { type: invocationResultEquals, step: transfer, result: { type: void } }
  - { type: invocationResultEquals, step: read-bob, result: { type: i128, value: "10" } }
  - type: eventEmitted
    step: transfer
    contractId: token
    topic:
      values:
        - { type: symbol, value: transfer }
        - { type: address, value: "account:alice" }
        - { type: address, value: "account:bob" }
    data: { type: i128, value: "10" }
    count: { exactly: 1 }
  - type: contractStateEquals
    contract: token
    key: balance
    keyArgs:
      - { type: address, value: "account:alice" }
    value: { type: i128, value: "90" }
```

Bob does not need funding: a custom token stores balances in contract storage, so
the recipient needs no classic account or trustline.

### `invokeContract` fields

| Field | Required | Meaning |
| --- | --- | --- |
| `contract` | Yes | Alias from an earlier deployment or a pre-deployed contract |
| `source` | Yes | Funded scenario account that pays for and signs the transaction |
| `function` | Yes | Name declared in the artifact's interface metadata |
| `args` | No | Ordered typed values that must match the declared parameters |
| `mode` | No | `submit` (default) or `read` |

- `submit` simulates, checks resource limits, signs, submits, and confirms. The
  result, events, and fee come from the confirmed transaction.
- `read` only simulates. It has no hash, ledger, fee, or events. It is allowed only
  for functions that metadata marks as read-only, and
  `transactionConfirmed` and `eventEmitted` may not target it.

A read is a step because steps run in order, so a scenario can read a balance
between two transfers. Assertions always run after the last step.

Only authorization by `source` is supported at first. If simulation requires
another signer, the step fails before submission with a clear error. Minting
therefore uses `source: admin` and transferring uses the sender.

Failure scenarios, such as transferring more than the balance or minting without
admin rights, normally fail in simulation and have no ledger result codes. They
depend on the contract error assertion listed as an open question in the
[`deployContract` design](./DEPLOY_CONTRACT_DESIGN.md#open-questions).

## Assertion types

### Invocation return value: `invocationResultEquals`

```yaml
{ type: invocationResultEquals, step: read-bob, result: { type: i128, value: "10" } }
```

- Compares both type and value. Integers are compared numerically.
- `{ type: void }` means the call succeeded and returned nothing.
- `result` must match the declared return type, which is checked at validation.
- A failed call fails the assertion; it is never treated as `void`.

### Emitted events: `eventEmitted`

Defined in the [event assertion design](./EVENT_ASSERTION_DESIGN.md). The example
uses the plain SEP-41 shape. For a Stellar Asset Contract, use
`topic.match: prefix` to accept the additional asset topic.

### Contract storage state: `contractStateEquals`

```yaml
- type: contractStateEquals
  contract: token
  key: balance
  keyArgs:
    - { type: address, value: "account:alice" }
  value: { type: i128, value: "90" }
```

SEP-41 standardizes functions, not storage layout, so two correct tokens can store
balances under different keys. The assertion therefore uses a named key:

- Artifact metadata maps `balance` to the actual storage key, its durability
  (instance, persistent, or temporary), its parameters, and its value type.
- Authors cannot supply raw keys or XDR, and undeclared keys are rejected.
- The runner reads the ledger entry directly, without calling the contract.
- `value: { type: missing }` asserts that no entry exists. A missing entry is
  reported as missing and is never converted to zero. An archived or expired entry
  is reported separately.

Choosing between the two ways to check a balance:

| | `balance` call and `invocationResultEquals` | `contractStateEquals` |
| --- | --- | --- |
| Tests | Public behavior | Internal persistence |
| Portability | Any SEP-41 token | One fixture version |
| Moment | Wherever the step is placed | After all steps |
| Recommended for | Most scenarios | Durability or storage regressions |

## Pre-deployed contract or deployment per run

A pre-deployed contract is declared at the top level and gets an alias:

```yaml
contracts:
  - { id: token, registry: sorolink-fixtures/open-token@1.0.0 }
```

`registry` names a reviewed backend entry containing the Testnet contract ID, the
expected WASM hash, and interface metadata. Scenarios never contain a raw `C...`
ID, for the same reasons that `wasmReference` is not a URL. Before the first step,
the runner confirms that the contract exists and runs the expected WASM. If not, it
fails with a specific "fixture unavailable" error, not an assertion failure.

| | Deploy per run | Pre-deployed |
| --- | --- | --- |
| Isolation | Complete | Balances are isolated by fresh accounts, but supply and settings are shared |
| `mint` | Works, because the admin is a generated account | Needs the admin key, which SoroLink must not store, or a fixture that lets anyone mint |
| Cost | One or two extra transactions | None |
| Testnet reset | No effect | The contract disappears and must be redeployed and re-registered |
| State expiry | Not relevant for short runs | Someone must extend its lifetime |
| Pinning | Exact artifact | Exact only if the contract cannot be upgraded |

**Recommendation:** deploy per run by default. It is the only option that supports
an admin-controlled `mint` without stored secrets, and it survives Testnet resets
without maintenance. Add the pre-deployed registry later, only if deployment time
proves to be a problem, and only for non-upgradeable contracts.

### Stellar Asset Contract alternative

Every classic asset can have a built-in token contract with `transfer`, `balance`,
and an issuer-controlled `mint`. A scenario could create one for an issued asset
whose issuer is already a generated account, with no custom WASM at all. This
avoids artifact review and the design gate's objection to general-purpose token
implementations.

It is not a complete replacement. Classic recipients need trustlines, its events
have an extra topic, and it does not exercise custom contract code or storage. It
needs its own step type, so it is raised as an open question.

## Testnet-only constraint

[ADR-0001](../sorolink-docs/adr/0001-testnet-only-boundary.md) applies unchanged.

- `network` remains `const: testnet` in schema v2. There are no fields for a network
  passphrase, RPC URL, or contract ID.
- The Soroban RPC endpoint is operator configuration and must equal the approved
  Testnet URL exactly. A substring check for `testnet` is not sufficient.
- At startup the backend asks the endpoint for its network passphrase. Unless it is
  `Test SDF Network ; September 2015`, contract runs stay disabled.
- Transactions are always signed with the Testnet passphrase constant, so they are
  invalid on any other network.
- Contract IDs depend on the network, so registry entries are valid only on Testnet
  and only until the next reset.
- Automated tests can use mocks or a local network, but the scenario format must not
  offer a local or Futurenet option.

Testnet outages and resets are operational errors and must be reported as such. See
the [reset recovery runbook](../sorolink-docs/TESTNET_RESET_RECOVERY.md).

## Limits

- Function names and arguments must match the allowlisted interface metadata.
- At most 10 arguments per call, within the existing 20-step limit.
- Return values and state values are decoded up to 4 KiB each. Larger values fail
  with an explicit limit error.
- Resource and fee ceilings, retries, and reporting follow the
  [`deployContract` design](./DEPLOY_CONTRACT_DESIGN.md#interaction-with-the-classic-execution-model).

## Open questions

1. Should the first implementation use the Stellar Asset Contract instead of a
   custom fixture? It needs less review but covers less.
2. Does a custom token fixture satisfy the admission rule in
   [DESIGN.md](./DESIGN.md), which lists general-purpose tokens as a non-goal? A
   minimal test-only token would need explicit approval.
3. Is `contractStateEquals` needed in the first version, or is the `balance` call
   sufficient?
4. When should authorization by accounts other than `source` be added? It is
   required for `transfer_from` and contract-to-contract flows.

## Out of scope

- Implementation code and backend changes
- `approve`, `allowance`, `transfer_from`, and `burn`
- Multi-signer authorization and Mainnet

## Review

- [ ] Reviewed by a maintainer
