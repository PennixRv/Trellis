import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  acquireProviderSessionGuard,
  assertProviderSessionGuard,
  providerSessionGuardPath,
  releaseProviderSessionGuard,
  retireProviderSessionGuard,
} from "../../src/commands/teamwork/provider-session-guard.js";

let root: string;
const owner = {
  kind: "interactive" as const,
  project: "/project",
  sessionId: "session",
  workerId: "worker",
};
beforeEach(() => {
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "trellis-provider-guard-")),
  );
  vi.stubEnv("TRELLIS_TEAMWORK_ROOT", root);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

it("serializes the same native thread across project buckets while admitting another thread", async () => {
  vi.stubEnv("TRELLIS_TEAMWORK_PROJECT", "project-a");
  const first = await acquireProviderSessionGuard(
    "thread-1",
    owner,
    randomUUID(),
  );
  vi.stubEnv("TRELLIS_TEAMWORK_PROJECT", "project-b");
  await expect(
    acquireProviderSessionGuard("thread-1", owner, randomUUID()),
  ).rejects.toThrow("Failed to acquire lock");
  const other = await acquireProviderSessionGuard(
    "thread-2",
    owner,
    randomUUID(),
  );
  releaseProviderSessionGuard(other);
  releaseProviderSessionGuard(first);
  const next = await acquireProviderSessionGuard(
    "thread-1",
    owner,
    randomUUID(),
  );
  expect(next.record.token).not.toBe(first.record.token);
  expect(JSON.parse(fs.readFileSync(next.file, "utf8"))).toEqual(next.record);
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
  await expect(
    acquireProviderSessionGuard("thread-1", owner, randomUUID()),
  ).rejects.toThrow("Failed to acquire lock");
  expect(probe).not.toHaveBeenCalled();
  expect(fs.readFileSync(file, "utf8")).toBe("12345");
});

it("preserves a replacement owner instead of releasing it", async () => {
  const guard = await acquireProviderSessionGuard(
    "thread-1",
    owner,
    randomUUID(),
  );
  fs.renameSync(guard.file, guard.file + ".original");
  fs.writeFileSync(guard.file, String(process.pid));
  expect(() => assertProviderSessionGuard(guard)).toThrow(/physical owner/);
  expect(() => releaseProviderSessionGuard(guard)).toThrow(/physical owner/);
  expect(fs.readFileSync(guard.file, "utf8")).toBe(String(process.pid));
  fs.closeSync(guard.handle.fd);
  guard.handle.closed = true;
});

it("refuses a same-file mutation of the exact attempt owner before sending", async () => {
  const guard = await acquireProviderSessionGuard(
    "thread-1",
    owner,
    randomUUID(),
  );
  const changed = {
    ...guard.record,
    owner: { ...guard.record.owner, workerId: "w0rker" },
  };
  fs.writeFileSync(guard.file, JSON.stringify(changed) + "\n");
  expect(() => assertProviderSessionGuard(guard)).toThrow(/owner/);
  fs.closeSync(guard.handle.fd);
  guard.handle.closed = true;
});

it("previews and retires only a dead original owner with its exact frozen token", async () => {
  const original = await acquireProviderSessionGuard(
    "thread-1",
    owner,
    randomUUID(),
  );
  fs.closeSync(original.handle.fd);
  original.handle.closed = true;
  const dead = {
    ...original.record,
    ownerPid: 2147000000,
    ownerIdentity: "2147000000:00000000-0000-4000-8000-000000000000:1",
  };
  fs.writeFileSync(original.file, JSON.stringify(dead) + "\n");
  vi.spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error("gone"), { code: "ESRCH" });
  });
  const input = { threadId: "thread-1", owner, token: original.record.token };
  await expect(
    retireProviderSessionGuard({
      ...input,
      token: randomUUID(),
      execute: true,
    }),
  ).rejects.toThrow("another original attempt");
  expect(JSON.parse(fs.readFileSync(original.file, "utf8"))).toEqual(dead);
  expect(await retireProviderSessionGuard(input)).toBe("ready");
  expect(fs.existsSync(original.file)).toBe(true);
  expect(await retireProviderSessionGuard({ ...input, execute: true })).toBe(
    "removed",
  );
  expect(await retireProviderSessionGuard(input)).toBe("missing");
});

it("does not retire an exact guard whose original coordinator is still alive", async () => {
  const original = await acquireProviderSessionGuard(
    "thread-1",
    owner,
    randomUUID(),
  );
  try {
    await expect(
      retireProviderSessionGuard({
        threadId: "thread-1",
        owner,
        token: original.record.token,
        execute: true,
      }),
    ).rejects.toThrow("alive or unverified");
    assertProviderSessionGuard(original);
  } finally {
    releaseProviderSessionGuard(original);
  }
});

it("rejects a managed owner without its original claim before creating the guard", async () => {
  await expect(
    acquireProviderSessionGuard(
      "thread-1",
      { ...owner, kind: "managed" },
      randomUUID(),
    ),
  ).rejects.toThrow(/original attempt and claim/);
  expect(fs.existsSync(providerSessionGuardPath("thread-1"))).toBe(false);
});

it("refuses redirected storage and unsafe thread names before taking a guard", () => {
  const target = fs.mkdtempSync(path.join(root, "other-"));
  fs.symlinkSync(target, path.join(root, "_global"), "dir");
  expect(() => providerSessionGuardPath("thread-1")).toThrow(/alias/);
  expect(() => providerSessionGuardPath("../outside")).toThrow(/exact native/);
});
