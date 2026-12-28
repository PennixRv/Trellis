<p align="center">
<picture>
<source srcset="assets/trellis.png" media="(prefers-color-scheme: dark)">
<source srcset="assets/trellis.png" media="(prefers-color-scheme: light)">
<img src="assets/trellis.png" alt="Trellis Logo" width="500" style="image-rendering: -webkit-optimize-contrast; image-rendering: crisp-edges;">
</picture>
</p>

<p align="center">
<strong>An out-of-the-box engineering framework for AI coding.</strong><br/>
<sub>AI writes code fast, but every session it starts from scratch — no memory of your project, your conventions, or your team's requirements. Trellis persists specs, tasks, and memory into your repo, so any coding agent works to your engineering standards.</sub>
</p>

<p align="center">
<a href="./README_CN.md">简体中文</a> •
<a href="https://docs.trytrellis.app/">Docs</a> •
<a href="https://docs.trytrellis.app/start/install-and-first-task">Quick Start</a> •
<a href="https://docs.trytrellis.app/advanced/multi-platform">Supported Platforms</a> •
<a href="https://docs.trytrellis.app/start/real-world-scenarios">Use Cases</a>
</p>

<p align="center">
<a href="https://www.npmjs.com/package/@pennixrv/trellis"><img src="https://img.shields.io/npm/v/@pennixrv/trellis.svg?style=flat-square&color=2563eb" alt="npm version" /></a>
<a href="https://www.npmjs.com/package/@pennixrv/trellis"><img src="https://img.shields.io/npm/dw/@pennixrv/trellis?style=flat-square&color=cb3837&label=downloads" alt="npm downloads" /></a>
<a href="https://github.com/PennixRv/Trellis/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-16a34a.svg?style=flat-square" alt="license" /></a>
<a href="https://github.com/PennixRv/Trellis/stargazers"><img src="https://img.shields.io/github/stars/PennixRv/Trellis?style=flat-square&color=eab308" alt="stars" /></a>
<a href="https://docs.trytrellis.app/"><img src="https://img.shields.io/badge/docs-trytrellis.app-0f766e?style=flat-square" alt="docs" /></a>
<a href="https://discord.com/invite/tWcCZ3aRHc"><img src="https://img.shields.io/badge/Discord-Join-5865F2?style=flat-square&logo=discord&logoColor=white" alt="Discord" /></a>
<a href="https://github.com/PennixRv/Trellis/issues"><img src="https://img.shields.io/github/issues/PennixRv/Trellis?style=flat-square&color=e67e22" alt="open issues" /></a>
<a href="https://github.com/PennixRv/Trellis/pulls"><img src="https://img.shields.io/github/issues-pr/PennixRv/Trellis?style=flat-square&color=9b59b6" alt="open PRs" /></a>
<a href="https://deepwiki.com/mindfold-ai/Trellis"><img src="https://img.shields.io/badge/Ask-DeepWiki-blue?style=flat-square" alt="Ask DeepWiki" /></a>
<a href="https://chatgpt.com/?q=Explain+the+project+mindfold-ai/Trellis+on+GitHub"><img src="https://img.shields.io/badge/Ask-ChatGPT-74aa9c?style=flat-square&logo=openai&logoColor=white" alt="Ask ChatGPT" /></a>
</p>

<p align="center">
<img src="assets/trellis-demo.gif" alt="Trellis workflow demo" width="100%">
</p>

## Why Trellis?

| Capability | What it changes |
| --- | --- |
| **Auto-injected specs** | Write conventions once in `.trellis/spec/`, then let Trellis inject the relevant context into each session instead of repeating yourself. |
| **Task-centered workflow** | Keep PRDs, implementation context, review context, and task status in `.trellis/tasks/` so AI work stays structured. |
| **Project memory** | Journals in `.trellis/workspace/` preserve what happened last time, so each new session starts with real context. |
| **Team-shared standards** | Specs live in the repo, so one person's hard-won workflow or rule can benefit the whole team. |
| **Multi-platform setup** | Bring the same Trellis structure to 22 AI coding platforms instead of rebuilding your workflow per tool. |

