# Contract State Assertion Design

**Status:** Proposed. Design only: nothing here is implemented, and schema v1
scenarios are unaffected.

This document designs `contractState`, an assertion on the data a Soroban
contract has stored. It replaces the `contractStateEquals` sketch in the
[Soroban contract testing proposal](./PROPOSAL.md).

## Why events are not enough

An event is what a contract *said* during an invocation; state is what it
*kept*. A contract can emit `transfer` and fail to update a balance, or update
storage without emitting anything. Events belong to one transaction, while state
outlives it. `contractState` covers the second case and does not replace
`eventEmitted`.

## Assertion shape

```yaml
assertions:
  - type: contractState
    contract_id: token
    key:
      durability: persistent
      value: { vec: [{ symbol: Balance }, { address: account:bob }] }
    expected_value: { i128: "10" }
```

| Field | Required | Meaning |
|-------|----------|---------|
| `type` | Yes | Always `contractState` |
| `contract_id` | Yes | The `id` of an entry in the scenario's `contracts` list |
| `key` | Yes | Which stored value to read; see [Referencing keys](#referencing-keys) |
| `expected_value` | Yes | A typed value, or `{ absent: true }` |
| `step` | No | Check state as of the end of this invocation, not the end of the run |
| `change` | No | How `step` must have affected the value; requires `step` |
| `previous_value` | No | The typed value expected before `step`; requires `step` |

`contract_id` is a scenario reference, not a `C...` address. Contracts are
deployed per run, so their addresses are not known when a scenario is written.
It also prevents a scenario from reading unrelated contracts. The report shows
the resolved address.

## Typed values

Soroban values are typed: a `u32` of 10 does not equal an `i128` of 10. Keys and
expected values therefore use one explicit notation, an object with a single
type name:

| Notation | Soroban type |
|----------|--------------|
| `{ bool: true }`, `{ void: true }` | Boolean, void |
| `{ u32: 7 }`, `{ i32: -7 }` | 32-bit integers |
| `{ i128: "10" }`, also `u64`, `i64`, `u128`, `u256`, `i256` | Larger integers, as decimal strings to avoid precision loss |
| `{ symbol: Admin }`, `{ string: Example }` | Symbol, string |
| `{ bytes: "00ff" }` | Bytes, as lowercase hex |
| `{ address: account:bob }`, `{ address: contract:token }` | Address of a scenario account or contract |
| `{ vec: [...] }` | Vector of typed values |
| `{ map: [{ key: ..., value: ... }] }` | Map with typed keys and values |

Comparison is exact on both type and value. Map entries may be written in any
order, but duplicate keys are invalid. Raw XDR is not accepted, consistent with
the v1 rule that scenarios contain no XDR.

## Referencing keys

"Nested key" can mean two different things in Soroban, and they need different
treatment.

### Composite storage keys

A storage key may itself be structured. In Rust, contracts usually define an
enum:

```rust
#[contracttype]
pub enum DataKey {
    Admin,
    Balance(Address),
    Allowance(Address, Address),
}
```

The Soroban SDK encodes a variant as a vector that starts with the variant name.
Write that vector in `key.value`:

| Rust key | `key.value` |
|----------|-------------|
| `symbol_short!("COUNTER")` | `{ symbol: COUNTER }` |
| `DataKey::Admin` | `{ vec: [{ symbol: Admin }] }` |
| `DataKey::Balance(bob)` | `{ vec: [{ symbol: Balance }, { address: account:bob }] }` |
| `DataKey::Allowance(alice, bob)` | `{ vec: [{ symbol: Allowance }, { address: account:alice }, { address: account:bob }] }` |

A string form such as `balance:account:bob`, used in the proposal's sketch, is
rejected: it loses types and is ambiguous when a key contains the separator.

### Values nested inside an entry

A struct, map, or vector saved under one key is one stored value. Its inner
fields have no storage key of their own. Use `key.path` to select part of the
value after it has been read:

```yaml
key:
  durability: instance
  value: { symbol: CONFIG }
  path:
    - { field: limits }
    - { key: { address: account:alice } }
    - { index: 0 }
expected_value: { i128: "500" }
```

- `field` selects a named struct field. It is shorthand for a symbol map key.
- `key` selects a map entry by typed key.
- `index` selects a vector element, counting from zero.

If a segment is not found, the result is absent. If it does not fit the value,
such as `index` on a map, the assertion fails and names the segment. There are
no wildcards or expressions, so each assertion selects at most one value.

### Durability

`key.durability` is required and is `instance`, `persistent`, or `temporary`.
The same key may exist in each independently, so guessing could read the wrong
value. Instance storage is kept inside the contract's instance entry: the runner
reads that entry and looks up the key within it. Persistent and temporary values
each have their own ledger entry.

## State set by an invocation vs. pre-existing state

A final-value check cannot tell whether an invocation wrote a value or whether
it was already there. If `initialize` sets `Admin` to Alice and `set_admin(alice)`
silently does nothing, the final state still looks right. The optional fields
make the distinction explicit.

| Author's question | Fields |
|-------------------|--------|
| What is the value when the run ends? | none of the optional fields |
| What was the value right after this step? | `step` |
| Did this step create the value? | `step`, `change: created` |
| Did this step change it, and from what? | `step`, `change: updated`, `previous_value` |
| Did this step remove it? | `step`, `change: deleted`, `expected_value: { absent: true }` |
| Did this step leave pre-existing state alone? | `step`, `change: unchanged` |

```yaml
- type: contractState
  contract_id: token
  step: transfer
  key:
    durability: persistent
    value: { vec: [{ symbol: Balance }, { address: account:alice }] }
  change: updated
  previous_value: { i128: "100" }
  expected_value: { i128: "90" }
```

"Pre-existing" means present immediately before `step`, whether written by the
constructor or an earlier step. `change` compares the selected value, after
applying `key.path`, before and after the step:

| Before | After | `change` |
|--------|-------|----------|
| Absent | Present | `created` |
| Present | Different value | `updated` |
| Present | Absent | `deleted` |
| Same, or absent both times | Same, or absent both times | `unchanged` |

Rewriting an identical value counts as `unchanged`. The assertion describes
observable state, not whether the contract called a storage write.

Omitting `change` accepts any origin. A step that fails on chain has its storage
writes rolled back, so `unchanged` is also how a scenario checks that a rejected
call had no effect.

## Evaluation

RPC's `getLedgerEntries` returns only current state, so the runner cannot go
back and read an earlier step's result. It must collect evidence as it goes:

1. Validate all references and typed values before any network call, and collect
   the keys each step needs.
2. Before a step named by an assertion, read its keys to form the baseline.
3. Submit the step and wait for confirmation.
4. Take each key's before and after values from the ledger changes in the
   transaction's result metadata. These are exact for that transaction, so
   activity by others on public Testnet cannot alter them. A key that does not
   appear there was not changed, so its baseline value stands.
5. For assertions without `step`, read the keys once after the final step.
6. Apply `key.path` and compare.

### Outcomes

A failed lookup must never look like a missing value:

| Situation | Result |
|-----------|--------|
| Value found and equal | Passed |
| Value found but different in type or content | Failed, showing both |
| Entry confirmed absent | Compared with `{ absent: true }` |
| Entry is archived (its time to live has expired) | Failed, reported as archived, not absent |
| RPC error, timeout, or undecodable response | Run fails with an operational error |
| `step` was never submitted | Failed: no evidence available |

The result fits the existing report format: `expected` and `actual` hold the
typed values, and `message` identifies the contract, key, and step.

```json
{
  "type": "contractState",
  "status": "failed",
  "expected": { "value": { "i128": "90" }, "change": "updated" },
  "actual": { "value": { "i128": "100" }, "change": "unchanged" },
  "message": "State of token Balance(account:alice) after transfer did not match."
}
```

## Validation and limits

- Reject unknown `contract_id`, account, contract, and `step` references, as v1
  does for its own references.
- `step` must name an `invokeContract` or `deployContract` step.
- `change: deleted` requires `expected_value: { absent: true }`; `created` and
  `updated` forbid it. `created` also forbids `previous_value`.
- Suggested initial limits: nesting depth 4, path length 8, and 1 KiB per
  encoded key or expected value. The existing limit of 20 assertions per
  scenario also bounds the number of reads.
- Truncate large actual values in reports and say so. Comparison uses the full
  value.
- Treat stored data as untrusted when displaying it, and keep the existing
  secret-seed scan on scenario input.
- Reads use only the configured Testnet RPC endpoint. A scenario cannot select
  one.

## Alternatives considered

| Alternative | Reason not chosen |
|-------------|-------------------|
| Call a getter such as `balance(bob)` | Tests the getter, not storage, and not every value has one. `invocationResultEquals` already covers it |
| Accept raw XDR keys | Unreadable in review and forbidden by current validation |
| Separate `contractStateCreated` and `contractStateUpdated` types | Repeats the same fields in several types; `change` is clearer |
| Infer durability by trying each | Ambiguous when a key exists in more than one |

## Open questions

- Schema v1 uses camelCase field names, while this design keeps the snake_case
  names from the request (`contract_id`, `expected_value`, `previous_value`).
  One convention should be chosen before schema v2 is frozen.
- Are comparisons such as "at least" needed, or is equality enough to start?
- Should scenarios be able to check an entry's remaining time to live?

## Out of scope

- Implementing the assertion, schema v2, or the runner
- Listing or searching all of a contract's storage
- Reading contracts that the scenario did not declare
