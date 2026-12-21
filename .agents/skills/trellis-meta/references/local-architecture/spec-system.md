# Local Spec System

`.trellis/spec/` is the user's project-specific engineering spec library. Trellis is not about making AI memorize conventions; it injects relevant specs or requires the AI to read them at the right time.

## Directory Model

A common single-repository structure:

```text
.trellis/spec/
├── index.md
├── <actual-topic>.md
└── guides/
    ├── index.md
    └── ...
```

A common monorepo structure:

```text
.trellis/spec/
├── index.md
├── cli/
│   ├── index.md
│   ├── command-conventions.md
│   └── unit-test/
│       ├── index.md
│       └── ...
├── docs-site/
│   └── docs/
│       ├── index.md
│       └── ...
└── guides/
    ├── index.md
    └── ...
```

Use the root index if available, followed by applicable package and topic indexes. Keep the Pre-Development Checklist and Quality Check where applicable. Existing engineering layouts remain valid; neither a topic directory nor a separate index for every package is required.

## Package Configuration

`.trellis/config.yaml` can declare packages:

```yaml
packages:
  cli:
    path: packages/cli
  docs-site:
    path: docs-site
    type: submodule
default_package: cli
```

The AI can run:

```bash
python3 ./.trellis/scripts/get_context.py --mode packages
```

Text output lists existing indexes for the current project. `session.spec_scope` limits configured package navigation without filtering shared topics or per-file `paths` injection. The scope also does not grant or remove authorization. Use an explicit reference when the task needs a spec outside the displayed navigation.

## How Specs Enter Tasks

Before a task enters implementation, planning may write relevant specs into `implement.jsonl` / `check.jsonl` when the task needs spec or research context beyond the task artifacts:

```jsonl
{"file": ".trellis/spec/cli/command-conventions.md", "reason": "CLI command conventions"}
{"file": ".trellis/spec/cli/unit-test/conventions.md", "reason": "Test expectations"}
```

主会话按工作流读取适用规范；可选 JSONL 提供上下文引用，Teamwork 也可通过原生显式输入消费。清单不决定执行者或授权。

## What Specs Should Contain

Specs should contain executable engineering conventions for the project, not generic best practices:

- Where files should live.
- How error handling should be expressed.
- Input/output contracts for APIs, hooks, and commands.
- Patterns that are forbidden.
- Cases that require tests.
- Project-specific pitfalls and how to avoid them.

Update a project rule at its owner when authorized. Route changes to common workflow behavior to the selected workflow or applicable Skill's source, not to `.trellis/spec/`. Project-selected `registry.spec` content keeps its own owner and refresh behavior.

## Local Customization Points

| Need | Edit location |
| --- | --- |
| Add a project topic | An owner topic under `.trellis/spec/` and a link from the applicable existing index. |
| Change monorepo spec mapping | `packages`, `default_package`, or `session.spec_scope` in `.trellis/config.yaml`. |
| Supply references to a dispatched agent | The task's `implement.jsonl` or `check.jsonl` if that agent consumes it. |
| Change when specs should be updated | Solution Design and Convergence Phase guidance in `.trellis/workflow.md` and the `trellis-update-spec` skill. |

## Boundaries

`.trellis/spec/` is the user's project specification, not a permanent copy of Trellis built-in templates. The AI should encourage the user to update it according to the actual project code instead of treating Trellis default templates as immutable documents.

New-project `init` prepares neutral navigation. Ordinary existing-project `init` repairs only a missing local root index, preserving existing files, package mappings and deleted topics/guides. An explicitly repeated default init also recreates a deliberately deleted root index; no deletion intent is stored. External registry sources retain their owner, and unrecognized declarations stop local preparation. Ordinary update and session startup do not trigger this repair or semantic migration.

Use the available `trellis-spec-bootstrap` to establish or refresh source-backed conventions within the authorized task. Native file preparation and unchanged fingerprints do not establish semantic readiness. Do not add a second spec state ledger.