## Prerequisites:

- **Node.js** >= 22.16.0 with built-in `node:sqlite` enabled
- **Python** >= 3.9

## Quick Start

```bash
# 1. Install a version from this fork's 0.7.2 beta line
npm install -g @pennixrv/trellis@0.7.2-beta.43

# 2. Initialize in your repo
trellis init -u your-name

# 3. Or initialize with the platforms you actually use
trellis init --cursor --opencode --codex -u your-name
```

The commands below use the native workflow bundled with the CLI. The `latest`
npm tag is the older stable channel. For a managed rollout, pin the approved
CLI version and use the same version for the optional Paseo adapter.

See the [Quick Start](https://docs.trytrellis.app/start/install-and-first-task) and [Supported Platforms](https://docs.trytrellis.app/advanced/multi-platform) guides for setup details.

## How to Use

The workflow is simple:

1. **Describe what you want** in natural language.
2. **Review the request and plan** with the AI. New requests enter `trellis-request-intake`, then the selected native business phases.
3. **Let it run** — the AI calls Trellis Implement and auto-checks the result against specs, lint, type-check, and tests.
4. **Type `/trellis:finish-work`** to record session progress. Task completion or cancellation follows accepted delivery closeout through the native task CLI.

## How It Works

Trellis selects an ordered route through five business phases:

1. **Goal exploration and requirements** — clarify the real objective, scope, constraints, and success conditions.
2. **Decision space construction and merging** — construct credible alternatives and identify evidence and consequential choices.
3. **Solution design and convergence** — assemble and review the whole solution. Accepting the implementation contract and authorizing implementation are separate decisions.
4. **Task implementation** — implement the authorized contract and verify behavior against project specs and relevant tests.
5. **Delivery review and closeout** — assess delivery and remaining work, then complete or cancel through the native CLI. Tasks move to `completed/YYYY-MM/` or `cancelled/`; session journals remain separate.

`trellis-start` initializes session context, `trellis-continue` resumes an existing task, and `trellis-request-intake` routes a new request. Exploration and plan convergence belong to the phase Skills. Native sub-agents are optional; Teamwork teammates contribute research, review, and verification under their role contract.

Workflow guidance stays live, even at the same workflow ID. Phase context and turn breadcrumbs identify the selected source and its content revision; accepted task artifacts, implementation contracts, and authorization remain unchanged. Wording updates do not require replanning. Changes to scope, behavior, acceptance, or authorization require the controller's native `task.py phase return` to the earliest affected phase and renewed acceptance/authorization. A missing or rejected selected source is diagnosed rather than silently replaced.

OMP keeps task content within `context_injection.max_total_bytes`. When no task block fits, SessionStart warns and the turn breadcrumb gives the budget and authoritative task-file location. Read those files (including JSONL references) or increase the budget before relying on the missing context. `.trellis/.version` records a distribution version, not proof of generated Skill bytes: report the bundled source, rendered generated content, and source commit separately from the version.

## Resources

New projects start with a neutral `.trellis/spec/index.md` and shared thinking
guides; monorepos also get indexes under stable package keys. Bootstrap adds
only conventions supported by the project's source. Existing Web/custom layers,
explicit registry templates, and historical task bindings remain valid.

Ordinary `trellis init` (including `--yes`) appends Trellis guidance to an
existing `AGENTS.md` without a Trellis block. Existing legal blocks stay by
default; `--skip-existing` explicitly skips the file. `--force` and explicit
overwrite replace only the Trellis block, preserving other content. Other files
retain their native overwrite behavior. Malformed blocks and unsafe paths are
refused; detectable stale snapshots require a fresh preview. Asset restore may
report a conflict when preserving later foreign edits cannot be proven safe.
These checks do not provide a cross-writer lock or transaction.

| Need                            | Link                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------ |
| Install Trellis in a repo       | [Quick Start](https://docs.trytrellis.app/start/install-and-first-task)        |
| Understand platform differences | [Supported Platforms](https://docs.trytrellis.app/advanced/multi-platform)     |
| See the workflow in practice    | [Real-World Scenarios](https://docs.trytrellis.app/start/real-world-scenarios) |
| Start from spec templates       | [Spec Templates](https://docs.trytrellis.app/templates/specs-index)            |
| Track releases                  | [Changelog](https://docs.trytrellis.app/changelog)                             |

## FAQ

<details>
<summary><strong>How is Trellis different from <code>CLAUDE.md</code>, <code>AGENTS.md</code>, or <code>.cursorrules</code>?</strong></summary>

Those files are useful entry points, but they tend to become monolithic. Trellis adds scoped specs, task PRDs, workflow gates, workspace memory, and platform-aware generated files around them.

</details>

<details>
<summary><strong>Is Trellis only for Claude Code?</strong></summary>

No. Trellis is a project layer that works across multiple coding agents and IDEs.

</details>

<details>
<summary><strong>Is Trellis for solo developers or teams?</strong></summary>

Both. Solo developers use it for memory and repeatable workflow. Teams get the larger benefit: shared standards, task boundaries, reviewable context, and platform portability.

</details>

<details>
<summary><strong>Do I have to write every spec file manually?</strong></summary>

No. Many teams start by letting AI draft specs from existing code and then tighten the important parts by hand. Trellis works best when you keep the high-signal rules explicit and versioned.

</details>

<details>
<summary><strong>Can teams use this without constant conflicts?</strong></summary>

Yes. Personal workspace journals stay separate per developer, while shared specs and tasks stay in the repo where they can be reviewed and improved like any other project artifact.

</details>

<details>
<summary><strong>Can I temporarily compare a project with and without Trellis?</strong></summary>

Yes. `trellis ablate` temporarily removes all supported project-owned Trellis
surfaces after creating a verified recovery transaction outside the project.
Start a fresh agent session for the comparison, then run `trellis restore` to
recover the exact prior state. Use `--dry-run` to preview either operation.
The private recovery transaction includes exact `.trellis` task, spec, and
workspace bytes, which may contain user-authored sensitive text, and is kept
until restore verifies successfully.

This is different from `trellis uninstall` (permanent removal) and
`TRELLIS_HOOKS=0` (hooks only). Ablation does not launch agents, manage
worktrees, hide Git changes, or remove the global CLI, channel logs, or host
transcripts. If a managed path changes while ablated, restore refuses all
writes and lists the conflicting project-relative paths, including mixed
`AGENTS.md` files. Preserve your new edits separately, return those paths to
their ablated state, then retry `trellis restore`.

</details>

<details>
<summary><strong>Can I review asset maintenance before it writes?</strong></summary>

Use `trellis update --dry-run` or `trellis uninstall --dry-run` to preview.
Planning does not prune the manifest or change shared configuration.
Declining confirmation exits non-zero and leaves project files unchanged.
Update also requests consent for receipt repairs and missing journal merge
rules, and snapshots them before writing. Existing batch flags still provide
explicit consent.

A missing session pointer or a valid `current_task: null` means no active
task. A corrupt pointer instead reports its exact file and repair guidance;
Trellis preserves it rather than silently replacing it with an empty session.

</details>

## Star History

[![Star History Chart](https://star-history.dera.page/svg?repos=mindfold-ai/Trellis&type=Date)](https://star-history.dera.page/#mindfold-ai/Trellis&Date)

## Community & Resources

- [Official Docs](https://docs.trytrellis.app/)
- [GitHub Issues](https://github.com/PennixRv/Trellis/issues)
- [Discord](https://discord.com/invite/tWcCZ3aRHc)
- [Tech Blog](https://docs.trytrellis.app/blog)

<p align="center">
<a href="https://github.com/PennixRv/Trellis">Fork Repository</a> •
<a href="https://github.com/PennixRv/Trellis/blob/main/LICENSE">AGPL-3.0 License</a> •
Forked from <a href="https://github.com/mindfold-ai/Trellis">Mindfold Trellis</a>
</p>
