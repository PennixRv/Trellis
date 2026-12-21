# Core Guidelines

Scope: `packages/core/`. Core owns reusable SDK and domain primitives, independent of CLI rendering and process control.

## Source Map

| Area | Path |
| --- | --- |
| Public root surface | `packages/core/src/index.ts` |
| Teamwork sessions, events and reducers | `packages/core/src/teamwork/` |
| Persisted-session readers and search | `packages/core/src/mem/` |
| Task records, schema, phase and path helpers | `packages/core/src/task/` |
| Public test helpers | `packages/core/src/testing/` |
| Core tests | `packages/core/test/` |

## Pre-Development Checklist

- Read the [Core SDK contract](trellis-core-sdk.md) before editing Core or moving reusable logic between packages. Core must not print terminal output, call `process.exit`, parse argv or depend on Chalk, Commander or Inquirer. CLI imports public subpaths declared in the Core `package.json`.
- For Teamwork or mem work, read the [Teamwork contract](../teamwork.md) or [mem contract](../cli/commands-mem.md). Follow [test conventions](../cli/unit-test/conventions.md).
- Keep the package root surface small. Core and CLI release together as specified in the [release contract](../release-process.md).

## Quality Check

Run package-scoped `lint`, `typecheck`, and `test` as applicable. For CLI imports or release packaging, also run root `pnpm typecheck`.
