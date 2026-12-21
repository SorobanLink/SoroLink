# Dependency license policy

SoroLink is released under the MIT License, so its npm dependencies must have
licenses that are compatible with it. The
[License check workflow](../.github/workflows/license-check.yml) runs on every
pull request and on `main`, and fails when a dependency is not covered by this
policy.

The check reads `package-lock.json` in `sorolink-backend`, `sorolink-frontend`,
and `sorolink-cli`. It covers direct, transitive, development, and optional
dependencies for every platform. A dependency with no declared license fails.

## Allowlist

The source of truth is
[`.github/license-allowlist.json`](../.github/license-allowlist.json). These
licenses are accepted for any dependency:

| License | Notes |
| --- | --- |
| `MIT` | Same license as SoroLink |
| `Apache-2.0` | Permissive, with a patent grant |
| `BSD-2-Clause`, `BSD-3-Clause`, `0BSD` | Permissive BSD family |
| `ISC` | Permissive, equivalent to MIT |
| `BlueOak-1.0.0` | Permissive |

For compound licenses, every license joined by `AND` must be allowed, and at
least one license joined by `OR` must be allowed.

## Exceptions

An exception accepts one license for one package. If the package later changes
its license, the check fails again.

| Package | License | Why it is accepted |
| --- | --- | --- |
| `lightningcss`, `lightningcss-*` | `MPL-2.0` | Build tool used by Vite and Vitest. Accepted only as a development dependency. |
| `@img/sharp-libvips-*` | `LGPL-3.0-or-later` | Optional Next.js image library, used unmodified as a separate shared library |
| `@img/sharp-win32-*` | `Apache-2.0 AND LGPL-3.0-or-later` | Windows build of sharp that bundles libvips |
| `@img/sharp-wasm32` | `Apache-2.0 AND LGPL-3.0-or-later AND MIT` | WebAssembly build of sharp that bundles libvips |
| `caniuse-lite` | `CC-BY-4.0` | Browser support data that requires attribution only |

## Run the check locally

From the repository root, with no installation needed:

```bash
node .github/scripts/check-licenses.mjs sorolink-backend sorolink-frontend sorolink-cli
```

## When the check fails

1. Prefer an alternative dependency with an allowed license.
2. If there is none, propose a change to the allowlist or a package exception in
   your pull request. Explain why it is compatible with SoroLink's MIT license,
   and update the tables above.
3. A maintainer must approve the change. Do not add GPL or AGPL licenses to the
   allowlist.
