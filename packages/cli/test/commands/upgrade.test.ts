import { describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import {
  buildUpgradeCommand,
  resolveUpgradeTag,
  upgrade,
} from "../../src/commands/upgrade.js";

describe("upgrade command", () => {
  it("defaults stable versions to latest", () => {
    expect(resolveUpgradeTag("0.5.12")).toBe("latest");
  });

  it("defaults beta versions to beta", () => {
    expect(resolveUpgradeTag("0.6.0-beta.8")).toBe("beta");
  });

  it("defaults rc versions to rc", () => {
    expect(resolveUpgradeTag("0.5.0-rc.7")).toBe("rc");
  });

  it("honors an explicit tag or version", () => {
    expect(resolveUpgradeTag("0.6.0-beta.8", "latest")).toBe("latest");
    expect(resolveUpgradeTag("0.6.0-beta.8", "0.6.0-beta.9")).toBe(
      "0.6.0-beta.9",
    );
  });

  it("rejects shell-shaped tags", () => {
    expect(() => resolveUpgradeTag("0.5.12", "latest && rm -rf /")).toThrow(
      /Invalid npm tag\/version/,
    );
  });

  it("builds POSIX npm global install command without shell", () => {
    expect(
      buildUpgradeCommand({ tag: "beta" }, "0.5.12", "darwin"),
    ).toMatchObject({
      command: "npm",
      args: ["install", "-g", "@pennixrv/trellis@beta", "--engine-strict"],
      spawnOptions: { stdio: "inherit", shell: false },
      displayCommand: "npm install -g @pennixrv/trellis@beta --engine-strict",
      target: "@pennixrv/trellis@beta",
      tag: "beta",
      binaryCheckCommand: "which trellis",
    });
  });

  it("builds Windows command through cmd.exe", () => {
    expect(
      buildUpgradeCommand({ tag: "beta" }, "0.5.12", "win32"),
    ).toMatchObject({
      command: "cmd.exe",
      args: [
        "/d",
        "/s",
        "/c",
        "npm install -g @pennixrv/trellis@beta --engine-strict",
      ],
      spawnOptions: { stdio: "inherit", shell: false },
      displayCommand: "npm install -g @pennixrv/trellis@beta --engine-strict",
      target: "@pennixrv/trellis@beta",
      tag: "beta",
      binaryCheckCommand: "where trellis",
    });
  });

  it("dry-run does not execute npm", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const runner = vi.fn();

    await upgrade({ dryRun: true, tag: "latest" }, runner);

    expect(runner).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("Run: npm install -g @pennixrv/trellis@latest"),
    );

    log.mockRestore();
  });

  it("executes npm install for real upgrades", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const runner = vi.fn(() => ({ status: 0, signal: null }));

    await upgrade({ tag: "latest" }, runner);

    expect(runner).toHaveBeenCalledWith(
      "npm",
      ["install", "-g", "@pennixrv/trellis@latest", "--engine-strict"],
      { stdio: "inherit", shell: false },
    );
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("trellis --version"),
    );
    expect(log).toHaveBeenCalledWith(expect.stringContaining("which trellis"));

    log.mockRestore();
  });

  it("fails when npm exits non-zero", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const runner = vi.fn(() => ({ status: 1, signal: null }));

    await expect(upgrade({ tag: "latest" }, runner)).rejects.toThrow(
      /npm install failed with exit code 1\.[\s\S]*Troubleshooting:[\s\S]*Manual command: npm install -g @pennixrv\/trellis@latest[\s\S]*npm config get prefix[\s\S]*which trellis/,
    );

    log.mockRestore();
  });

  it("stops before npm when the runtime is below the minimum", async () => {
    const runner = vi.fn();
    const version = vi
      .spyOn(process.versions, "node", "get")
      .mockReturnValue("22.15.0");
    try {
      await expect(upgrade({}, runner)).rejects.toThrow("Node.js >=22.16.0");
      expect(runner).not.toHaveBeenCalled();
    } finally {
      version.mockRestore();
    }
  });

  it("diagnoses disabled SQLite before importing the CLI", () => {
    const result = spawnSync(
      process.execPath,
      ["--no-experimental-sqlite", resolve("bin/trellis.js"), "--version"],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("node:sqlite enabled");
    expect(result.stdout).toBe("");
  });
});
