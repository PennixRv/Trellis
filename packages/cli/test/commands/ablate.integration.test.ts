import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import inquirer from "inquirer";

vi.mock("figlet", () => ({
  default: { textSync: vi.fn(() => "TRELLIS") },
}));

vi.mock("inquirer", () => ({
  default: { prompt: vi.fn() },
}));

vi.mock("node:child_process", () => ({
  execFileSync: vi.fn((_command: string, args: readonly string[]) =>
    args.includes("--version") ? "Python 3.11.12" : "",
  ),
  execSync: vi.fn().mockImplementation((cmd: string) => {
    const python = process.platform === "win32" ? "python" : "python3";
    return cmd === `${python} --version` ? "Python 3.11.12" : "";
  }),
}));

import { ablate, restore } from "../../src/commands/ablate.js";
import { init } from "../../src/commands/init.js";
import {
  ABLATION_STATE_ROOT_ENV,
  fingerprintPath,
  getTransactionPaths,
  type PathFingerprint,
} from "../../src/utils/ablation-store.js";
import { loadHashes } from "../../src/utils/template-hash.js";

// eslint-disable-next-line @typescript-eslint/no-empty-function
const noop = () => {};

describe("ablate()/restore() integration", () => {
  let projectDir: string;
  let stateRoot: string;
  let originalStateRoot: string | undefined;
  let originalStdinIsTtyDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-ablate-int-"));
    stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-ablate-state-"));
    originalStateRoot = process.env[ABLATION_STATE_ROOT_ENV];
    originalStdinIsTtyDescriptor = Object.getOwnPropertyDescriptor(
      process.stdin,
      "isTTY",
    );
    process.env[ABLATION_STATE_ROOT_ENV] = stateRoot;
    vi.spyOn(process, "cwd").mockReturnValue(projectDir);
    vi.spyOn(console, "log").mockImplementation(noop);
    vi.spyOn(console, "error").mockImplementation(noop);
    vi.mocked(inquirer.prompt).mockResolvedValue({ proceed: true });
    Object.defineProperty(process.stdin, "isTTY", {
      configurable: true,
      value: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalStdinIsTtyDescriptor) {
      Object.defineProperty(
        process.stdin,
        "isTTY",
        originalStdinIsTtyDescriptor,
      );
    } else {
      Reflect.deleteProperty(process.stdin, "isTTY");
    }
    if (originalStateRoot === undefined) {
      Reflect.deleteProperty(process.env, ABLATION_STATE_ROOT_ENV);
    } else {
      process.env[ABLATION_STATE_ROOT_ENV] = originalStateRoot;
    }
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(stateRoot, { recursive: true, force: true });
  });

  async function initialize(): Promise<void> {
    fs.writeFileSync(path.join(projectDir, "application.txt"), "unchanged\n");
    await init({ yes: true, codex: true, claude: true, force: true });
  }

  function projectFingerprint(): PathFingerprint {
    return fingerprintPath(projectDir);
  }

  it("#1 performs a complete exact round trip while preserving user neighbors", async () => {
    await initialize();
    const sensitiveTask = path.join(
      projectDir,
      ".trellis",
      "tasks",
      "private-context.md",
    );
    fs.mkdirSync(path.dirname(sensitiveTask), { recursive: true });
    fs.writeFileSync(sensitiveTask, "user-authored recovery text\n");
    const userNeighbor = path.join(projectDir, ".codex", "user-note.txt");
    fs.writeFileSync(userNeighbor, "mine\n");
    const agents = path.join(projectDir, "AGENTS.md");
    const prefix = "手工规则  \r\n\r\n\r\n";
    const suffix =
      "\r\n\r\n尾部  \r\n<!-- codegraph:start -->C<!-- codegraph:end -->\r\n";
    const managed = fs.readFileSync(agents, "utf-8");
    fs.writeFileSync(agents, prefix + managed + suffix);
    const before = projectFingerprint();

    await ablate({ yes: true });
    expect(fs.readFileSync(agents, "utf-8")).toBe(prefix + "\n" + suffix);
    expect(fs.existsSync(path.join(projectDir, ".trellis"))).toBe(false);
    expect(
      fs.readFileSync(path.join(projectDir, "application.txt"), "utf-8"),
    ).toBe("unchanged\n");
    expect(fs.readFileSync(userNeighbor, "utf-8")).toBe("mine\n");
    expect(fs.existsSync(getTransactionPaths(projectDir).stateFile)).toBe(true);
    expect(
      fs.readFileSync(
        path.join(
          getTransactionPaths(projectDir).backupDir,
          ".trellis",
          "tasks",
          "private-context.md",
        ),
        "utf-8",
      ),
    ).toBe("user-authored recovery text\n");
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("may contain user-authored sensitive text"),
    );

    await restore({ yes: true });
    expect(projectFingerprint()).toEqual(before);
    expect(fs.readFileSync(sensitiveTask, "utf-8")).toBe(
      "user-authored recovery text\n",
    );
    expect(fs.existsSync(getTransactionPaths(projectDir).transactionDir)).toBe(
      false,
    );
  });

  it("#2 dry-run creates no recovery state and changes no project path", async () => {
    await initialize();
    const before = projectFingerprint();

    await ablate({ dryRun: true });
    expect(projectFingerprint()).toEqual(before);
    expect(fs.existsSync(getTransactionPaths(projectDir).transactionDir)).toBe(
      false,
    );
    expect(inquirer.prompt).not.toHaveBeenCalled();
  });

  it("#3 cancel leaves both project and external state untouched", async () => {
    await initialize();
    const before = projectFingerprint();
    vi.mocked(inquirer.prompt).mockResolvedValueOnce({ proceed: false });

    await ablate({});
    expect(projectFingerprint()).toEqual(before);
    expect(fs.existsSync(getTransactionPaths(projectDir).transactionDir)).toBe(
      false,
    );
  });

  it("binds apply to the pre-confirmation snapshot instead of adopting late edits", async () => {
    await initialize();
    const agents = path.join(projectDir, "AGENTS.md");
    vi.mocked(inquirer.prompt).mockImplementationOnce(async () => {
      fs.appendFileSync(agents, "\nlate user policy\n");
      return { proceed: true };
    });
    await expect(ablate({})).rejects.toThrow(
      /changed during ablation preflight/,
    );
    expect(fs.readFileSync(agents, "utf8")).toContain("late user policy");
    expect(fs.existsSync(path.join(projectDir, ".trellis"))).toBe(true);
    expect(fs.existsSync(getTransactionPaths(projectDir).transactionDir)).toBe(
      false,
    );
  });

  it("does not compensate over a user edit made after its own mixed-file write", async () => {
    await initialize();
    const agents = path.join(projectDir, "AGENTS.md");
    fs.appendFileSync(agents, "\noriginal user policy\n");
    const unlink = fs.unlinkSync;
    let interrupted = false;
    vi.spyOn(fs, "unlinkSync").mockImplementation((target) => {
      if (
        !interrupted &&
        String(target).startsWith(path.join(projectDir, ".codex/hooks/"))
      ) {
        interrupted = true;
        fs.appendFileSync(agents, "\nnew concurrent user policy\n");
        throw new Error("simulated unlink failure");
      }
      return unlink(target);
    });
    await expect(ablate({ yes: true })).rejects.toThrow(
      /rollback was incomplete/,
    );
    expect(interrupted).toBe(true);
    expect(fs.readFileSync(agents, "utf8")).toContain(
      "new concurrent user policy",
    );
    expect(fs.readFileSync(agents, "utf8")).not.toContain(
      "<!-- TRELLIS:START -->",
    );
    expect(fs.existsSync(getTransactionPaths(projectDir).stateFile)).toBe(true);
  });

  it("rejects a non-restorable execution asset before deleting project content", async () => {
    await initialize();
    fs.appendFileSync(
      path.join(projectDir, ".trellis/scripts/common/config.py"),
      "\n# trellis_subagent\n",
    );
    const before = projectFingerprint();
    await expect(ablate({ yes: true })).rejects.toThrow(
      /Retired native execution asset/,
    );
    expect(projectFingerprint()).toEqual(before);
    expect(fs.existsSync(getTransactionPaths(projectDir).transactionDir)).toBe(
      false,
    );
  });

  it("retains identifiable recovery state after partial tree deletion without overwriting the remainder", async () => {
    await initialize();
    const trellis = path.join(projectDir, ".trellis");
    const removed = path.join(trellis, "workflow.md");
    const rm = fs.rmSync;
    vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (String(target) === trellis) {
        fs.unlinkSync(removed);
        throw new Error("partial tree removal");
      }
      return rm(target, options);
    });
    await expect(ablate({ yes: true })).rejects.toThrow(
      /rollback was incomplete/,
    );
    expect(fs.existsSync(removed)).toBe(false);
    expect(
      JSON.parse(
        fs.readFileSync(getTransactionPaths(projectDir).stateFile, "utf8"),
      ).status,
    ).toBe("preparing");
    vi.restoreAllMocks();
    vi.spyOn(process, "cwd").mockReturnValue(projectDir);
    vi.spyOn(console, "log").mockImplementation(noop);
    await expect(restore({ dryRun: true })).rejects.toThrow(
      /changed while ablated/,
    );
    const retained = path.join(projectDir, "retained-partial-trellis");
    fs.renameSync(trellis, retained);
    await restore({ yes: true });
    expect(fs.existsSync(removed)).toBe(true);
    expect(fs.existsSync(path.join(retained, "scripts"))).toBe(true);
    expect(fs.existsSync(getTransactionPaths(projectDir).transactionDir)).toBe(
      false,
    );
  });

  it("#4 restore conflict refuses every write, then succeeds after conflict cleanup", async () => {
    await initialize();
    const before = projectFingerprint();
    await ablate({ yes: true });
    const conflictPath = path.join(projectDir, ".codex", "hooks.json");
    fs.mkdirSync(path.dirname(conflictPath), { recursive: true });
    fs.writeFileSync(conflictPath, '{"user":true}\n');
    const conflicted = projectFingerprint();

    await expect(restore({ yes: true })).rejects.toThrow(
      /changed while ablated/,
    );
    expect(projectFingerprint()).toEqual(conflicted);
    expect(fs.existsSync(path.join(projectDir, ".trellis"))).toBe(false);

    fs.rmSync(conflictPath);
    await restore({ yes: true });
    expect(projectFingerprint()).toEqual(before);
  });

  it("names a mixed AGENTS restore conflict without losing edits or recovery state", async () => {
    await initialize();
    const agents = path.join(projectDir, "AGENTS.md");
    fs.appendFileSync(
      agents,
      "\n<!-- codegraph:start -->external<!-- codegraph:end -->\n",
    );
    await ablate({ yes: true });
    fs.appendFileSync(agents, "\nnew user policy  \r\n");
    const before = projectFingerprint();
    const stateFile = getTransactionPaths(projectDir).stateFile;
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
      status: string;
    };

    await expect(restore({ yes: true })).rejects.toThrow(
      /changed while ablated:\n {2}AGENTS\.md\nPreserve these edits separately/,
    );

    expect(projectFingerprint()).toEqual(before);
    expect(fs.readFileSync(agents, "utf8")).toContain("new user policy  \r\n");
    expect(JSON.parse(fs.readFileSync(stateFile, "utf8"))).toEqual({
      ...state,
      status: "conflict",
    });
  });

  it("#5 repeated ablate is rejected and repeated restore is a friendly no-op", async () => {
    await initialize();
    await ablate({ yes: true });
    await expect(ablate({ yes: true })).rejects.toThrow(/already ablated/);
    await restore({ yes: true });
    await restore({ yes: true });
    expect(fs.existsSync(path.join(projectDir, ".trellis"))).toBe(true);
  });

  it("#6 non-interactive mutation requires --yes", async () => {
    await initialize();
    Object.defineProperty(process.stdin, "isTTY", {
      configurable: true,
      value: false,
    });
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((
      code?: number,
    ) => {
      throw new Error(`process.exit(${code ?? 0})`);
    }) as never);

    await expect(ablate({})).rejects.toThrow("process.exit(1)");
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(fs.existsSync(path.join(projectDir, ".trellis"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "#7 refuses parent-symlink traversal without touching the target",
    async () => {
      await init({ yes: true, codex: true, force: true });
      const originalCodex = path.join(projectDir, ".codex");
      const externalCodex = fs.mkdtempSync(
        path.join(os.tmpdir(), "trellis-ablate-external-"),
      );
      fs.cpSync(originalCodex, externalCodex, { recursive: true });
      fs.rmSync(originalCodex, { recursive: true });
      fs.symlinkSync(externalCodex, originalCodex);
      const externalBefore = fingerprintPath(externalCodex);

      try {
        await expect(ablate({ yes: true })).rejects.toThrow(
          /escapes project root/,
        );
        expect(fingerprintPath(externalCodex)).toEqual(externalBefore);
        expect(
          fs.existsSync(getTransactionPaths(projectDir).transactionDir),
        ).toBe(false);
      } finally {
        fs.rmSync(externalCodex, { recursive: true, force: true });
      }
    },
  );

  it("#8 no install and no recovery state are friendly no-ops", async () => {
    vi.mocked(console.log).mockClear();
    await ablate({ yes: true });
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Trellis is not installed in this project."),
    );

    vi.mocked(console.log).mockClear();
    await restore({ yes: true });
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining(
        "No Trellis ablation transaction exists for this project.",
      ),
    );
    expect(fs.readdirSync(projectDir)).toEqual([]);
  });

  it("#9 restore dry-run preflights conflicts but changes neither project nor state", async () => {
    await initialize();
    await ablate({ yes: true });
    vi.mocked(inquirer.prompt).mockClear();
    const projectBefore = projectFingerprint();
    const stateFile = getTransactionPaths(projectDir).stateFile;
    const stateBefore = fs.readFileSync(stateFile, "utf-8");

    await restore({ dryRun: true });
    expect(projectFingerprint()).toEqual(projectBefore);
    expect(fs.readFileSync(stateFile, "utf-8")).toBe(stateBefore);
    expect(inquirer.prompt).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")(
    "#10 apply failure rolls back exactly and removes the unused transaction",
    async () => {
      await init({ yes: true, codex: true, force: true });
      const blockedRelative = Object.keys(loadHashes(projectDir)).find(
        (entry) => entry.startsWith(".codex/hooks/"),
      );
      if (!blockedRelative) {
        throw new Error("Test fixture requires a managed Codex hook file");
      }
      const blockedParent = path.dirname(
        path.join(projectDir, ...blockedRelative.split("/")),
      );
      fs.chmodSync(blockedParent, 0o500);
      const before = projectFingerprint();

      try {
        await expect(ablate({ yes: true })).rejects.toThrow();
        expect(projectFingerprint()).toEqual(before);
        expect(
          fs.existsSync(getTransactionPaths(projectDir).transactionDir),
        ).toBe(false);
      } finally {
        fs.chmodSync(blockedParent, 0o700);
      }
    },
  );

  it("#11 restore cancellation keeps the ablated project and transaction", async () => {
    await initialize();
    await ablate({ yes: true });
    const before = projectFingerprint();
    vi.mocked(inquirer.prompt).mockResolvedValueOnce({ proceed: false });

    await restore({});
    expect(projectFingerprint()).toEqual(before);
    expect(fs.existsSync(getTransactionPaths(projectDir).stateFile)).toBe(true);
  });

  it("#12 non-interactive restore requires --yes", async () => {
    await initialize();
    await ablate({ yes: true });
    Object.defineProperty(process.stdin, "isTTY", {
      configurable: true,
      value: false,
    });
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((
      code?: number,
    ) => {
      throw new Error(`process.exit(${code ?? 0})`);
    }) as never);

    await expect(restore({})).rejects.toThrow("process.exit(1)");
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(fs.existsSync(path.join(projectDir, ".trellis"))).toBe(false);
    expect(fs.existsSync(getTransactionPaths(projectDir).stateFile)).toBe(true);
  });

  it("#13 strict planner failures include recovery guidance", async () => {
    await initialize();
    fs.writeFileSync(path.join(projectDir, ".codex", "hooks.json"), "{\n");

    await expect(ablate({ yes: true })).rejects.toThrow(
      /Restore the managed file.*stale manifest entry/,
    );
    expect(fs.existsSync(getTransactionPaths(projectDir).transactionDir)).toBe(
      false,
    );
  });

  it("#14 rejects an in-project recovery root before state lookup", async () => {
    const invalidStateRoot = path.join(projectDir, "recovery");
    process.env[ABLATION_STATE_ROOT_ENV] = invalidStateRoot;

    await expect(ablate({ yes: true })).rejects.toThrow(
      /must point outside the project/,
    );
    await expect(restore({ yes: true })).rejects.toThrow(
      /must point outside the project/,
    );
    expect(fs.existsSync(invalidStateRoot)).toBe(false);
    expect(fs.readdirSync(projectDir)).toEqual([]);
  });
});
