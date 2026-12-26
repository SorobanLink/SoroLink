# `eventEmitted` Assertion Design

**Status:** Proposed, awaiting maintainer review. Nothing here is implemented.

This document defines how a scenario asserts that a Soroban contract emitted an
event, such as `transfer(from, to, amount)`. It refines the
[Soroban contract testing proposal](./PROPOSAL.md) and uses the contract aliases
and typed values from the
[`deployContract` design](./DEPLOY_CONTRACT_DESIGN.md#typed-values).

## Which events are matched

A Soroban event has an emitting contract ID, an ordered list of topics, and one
data value. Three categories exist:

| Category | Matched | Reason |
| --- | --- | --- |
| Contract | Yes | Emitted deliberately by contract code and part of the transaction result |
| System | No | Emitted by the host, not by the application under test |
| Diagnostic | No | Debugging output that depends on RPC node configuration, so results would not be reproducible |

Although such events are often called "diagnostic events", this assertion reads
only the contract category.

Events come from the confirmed transaction of one named step, not from a ledger
range query, so unrelated Testnet traffic cannot match. Events from contracts
called by the invoked contract belong to the same transaction and can be matched
through their own alias.

A failed transaction emits no contract events.

## Schema

```yaml
assertions:
  - type: eventEmitted
    step: transfer
    contractId: token
    topic:
      match: exact
      values:
        - { type: symbol, value: transfer }
        - { type: address, value: "account:alice" }
        - { type: address, value: "account:bob" }
    data: { type: i128, value: "10" }
```

| Field | Name in the issue | Required | Meaning |
| --- | --- | --- | --- |
| `type` | | Yes | `eventEmitted` |
| `step` | | Yes | An `invokeContract` or `deployContract` step |
| `contractId` | `contract_id` | Yes | Alias of the expected emitter, resolved to its `C...` ID at run time |
| `topic` | `topic` | Yes | Matcher for the ordered topic list |
| `data` | `data` | No | Matcher for the data value; omitted means data is not checked |
| `count` | | No | Number of matching events; the default is at least one |

`contractId` is an alias because the ID of a contract deployed during the run is
not known when the scenario is written. It is required because any contract can
emit an event that looks like a token transfer, so matching topics alone would
accept an imitation.

## Matching

### Value matchers

Each topic, and the data, is matched by one of these forms:

| Mode | Form | Matches |
| --- | --- | --- |
| Exact | `{ type: i128, value: "10" }` | Same type and same value |
| Type-only | `{ type: i128 }` | Any value of that type |
| Any | `{ type: any }` | Any value; used to skip a topic position |

Types must always agree: `i128` 10 does not match `u64` 10. Integers are compared
numerically, addresses after resolving aliases, and other scalars byte for byte.
There are no substring, regular expression, or numeric range matchers.

### Topics

`topic.match` controls the length:

- `exact` (default): the event has exactly as many topics as `values`.
- `prefix`: the event may have further topics after those listed.

Positions always matter because topic order is part of an event's definition.
`values` holds 1 to 4 matchers.

### Data

Scalar data uses a value matcher directly. Containers add a matching mode:

```yaml
# Map: "partial" ignores entries that are not listed.
data:
  type: map
  match: partial
  entries:
    - { key: { type: symbol, value: amount }, value: { type: i128, value: "10" } }
```

```yaml
# Vector: "exact" requires the same length; "prefix" allows further items.
data:
  type: vec
  match: exact
  items:
    - { type: i128, value: "10" }
    - { type: u32 }
```

- The default mode is `exact` for both. Partial matching must be requested.
- Map keys must be exact scalar values, and entry order is irrelevant.
- `{ type: map }` or `{ type: vec }` alone is a type-only match.
- Containers may be nested up to 3 levels, with at most 20 matchers per assertion.

### Count

```yaml
count: { exactly: 1 }   # or { atLeast: 2 }
```

`exactly: 0` asserts absence, for example that a rejected path did not emit a
transfer. It can pass only if the step succeeded, because a failed transaction
never has events and the check would prove nothing.

### Full partial and type-only example

```yaml
- type: eventEmitted
  step: transfer
  contractId: token
  topic:
    match: prefix
    values:
      - { type: symbol, value: transfer }
      - { type: any }
      - { type: address, value: "account:bob" }
  data: { type: i128 }
  count: { exactly: 1 }
```

## Contract-specific event schemas

There is no universal event format. The topics, their order, and the shape of the
data are chosen by each contract. Even tokens differ:

- A [SEP-41](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0041.md)
  transfer has the topics `transfer`, `from`, and `to`.
- The built-in Stellar Asset Contract adds a fourth topic naming the asset.
- Transfers to a muxed address can carry a map containing the amount and the
  muxed ID instead of a plain `i128`.

The design handles this in three layers:

1. **The core matcher is structural.** It knows Soroban types but no event names,
   so it works for every contract and needs no change when a fixture is added.
2. **Artifact metadata adds early checks.** Each allowlisted artifact version
   declares its events. If metadata exists, validation rejects an assertion that
   cannot match any declared event, such as a misspelled name or wrong data type,
   before any transaction is sent. Because artifacts are pinned, a contract
   change requires a new version and a deliberate scenario update.
3. **Standard shorthands may come later.** A `tokenTransferred` assertion could
   expand to an `eventEmitted` matcher. It is not part of this design.

`prefix` and `partial` let one scenario tolerate compatible additions, such as the
asset topic above. Metadata remains advisory for matching: the confirmed event
decides the result.

## Evaluation and reporting

1. Validate references, types, and limits with the rest of the scenario.
2. After all steps, read the named step's events from its stored transaction
   result. No further network request is needed.
3. Decode at most 50 events and 16 KiB of event data per step. If a step exceeds
   this, fail with an explicit limit error instead of matching a truncated list.
4. Keep contract events from the expected contract, apply the matchers, and
   compare the number of matches with `count`.

A failed match is an assertion failure. Missing or undecodable transaction results
are run errors and must never satisfy `exactly: 0`.

Reports contain the expected matcher, the number of matches, and up to 5 decoded
events from that contract. Known addresses appear as `account:<id>` or
`contract:<alias>`. Strings and bytes are truncated and escaped, because event
content is untrusted. Raw XDR is never included.

```json
{
  "type": "eventEmitted",
  "status": "failed",
  "step": "transfer",
  "expected": { "contractId": "token", "topic": ["transfer", "account:alice", "account:bob"], "data": "10", "count": "at least 1" },
  "actual": { "matches": 0, "events": [{ "topic": ["transfer", "account:alice", "account:bob"], "data": "9" }] },
  "message": "No event from token in step transfer matched; 1 event was inspected."
}
```

## Open questions

1. **Order-dependent or set assertions?** Each assertion here is independent, so a
   group of them behaves like a set: two assertions may match the same event, and
   relative order is not checked.

   | Option | Benefit | Cost |
   | --- | --- | --- |
   | Independent (proposed first) | Simple; unaffected by unrelated events | Cannot detect wrong order; needs `count` to detect duplicates |
   | Ordered subsequence | Expresses "approve, then transfer" | Needs a new assertion that holds a list of matchers |
   | Exact full sequence | Strictest; detects unexpected events | Breaks whenever a contract adds an event |

   Event order within a transaction is deterministic, so an additive
   `eventsEmittedInOrder` assertion using the ordered subsequence option is
   possible later. Reviewers should confirm that it can wait.
2. Should two assertions be prevented from matching the same event? The proposal
   is no, with `count` used for duplicates.
3. Should ordering ever span several steps? Steps are already sequential, so
   `step` may be sufficient.
4. Should a mismatch with artifact event metadata be an error, as proposed, or a
   warning?
5. Is the default of at least one match right, or should it be exactly one?

## Out of scope

- Implementation
- Classic operation effects, system events, and diagnostic events
- Querying historical events or events from other transactions

## Review

- [ ] Reviewed by a maintainer
