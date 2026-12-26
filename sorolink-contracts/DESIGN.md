# Soroban Fixture Design Gate

The contracts repository is intentionally code-free during SoroLink's classic
payment MVP.

## Admission rule

A contract may be added only when a written proposal demonstrates a repeatable
Stellar application testing need that cannot be represented by classic account,
trustline, asset, and payment operations.

Every proposal must define:

- The developer testing problem
- Why a contract is necessary
- The minimal public interface
- Events and their diagnostic value
- Authorization requirements
- Storage lifetime and resource bounds
- Failure cases SoroLink must explain
- Local and Testnet deployment behavior
- Deterministic unit and integration tests
- Versioning and artifact publication

## Candidate first fixture

A minimal conditional-payment contract may eventually test authorization,
contract events, expiration, and successful or rejected release. This is a
candidate, not an approved implementation.

## Resource fee and footprint validation for scenarios

Soroban transactions carry a resource fee in addition to the classic base fee.
The resource fee is derived from the transaction's declared and measured
resource footprint: CPU instructions, memory, ledger reads, ledger writes, and
the size of the transaction's footprint entries. Scenarios must be able to
observe and bound this footprint so that resource-exhaustion regressions are
caught before they reach Testnet or Mainnet.

### Tracking resource fees in run reports

Each scenario run report gains a `resources` object alongside the existing
status, duration, and event fields. The object is populated for every Soroban
transaction in the scenario and aggregated at the scenario level:

```json
{
  "resources": {
    "cpuInstructions": 1245000,
    "memoryBytes": 262144,
    "ledgerReads": 4,
    "ledgerWrites": 2,
    "footprintEntries": 6,
    "resourceFeeStroops": 48210,
    "baseFeeStroops": 100,
    "totalFeeStroops": 48310
  }
}
```

- `cpuInstructions` and `memoryBytes` are the measured values reported by the
  Soroban host for the transaction.
- `ledgerReads` and `ledgerWrites` count the ledger keys touched by the
  transaction's footprint.
- `footprintEntries` is the number of ledger keys declared in the transaction's
  read-only and read-write footprint.
- `resourceFeeStroops` is the resource fee component, in stroops.
- `baseFeeStroops` is the classic base fee component, in stroops.
- `totalFeeStroops` is the sum of both components.

Per-transaction values are retained in the report's transaction list; the
scenario-level `resources` object reports the maximum observed value for each
field across the scenario's Soroban transactions, so that a single expensive
invocation is not hidden by averaging. Reports also record the network the
scenario ran against (`local` or `testnet`) so that limits can be interpreted
correctly.

### Optional `maxResourceFee` assertion

A scenario may declare an optional `maxResourceFee` field:

```yaml
scenario: conditional-payment-release
maxResourceFee: 50000
```

Semantics:

- **Units.** `maxResourceFee` is an integer number of stroops and applies to
  `resourceFeeStroops` only. It does not include the classic base fee. A
  separate `maxTotalFee` field may be added later if base-fee bounding is
  needed; it is out of scope for this design.
- **Comparison.** The assertion passes when the scenario's maximum observed
  `resourceFeeStroops` is less than or equal to `maxResourceFee`. Equality
  passes. The comparison is performed after the scenario completes, against
  the aggregated report value.
- **Scope.** The assertion covers every Soroban transaction in the scenario.
  Classic-only scenarios ignore the field, and declaring `maxResourceFee` on a
  scenario with no Soroban transactions is a configuration error reported
  before execution.
- **Failure reporting.** On failure the scenario is marked `failed` with a
  `resource_fee_exceeded` reason. The report includes the observed
  `resourceFeeStroops`, the configured `maxResourceFee`, the delta, and the
  transaction that produced the maximum value, along with its CPU, memory, and
  ledger access breakdown so the cause of the overrun is visible.
- **Interaction with transaction failure.** If a transaction fails because the
  network rejected it for exceeding resource limits, the scenario fails with
  the underlying resource error regardless of `maxResourceFee`; the assertion
  is a budget check, not a substitute for limit enforcement.

### Interaction with `RUN_TIMEOUT_MS`

`RUN_TIMEOUT_MS` bounds wall-clock time for a scenario run; resource limits
bound the cost of individual transactions. They are independent and both
apply:

- A scenario that exceeds `RUN_TIMEOUT_MS` is terminated and reported as
  `timeout`, even if its resource usage is within `maxResourceFee`.
- A scenario whose transactions exceed network resource limits fails at the
  transaction level with the network's resource error, even if it completes
  well within `RUN_TIMEOUT_MS`.
- A scenario that exceeds `maxResourceFee` fails the assertion after
  completion; it is not aborted early, because the report needs the full
  observed footprint to explain the failure.
- Resource-heavy scenarios may legitimately need a larger `RUN_TIMEOUT_MS`.
  The design does not derive one from the other; documentation recommends
  raising `RUN_TIMEOUT_MS` when a scenario's expected CPU and memory footprint
  approaches Testnet limits, and the run report records both the configured
  timeout and the observed duration so the relationship is auditable.
- Timeout termination does not produce a partial `resources` object; the
  report marks resource fields as `unavailable` for transactions that did not
  complete.

### Testnet resource limits

Testnet enforces network-level resource limits that a scenario's footprint must
fit within. These limits are defined by Stellar and are subject to change;
implementations must read them from the network configuration rather than
hard-coding them. As of the Stellar documentation for Soroban on Testnet:

- Per-transaction CPU instruction limit: 100,000,000 instructions.
- Per-transaction memory limit: 40 MiB (41,943,040 bytes).
- Per-transaction ledger read limit: 40 entries.
- Per-transaction ledger write limit: 20 entries.
- Per-transaction footprint size limit: 100 ledger keys.
- Per-ledger resource limits (CPU, memory, read/write entries) are shared
  across all transactions in a ledger and are lower than the per-transaction
  maxima; a transaction may be rejected even when individually within limits
  if the ledger is saturated.

Source: Stellar Developers documentation, "Soroban Resource Limits" and
"Fees" sections (https://developers.stellar.org/docs/learn/smart-contracts).
Local development networks use configurable limits that may differ from
Testnet; reports record the limits in effect for the run.

## Non-goals

- Production escrow
- Custody of real value
- Mainnet deployment
- General-purpose token implementation
- Upgradeable or administratively complex contracts
- Duplicating features already covered by classic Stellar operations

## Review status

This resource fee and footprint validation design is ready for maintainer
review.