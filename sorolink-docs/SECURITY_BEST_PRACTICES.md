# Security Best Practices for Scenario Authors

This guide describes the content that is **prohibited** in scenario files and explains why each restriction exists, what to use instead, and how the schema enforcement catches violations.

Scenario files are committed to source control, distributed with the repository, and executed by the test harness. Anything placed in a scenario is effectively public and will be run on behalf of every contributor. The rules below exist to keep the repository free of secrets, to keep tests deterministic and offline, and to prevent scenarios from being mistaken for real network activity.

---

## 1. Prohibited content at a glance

| Prohibited content | Why it is prohibited | Safe alternative |
| --- | --- | --- |
| **Secret seeds / private keys / mnemonics** | Committed secrets are permanently exposed in git history and can be reused against real networks. | Use the harness-provided deterministic test identities (see [§2](#2-secret-seeds-and-private-keys)). Never paste a real seed. |
| **Mainnet URLs and Mainnet network identifiers** | Scenarios must never touch a live network. A Mainnet URL can cause real value loss, rate-limit abuse, or accidental state changes. | Use the local/emulated network endpoints supplied by the harness (see [§3](#3-mainnet-urls-and-network-identifiers)). |
| **Realistic-looking account IDs** | An account ID that looks real may collide with an actual account, leak information about a real participant, or be copied into production code by mistake. | Use clearly synthetic, obviously-fake identifiers from the reserved test ranges (see [§4](#4-realistic-looking-account-ids)). |
| **Arbitrary command strings** | Free-form shell/command strings are an injection vector and make scenarios non-portable and non-deterministic. | Use the structured, allow-listed action types defined by the scenario schema (see [§5](#5-arbitrary-command-strings)). |

---

## 2. Secret seeds and private keys

### What is prohibited

- Any mnemonic phrase, seed phrase, or BIP-39 word list.
- Any raw private key, secret key, or keypair material (hex, base58, base64, or otherwise).
- Any "test key hint" that embeds a real or real-looking key, even partially (for example, a truncated key prefix or suffix).
- Environment-variable references that resolve to real secrets (for example, `$DEPLOYER_SECRET`).

### Why

- **Permanent exposure.** Git history is effectively immutable. A secret committed once must be treated as compromised forever, even if a later commit removes it.
- **Reuse risk.** Contributors frequently copy snippets between projects. A "test" key that is actually valid can be reused against a real network.
- **Non-determinism.** Real keys imply real state and real balances, which makes scenarios unrepeatable across machines and CI runs.

### Safe alternative

Use the deterministic identities provided by the harness. These are derived from fixed, publicly known test material and are guaranteed to hold no value on any real network:

```yaml
accounts:
  - name: alice
    identity: test://alice        # harness-provided deterministic identity
  - name: bob
    identity: test://bob
```

If a scenario needs a key-like value for display or formatting tests, use an obviously invalid placeholder from the reserved test namespace (see [§4](#4-realistic-looking-account-ids)) and mark it with a `synthetic: true` flag where the schema allows it.

---

## 3. Mainnet URLs and network identifiers

### What is prohibited

- Any URL pointing at a public Mainnet RPC, explorer, or API endpoint.
- Mainnet network identifiers, chain IDs, or passphrases (for example, `mainnet`, `public`, or the production network passphrase).
- Hard-coded hostnames or IP addresses of any external service.
- Any `http://` or `https://` URL that is not explicitly allow-listed by the harness.

### Why

- **Real value at risk.** A scenario that reaches Mainnet can submit real transactions, spend real funds, or mutate real state.
- **Offline and reproducible tests.** CI runs must not depend on external network availability, rate limits, or third-party uptime.
- **Data exfiltration.** External URLs can be used to leak scenario data or environment details to an attacker-controlled host.

### Safe alternative

Reference the network by its harness-provided alias. The harness resolves the alias to a local or emulated endpoint:

```yaml
network: local            # resolved by the harness; never a literal URL
```

If a scenario must assert on a URL (for example, to test link formatting), use a reserved, non-routable example domain:

```yaml
url: https://example.invalid/resource
```

`example.invalid` and the other RFC 2606 reserved domains are guaranteed never to resolve to a real service.

---

## 4. Realistic-looking account IDs

### What is prohibited

- Account IDs, public keys, or addresses that resemble real ones (correct length, correct alphabet, plausible checksum).
- Identifiers copied from block explorers, documentation examples, or production logs.
- Sequential or "pretty" identifiers that could plausibly be registered on a real network.

### Why

- **Collision with real accounts.** A syntactically valid identifier may belong to a real participant. Scenarios that reference it can be misread as targeting that account.
- **Information leakage.** Real identifiers in a public repository reveal information about real participants and their activity.
- **Copy-paste hazard.** Realistic identifiers get copied into production code because they look legitimate.

### Safe alternative

Use identifiers from the reserved synthetic namespace. They are structurally valid for parsing tests but are guaranteed not to correspond to any real account:

```yaml
accounts:
  - name: alice
    id: "SYNTHETIC_ACCOUNT_0001"
  - name: bob
    id: "SYNTHETIC_ACCOUNT_0002"
```

Guidelines for synthetic identifiers:

- Prefix with `SYNTHETIC_` (or use the harness's `test://` identity scheme).
- Use a monotonically increasing numeric suffix so identifiers are obviously generated, not observed.
- Never derive a synthetic identifier from a real one by changing a single character.

---

## 5. Arbitrary command strings

### What is prohibited

- Free-form shell commands, script snippets, or `exec`-style strings embedded in a scenario.
- Unstructured `args` arrays that are passed directly to a process.
- Template strings that interpolate environment variables or filesystem paths into a command.
- Any action whose type is not defined in the scenario schema's allow-list.

### Why

- **Injection vector.** Arbitrary command strings can execute unintended code on the machine running the tests.
- **Non-portability.** Shell commands depend on the host OS, shell, and installed tooling, so scenarios break across environments.
- **Non-determinism and auditability.** Free-form commands cannot be validated, sandboxed, or reasoned about by the harness.

### Safe alternative

Use the structured action types defined by the scenario schema. Each action has a fixed, validated shape:

```yaml
steps:
  - action: submit_transaction
    from: alice
    to: bob
    amount: "10.0000000"
  - action: assert_balance
    account: bob
    expected: "10.0000000"
```

If the action you need does not exist, **do not** work around it with a command string. Open an issue to add a first-class action type to the schema instead.

---

## 6. How schema enforcement catches violations

Scenario files are validated against the scenario JSON Schema before they are executed. Validation runs in two places:

1. **Locally**, via the scenario lint command, so authors get fast feedback.
2. **In CI**, as a required check on every pull request that touches `scenarios/`.

The schema enforces the rules in this guide through the following mechanisms:

### 6.1 Closed action vocabulary

The `action` field is an enum of allow-listed action types. Any unknown action — including `exec`, `shell`, `command`, or `run` — fails validation with an "unknown action" error. There is no free-form command field in the schema.

### 6.2 Pattern restrictions on identifiers

Account identifiers are validated against a pattern that requires the synthetic namespace:

```json
{
  "pattern": "^(SYNTHETIC_[A-Z0-9_]+|test://[a-z0-9_-]+)$"
}
```

Realistic-looking identifiers that do not match the reserved namespace are rejected at validation time.

### 6.3 URL allow-list

URL fields are validated against an allow-list of reserved, non-routable domains and harness aliases:

```json
{
  "pattern": "^https://([a-z0-9-]+\\.)?example\\.(invalid|test|example)(/.*)?$"
}
```

Any `http://` URL, any Mainnet hostname, and any external domain fails validation.

### 6.4 Secret detection

The schema forbids key-material fields (`seed`, `mnemonic`, `private_key`, `secret`) entirely. In addition, a pre-commit and CI secret scanner inspects scenario files for:

- BIP-39 word sequences.
- High-entropy hex or base58 strings of key length.
- Known key prefixes and truncated key hints.

A match fails the check even if the value is not in a schema-defined field.

### 6.5 Network identifier restrictions

The `network` field is an enum restricted to harness-provided aliases (`local`, `emulated`, `test`). Mainnet identifiers and literal URLs are rejected.

### 6.6 What to do when validation fails

Validation errors name the offending field and the rule it violated. Fix the scenario by switching to the safe alternative documented above — do **not** disable, weaken, or bypass the schema check. If you believe a rule is blocking a legitimate use case, open an issue describing the use case so the schema can be extended with a safe, structured alternative.

---

## 7. Checklist before opening a pull request

- [ ] No seeds, private keys, mnemonics, or key hints anywhere in the scenario.
- [ ] No Mainnet URLs, hostnames, or network identifiers.
- [ ] All account IDs use the synthetic namespace (`SYNTHETIC_*` or `test://*`).
- [ ] All steps use allow-listed action types — no command strings.
- [ ] Scenario lint passes locally.
- [ ] CI schema validation and secret scanning pass.

---

## Related documentation

- [Contributing Guide](../CONTRIBUTING.md)
- [Scenario Authoring Guide](./SCENARIO_AUTHORING.md)
- Scenario JSON Schema (`schemas/scenario.schema.json`)