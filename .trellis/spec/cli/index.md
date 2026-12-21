# CLI Guidelines

Scope: `packages/cli/` and its shipped templates; `.trellis/scripts/` mirrors
`packages/cli/src/templates/trellis/scripts/` byte for byte.

## Pre-Development Checklist

- For TypeScript, consult [quality guidelines](quality-guidelines.md), [error handling](error-handling.md), and [logging](logging-guidelines.md).
- For scripts and file mutation, consult [script conventions](script-conventions.md) and [filesystem safety](filesystem-safety.md), including the mirrored Python tree.
- For initialization, templates and hosts, consult [platform integration](platform-integration.md), [configurator helpers](configurator-shared.md), [directory structure](directory-structure.md), and the [workflow-state contract](workflow-state-contract.md).
- For spec loading, consult [spec injection](spec-injection.md). For CLI/Core boundaries, consult the [Core SDK contract](../core/trellis-core-sdk.md).
- Read [test guidelines](./unit-test/index.md) before adding regression coverage.
- Read [shared thinking guides](../guides/index.md).

## Command and Release Contracts

- Distribution and updates: [release process](../release-process.md), [migrations](migrations.md), [`update`](commands-update.md), [`upgrade`](commands-upgrade.md).
- Project sources and platforms: [`workflow`](commands-workflow.md), [`platforms`](commands-platforms.md).
- Task continuity and collaboration: [`task continuity`](commands-task-continuity.md), [Teamwork](../teamwork.md), [delegated checkouts](commands-worktree-delegation.md).
- Memory and reversible removal: [`mem`](commands-mem.md), [`ablate` and `restore`](commands-ablate.md), [`uninstall`](commands-uninstall.md) and its [scrubbers](uninstall-scrubbers.md).

## Quality Check

Run focused Vitest coverage, then the package's `typecheck`, `lint`, `lint:py`
and `build` scripts. Broaden testing for shared generator/writer changes.
