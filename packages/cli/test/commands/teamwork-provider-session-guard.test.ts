import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  acquireProviderSessionGuard,
  assertProviderSessionGuard,
  providerSessionGuardPath,
  releaseProviderSessionGuard,
} from "../../src/commands/teamwork/provider-session-guard.js";

let root: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "trellis-provider-guard-")));
  vi.stubEnv("TRELLIS_TEAMWORK_ROOT", root);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

it("serializes the same native thread across project buckets while admitting another thread", async () => {
  vi.stubEnv("TRELLIS_TEAMWORK_PROJECT", "project-a");
  const first = await acquireProviderSessionGuard("thread-1");
  vi.stubEnv("TRELLIS_TEAMWORK_PROJECT", "project-b");
  await expect(acquireProviderSessionGuard("thread-1")).rejects.toThrow(
    "Failed to acquire lock",
  );
  const other = await acquireProviderSessionGuard("thread-2");
  releaseProviderSessionGuard(other);
  releaseProviderSessionGuard(first);
  const next = await acquireProviderSessionGuard("thread-1");
  releaseProviderSessionGuard(first);
  assertProviderSessionGuard(next);
  releaseProviderSessionGuard(next);
});

it("preserves an abandoned guard without treating a dead coordinator as provider exit", async () => {
  const file = providerSessionGuardPath("thread-1");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "12345");
  const probe = vi.spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error("gone"), { code: "ESRCH" });
  });
  await expect(acquireProviderSessionGuard("thread-1")).rejects.toThrow(
    "Failed to acquire lock",
  );
  expect(probe).not.toHaveBeenCalled();
  expect(fs.readFileSync(file, "utf8")).toBe("12345");
});

it("preserves a replacement owner instead of releasing it", async () => {
  const guard = await acquireProviderSessionGuard("thread-1");
  fs.renameSync(guard.file, guard.file + ".original");
  fs.writeFileSync(guard.file, String(process.pid));
  expect(() => assertProviderSessionGuard(guard)).toThrow(/physical owner/);
  expect(() => releaseProviderSessionGuard(guard)).toThrow(/physical owner/);
  expect(fs.readFileSync(guard.file, "utf8")).toBe(String(process.pid));
  fs.closeSync(guard.handle.fd);
  guard.handle.closed = true;
});

it("refuses redirected storage and unsafe thread names before taking a guard", () => {
  const target = fs.mkdtempSync(path.join(root, "other-"));
  fs.symlinkSync(target, path.join(root, "_global"), "dir");
  expect(() => providerSessionGuardPath("thread-1")).toThrow(/alias/);
  expect(() => providerSessionGuardPath("../outside")).toThrow(/exact native/);
});
