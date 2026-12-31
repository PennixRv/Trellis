---
name: trellis-core-sdk
description: "@pennixrv/trellis-core / CLI package boundary, public exports, build and versioning contracts"
paths:
  - packages/core/**
  - packages/cli/src/**
  - packages/cli/test/**
  - packages/cli/package.json
  - packages/cli/scripts/bump-versions.js
  - packages/cli/scripts/release-preflight.js
  - packages/cli/scripts/release.js
  - package.json
  - .github/workflows/ci.yml
  - .github/workflows/publish.yml
---

# Trellis Core SDK

> Package boundary and coding rules for `@pennixrv/trellis-core` and the CLI.

---

## Overview

Trellis is split into two version-locked packages:

| Package                    | Responsibility                                                                                                                           |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `@pennixrv/trellis-core` | Reusable domain logic, storage primitives, reducers, task APIs, Teamwork APIs, and typed contracts.                                      |
| `@pennixrv/trellis`      | CLI argument parsing, terminal rendering, command wiring, process exit behavior, template installation, migrations, and release scripts. |

The CLI should be a thin shell around core where a capability needs to be shared with other integrations. The core package must stay independent of terminal UX and CLI process control.

---

## Package boundary

Core owns:

- Teamwork Session storage and event append/read helpers
- Teamwork Session metadata, thread, worker, and coordination state reducers
- task record helpers that are useful outside the CLI
- structured types shared by CLI, tests, and future SDK consumers
- pure validation and normalization logic that should not depend on Commander or Chalk
- the `mem` retrieval domain under `packages/core/src/mem/`: persisted-session readers (Claude Code / Codex / OpenCode), search and relevance scoring, dialogue-context extraction, brainstorm-phase slicing, and project aggregation

CLI owns:

- command definitions and option parsing (including `tl mem` argv parsing)
- help text and terminal output (including `tl mem` row formatting and `--json` shaping)
- prompts, confirmations, exit codes, and `process.exit`
- the OpenCode-unavailable stderr notice for `tl mem` (a presentation concern, not a core one)
- template copying, dogfooding paths, migration manifest application, and update UX
- release scripts and CI-specific package orchestration

When logic starts in the CLI but is needed by another package or embedding app, move the reusable part into core and leave only CLI rendering and option translation in the CLI package.

---

## Import rules

CLI code must import core through public exports:

```ts
import { parseTeamworkEventKind } from "@pennixrv/trellis-core/teamwork";
```

Do not deep-import core internals:

```ts
// forbidden
import { parseTeamworkEventKind } from "../../core/src/teamwork/internal/store/events";
```

Core public exports must be declared explicitly in `packages/core/package.json`. Do not expose wildcard internal paths. Export entries should provide `types`, `import`, and `default` targets.

### Subpath exports

Core exposes domains as explicit subpaths, not from one root barrel:

```ts
import { parseTeamworkEventKind } from "@pennixrv/trellis-core/teamwork";
import { searchMemSessions } from "@pennixrv/trellis-core/mem";
```

`mem` is published as the `@pennixrv/trellis-core/mem` subpath only. It is intentionally **not** re-exported from the `@pennixrv/trellis-core` root barrel — that keeps the root API small and stops `DialogueTurn` / `SearchHit` / `MemFilter` from leaking into the root surface. The `mem` public API is `listMemSessions`, `searchMemSessions`, `readMemContext`, `extractMemDialogue`, `listMemProjects`, plus their input/output types and `MemSessionNotFoundError`. Anything under `packages/core/src/mem/internal/` (JSONL/path helpers) is private and must not be deep-imported by the CLI.

The `mem` domain follows the same core API rules as the rest of core: no `zod`, no `console.*`, no `process.exit`. Structured search/context/extract results carry a `warnings` array; list/projects preserve their historical array return types and expose warnings through an optional `onWarning` callback. The CLI decides how to surface warnings and what exit code to use.

---

## Core API design

Core APIs return structured values and throw typed, domain-specific errors when callers need to handle failures.

Core APIs must not:

- call `process.exit`
- print terminal output
- depend on Chalk, Commander, Inquirer, or CLI-only helpers
- read CLI argv directly
- assume the current working directory unless the API contract says so

Prefer small composable functions over one function that parses options, mutates storage, and formats output. The CLI can compose the pieces for user-facing commands.

---

## Storage and state

State transitions should have one owner.

For Teamwork Session and thread work:

- event file format belongs to core
- event append and sequence allocation belong to core
- durable idempotency for keyed mutation replays belongs to Core; keyed
  writes must check the persisted Teamwork Session event log inside the append lock and
  return the original event only for the same business payload, excluding
  generated sequence/timestamp; same-kind conflicting replays fail
- reducers that compute session, thread, worker, and coordination projections belong to Core
- CLI commands call Core APIs and render results

Do not duplicate `lastSeq`, event classification, linked context parsing, or thread status rules across command files. Add a core helper instead, then use it from the CLI.

---

## Teamwork runtime APIs

Core owns reusable Teamwork event and worker APIs so the CLI and other
integrations share one implementation instead of re-parsing `events.jsonl`
and re-implementing durable worker state.

Core owns:

- worker lifecycle event schema (`undeliverable`, `interrupt_requested`,
  `turn_started`, `turn_finished`, `interrupted`) and `spawned.inboxPolicy`
- `reduceWorkerRegistry` — the SOT worker-state projection (pure; durable
  events only, never pid files or inbox cursors)
- `listWorkers` / `watchWorkers` — worker read/watch APIs
- `probeWorkerRuntime` / `reconcileWorkerLiveness` — host-local pid-file
  observation, kept separate from the durable projection;
  `reconcileWorkerLiveness` defaults to no durable writes
- `readTeamworkEvents` and `watchTeamworkEvents` — session event reads and watches
- `parseTeamworkEvents` + `TeamworkEventLogError` — shared unfiltered snapshot
  decoder for captured bytes, without a separate CLI schema
- `readTeamworkEventSnapshot` — bounded streaming validation of an already
  captured or caller-locked file; optional kind selection limits retained
  content, never skips validation of other rows
- `watchTeamworkSessions` + `teamworkSessionCursorKey` — cross-session event
  fan-in with per-session cursors and dynamic project/global discovery
- `matchesInboxPolicy` + delivery modes (`classifyDelivery`,
  `DeliveryMode`) — delivery classification
- the provider-injected runtime contract (`WorkerRuntime`,
  `WorkerStartInput`, `WorkerInterruptResult`, …) plus `spawnWorker`,
  `requestInterrupt`, and `interruptWorker`

CLI owns: Commander argv, terminal rendering, exit codes, provider adapter
implementations, the supervisor process launch / signal /
pid-file details, and `process.exit`. Core must not import CLI provider
adapters or shell-specific process behavior; the `WorkerRuntime` is
injected. Do not move `packages/cli/src/commands/teamwork/supervisor.ts`
wholesale into Core.

`spawnWorker` shares the native per-worker spawn lock with CLI launch/kill.
It rejects an active same-name worker before calling the injected runtime.
A private `.reservation` records the launch identity before the side effect,
then retains the original runtime handle and keyed `spawned` payload until
publication completes. The prompt is represented by a digest solely to bind
an exact recovery request without retaining another prompt body.
Retrying the same call after publication failure completes only that original
fact; it does not call `runtime.start` again. Changed input or an unresolved
start without a recorded handle is refused. Such an unknown start remains the
injected runtime owner's responsibility to inspect; Core cannot infer its exit
or safely stop another process. Errors retain the known handle and original
fact in `cause`. Success returns the generation at its own committed prefix,
not a later same-name registration.

Interrupt intent and execution are separate: `requestInterrupt` queues to the
supervisor, while `interruptWorker` records `executor: "runtime"` and calls
only its injected owner. Both accept an optional stable `idempotencyKey`.
The latter replays a confirmed result, refuses an unknown prior action instead
of invoking it twice, and preserves `queued`, `unsupported` and `failed`
outcomes rather than reporting all of them as `no-active-turn`.

---

## Build and typecheck contract

Fresh checkouts do not have `packages/core/dist`. The root `typecheck` script must build core before checking the CLI so TypeScript can resolve core declarations.

Required order:

```bash
pnpm --filter @pennixrv/trellis-core build
pnpm --filter @pennixrv/trellis typecheck
```

The release and CI flows must keep this order. A CLI typecheck that only works after a developer has previously built core locally is invalid.

---

## Versioning contract

Core and CLI always publish together with the exact same version.

During development:

- CLI depends on core with `workspace:*`.
- Core and CLI can be tested independently.

During release:

- `bump-versions.js` updates both package versions together.
- `verify-packed-cli` confirms pnpm rewrote `workspace:*` to the exact release version in the packed CLI artifact.
- CI publishes core first, then CLI.
- CI verifies both packages are visible on public npm.

Release/versioning details live in `release-process.md`.

---

## Tests

Core behavior should be tested in `packages/core` when the behavior can run without CLI rendering. CLI tests should cover option parsing, terminal output, command orchestration, and integration with template/migration flows.

If a CLI test duplicates a pure core test, move the pure assertion to core and keep only the CLI-specific behavior in the CLI test.

`mem` is the worked example of this rule: the pure retrieval/search/phase/adapter tests live in `packages/core/test/mem/**`, while `packages/cli/test/commands/mem-*.test.ts` keeps only CLI-wrapper coverage — argv parsing, `--json` output shape, exit behavior, and the OpenCode warning.

## Boundary: core task schema vs .trellis Python scripts

`packages/core/src/task/schema.ts` is the single TS-side source of truth for the
`task.json` shape (including `meta: Record<string, unknown>` with its own
validation). The `.trellis/scripts/` Python layer implements _behavior_ on top of
that shape (create/list/set-meta/validate/journal rendering) and has NO parallel
implementation in core — jsonl validation, list tree rendering, and journal
rendering exist only in Python.

The standalone record writer emits the 24 canonical fields first, then existing
unknown own keys in their JavaScript enumeration order. Prototype-named JSON
keys (`constructor`, `toString`, `__proto__`) are ordinary data, including nested
metadata. Native JSON parsing/serialization retains its existing number and key
ordering semantics; the writer does not promise byte-identical JSON, arbitrary
integer precision or original lexical key ordering. Python layout rollback's
original-byte contract is separate.

Workflow classification and scalar types agree with the native Python reader:
implementation/combined routes include implementation; analysis routes exclude
it, including valid withdrawal routes. Enum values and revision strings must
have their declared JSON types, not values accepted through string coercion.
Malformed persisted input is rejected without mutation. Shared record fixtures
and dual-reader regressions exercise these boundaries without giving the Core
writer ownership of lifecycle transitions.

Task directory validation accepts the native `MM-DD-<plain slug>` contract,
including explicit Unicode, spaces and lengths already accepted by the
filesystem; it does not substitute a protocol ID's ASCII/128-character limit.
Delegation runtime lookup uses the literal safe task filename, retaining parent
containment and symlink checks. Package, attempt and transport ID limits remain
their separate contracts. Native create → closeout → complete → reopen → rename
regressions cover these task names.

`TaskWorkflowState.route_dependencies` is the optional persisted declaration;
the separate `route_dependency_admission` is its current check. Legacy records
without the declaration remain readable. When both are present their unique
nonempty dependency names must agree. The native Task CLI owns invalidation,
evidence refresh and business admission; SDK parsing does not certify an
external dependency as ready.

Rule of thumb when changing task behavior:

- New/changed `task.json` **field or shape** → update `schema.ts` AND the Python
  writers together.
- New **behavior** on existing fields (flags, rendering, warnings) → Python
  (template + dogfood copies) only; core needs nothing.
- The only template code with a genuine dual implementation is sub-agent context
  injection (Python shared hook ↔ Pi extension) — see the Context Injection
  Limits Contract in platform-integration.md.
