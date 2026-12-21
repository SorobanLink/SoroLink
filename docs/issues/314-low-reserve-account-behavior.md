# #314 Low reserve account behavior coverage

## Built
- `sorolink-backend/scenarios/low-reserve-trustline.yaml`: Testnet scenario that drains a
  generated, funded account and then attempts `changeTrust`, asserting the exact
  `tx_failed` / `op_low_reserve` failure and that the trustline was never created
  (`trustlineMissing`). No fixed base reserve is hard-coded; the drain amount is chosen
  so the account is left with only the fee/reserve floor regardless of the network's
  current base reserve.

## Remaining
- Add a deterministic unit test (no live Testnet) that runs the scenario against a
  stubbed Horizon/gateway returning `op_low_reserve` and asserts the report records the
  failure and unchanged ledger state.
  - Files: `sorolink-backend/test/low-reserve.test.ts` (new), reusing the fake gateway
    helpers in `sorolink-backend/test/stellar-gateway.test.ts`.
  - Order: register the scenario in the test fixture, stub `submit` to throw a
    `tx_failed`/`op_low_reserve` error, assert `stepFailedWith` and `trustlineMissing`.
  - Done when: `npm run check` passes and the test never touches the network.
