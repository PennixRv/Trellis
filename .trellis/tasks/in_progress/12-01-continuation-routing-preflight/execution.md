# W1 implementation evidence

- Authorization: root D17, accepted root contract `37c0b5d78c7345b8a94baa039640a9aec2a5fd699259e05d3281abffd976de72`; native owner route is authorized and in_progress.
- Added `phase_preflight` for requirements and decisions, reusing `_requirements_ids` and `_check_coverage`; retained `design_preflight` for its approval callers. Both script trees remain identical.
- Updated bundled common intake/workflow and only affected phase examples: explicit supplements are incorporated; synchronous questions keep the phase active; real approval and stop boundaries remain.
- New tests cover malformed/duplicate IDs, stale or unbound evidence, missing files, task-byte invariance, simple/standard routes and a genuine tool answer requiring further analysis without implicit acceptance.
- First new turn test failed because ordinary shell hooks legitimately return no `hookSpecificOutput`; corrected the fixture assumption and added an executed independent command. No product guard was weakened.
- Full checks passed: build, typecheck, ESLint, Python typecheck. Core: 429 passed / 1 skipped; CLI: 2228 passed / 2 skipped; Paseo adapter: 8 passed.
- Release, root integration, real behavior review and HomeWSL installation remain pending. These local checks do not establish behavior gains or final delivery.
