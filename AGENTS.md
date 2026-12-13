# Agent Instructions

## Architecture

Codex → bridge → llama.cpp, using native `/v1/responses`. The bridge translates Codex tool declarations, calls, and history. Codex owns MCP discovery, approvals, and execution. llama.cpp runs inference. See the [architecture contract](DESIGN.md#architecture-contract).

- [src/bridge.ts](src/bridge.ts) owns tool validation, name mapping, and request and response translation.
- [src/server.ts](src/server.ts) owns HTTP routes, SSE ordering and cancellation, and the optional MCP relay.
- [src/cli.ts](src/cli.ts) owns CLI startup and example generation. Edit `src/` and regenerate `dist/` with `pnpm build`.

## Protocol Changes

- Trace the full round trip before changing a tool shape. Check the Codex request, the llama.cpp request and response, and the next Codex turn. Use fixtures or traces from the affected versions.
- Preserve tool identity, call IDs, schemas, caller restrictions, and result history across streaming and non-streaming paths. Reject ambiguous names and unsupported tool declarations before forwarding requests.
- Preserve SSE ordering and upstream cancellation. For stream changes, test terminal events and early disconnects.
- Update the README and examples when user-facing behavior or configuration changes.

## Verification

- Issues are managed in GitHub fork
- Use the versions in `package.json` and install with `pnpm install --frozen-lockfile`. Update the manifest and lockfile together when dependency declarations change.
- Run `pnpm format:check`, `pnpm lint`, `pnpm check`, and `pnpm test` for code changes. Use deterministic local fixtures for regression tests.
- Run `pnpm test:e2e` for protocol or CLI changes. Run it in a credential-free environment with OS isolation and loopback access. The real Codex fixture uses `danger-full-access`, and `pnpm run ci` includes it.
- Verify model-specific claims against the affected llama.cpp build and model. Report fixture results and live results explicitly.
