# NodeDeck community integration & widget SDK (issue #37)

`sdk/sdk.js` is the contract for adding services and dashboard widgets without
editing any core file. An integration is **one manifest + one adapter module**;
it is installed into a local registry directory, checksummed, and run behind a
narrow, capability-gated interface. This document is the stable developer guide;
the browser-side widget contract remains in `docs/INTEGRATIONS.md`.

## Trust model

- Only **locally installed, explicitly approved** packages run. Approval is the
  call to `installIntegration()`; there is no remote-code loading anywhere.
- Adapters receive a **default-deny context**: they see only their validated
  config values and the capabilities granted in the manifest. Secrets never
  reach an adapter unless the operator supplied them as declared config.
- Every adapter file is checksummed (SHA-256) in `lock.json` at install time and
  re-verified on every load. A mismatch rejects the package instead of running it.

## Manifest schema v1

```json
{
  "sdkVersion": 1,
  "id": "my-service",
  "version": "1.0.0",
  "description": "optional, <= 300 chars",
  "capabilities": ["net.http.get", "ui.widget.status"],
  "configSchema": { "baseUrl": { "type": "string", "required": true } },
  "healthCheck": { "timeoutMs": 5000 },
  "widgets": [{ "type": "status-card", "title": "My service" }]
}
```

| Field | Rules |
|---|---|
| `sdkVersion` | must equal the build's `SDK_VERSION` (currently 1). Any other value throws `SDK_VERSION_UNSUPPORTED` — the runner refuses rather than guessing compatibility. |
| `id` | slug `[a-z0-9][a-z0-9-]{1,63}` |
| `version` | `x.y.z` |
| `capabilities` | subset of the capability list below; unknown tokens throw `INVALID_CAPABILITY` |
| `configSchema` | map of `{ type: string\|number\|boolean, required?, default? }`; defaults must match the declared type |
| `healthCheck.timeoutMs` | 1..60000, default 6000 |
| `widgets` | strict declarative schema (below); unknown fields are rejected |

## Capabilities

| Token | Grants |
|---|---|
| `net.http.get` | outbound GET through the size/timeout-limited runner (`ctx.httpGet`) |
| `ui.widget.status` | status-card widgets |
| `ui.widget.metric` | metric widgets |
| `ui.widget.link` | link widgets |
| `ui.widget.action` | action widgets (operator-reviewed) |

A widget kind whose capability is missing throws `WIDGET_CAPABILITY_REQUIRED`
at validation time, so a manifest can never declare UI it is not allowed to show.

## Adapter contract

```js
module.exports = {
  probe: async function (ctx) {
    // ctx.config  — validated, sanitised config values (declared keys only)
    // ctx.has(capability), ctx.log(event, fields), ctx.httpGet(url, opts)
    return { state: 'up', summary: 'reachable', details: [{ label: 'latency', value: '12 ms' }] };
  },
};
```

- **State taxonomy** (same as `integrations.js`): `up | degraded | down |
  unsupported | blocked | disabled`. Anything else throws `INVALID_PROBE_RESULT`.
- **Limits enforced by the SDK, not the adapter:** per-request timeout (default
  6 s, max 60 s), response-size cap (default 256 KiB, checked via
  `Content-Length` and while streaming the body), whole-probe timeout from
  `healthCheck`, cancellation via an external `AbortSignal`, structured logging
  events (`http.get`, `http.timeout`, `http.rejected`, `capability.denied`).
- **Errors are `SdkError` with stable codes**: `SDK_VERSION_UNSUPPORTED`,
  `INVALID_MANIFEST`, `INVALID_CAPABILITY`, `CONFIG_INVALID`, `CAPABILITY_DENIED`,
  `INVALID_URL`, `RESPONSE_TOO_LARGE`, `HTTP_TIMEOUT`, `CANCELLED`,
  `PROBE_TIMEOUT`, `INVALID_ADAPTER`, `INVALID_PROBE_RESULT`, `CHECKSUM_MISMATCH`,
  `LOCK_CORRUPT`, `PATH_ESCAPE`.

## Widget schema (strict, declarative)

| Type | Fields | Required capability |
|---|---|---|
| `status-card` | `title` (≤80), `description?` (≤200) | `ui.widget.status` |
| `metric` | `name` (slug), `label?`, `unit?` | `ui.widget.metric` |
| `link` | `label`, `url` (http/https only, ≤500) | `ui.widget.link` |
| `action` | `label`, `actionId` (slug) | `ui.widget.action` |

No HTML, no scripts, no event handlers — renderers consume this data shape only.

## Install / approve / verify / uninstall

```js
const sdk = require('./sdk/sdk.js');

// Explicit approval: validates the manifest, writes <id>.manifest.json +
// <id>.adapter.js into the registry dir, records the adapter SHA-256 in lock.json.
await sdk.installIntegration(registryDir, { manifest, adapterCode });

// Fail-safe load: re-verifies every checksum; tampered or invalid packages are
// returned in `rejected` (with reason codes), never executed.
const { entries, rejected } = await sdk.loadInstalled(registryDir);

// Probe through the verified pair:
const result = await sdk.runProbe(entries[0].manifest, entries[0].adapter, {
  config: { baseUrl: 'https://svc.invalid' },
  fetchImpl,            // injectable for tests; global fetch in production
  signal,               // optional AbortSignal for cancellation
  log,                  // optional structured-log sink
});

// Uninstall cleanup removes both files and the lock entry.
await sdk.uninstallIntegration(registryDir, 'my-service');
```

## Version compatibility policy

The SDK is versioned by `SDK_VERSION` (major). A manifest targeting a different
major version is refused with `SDK_VERSION_UNSUPPORTED` at validation, install
and load time — fail-safe, never best-effort. Bumping the major version is a
breaking change reserved for contract revisions documented here.

## Sample integration & contract harness

`examples/sample-integration/` ships a complete reference integration
(`sample.manifest.json` + `sample.adapter.js`) that passes the full contract
without any core file being edited. The harness `tests/sdk-contract.test.js`
runs it end-to-end: healthy probe → `up`, odd payload → `unsupported`, HTTP
failure → `down`, stripped capabilities → `CAPABILITY_DENIED`, SDK v2 manifest →
`SDK_VERSION_UNSUPPORTED`, and an install→verify→probe→uninstall round trip.
Run it with:

```sh
npx vitest run tests/sdk.test.js tests/sdk-contract.test.js
```

## Security notes

- No arbitrary remote code execution: adapters are local files, checksum-pinned.
- Integrations cannot access secrets or privileged actions beyond granted
  capabilities; `ctx.httpGet` simply does not exist without `net.http.get`.
- URLs are restricted to http(s); widget links likewise. Config values pass
  through type validation and undeclared keys are stripped.