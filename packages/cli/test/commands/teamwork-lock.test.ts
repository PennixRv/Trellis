import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  acquireLock,
  releaseLock,
} from "../../src/commands/teamwork/store/lock.js";

describe("Teamwork advisory lock recovery", () => {
  let directory: string;
  let lockFile: string;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-lock-"));
    lockFile = path.join(directory, "events.lock");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it.each(["", "not-a-pid", "0", "-1", "1.5", "9007199254740992"])(
    "preserves an unverified holder %j, including the create-before-write window",
    async (content) => {
      fs.writeFileSync(lockFile, content);
      const kill = vi.spyOn(process, "kill");
      await expect(acquireLock(lockFile, { maxWaitMs: 0 })).rejects.toThrow(
        "Failed to acquire lock",
      );
      expect(fs.readFileSync(lockFile, "utf-8")).toBe(content);
      expect(kill).not.toHaveBeenCalled();
    },
  );

  it.each(["EPERM", "EACCES"])(
    "preserves a holder when liveness probing returns %s",
    async (code) => {
      fs.writeFileSync(lockFile, "12345");
      vi.spyOn(process, "kill").mockImplementation(() => {
        throw Object.assign(new Error("Cannot inspect holder"), { code });
      });
      await expect(acquireLock(lockFile, { maxWaitMs: 0 })).rejects.toThrow(
        "Failed to acquire lock",
      );
      expect(fs.readFileSync(lockFile, "utf-8")).toBe("12345");
    },
  );

  it("serializes competing stale recovery before another holder can replace the lock", async () => {
    fs.writeFileSync(lockFile, "12345");
    const dead = Object.assign(new Error("No such process"), { code: "ESRCH" });
    let contender: ReturnType<typeof acquireLock> | undefined;
    vi.spyOn(process, "kill")
      .mockImplementationOnce(() => {
        contender = acquireLock(lockFile, { maxWaitMs: 0 });
        throw dead;
      })
      .mockImplementation(() => {
        throw dead;
      });
    const handle = await acquireLock(lockFile, { maxWaitMs: 0 });
    await expect(contender).rejects.toThrow("Failed to acquire lock");
    expect(fs.readFileSync(lockFile, "utf-8")).toBe(String(process.pid));
    expect(fs.existsSync(`${lockFile}.recovery`)).toBe(false);
    releaseLock(lockFile, handle);
  });

  it("preserves an interrupted recovery for explicit inspection", async () => {
    fs.writeFileSync(lockFile, "12345");
    fs.writeFileSync(`${lockFile}.recovery`, "");
    await expect(acquireLock(lockFile, { maxWaitMs: 0 })).rejects.toThrow(
      "Failed to acquire lock",
    );
    expect(fs.readFileSync(lockFile, "utf-8")).toBe("12345");
    expect(fs.existsSync(`${lockFile}.recovery`)).toBe(true);
  });

  it("recovers a verified dead holder and releases its own replacement", async () => {
    fs.writeFileSync(lockFile, "12345");
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("No such process"), { code: "ESRCH" });
    });
    const handle = await acquireLock(lockFile, { maxWaitMs: 0 });
    expect(fs.readFileSync(lockFile, "utf-8")).toBe(String(process.pid));
    releaseLock(lockFile, handle);
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  it("retains a provider-session guard when only the coordinator PID is known dead", async () => {
    fs.writeFileSync(lockFile, "12345");
    const probe = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("No such process"), { code: "ESRCH" });
    });
    await expect(
      acquireLock(lockFile, {
        maxWaitMs: 0,
        recoverStale: false,
      }),
    ).rejects.toThrow("Failed to acquire lock");
    expect(probe).not.toHaveBeenCalled();
    expect(fs.readFileSync(lockFile, "utf8")).toBe("12345");
  });

  it("preserves another lock with the same PID after its original file was replaced", async () => {
    const handle = await acquireLock(lockFile);
    fs.renameSync(lockFile, `${lockFile}.original`);
    fs.writeFileSync(lockFile, String(process.pid));
    expect(() => releaseLock(lockFile, handle)).toThrow(/identity changed/);
    expect(fs.readFileSync(lockFile, "utf8")).toBe(String(process.pid));
  });

  it("does not release a newer acquisition when an old release is repeated", async () => {
    const old = await acquireLock(lockFile);
    releaseLock(lockFile, old);
    const current = await acquireLock(lockFile);
    releaseLock(lockFile, old);
    expect(fs.existsSync(lockFile)).toBe(true);
    releaseLock(lockFile, current);
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  it.each(["EIO", "EEXIST"])(
    "cleans its exclusive creation if publishing the holder PID fails (%s)",
    async (code) => {
      vi.spyOn(fs, "writeSync").mockImplementationOnce(() => {
        throw Object.assign(new Error("holder write failed"), { code });
      });
      await expect(acquireLock(lockFile)).rejects.toThrow(
        "holder write failed",
      );
      expect(fs.existsSync(lockFile)).toBe(false);
    },
  );

  it("does not reap a replacement holder installed during the liveness probe", async () => {
    fs.writeFileSync(lockFile, "12345");
    vi.spyOn(process, "kill").mockImplementationOnce(() => {
      fs.renameSync(lockFile, `${lockFile}.original`);
      fs.writeFileSync(lockFile, String(process.pid));
      throw Object.assign(new Error("old holder exited"), { code: "ESRCH" });
    });
    await expect(acquireLock(lockFile, { maxWaitMs: 0 })).rejects.toThrow(
      "Failed to acquire lock",
    );
    expect(fs.readFileSync(lockFile, "utf8")).toBe(String(process.pid));
  });

  it("does not admit a holder whose PID write is incomplete", async () => {
    vi.spyOn(fs, "writeSync").mockReturnValueOnce(0);
    await expect(acquireLock(lockFile)).rejects.toThrow(
      "Incomplete Teamwork lock holder",
    );
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  it("preserves an unknown symlink holder without probing its target PID", async () => {
    const target = path.join(directory, "target");
    fs.writeFileSync(target, "12345");
    fs.symlinkSync(target, lockFile);
    const kill = vi.spyOn(process, "kill");
    await expect(acquireLock(lockFile, { maxWaitMs: 0 })).rejects.toThrow(
      "Failed to acquire lock",
    );
    expect(fs.lstatSync(lockFile).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe("12345");
    expect(kill).not.toHaveBeenCalled();
  });
});
