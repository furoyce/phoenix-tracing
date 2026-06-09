# Phoenix Tracing for Codex

Local Codex plugin that exports Codex session rollouts to Arize Phoenix as OpenTelemetry traces with OpenInference-style attributes.

This plugin was built by forking the proven shape of the Langfuse Codex tracing plugin while keeping it separate so Langfuse and Phoenix can run side by side.

## What It Captures

- Codex turns as `AGENT` spans
- model responses as `LLM` spans
- tool calls as `TOOL` spans
- token usage, model/provider metadata, tool input/output, errors, and subagent nesting
- Codex session grouping through `session.id`

The plugin reads Codex rollout JSONL files from the Stop hook payload and maintains a Phoenix-specific sidecar file:

```text
<rollout>.phoenix
```

That sidecar is intentionally separate from Langfuse's `.langfuse` sidecar so the two exporters do not suppress each other.

## Configuration

Configuration precedence:

```text
defaults -> ~/.codex/phoenix.json -> <cwd>/.codex/phoenix.json -> ~/.env -> real shell env
```

Standard Phoenix env vars are supported:

```bash
PHOENIX_COLLECTOR_ENDPOINT=https://app.phoenix.arize.com
PHOENIX_API_KEY=...
PHOENIX_PROJECT_NAME=codex
```

Codex-scoped overrides are also supported and take precedence over standard `PHOENIX_*` values:

```bash
TRACE_TO_PHOENIX=true
PHOENIX_CODEX_COLLECTOR_ENDPOINT=https://app.phoenix.arize.com
PHOENIX_CODEX_API_KEY=...
PHOENIX_CODEX_PROJECT_NAME=codex
PHOENIX_CODEX_DRY_RUN=false
PHOENIX_CODEX_DEBUG=false
PHOENIX_CODEX_FAIL_ON_ERROR=false
PHOENIX_CODEX_MAX_CHARS=20000
```

`~/.env` is loaded by the hook, which is useful because Codex hooks do not necessarily inherit your interactive shell's exported environment.

## Build And Test

```bash
npm install
npm run validate
```

`npm run validate` runs:

- TypeScript typecheck
- self-contained bundle build into `dist/index.mjs`
- Vitest unit tests

The bundle is intentionally committed because Codex plugin hooks execute `dist/index.mjs` directly after install.

## Dry-Run Validation

Dry-run mode uses a console exporter and does not write `.phoenix` sidecars:

```bash
printf '%s' '{"hook_event_name":"Stop","transcript_path":"/path/to/rollout.jsonl"}' \
  | env TRACE_TO_PHOENIX=true \
        PHOENIX_CODEX_DRY_RUN=true \
        PHOENIX_CODEX_FAIL_ON_ERROR=true \
        node dist/index.mjs
```

## Codex Install

This repository is a Codex plugin root. For a local personal marketplace install, the marketplace entry should point to this directory as `./plugins/phoenix-tracing`.

Example install from the default personal marketplace:

```bash
codex plugin add phoenix-tracing@personal
```

Codex may prompt to trust the Stop hook on first use. The hook status message is:

```text
Uploading Codex trace to Phoenix
```

## Notes

- The hook fails open by default so telemetry issues do not block Codex.
- A live Phoenix upload requires a reachable Phoenix collector endpoint.
- Local Phoenix defaults commonly use `http://localhost:6006`; Phoenix Cloud uses an authenticated endpoint plus `PHOENIX_API_KEY`.
