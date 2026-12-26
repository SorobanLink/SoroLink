# Stellar CLI (Soroban CLI) Integration

The Stellar CLI (`stellar contract`, formerly the Soroban CLI) is the standard tool for building, deploying, and testing Soroban smart contracts. SoroLink is a scenario-testing framework that runs end-to-end flows against deployed contracts. This document explains how the two tools complement each other and how to use them together.

## How Stellar CLI and SoroLink Complement Each Other

| Concern | Stellar CLI | SoroLink |
| --- | --- | --- |
| Build contracts | `stellar contract build` | — |
| Deploy contracts | `stellar contract deploy` | — |
| Contract-level testing | `stellar contract invoke`, `stellar contract upload` | — |
| Scenario / flow testing | — | Scenario definitions, assertions, multi-contract flows |
| Local network management | `stellar network start` (local), `stellar network add` | Uses the network configured by the Stellar CLI |

In short:

- **Stellar CLI** handles the *contract lifecycle*: compiling WASM, uploading and deploying contracts, and invoking individual contract functions.
- **SoroLink** handles *scenario testing*: orchestrating sequences of calls across one or more deployed contracts, asserting on state and return values, and validating end-to-end behavior.

A typical workflow uses the Stellar CLI to get contracts onto a network, then points SoroLink at those deployed contract IDs to run scenarios.

## Installation

### Prerequisites

- Rust toolchain (stable) with the `wasm32-unknown-unknown` target:
  ```bash
  rustup target add wasm32-unknown-unknown
  ```
- A local Soroban network (for local development) or access to a testnet.

### Install the Stellar CLI

Install via Cargo:

```bash
cargo install --locked stellar-cli
```

Or install a prebuilt binary from the [Stellar CLI releases](https://github.com/stellar/stellar-cli/releases).

Verify the installation:

```bash
stellar --version
```

### Minimum Version Requirements

- **Stellar CLI:** `v21.0.0` or later (the `stellar contract` subcommand set and local network support used in this guide require v21+).
- **Rust:** `1.75` or later.
- **SoroLink:** see the repository `README.md` for the current minimum version.

> Note: The Stellar CLI was previously named `soroban-cli`. If you have an older `soroban` binary installed, uninstall it and use `stellar` instead. Commands such as `soroban contract deploy` map to `stellar contract deploy`.

## Example Workflow: Deploy with Stellar CLI, Test with SoroLink

### 1. Build the contract

```bash
cd sorolink-contracts
stellar contract build
```

This produces a WASM artifact under `target/wasm32-unknown-unknown/release/`.

### 2. Configure a network

For local development, start a local network:

```bash
stellar network start local
```

Or add a testnet:

```bash
stellar network add testnet \
  --rpc-url https://soroban-testnet.stellar.org \
  --network-passphrase "Test SDF Network ; September 2015"
```

### 3. Deploy the contract

```bash
stellar contract deploy \
  --wasm target/wasm32-unknown-unknown/release/my_contract.wasm \
  --network local \
  --source-account default
```

The command prints the deployed contract ID, for example:

```
CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM
```

Record this contract ID — SoroLink scenarios reference it.

### 4. Reference the deployed contract in a SoroLink scenario

Create a scenario file (for example `scenarios/my_flow.yaml`) that references the deployed contract ID:

```yaml
name: my_flow
network: local
contracts:
  my_contract: CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM
steps:
  - invoke:
      contract: my_contract
      function: initialize
      args:
        - value: 42
  - invoke:
      contract: my_contract
      function: get_value
      expect:
        return: 42
```

### 5. Run the scenario with SoroLink

```bash
sorolink run scenarios/my_flow.yaml
```

SoroLink executes each step against the network and contract IDs you configured, asserting on return values and state.

## Tips

- Keep contract IDs in a single place (e.g., an environment file or scenario `contracts:` block) so redeployments only require updating one reference.
- Use `stellar contract invoke` to sanity-check a contract function before writing a full SoroLink scenario.
- When redeploying, the contract ID changes; update your scenario's `contracts:` mapping accordingly.
- For CI, deploy contracts with the Stellar CLI in a setup step, then run SoroLink scenarios against the deployed IDs.