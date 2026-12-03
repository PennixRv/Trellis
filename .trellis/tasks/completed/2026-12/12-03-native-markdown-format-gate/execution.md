# Component verification and release handoff

The staged product is the Trellis `v0.7.1` worktree based on `9136688ca3e71b9c22d0d0615a58de7842096055`. The 505 targeted regression tests cover only the scoped workflow, update, and script changes. Type checks, CLI lint, Python checks with no errors, build, and packed dependency preflight completed.

Packed CLI and Core from this worktree were installed in an isolated prefix. With native generated projects, the checker rejected the original formatting failures and stale bindings; it accepted only the corrected, rebound document. A native update from the installed beta.28 kept the old config disabled. Fresh projects were enabled automatically. Explicit opt-in and config-only rollback both worked, with no additional Python dependencies.

The local pack retains the beta.28 development version for verification; do not publish it. Official release, current-project activation, and root alignment remain with the coordination task. Release is proposed for beta.29 on the existing maintenance branch, subject to the exact publication decision.

The user approved publication of beta.29. Release tag `v0.7.2-beta.29` points to `23c6349d4781b3f468ebcb948446b2b066bfdfad`. CI run `47054495850` published the packages but failed its initial public npm visibility check; the later owner `verify-npm --package all` passed, and the exact public CLI tarball was downloaded and inspected before installation. Pennix installed the approved tarball, and the root project loaded and verified the gate with real saved artifacts. The root project owns its opt-in and checkout pin.
