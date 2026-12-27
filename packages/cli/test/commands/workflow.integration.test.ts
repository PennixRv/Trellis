/**
 * Integration tests for `trellis workflow` and the init/update hash boundary
 * for non-native workflow selection.
 *
 * Coverage:
 * - `trellis workflow --template native`: writes bundled content, keeps hash.
 * - `trellis workflow --template tdd`: explicitly sourced content removes the native hash.
 * - `trellis init --workflow tdd`: explicit custom source content removes the native hash.
 * - `trellis update` after switch to tdd does NOT silently restore native.
 * - Non-interactive modified workflow.md fails without --force / --create-new.
 * - `--create-new` writes `.new` and leaves workflow.md + hash untouched.
 * - `--save <id>`: writes the per-task library file (.trellis/workflows/<id>.md)
 *   without touching workflow.md or the hash file; --force overwrite gate;
 *   marker warnings on stderr; `--list` Library section; `trellis update`
 *   leaves library files intact.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import inquirer from "inquirer";

vi.mock("figlet", () => ({
  default: { textSync: vi.fn(() => "TRELLIS") },
}));

vi.mock("inquirer", () => ({
  default: { prompt: vi.fn().mockResolvedValue({ proceed: true }) },
}));

vi.mock("node:child_process", () => ({
  execFileSync: vi.fn((_command: string, args: readonly string[]) =>
    args.includes("--version") ? "Python 3.11.12" : "",
  ),
  execSync: vi.fn().mockImplementation((cmd: string) => {
    const py = process.platform === "win32" ? "python" : "python3";
    return cmd === `${py} --version` ? "Python 3.11.12" : "";
  }),
}));

import { init } from "../../src/commands/init.js";
import { update } from "../../src/commands/update.js";
import {
  runCreateWorkflowCommand,
  runWorkflowCommand,
  WorkflowCommandError,
} from "../../src/commands/workflow.js";
import { PATHS } from "../../src/constants/paths.js";
import { loadHashes } from "../../src/utils/template-hash.js";
import { workflowMdTemplate } from "../../src/templates/trellis/index.js";
import {
  replacePythonCommandLiterals,
  resetResolvedPythonCommand,
} from "../../src/configurators/shared.js";

// eslint-disable-next-line @typescript-eslint/no-empty-function
const noop = () => {};

/** TDD content stub returned by the custom source fetch mock. */
const TDD_CONTENT = [
  "# TDD Workflow",
  "",
  "## Phase Index",
  "Phase 2.1 red → green → refactor.",
  "",
  "[workflow-state:in_progress]",
  "tdd in-progress breadcrumb",
  "[/workflow-state:in_progress]",
  "",
].join("\n");
const CUSTOM_WORKFLOW_SOURCE = "gh:example/repo/workflows";

function stubCustomWorkflowSourceFetch(content = TDD_CONTENT): void {
  const index = {
    version: 1,
    templates: [
      {
        id: "tdd",
        type: "workflow",
        name: "TDD Workflow",
        description: "red/green/refactor",
        path: "workflows/tdd/workflow.md",
      },
    ],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/index.json")) {
        return new Response(JSON.stringify(index), { status: 200 });
      }
      if (url.endsWith("workflows/tdd/workflow.md")) {
        return new Response(content, { status: 200 });
      }
      return new Response("", { status: 404 });
    }),
  );
}

