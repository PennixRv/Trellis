import { spawn } from "node:child_process";
import { once } from "node:events";
import { test, expect } from "vitest";

import {
  providerScopeForHost,
  providerScopeState,
  stopProviderScope,
} from "../../src/commands/teamwork/process-scope.js";

const scopeForHost = process.env.TRELLIS_TEST_USER_SCOPE === "1" ? providerScopeForHost() : undefined;

test.skipIf(!scopeForHost)("sees a grandchild after its launcher exits and confirms whole-scope shutdown", async () => {
  if (!scopeForHost) throw new Error("Missing user scope");
  const scope = scopeForHost();
  const child = spawn("systemd-run", [
    "--user", "--scope", "--quiet", "--collect", "--slice=app.slice",
    `--unit=${scope.unit}`, "--property=KillMode=control-group", "--property=TimeoutStopSec=3s",
    "--", "/bin/sh", "-c", "sleep 30 </dev/null >/dev/null 2>&1 &",
  ], { stdio: "ignore" });
  try {
    expect((await once(child, "exit"))[0]).toBe(0);
    expect(await providerScopeState(scope.unit, scope.boot)).toBe("active");
  } finally {
    await stopProviderScope(scope.unit);
  }
  expect(await providerScopeState(scope.unit, scope.boot)).toBe("exited");
}, 10_000);
