import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";

// Asset writers must never acquire maintenance state in the developer's home.
const maintenanceRoot = fs.mkdtempSync(
  path.join(os.tmpdir(), "trellis-test-maintenance-"),
);
process.env.TRELLIS_ABLATION_STATE_ROOT = maintenanceRoot;
// Project init must never consume the developer's Lifecycle authorization.
process.env.XDG_CONFIG_HOME = path.join(maintenanceRoot, "config");
afterAll(() => fs.rmSync(maintenanceRoot, { recursive: true, force: true }));

// Strip host-shell session env vars so the OpenCode / Trellis context
// resolvers under test fall through to platform-input-derived keys
// instead of picking up whatever the dev's terminal happens to export.
delete process.env.TRELLIS_CONTEXT_ID;
delete process.env.TRELLIS_NATIVE_IDENTITY;

// Strip CLAUDE_ENV_FILE: session-start.py appends `export TRELLIS_CONTEXT_ID=…`
// to it, so a dev running the suite inside a Claude Code session would write
// test fixture keys into their own real shell setup file.
delete process.env.CLAUDE_ENV_FILE;

// Strip *_PROJECT_DIR vars: shared-hooks/session-start.py prefers them over
// JSON cwd / process cwd, so a dev running tests inside a Claude Code /
// Copilot / etc. session would otherwise have the hook read the *real*
// repo's .trellis/ instead of the test tmpDir.
delete process.env.CLAUDE_PROJECT_DIR;
delete process.env.QODER_PROJECT_DIR;
delete process.env.CODEBUDDY_PROJECT_DIR;
delete process.env.FACTORY_PROJECT_DIR;
delete process.env.CURSOR_PROJECT_DIR;
delete process.env.GEMINI_PROJECT_DIR;
delete process.env.KIRO_PROJECT_DIR;
delete process.env.COPILOT_PROJECT_DIR;

// Simulated task controllers must use their fixture, not the real delegated task.
delete process.env.TRELLIS_DELEGATION_CONTEXT;
