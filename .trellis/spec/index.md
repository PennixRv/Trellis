# Project Development Guidelines

Use the stable package keys in `.trellis/config.yaml` to select guidance.
Historical tasks retain their stored package bindings.

- [CLI](./cli/index.md) — commands, templates, scripts and platform integration.
- [Core](./core/index.md) — reusable SDK.
- [Paseo adapter](./paseo-adapter/index.md) — optional local SDK adapter.
- [Documentation site](./docs-site/index.md) — independently managed submodule.
- [Repository package map](./tech/repo/index.md).
- [Shared thinking guides](./guides/index.md).
- [Teamwork engineering contract](teamwork.md) — shared by CLI and Core.
- [Release process](release-process.md) — repository-wide publication contract.

## Pre-Development Checklist

Read the affected package index and its applicable topic guidelines before editing.
Existing layer names remain valid; new projects need no frontend/backend skeleton.

## Quality Check

Run the checks required by the affected package and record actual results and limits.