describe("trellis workflow integration", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-workflow-int-"));
    vi.spyOn(process, "cwd").mockReturnValue(tmpDir);
    vi.spyOn(console, "log").mockImplementation(noop);
    vi.spyOn(console, "error").mockImplementation(noop);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("resolves project Python in a fresh workflow invocation and preserves custom-source bytes", async () => {
    await init({ yes: true });
    const configPath = path.join(tmpDir, ".trellis/config.yaml");
    const config = fs
      .readFileSync(configPath, "utf8")
      .replace(/^python_command:.*$/m, "python_command: python3.12");
    fs.writeFileSync(configPath, config);
    resetResolvedPythonCommand();
    await runWorkflowCommand({ template: "native", force: true });
    expect(
      fs.readFileSync(path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE), "utf8"),
    ).toContain("python3.12 ");
    const custom =
      TDD_CONTENT + "\nUser instructions: python3 should remain literal.\n";
    stubCustomWorkflowSourceFetch(custom);
    resetResolvedPythonCommand();
    await runWorkflowCommand({
      template: "tdd",
      workflowSource: CUSTOM_WORKFLOW_SOURCE,
      force: true,
    });
    expect(
      fs.readFileSync(path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE), "utf8"),
    ).toBe(custom);
    expect(fs.readFileSync(configPath, "utf8")).toBe(config);
  });

  it("init --workflow native keeps workflow.md hash-tracked", async () => {
    stubCustomWorkflowSourceFetch();
    await init({ yes: true });

    const wfPath = path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE);
    expect(fs.existsSync(wfPath)).toBe(true);
    expect(fs.readFileSync(wfPath, "utf-8")).toBe(
      replacePythonCommandLiterals(workflowMdTemplate),
    );
    expect(fs.readFileSync(wfPath, "utf-8")).toContain(
      "验收通过不等于已获准写入",
    );
    const hashes = loadHashes(tmpDir);
    expect(hashes[PATHS.WORKFLOW_GUIDE_FILE]).toBeTruthy();
  });

  it("generates phase Skill bytes from the bundled source independently of the version marker", async () => {
    await init({ yes: true, codex: true });
    const relative = "trellis-task-implementation/workflow.md";
    const source = fs.readFileSync(
      path.resolve(
        __dirname,
        "../../src/templates/common/bundled-skills",
        relative,
      ),
    );
    const generated = path.join(tmpDir, ".agents/skills", relative);
    expect(fs.readFileSync(generated)).toEqual(source);
    const versionFile = path.join(tmpDir, ".trellis/.version");
    const version = fs.readFileSync(versionFile, "utf8");
    fs.appendFileSync(generated, "\nLocal wording edit.\n");
    expect(fs.readFileSync(versionFile, "utf8")).toBe(version);
    expect(fs.readFileSync(generated)).not.toEqual(source);
  });

  it.each(["true", "false", null])(
    "update preserves the Markdown gate setting: %s",
    async (setting) => {
      await init({ yes: true });
      const configPath = path.join(tmpDir, ".trellis", "config.yaml");
      const initial = fs.readFileSync(configPath, "utf8");
      expect(initial).toMatch(/^markdown_format_gate: true$/m);
      if (setting !== "true") {
        fs.writeFileSync(
          configPath,
          initial.replace(
            /^markdown_format_gate: true\n/m,
            setting === null ? "" : `markdown_format_gate: ${setting}\n`,
          ),
        );
      }
      const scriptPath = path.join(
        tmpDir,
        ".trellis",
        "scripts",
        "markdown_format.py",
      );
      expect(fs.existsSync(scriptPath)).toBe(true);
      fs.writeFileSync(scriptPath, "# old fixture\n");
      await update({ force: true });
      expect(fs.readFileSync(scriptPath, "utf8")).toContain("inspect_markdown");
      const updated = fs.readFileSync(configPath, "utf8");
      expect(updated.match(/^markdown_format_gate: (.*)$/m)?.[1] ?? null).toBe(
        setting,
      );
    },
  );

  it("init --workflow tdd writes custom-source content and removes the hash entry", async () => {
    stubCustomWorkflowSourceFetch();
    await init({
      yes: true,
      workflow: "tdd",
      workflowSource: CUSTOM_WORKFLOW_SOURCE,
    } as Record<string, unknown>);

    const wfPath = path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE);
    const written = fs.readFileSync(wfPath, "utf-8");
    expect(written).toBe(replacePythonCommandLiterals(TDD_CONTENT));

    const hashes = loadHashes(tmpDir);
    expect(hashes[PATHS.WORKFLOW_GUIDE_FILE]).toBeUndefined();
  });

  it("init --workflow-source resolves custom workflow content", async () => {
    const index = {
      version: 1,
      templates: [
        {
          id: "custom",
          type: "workflow",
          name: "Custom Workflow",
          path: "workflows/custom/workflow.md",
        },
      ],
    };
    const customContent =
      "# Custom Workflow\n\n## Phase Index\nCustom phase. Keep user python3 literal.\n";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith("/index.json")) {
          return new Response(JSON.stringify(index), { status: 200 });
        }
        if (url.endsWith("workflows/custom/workflow.md")) {
          return new Response(customContent, { status: 200 });
        }
        return new Response("", { status: 404 });
      }),
    );

    fs.mkdirSync(path.join(tmpDir, ".trellis"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, ".trellis/config.yaml"),
      "python_command: python3.12\n",
    );
    await init({
      yes: true,
      workflow: "custom",
      workflowSource: "gh:example/workflows",
    } as Record<string, unknown>);

    const wfPath = path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE);
    expect(fs.readFileSync(wfPath, "utf-8")).toBe(customContent);
    expect(loadHashes(tmpDir)[PATHS.WORKFLOW_GUIDE_FILE]).toBeUndefined();
  });

  it("init --workflow missing-id rejects instead of exiting successfully", async () => {
    stubCustomWorkflowSourceFetch();

    await expect(
      init({
        yes: true,
        workflow: "missing-id",
        workflowSource: CUSTOM_WORKFLOW_SOURCE,
      } as Record<string, unknown>),
    ).rejects.toThrow(/workflow template/i);
  });

  it("trellis workflow --template native refreshes hash after switching from tdd", async () => {
    stubCustomWorkflowSourceFetch();
    await init({
      yes: true,
      workflow: "tdd",
      workflowSource: CUSTOM_WORKFLOW_SOURCE,
    } as Record<string, unknown>);
    expect(loadHashes(tmpDir)[PATHS.WORKFLOW_GUIDE_FILE]).toBeUndefined();

    // Switching FROM a non-native workflow requires --force because the file
    // has no stored hash → the resolver conservatively flags it as "modified",
    // and non-interactive mode must not silently overwrite user content.
    await runWorkflowCommand({ template: "native", force: true });

    const wfPath = path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE);
    expect(fs.readFileSync(wfPath, "utf-8")).toBe(
      replacePythonCommandLiterals(workflowMdTemplate),
    );
    // Switching back to native re-tracks the hash so update() can manage it.
    expect(loadHashes(tmpDir)[PATHS.WORKFLOW_GUIDE_FILE]).toBeTruthy();
  });

  it("trellis workflow --template tdd writes custom-source content and removes the hash", async () => {
    stubCustomWorkflowSourceFetch();
    await init({ yes: true });
    expect(loadHashes(tmpDir)[PATHS.WORKFLOW_GUIDE_FILE]).toBeTruthy();

    await runWorkflowCommand({
      template: "tdd",
      workflowSource: CUSTOM_WORKFLOW_SOURCE,
    });

    const wfPath = path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE);
    expect(fs.readFileSync(wfPath, "utf-8")).toBe(
      replacePythonCommandLiterals(TDD_CONTENT),
    );
    expect(loadHashes(tmpDir)[PATHS.WORKFLOW_GUIDE_FILE]).toBeUndefined();
  });

  it("workflow create generates a complete native scaffold without changing defaults", async () => {
    stubCustomWorkflowSourceFetch();
    await init({ yes: true, user: "alice" });

    const configPath = path.join(tmpDir, ".trellis", "config.yaml");
    const developerPath = path.join(tmpDir, ".trellis", ".developer");
    fs.writeFileSync(developerPath, "name=alice\n", "utf-8");
    const configBefore = fs.readFileSync(configPath, "utf-8");
    const developerBefore = fs.readFileSync(developerPath, "utf-8");
    const workflowBefore = fs.readFileSync(
      path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE),
      "utf-8",
    );

    await runCreateWorkflowCommand("review-first", { skipDefaults: true });

    expect(
      fs.readFileSync(
        path.join(tmpDir, ".trellis", "workflows", "review-first.md"),
        "utf-8",
      ),
    ).toBe(replacePythonCommandLiterals(workflowMdTemplate));
    expect(fs.readFileSync(configPath, "utf-8")).toBe(configBefore);
    expect(fs.readFileSync(developerPath, "utf-8")).toBe(developerBefore);
    expect(
      fs.readFileSync(path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE), "utf-8"),
    ).toBe(workflowBefore);
  });

  it("workflow create prompts for project then personal defaults and writes both", async () => {
    stubCustomWorkflowSourceFetch();
    await init({ yes: true, user: "alice" });
    const configPath = path.join(tmpDir, ".trellis", "config.yaml");
    fs.writeFileSync(
      configPath,
      fs
        .readFileSync(configPath, "utf-8")
        .replace(
          "# default_workflow: native",
          "default_workflow: old-workflow",
        ),
      "utf-8",
    );
    const developerPath = path.join(tmpDir, ".trellis", ".developer");
    fs.writeFileSync(
      developerPath,
      "name=alice\nworkflow=old-workflow\n",
      "utf-8",
    );
    vi.mocked(inquirer.prompt).mockClear();
    vi.mocked(inquirer.prompt)
      .mockResolvedValueOnce({ projectDefault: true })
      .mockResolvedValueOnce({ personalDefault: true });

    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", {
      configurable: true,
      value: true,
    });

    try {
      await runCreateWorkflowCommand("review-first");
    } finally {
      Object.defineProperty(process.stdin, "isTTY", {
        configurable: true,
        value: originalIsTTY,
      });
    }

    expect(vi.mocked(inquirer.prompt)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(inquirer.prompt).mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({
        name: "projectDefault",
        type: "confirm",
      }),
    ]);
    expect(vi.mocked(inquirer.prompt).mock.calls[1]?.[0]).toEqual([
      expect.objectContaining({
        name: "personalDefault",
        type: "confirm",
      }),
    ]);
    const config = fs.readFileSync(configPath, "utf-8");
    expect(config).toContain("default_workflow: review-first");
    expect(config).not.toContain("old-workflow");
    expect(config.match(/^default_workflow\s*:/gm)).toHaveLength(1);

    const developer = fs.readFileSync(developerPath, "utf-8");
    expect(developer).toContain("name=alice");
    expect(developer).toContain("workflow=review-first");
    expect(developer).not.toContain("old-workflow");
    expect(developer.match(/^workflow=/gm)).toHaveLength(1);
  });

  it("workflow create rejects unsafe ids and preserves an existing variant", async () => {
    stubCustomWorkflowSourceFetch();
    await init({ yes: true });

    await expect(
      runCreateWorkflowCommand("../outside", { skipDefaults: true }),
    ).rejects.toThrow(/Invalid workflow id/);
    expect(fs.existsSync(path.join(tmpDir, "outside.md"))).toBe(false);

    const variantPath = path.join(
      tmpDir,
      ".trellis",
      "workflows",
      "review-first.md",
    );
    fs.mkdirSync(path.dirname(variantPath), { recursive: true });
    fs.writeFileSync(variantPath, "# local workflow", "utf-8");

    await expect(
      runCreateWorkflowCommand("review-first", { skipDefaults: true }),
    ).rejects.toThrow(/already exists/);
    expect(fs.readFileSync(variantPath, "utf-8")).toBe("# local workflow");
  });

  it("non-interactive run with a locally-modified workflow.md fails without --force", async () => {
    stubCustomWorkflowSourceFetch();
    await init({ yes: true });

    const wfPath = path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE);
    fs.writeFileSync(wfPath, "# My custom edits", "utf-8");

    // Simulate non-interactive shell.
    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", {
      configurable: true,
      value: false,
    });

    try {
      await expect(
        runWorkflowCommand({
          template: "tdd",
          workflowSource: CUSTOM_WORKFLOW_SOURCE,
        }),
      ).rejects.toThrow(WorkflowCommandError);

      // File must remain untouched, and hash must not have been re-stamped.
      expect(fs.readFileSync(wfPath, "utf-8")).toBe("# My custom edits");
    } finally {
      Object.defineProperty(process.stdin, "isTTY", {
        configurable: true,
        value: originalIsTTY,
      });
    }
  });

  it("explicit --template run with a locally-modified workflow.md fails even when stdin is a TTY", async () => {
    stubCustomWorkflowSourceFetch();
    await init({ yes: true });

    const wfPath = path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE);
    fs.writeFileSync(wfPath, "# My custom edits", "utf-8");

    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", {
      configurable: true,
      value: true,
    });

    try {
      await expect(
        runWorkflowCommand({
          template: "tdd",
          workflowSource: CUSTOM_WORKFLOW_SOURCE,
        }),
      ).rejects.toThrow(WorkflowCommandError);
      expect(fs.readFileSync(wfPath, "utf-8")).toBe("# My custom edits");
    } finally {
      Object.defineProperty(process.stdin, "isTTY", {
        configurable: true,
        value: originalIsTTY,
      });
    }
  });

  it("--create-new writes .new file and never touches workflow.md or hash", async () => {
    stubCustomWorkflowSourceFetch();
    await init({ yes: true });

    const wfPath = path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE);
    const originalContent = fs.readFileSync(wfPath, "utf-8");
    const originalHash = loadHashes(tmpDir)[PATHS.WORKFLOW_GUIDE_FILE];

    await runWorkflowCommand({
      template: "tdd",
      workflowSource: CUSTOM_WORKFLOW_SOURCE,
      createNew: true,
    });

    const newPath = `${wfPath}.new`;
    expect(fs.existsSync(newPath)).toBe(true);
    expect(fs.readFileSync(newPath, "utf-8")).toBe(
      replacePythonCommandLiterals(TDD_CONTENT),
    );
    // Active workflow file and hash must both be untouched.
    expect(fs.readFileSync(wfPath, "utf-8")).toBe(originalContent);
    expect(loadHashes(tmpDir)[PATHS.WORKFLOW_GUIDE_FILE]).toBe(originalHash);
  });

  it("preserves an existing .new file even with --force", async () => {
    await init({ yes: true });
    const file = path.join(tmpDir, ".trellis/workflow.md.new");
    fs.writeFileSync(file, "user merge work");
    await expect(
      runWorkflowCommand({ template: "native", createNew: true, force: true }),
    ).rejects.toThrow(/EEXIST/);
    expect(fs.readFileSync(file, "utf8")).toBe("user merge work");
  });

  it("does not overwrite an active workflow changed during confirmation", async () => {
    await init({ yes: true });
    const file = path.join(tmpDir, ".trellis/workflow.md");
    fs.appendFileSync(file, "\ncustom workflow\n");
    Object.defineProperty(process.stdin, "isTTY", {
      configurable: true,
      value: true,
    });
    vi.mocked(inquirer.prompt).mockResolvedValueOnce({ id: "native" });
    vi.mocked(inquirer.prompt).mockImplementationOnce(async () => {
      fs.appendFileSync(file, "\nnew concurrent policy\n");
      return { action: "overwrite" };
    });
    try {
      await expect(runWorkflowCommand({})).rejects.toThrow(
        /changed after preview/,
      );
      expect(fs.readFileSync(file, "utf8")).toContain("new concurrent policy");
    } finally {
      Object.defineProperty(process.stdin, "isTTY", {
        configurable: true,
        value: false,
      });
    }
  });

  it("honors an explicit workflow request on a project with an existing task", async () => {
    stubCustomWorkflowSourceFetch();
    await init({ yes: true, user: "tester" });
    await expect(
      init({
        yes: true,
        user: "tester",
        workflow: "missing",
        workflowSource: CUSTOM_WORKFLOW_SOURCE,
      }),
    ).rejects.toThrow(/workflow template|workflow.*index/i);
  });

  /**
   * Capture process.stderr.write output (marker warnings) without printing.
   * Restored by `vi.restoreAllMocks()` in afterEach.
   */
  function captureStderr(): { text: () => string } {
    const chunks: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(
      (chunk: unknown): boolean => {
        chunks.push(String(chunk));
        return true;
      },
    );
    return { text: () => chunks.join("") };
  }

  it("--save tdd writes the library file; workflow.md and .template-hashes.json stay byte-unchanged", async () => {
    stubCustomWorkflowSourceFetch();
    await init({ yes: true });

    const wfPath = path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE);
    const hashesPath = path.join(tmpDir, ".trellis", ".template-hashes.json");
    const wfBefore = fs.readFileSync(wfPath, "utf-8");
    const hashesBefore = fs.readFileSync(hashesPath, "utf-8");

    captureStderr();
    await runWorkflowCommand({
      save: "tdd",
      workflowSource: CUSTOM_WORKFLOW_SOURCE,
    });

    const libPath = path.join(tmpDir, ".trellis", "workflows", "tdd.md");
    expect(fs.readFileSync(libPath, "utf-8")).toBe(
      replacePythonCommandLiterals(TDD_CONTENT),
    );
    expect(fs.readFileSync(wfPath, "utf-8")).toBe(wfBefore);
    expect(fs.readFileSync(hashesPath, "utf-8")).toBe(hashesBefore);
  });

  it("--save on an existing library file errors without --force and overwrites with it", async () => {
    stubCustomWorkflowSourceFetch();
    await init({ yes: true });

    const libPath = path.join(tmpDir, ".trellis", "workflows", "tdd.md");
    fs.mkdirSync(path.dirname(libPath), { recursive: true });
    fs.writeFileSync(libPath, "# my locally-tuned tdd variant", "utf-8");

    captureStderr();
    await expect(
      runWorkflowCommand({
        save: "tdd",
        workflowSource: CUSTOM_WORKFLOW_SOURCE,
      }),
    ).rejects.toThrow(/already exists.*--force/);
    expect(fs.readFileSync(libPath, "utf-8")).toBe(
      "# my locally-tuned tdd variant",
    );

    await runWorkflowCommand({
      save: "tdd",
      workflowSource: CUSTOM_WORKFLOW_SOURCE,
      force: true,
    });
    expect(fs.readFileSync(libPath, "utf-8")).toBe(
      replacePythonCommandLiterals(TDD_CONTENT),
    );
  });

  it("rejects retired workflow content when saving, before touching the library", async () => {
    await init({ yes: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        if (String(input).endsWith("index.json"))
          return new Response(
            JSON.stringify({
              version: 1,
              templates: [
                { id: "old", type: "workflow", name: "Old", path: "old.md" },
              ],
            }),
          );
        return new Response("# old\n<codex-mode>\nplanning-inline\n");
      }),
    );
    await expect(
      runWorkflowCommand({
        save: "old",
        workflowSource: CUSTOM_WORKFLOW_SOURCE,
      }),
    ).rejects.toThrow(/Retired native execution asset/);
    expect(fs.existsSync(path.join(tmpDir, ".trellis/workflows/old.md"))).toBe(
      false,
    );
  });

  it("refuses a redirected workflow library even under --force", async () => {
    await init({ yes: true });
    const library = path.join(tmpDir, ".trellis/workflows");
    const external = fs.mkdtempSync(
      path.join(os.tmpdir(), "trellis-workflow-external-"),
    );
    fs.symlinkSync(external, library, "dir");
    try {
      await expect(
        runWorkflowCommand({ save: "native", force: true }),
      ).rejects.toThrow(/escapes project root/);
      expect(fs.readdirSync(external)).toEqual([]);
    } finally {
      fs.rmSync(external, { recursive: true, force: true });
    }
  });

  it("--save warns on stderr for a variant missing workflow-state blocks but still writes the file", async () => {
    stubCustomWorkflowSourceFetch();
    await init({ yes: true });

    // TDD_CONTENT carries only [workflow-state:in_progress] and no #### X.Y
    // heading — the other five statuses must be reported as missing.
    const stderr = captureStderr();
    await runWorkflowCommand({
      save: "tdd",
      workflowSource: CUSTOM_WORKFLOW_SOURCE,
    });

    const text = stderr.text();
    expect(text).toContain("missing runtime parser markers");
    expect(text).toContain("missing [workflow-state:*] blocks");
    expect(text).toContain("no_task");
    expect(text).toContain("planning");
    expect(text).toContain('no "#### X.Y" step heading');
    // Warn, never block: the file is written regardless.
    expect(
      fs.existsSync(path.join(tmpDir, ".trellis", "workflows", "tdd.md")),
    ).toBe(true);
  });

  it("--save native emits no marker warning (all parser markers present)", async () => {
    stubCustomWorkflowSourceFetch();
    await init({ yes: true });

    const stderr = captureStderr();
    await runWorkflowCommand({ save: "native" });

    expect(stderr.text()).not.toContain("missing runtime parser markers");
    expect(
      fs.readFileSync(
        path.join(tmpDir, ".trellis", "workflows", "native.md"),
        "utf-8",
      ),
    ).toBe(replacePythonCommandLiterals(workflowMdTemplate));
  });

  it("--save cannot be combined with --template or --create-new", async () => {
    stubCustomWorkflowSourceFetch();
    await init({ yes: true });

    await expect(
      runWorkflowCommand({
        save: "tdd",
        template: "tdd",
        workflowSource: CUSTOM_WORKFLOW_SOURCE,
      }),
    ).rejects.toThrow(/--save cannot be combined/);
    await expect(
      runWorkflowCommand({
        save: "tdd",
        createNew: true,
        workflowSource: CUSTOM_WORKFLOW_SOURCE,
      }),
    ).rejects.toThrow(/--save cannot be combined/);
    expect(
      fs.existsSync(path.join(tmpDir, ".trellis", "workflows", "tdd.md")),
    ).toBe(false);
  });

  it("--save with an invalid (path-escaping) id fails before any resolve/fetch", async () => {
    stubCustomWorkflowSourceFetch();
    await init({ yes: true });

    const fetchMock = vi.mocked(globalThis.fetch);
    fetchMock.mockClear();
    await expect(runWorkflowCommand({ save: "../evil" })).rejects.toThrow(
      /Invalid workflow id/,
    );
    // Rejected before the template pipeline: no remote fetch, no write.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(tmpDir, ".trellis", "evil.md"))).toBe(false);
  });

  it("--list shows saved library ids in a Library section", async () => {
    stubCustomWorkflowSourceFetch();
    await init({ yes: true });
    captureStderr();
    await runWorkflowCommand({
      save: "tdd",
      workflowSource: CUSTOM_WORKFLOW_SOURCE,
    });

    vi.mocked(console.log).mockClear();
    await runWorkflowCommand({ list: true });

    const logged = vi
      .mocked(console.log)
      .mock.calls.map((call) => call.map(String).join(" "))
      .join("\n");
    expect(logged).toContain("Library (.trellis/workflows/)");
    // Assert "tdd" inside the Library section specifically — the template
    // listing above it also mentions tdd.
    const librarySection = logged.slice(
      logged.indexOf("Library (.trellis/workflows/)"),
    );
    expect(librarySection).toContain("tdd");
  });

  it("trellis update leaves saved library files intact", async () => {
    stubCustomWorkflowSourceFetch();
    await init({ yes: true });
    captureStderr();
    await runWorkflowCommand({
      save: "tdd",
      workflowSource: CUSTOM_WORKFLOW_SOURCE,
    });

    const libPath = path.join(tmpDir, ".trellis", "workflows", "tdd.md");
    const before = fs.readFileSync(libPath, "utf-8");

    await update({ skipAll: true });

    expect(fs.existsSync(libPath)).toBe(true);
    expect(fs.readFileSync(libPath, "utf-8")).toBe(before);
  });

  it("trellis update after switching to tdd does not silently restore native workflow", async () => {
    stubCustomWorkflowSourceFetch();
    await init({ yes: true });
    await runWorkflowCommand({
      template: "tdd",
      workflowSource: CUSTOM_WORKFLOW_SOURCE,
    });

    const wfPath = path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE);
    const beforeUpdate = fs.readFileSync(wfPath, "utf-8");

    // Non-interactive skip on conflicts — update should treat the user's
    // workflow as "modified" (no hash) and skip writing native bytes over it.
    await update({ skipAll: true });

    const afterUpdate = fs.readFileSync(wfPath, "utf-8");
    expect(afterUpdate).toBe(beforeUpdate);
    expect(afterUpdate).not.toBe(
      replacePythonCommandLiterals(workflowMdTemplate),
    );
  });
});
