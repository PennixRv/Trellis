import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

const templates = path.resolve(__dirname, "../../src/templates");
const taskRef = ".trellis/tasks/planning/11-28-turn-fixture";
const boundedArgs = "--kind bounded_reply --user-instruction-file user-instruction.txt --result 'Inspection complete.' --evidence-ref fixture:inspection";
const recordCommand = `python3 .trellis/scripts/task.py turn record ${boundedArgs}`;

describe("native Codex turn evidence", () => {
  let root: string;
  let call: number;
  let env: NodeJS.ProcessEnv;
  let prompt: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-turn-"));
    call = 0;
    prompt = "Inspect this synthetic fixture.";
    fs.mkdirSync(path.join(root, ".trellis"), { recursive: true });
    fs.cpSync(path.join(templates, "trellis/scripts"), path.join(root, ".trellis/scripts"), { recursive: true });
    fs.mkdirSync(path.join(root, ".codex/hooks"), { recursive: true });
    for (const [source, name] of [
      ["codex/hooks/turn-guard.py", "turn-guard.py"],
      ["shared-hooks/inject-shell-session-context.py", "inject-shell-session-context.py"],
    ]) {
      fs.copyFileSync(path.join(templates, source), path.join(root, ".codex/hooks", name));
    }
    env = { ...process.env, HOME: root, TRELLIS_CONTEXT_ID: "", CODEX_THREAD_ID: "",
      DSH_TRELLIS_CONTEXT_ID: "", DSH_SESSION_ID: "", TRELLIS_HOOKS: "1",
      TRELLIS_DISABLE_HOOKS: "0" };
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function hook(name: string, extra: Record<string, unknown> = {}) {
    const file = name === "PreToolUse" && extra.tool_name !== "request_user_input"
      ? "inject-shell-session-context.py" : "turn-guard.py";
    const result = spawnSync("python3", [path.join(root, ".codex/hooks", file)], {
      cwd: root, env, encoding: "utf-8",
      input: JSON.stringify({ hook_event_name: name, cwd: root,
        ...(name === "Stop" ? { last_assistant_message: "Inspection complete." } : {}),
        session_id: "source", turn_id: "turn-1", ...extra }),
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout ? JSON.parse(result.stdout) : {};
  }

  function start(extra: Record<string, unknown> = {}) {
    const input = { prompt: "Inspect this synthetic fixture.", ...extra };
    const output = hook("UserPromptSubmit", input);
    if (output.hookSpecificOutput && typeof input.prompt === "string") prompt = input.prompt;
    return output;
  }

  it("keeps foreground wait provenance ahead of bounded exit evidence and preserves user interruption", () => {
    start();
    expect(record().status).toBe(0);
    const directory = path.join(
      root,
      ".trellis/.runtime/teamwork-waits",
      createHash("sha256").update("source").digest("hex"),
    );
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(
      directory,
      createHash("sha256").update("s:b").digest("hex") + ".json",
    );
    const task = path.join(root, taskRef);
    const plan = path.join(task, "original-plan.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 1,
        state: "waiting",
        sessionId: "s",
        batchId: "b",
        planHash: "a".repeat(64),
        ownerPid: process.pid,
        planPath: plan,
        taskRoot: task,
      }),
    );
    const first = hook("Stop");
    expect(first.decision).toBe("block");
    expect(first.reason).toContain("original host wait handle");
    expect(first.reason).toContain(
      `trellis teamwork reconcile ${plan} --task ${task} --wait 30`,
    );
    expect(hook("Stop").decision).toBe("block");
    expect(hook("Stop").systemMessage).toContain("original-plan.json");
    start({ prompt: "Explain this wait briefly.", turn_id: "turn-2" });
    expect(hook("Stop", { turn_id: "turn-2", last_assistant_message: "The original batch remains pending." })).toEqual({});
    expect(fs.existsSync(file)).toBe(true);
    expect(record(boundedArgs, { turn_id: "turn-2" }).status).toBe(0);
    expect(hook("Stop", { turn_id: "turn-2" })).toEqual({});
    fs.writeFileSync(file, "{}");
    hook("Interrupt", { turn_id: "turn-2" });
    expect(hook("Stop", { turn_id: "turn-2" }).continue).toBe(false);
    expect(hook("Stop", { turn_id: "turn-2" }).systemMessage).toContain("interruption preserved");
  });


  function task(...args: string[]) {
    return spawnSync("python3", [".trellis/scripts/task.py", ...args], {
      cwd: root,
      env: sessionEnv(),
      encoding: "utf-8",
    });
  }

  function taskOk(...args: string[]) {
    const result = task(...args);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    return result.stdout;
  }

  function rewrite(command: string, extra: Record<string, unknown> = {}) {
    return hook("PreToolUse", { tool_name: "Bash", tool_use_id: `call-${++call}`,
      tool_input: { command }, ...extra });
  }

  function record(args = boundedArgs, event: Record<string, unknown> = {}) {
    fs.writeFileSync(path.join(root, "user-instruction.txt"), prompt);
    const result = rewrite("python3 .trellis/scripts/task.py turn record " + args, event);
    const output = result.hookSpecificOutput;
    expect(output.permissionDecision, JSON.stringify(output)).toBe("allow");
    expect(output.hookEventName).toBe("PreToolUse");
    const executed = spawnSync("bash", ["-c", output.updatedInput.command], {
      cwd: root, env, encoding: "utf-8",
    });
    return { ...executed, command: output.updatedInput.command as string };
  }

  it("binds an explicit user-stop instruction to the actual current human prompt", () => {
    start();
    expect(record("--kind user_stop --user-instruction 'Stop now.' --evidence-ref fixture:user-stop").status).not.toBe(0);
    expect(hook("Stop").decision).toBe("block");
    start({ prompt: "Stop now.", turn_id: "turn-2" });
    expect(record("--kind user_stop --user-instruction 'Stop now.' --evidence-ref fixture:user-stop", { turn_id: "turn-2" }).status).toBe(0);
    expect(hook("Stop", { turn_id: "turn-2" }).decision).toBeUndefined();
  });

  it("observes an attachment-only native prompt without manufacturing user instruction", () => {
    expect(start({ prompt: "" }).hookSpecificOutput?.hookEventName).toBe("UserPromptSubmit");
    expect(record("--kind user_stop --user-instruction 'Stop now.' --evidence-ref fixture:user-stop").status).not.toBe(0);
    const file = session();
    const before = fs.readFileSync(file, "utf8");
    expect(start({ prompt: "", session_id: "" }).systemMessage).toContain("TASK_TURN_PROTECTION_FAILED");
    expect(start({ prompt: undefined }).systemMessage).toContain("TASK_TURN_PROTECTION_FAILED");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(record().status).toBe(0);
  });

  function sessionKey(sessionId = "source"): string {
    return (
      "ctx2_" +
      createHash("sha256")
        .update(JSON.stringify(["codex", "session", sessionId]))
        .digest("hex")
    );
  }

  function sessionEnv(): NodeJS.ProcessEnv {
    return {
      ...env,
      TRELLIS_CONTEXT_ID: sessionKey(),
      TRELLIS_NATIVE_IDENTITY: JSON.stringify({
        platform: "codex",
        kind: "session",
        value: "source",
      }),
    };
  }

  function session(sessionId = "source") {
    return path.join(
      root,
      `.trellis/.runtime/sessions/${sessionKey(sessionId)}.json`,
    );
  }

  function bindTask() {
    const dir = path.join(root, taskRef);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({
      id: "turn-fixture", name: "11-28-turn-fixture", status: "planning", meta: {},
    }));
    fs.writeFileSync(path.join(dir, "prd.md"), "# Synthetic requirements\n");
    taskOk("phase", "init", taskRef, "--task-kind", "analysis", "--complexity", "simple",
      "--project-context", "existing", "--phase-ids",
      "goal_exploration_and_requirements,delivery_review_and_closeout",
      "--route-reason", "Bounded fixture", "--route-evidence-ref", "prd.md");
    taskOk("start", taskRef);
  }

  it("observes a taskless native reply without a record command or stored plaintext", () => {
    const guidance = start().hookSpecificOutput.additionalContext;
    expect(guidance).toContain("without turn record");
    const text = "已完成 **合成分析**，包括 `格式`。";
    expect(hook("Stop", { last_assistant_message: text })).toEqual({});
    const state = JSON.parse(fs.readFileSync(session(), "utf8"));
    expect(state.turn.evidence).toMatchObject({
      kind: "native_taskless_reply", evidence_refs: ["native:Stop"],
      final_text_length: text.length,
    });
    expect(JSON.stringify(state)).not.toContain(text);
    expect(JSON.stringify(state)).not.toContain("Inspect this synthetic fixture.");
    expect(hook("Stop", { last_assistant_message: "另一个实际投递的正文。" })).toEqual({});
    expect(JSON.parse(fs.readFileSync(session(), "utf8")).turn.corrections).toBe(0);
    expect(task("turn", "record", "--kind", "native_taskless_reply",
      "--evidence-ref", "native:Stop").status).not.toBe(0);
  });

  it.each([null, "", " \t", "x".repeat(65537)])(
    "does not manufacture a taskless reply from absent or invalid native text (%#)", (text) => {
      start();
      expect(hook("Stop", { last_assistant_message: text }).decision).toBe("block");
      expect(JSON.parse(fs.readFileSync(session(), "utf8")).turn.evidence).toBeNull();
    },
  );

  it("keeps legacy turns explicit and does not grant eligibility during repeated prompt injection", () => {
    start();
    const state = JSON.parse(fs.readFileSync(session(), "utf8"));
    delete state.taskless_turn;
    fs.writeFileSync(session(), JSON.stringify(state));
    start();
    expect(hook("Stop").decision).toBe("block");
    expect(record().status).toBe(0);
    expect(hook("Stop")).toEqual({});
  });

  it("observes successive analysis, version supplement and status prompts as distinct native turns", () => {
    const prompts = ["分析合成版本变化。", "https://example.invalid/1.0.19#build-294", "现在分析到哪了？"];
    for (const [index, text] of prompts.entries()) {
      const turn = `follow-up-${index}`;
      start({ turn_id: turn, prompt: text });
      expect(hook("Stop", { turn_id: turn, last_assistant_message: `第 ${index + 1} 次实际答复。` })).toEqual({});
      const state = JSON.parse(fs.readFileSync(session(), "utf8"));
      expect(state.turn.turn_id).toBe(turn);
      expect(state.turn.evidence.kind).toBe("native_taskless_reply");
      expect(state.turn.corrections).toBe(0);
    }
    expect(fs.existsSync(path.join(root, ".trellis/.runtime/shell-tickets"))).toBe(false);
  });

  it("retains association through compare-and-set and native clearing after an observed reply", () => {
    start();
    expect(hook("Stop")).toEqual({});
    const directory = path.join(root, taskRef);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, "task.json"), JSON.stringify({
      id: "turn-fixture", name: "11-28-turn-fixture", status: "planning", meta: {},
    }));
    const result = spawnSync(
      "python3",
      [
        "-c",
        [
          "import sys; from pathlib import Path",
          "sys.path.insert(0, '.trellis/scripts')",
          "from common.active_task import compare_and_set_active_task, clear_task_from_sessions",
          `assert compare_and_set_active_task(Path.cwd(), ${JSON.stringify(sessionKey())}, None, ${JSON.stringify(taskRef)})`,
          `assert clear_task_from_sessions(${JSON.stringify(taskRef)}, Path.cwd()) == 1`,
        ].join("; "),
      ],
      { cwd: root, env, encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(hook("Stop")).toEqual({});
    const state = JSON.parse(fs.readFileSync(session(), "utf8"));
    expect(state.turn.observed_task).toBe(taskRef);
    expect(state.turn.evidence.kind).toBe("native_reply");
    expect(state.taskless_turn).toBeUndefined();
  });

  it("cannot become taskless by binding and clearing a task in one native process", () => {
    start();
    const directory = path.join(root, taskRef);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, "task.json"), JSON.stringify({
      id: "turn-fixture", name: "11-28-turn-fixture", status: "planning", meta: {},
    }));
    const result = spawnSync(
      "python3",
      [
        "-c",
        [
          "import sys; from pathlib import Path",
          "sys.path.insert(0, '.trellis/scripts')",
          "from common.active_task import set_active_task, clear_active_task",
          `assert set_active_task(${JSON.stringify(taskRef)}, Path.cwd())`,
          "clear_active_task(Path.cwd())",
        ].join("; "),
      ],
      { cwd: root, env: sessionEnv(), encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    const state = JSON.parse(fs.readFileSync(session(), "utf8"));
    expect(state.current_task).toBeUndefined();
    expect(state.turn.observed_task).toBe(taskRef);
    expect(state.taskless_turn).toBeUndefined();
    expect(hook("Stop")).toEqual({});
    expect(JSON.parse(fs.readFileSync(session(), "utf8")).turn.evidence.kind).toBe("native_reply");
  });

  it("keeps pending synchronous input distinct from cancellation without turning either into approval", () => {
    start();
    const question = { tool_name: "request_user_input", tool_use_id: "taskless-question",
      tool_input: { questions: [{ id: "format", question: "Which synthetic format?" }] } };
    hook("PreToolUse", question);
    expect(hook("Stop").decision).toBe("block");
    hook("PostToolUse", { ...question, tool_response: { answers: {} } });
    expect(hook("Stop", { last_assistant_message: "未取得选择，已保留原状。" })).toEqual({});
    const state = JSON.parse(fs.readFileSync(session(), "utf8"));
    expect(state.turn.answers["taskless-question"].status).toBe("incomplete");
    expect(state.design_acceptance).toBeUndefined();
  });

  it("observes ordinary task-bound replies without manual turn evidence", () => {
    start();
    bindTask();
    expect(hook("Stop", { last_assistant_message: "任务内的独立说明已回答。" })).toEqual({});
    const state = JSON.parse(fs.readFileSync(session(), "utf8"));
    expect(state.turn.evidence.kind).toBe("native_reply");
    expect(state.current_task).toBe(taskRef);
    expect(fs.existsSync(path.join(root, ".trellis/.runtime/shell-tickets"))).toBe(false);
  });

  it.each([
    "https://example.invalid/release/1.0.19#build-294",
    "https://example.invalid/release?build=294&format=zh",
    "nas:合成证据/版本",
  ])("accepts an actual evidence locator without dereferencing it: %s", (ref) => {
    start();
    expect(record(boundedArgs.replace("fixture:inspection", `'${ref}'`)).status).toBe(0);
    expect(hook("Stop")).toEqual({});
  });

  it.each(["", "invalid locator", "invalid\tlocator", "x".repeat(513)])(
    "explains the invalid evidence reference rather than claiming it is absent (%#)", (ref) => {
      start();
      const result = record(boundedArgs.replace("fixture:inspection", `'${ref}'`));
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("invalid --evidence-ref");
    },
  );

  it("rewrites only command, consumes one exact invocation and preserves taskless state", () => {
    start();
    const result = record();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).status).toBe("recorded");
    expect(hook("Stop", { last_assistant_message: "Inspection complete." })).toEqual({});
    const replay = spawnSync("bash", ["-c", result.command], { cwd: root, env, encoding: "utf-8" });
    expect(replay.status).toBe(1);
    expect(replay.stderr).toContain("replayed");
    expect(JSON.parse(fs.readFileSync(session(), "utf-8")).current_task).toBeUndefined();
  });

  it("does not grant an exit on an unticketed or changed command", () => {
    start();
    expect(task("turn", "record", "--kind", "bounded_reply", "--result", "Inspection complete.",
      "--user-instruction", "Inspect this synthetic fixture.", "--evidence-ref", "fixture:inspection").status).toBe(1);
    const output = rewrite(recordCommand);
    const changed = output.hookSpecificOutput.updatedInput.command.replace("Inspection complete.", "A different result.");
    const result = spawnSync("bash", ["-c", changed], { cwd: root, env, encoding: "utf-8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("mismatched");
    expect(hook("Stop").decision).toBe("block");
  });

  it("keeps input rewriting idempotent for one actual call and preserves other hook input fields", () => {
    start();
    const event = { tool_use_id: "one-call", tool_input: {
      command: recordCommand.replace("python3 ", "python3 -X utf8 "),
      description: "Preserve this selector metadata",
    } };
    const first = rewrite(event.tool_input.command, event);
    const input = first.hookSpecificOutput.updatedInput;
    expect(input.description).toBe(event.tool_input.description);
    expect(rewrite(input.command, { ...event, tool_input: input })).toEqual(first);
    expect(rewrite(input.command, { ...event, tool_input: input, tool_use_id: "other-call" })
      .hookSpecificOutput.permissionDecision).toBe("deny");
    expect(first.hookSpecificOutput.permissionDecision).toBe("allow");
  });

  it.each(["show", "--help", "-h", "record --help", "show --help"])(
    "keeps readonly turn %s available without native turn identity or a write ticket", (action) => {
      const command = `python3 .trellis/scripts/task.py turn ${action}`;
      const result = rewrite(command, { session_id: null, turn_id: null });
      expect(result).toEqual({});
      const executed = spawnSync("bash", ["-c", command], { cwd: root, env, encoding: "utf8" });
      expect(executed.status, executed.stderr).toBe(0);
      expect(fs.existsSync(path.join(root, ".trellis/.runtime/shell-tickets"))).toBe(false);
      expect(fs.existsSync(session())).toBe(false);
    },
  );

  it("does not turn help followed by a write into an authorized invocation", () => {
    start();
    bindTask();
    const mixed = rewrite(`python3 .trellis/scripts/task.py turn record --help; ${recordCommand}`);
    expect(mixed.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(fs.existsSync(path.join(root, ".trellis/.runtime/shell-tickets"))).toBe(false);
    expect(hook("Stop")).toEqual({});
  });

  it.each(["; true", " | cat", " &", " $(true)", "\ntrue"])(
    "rejects compound or expanding shell input %s without issuing evidence", (suffix) => {
      start();
      bindTask();
      const result = rewrite("python3 .trellis/scripts/task.py turn show" + suffix);
      expect(result.hookSpecificOutput.permissionDecision).toBe("deny");
      expect(fs.existsSync(path.join(root, ".trellis/.runtime/shell-tickets"))).toBe(false);
      expect(hook("Stop")).toEqual({});
    },
  );

  it("rejects expired tickets, conflicting identities and a delayed old turn", () => {
    start();
    const output = rewrite(recordCommand);
    const command = output.hookSpecificOutput.updatedInput.command as string;
    const id = command.split(" ").at(-1);
    const ticketPath = path.join(root, `.trellis/.runtime/shell-tickets/turn-${id}.json`);
    const ticket = JSON.parse(fs.readFileSync(ticketPath, "utf-8"));
    ticket.expires_at_epoch = 0;
    fs.writeFileSync(ticketPath, JSON.stringify(ticket));
    let result = spawnSync("bash", ["-c", command], { cwd: root, env, encoding: "utf-8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("expired");
    const next = rewrite(recordCommand).hookSpecificOutput.updatedInput.command;
    result = spawnSync("bash", ["-c", next], {
      cwd: root, env: { ...env, CODEX_THREAD_ID: "other" }, encoding: "utf-8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("disagree");
    start({ turn_id: "turn-2", prompt: "A real new user request." });
    result = spawnSync("bash", ["-c", next], { cwd: root, env, encoding: "utf-8" });
    expect(result.status).toBe(1);
    expect(hook("Stop", { turn_id: "turn-2", last_assistant_message: "" }).decision).toBe("block");
  });

  it("rechecks task revisions without making ordinary reply tickets depend on artifact contents", () => {
    start();
    bindTask();
    const output = rewrite(recordCommand);
    const taskPath = path.join(root, taskRef, "task.json");
    const data = JSON.parse(fs.readFileSync(taskPath, "utf-8"));
    data.title = "Changed after PreToolUse";
    fs.writeFileSync(taskPath, JSON.stringify(data));
    const result = spawnSync("bash", ["-c", output.hookSpecificOutput.updatedInput.command], {
      cwd: root, env, encoding: "utf-8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("revision changed");
    expect(record("--kind task_complete --evidence-ref fixture:local-pass").status).toBe(1);
    taskOk("phase", "artifact", taskRef, "--expected-route-revision", "1", "--artifact-ref", "prd.md");
    const bound = rewrite(recordCommand).hookSpecificOutput.updatedInput.command;
    fs.appendFileSync(path.join(root, taskRef, "prd.md"), "Changed actual artifact\n");
    const staleArtifact = spawnSync("bash", ["-c", bound], { cwd: root, env, encoding: "utf-8" });
    expect(staleArtifact.status, staleArtifact.stderr).toBe(0);
    const workflow = JSON.parse(fs.readFileSync(taskPath, "utf8")).meta.task_workflow;
    const acceptance = task("phase", "accept", taskRef, "--expected-route-revision", "1",
      "--expected-input-revision", String(workflow.input_revision),
      "--artifact-revision", workflow.phases.goal_exploration_and_requirements.artifact_revision,
      "--outcome-kind", "accepted", "--result-ref", "prd.md", "--evidence-ref", "fixture:user");
    expect(acceptance.status).toBe(1);
    expect(acceptance.stderr).toContain("artifact");
  });

  it("supports a text-only host fallback with native wait evidence and an explicit final question", () => {
    start();
    bindTask();
    const args = "--kind waiting_authorization --evidence-ref prd.md --no-independent-work --question 'Approve this fixture baseline?'";
    expect(record(args).status).toBe(1);
    taskOk("phase", "wait", taskRef, "--expected-route-revision", "1",
      "--reason", "Synthetic baseline approval", "--evidence-ref", "prd.md");
    expect(record(args).status).toBe(0);
    expect(hook("Stop", { last_assistant_message: "I am waiting for confirmation." })).toMatchObject({
      decision: "block", reason: expect.stringContaining("does not contain the recorded question or external blocker"),
    });
    expect(hook("Stop", { last_assistant_message: "Approve this fixture baseline?" })).toEqual({});
    const runtime = fs.readFileSync(session(), "utf-8");
    expect(runtime).not.toContain("Approve this fixture baseline?");
    expect(runtime).not.toContain("Inspect this synthetic fixture.");
  });

  it("allows text intake for a second task without pausing the active task", () => {
    start();
    bindTask();
    const file = path.join(root, taskRef, "task.json");
    const before = fs.readFileSync(file, "utf8");
    const question = "Create the separate fixture task?";
    const shared = `--no-independent-work --evidence-ref fixture:second-task --question '${question}'`;
    expect(record(`--kind waiting_authorization ${shared}`).status).toBe(1);
    expect(record(`--kind waiting_authorization --scope independent_task_intake ${shared}`).status).toBe(1);
    expect(record(`--kind waiting_authorization --scope independent_task_intake --user-instruction-file user-instruction.txt ${shared}`).status).toBe(0);
    expect(hook("Stop", { last_assistant_message: question })).toEqual({});
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(JSON.parse(fs.readFileSync(session(), "utf8")).current_task).toBe(taskRef);
  });

  it("consumes a synchronous tool answer without phase wait or implicit acceptance and continues work", () => {
    start();
    bindTask();
    const file = path.join(root, taskRef, "task.json");
    const before = fs.readFileSync(file, "utf8");
    const event = { tool_name: "request_user_input", tool_use_id: "supplement",
      tool_input: { questions: [{ id: "choice", question: "Accept this proposal?" }] },
      tool_response: JSON.stringify({ answers: { choice: { answers: ["Do not accept yet; analyze the missing recovery case."] } } }) };
    hook("PreToolUse", event);
    hook("PostToolUse", event);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    const workflow = JSON.parse(before).meta.task_workflow;
    expect(workflow.phases.goal_exploration_and_requirements.status).toBe("active");
    expect(workflow.implementation_authorization).toBeNull();
    expect(JSON.parse(fs.readFileSync(session(), "utf8")).turn.answers.supplement.status).toBe("complete");
    expect(hook("Stop")).toEqual({});
    // Observing a reply neither accepts the proposal nor stops independent work.
    expect(rewrite("printf 'continue independent verification'").hookSpecificOutput?.permissionDecision).toBeUndefined();
    const continued = spawnSync("python3", ["-c", "from pathlib import Path; Path('continued.txt').write_text('verified')"],
      { cwd: root, env, encoding: "utf8" });
    expect(continued.status, continued.stderr).toBe(0);
    expect(fs.readFileSync(path.join(root, "continued.txt"), "utf8")).toBe("verified");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  it("does not update turn storage for an unrelated PostToolUse event", () => {
    start();
    bindTask();
    const before = fs.readFileSync(session(), "utf8");
    expect(hook("PostToolUse", { tool_name: "Bash" })).toEqual({});
    expect(fs.readFileSync(session(), "utf8")).toBe(before);
  });

  it("checks the same detached review at the formal question and direct acceptance boundaries", () => {
    const goal = "goal_exploration_and_requirements";
    const decisions = "decision_space_construction_and_merging";
    const design = "solution_design_and_convergence";
    const delivery = "delivery_review_and_closeout";
    const dir = path.join(root, taskRef);
    const file = (name: string) => path.join(dir, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file("task.json"), JSON.stringify({ id: "turn-fixture", status: "planning", meta: {} }));
    fs.writeFileSync(file("prd.md"), "## 验收条件\n\n- [ ] A1: evidence\n");
    fs.writeFileSync(file("decisions.md"), "## 决策覆盖\n\n| 接受条件 | 处置 | 证据 |\n| --- | --- | --- |\n| A1 | decided | prd.md |\n");
    fs.writeFileSync(file("design.md"), "## 验收覆盖\n\n| 接受条件 | 结论 | 证据 |\n| --- | --- | --- |\n| A1 | justified | prd.md |\n");
    taskOk("phase", "init", taskRef, "--task-kind", "analysis", "--complexity", "complex",
      "--project-context", "existing", "--phase-ids", [goal, decisions, design, delivery].join(","),
      "--route-reason", "analysis without implementation", "--route-evidence-ref", "prd.md", "--require-design-review");
    taskOk("start", taskRef);
    start();
    const bind = (ref: string) => JSON.parse(taskOk("phase", "artifact", taskRef,
      "--expected-route-revision", "1", "--artifact-ref", ref));
    const accept = (ref: string, outcome: string, value: {artifact_revision: string; input_revision: string}) =>
      task("phase", "accept", taskRef, "--expected-route-revision", "1", "--expected-input-revision", value.input_revision,
        "--artifact-revision", value.artifact_revision, "--result-ref", ref, "--outcome-kind", outcome, "--evidence-ref", "fixture:user");
    expect(accept("prd.md", "accepted", bind("prd.md")).status).toBe(0);
    expect(accept("decisions.md", "decision_space", bind("decisions.md")).status).toBe(0);
    bind("design.md");
    const preview = () => JSON.parse(taskOk("phase", "preflight", taskRef, "--result-ref", "design.md", "--outcome-kind", "analysis_conclusion"));
    const candidate = preview();
    const question = (id: string) => ({ id, question: "Review this result?" });
    const ask = (questions: ReturnType<typeof question>[]) => hook("PreToolUse", {
      tool_name: "request_user_input", tool_use_id: `ask-${++call}`, tool_input: { questions },
    }).hookSpecificOutput?.permissionDecision;
    const formal = { ...question("trellis_design_accept"), options: [
      { label: "Accept this candidate" }, { label: "Keep reviewing" },
    ] };
    const answer = (choice: string) => hook("PostToolUse", {
      tool_name: "request_user_input", tool_use_id: `ask-${call}`, tool_input: { questions: [formal] },
      tool_response: { answers: { trellis_design_accept: { answers: [choice] } } },
    });
    expect(ask([question("ordinary")])).toBeUndefined();
    expect(ask([formal])).toBe("deny");
    expect(accept("design.md", "analysis_conclusion", candidate).stderr).toContain("TASK_PHASE_DESIGN_REVIEW_REQUIRED");
    const review = (newCandidate: unknown, blockers: string[]) => fs.writeFileSync(file("design-review.json"),
      JSON.stringify({ candidate: newCandidate, blockers, finding: "Replayed the missing evidence boundary." }));
    review(candidate, ["Recovery rule is still open"]);
    expect(ask([formal])).toBe("deny");
    review(candidate, []);
    expect(ask([formal, question("ordinary")])).toBe("deny");
    expect(ask([formal])).toBeUndefined();
    answer("Keep reviewing");
    expect(accept("design.md", "analysis_conclusion", candidate).stderr).toContain("TASK_PHASE_APPROVAL_ANSWER_REQUIRED");
    expect(ask([formal])).toBeUndefined();
    answer("Accept this candidate");
    taskOk("phase", "return", taskRef, "--expected-route-revision", "1",
      "--target-phase", decisions, "--reason", "Rework at same bytes", "--evidence-ref", "fixture:rework");
    expect(accept("decisions.md", "decision_space", bind("decisions.md")).status).toBe(0);
    const updated = preview();
    expect(updated.artifact_revision).toBe(candidate.artifact_revision);
    expect(ask([formal])).toBe("deny");
    expect(accept("design.md", "analysis_conclusion", candidate).stderr).toContain("TASK_PHASE_STALE_INPUT");
    review(updated, []);
    expect(ask([formal])).toBeUndefined();
    expect(accept("design.md", "analysis_conclusion", updated).stderr).toContain("TASK_PHASE_APPROVAL_ANSWER_REQUIRED");
    answer("Accept this candidate");
    expect(accept("design.md", "analysis_conclusion", updated).status).toBe(0);
  });

  it.each([
    "separate", "text", "native", "native-text", "direct-text", "stale-direct-text", "legacy-direct-text",
    "missing-source", "changed-missing-source", "direct-read-failed", "direct-write-followup", "direct-decline",
    "direct-unconsumed-followup", "direct-formal-text-decline",
    "presentation", "status-then-approval", "interrupt-then-approval", "bad-artifact",
    "standalone", "omitted", "stale-presentation", "legacy-combined",
  ])("binds explicit implementation approval (%s)", (mode) => {
    const dir = path.join(root, taskRef);
    const file = (name: string) => path.join(dir, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file("task.json"), JSON.stringify({ id: "turn-fixture", status: "planning", meta: {} }));
    fs.writeFileSync(file("prd.md"), "## 验收条件\n\n- [ ] A1: evidence\n");
    fs.writeFileSync(file("decisions.md"), "## 决策覆盖\n\n| 接受条件 | 处置 | 证据 |\n| --- | --- | --- |\n| A1 | decided | prd.md |\n");
    fs.writeFileSync(file("design.md"), "## 验收覆盖\n\n| 接受条件 | 工作包 | Owner | 验证入口 | 交付证据 | 停止条件 |\n| --- | --- | --- | --- | --- | --- |\n| A1 | 1.1 | owner | test | log | stop |\n" +
      "\n## 推进边界\n\n| 步骤 | 业务边界 | 目标与原生前提 | 终点证据 |\n| --- | --- | --- | --- |\n| sync | 范围内 | Sync the fixture repository | - |\n| board | 保留 | Requires a separate decision | - |\n| verify | 范围内 | Verify the fixture | final.txt |\n");
    taskOk("phase", "init", taskRef, "--task-kind", "implementation", "--complexity", "complex",
      "--project-context", "existing", "--phase-ids",
      ["goal_exploration_and_requirements", "decision_space_construction_and_merging",
        "solution_design_and_convergence", "task_implementation", "delivery_review_and_closeout"].join(","),
      "--require-design-review");
    taskOk("start", taskRef);
    start();
    const bind = (ref: string) => JSON.parse(taskOk("phase", "artifact", taskRef,
      "--expected-route-revision", "1", "--artifact-ref", ref));
    const accept = (ref: string, outcome: string, value: {artifact_revision: string; input_revision: string}, ...args: string[]) =>
      task("phase", "accept", taskRef, "--expected-route-revision", "1", "--expected-input-revision", value.input_revision,
        "--artifact-revision", value.artifact_revision, "--result-ref", ref, "--outcome-kind", outcome, "--evidence-ref", "fixture:user", ...args);
    expect(accept("prd.md", "accepted", bind("prd.md")).status).toBe(0);
    expect(accept("decisions.md", "decision_space", bind("decisions.md")).status).toBe(0);
    if (mode === "omitted") {
      fs.writeFileSync(file("omission.md"), "## 省略依据\n\n| 适用对象 | 省略理由 | 依据 | 重入条件 |\n| --- | --- | --- | --- |\n| solution_design_and_convergence | Existing contract | design.md | Contract changes |\n");
      taskOk("phase", "skip", taskRef, "--expected-route-revision", "1", "--reason", "Reuse reviewed contract",
        "--contract-ref", "design.md", "--evidence-ref", "omission.md", "--evidence-ref", "design.md");
    } else {
      bind("design.md");
    }
    const preview = () => JSON.parse(taskOk("phase", "preflight", taskRef, "--result-ref", "design.md",
      "--outcome-kind", "implementation_contract"));
    const candidate = preview();
    const authorize = (text?: string) => task("phase", "authorize", taskRef,
      "--expected-route-revision", "1", "--contract-ref", "design.md", "--approval-ref", "fixture:user",
      ...(text ? ["--approval-text", text] : []));
    fs.writeFileSync(file("design-review.json"), JSON.stringify({ candidate, blockers: [], finding: "Ready." }));
    const askInText = () => {
      const question = "Do you approve this exact proposal for implementation?";
      const evidence = record(`--kind waiting_authorization --no-independent-work --evidence-ref fixture:ask --question '${question}' --approval-result-ref design.md --approval-artifact-revision ${candidate.artifact_revision} --approval-outcome implementation_contract`);
      expect(evidence.status, evidence.stderr).toBe(0);
      expect(hook("Stop", { last_assistant_message: "Some other final text." }).decision).toBe("block");
      expect(hook("Stop", { last_assistant_message: question })).toEqual({});
    };
    const approval = "I accept this candidate and authorize its implementation.";
    if (mode === "bad-artifact") {
      fs.unlinkSync(file("design.md"));
      expect(start({ prompt: "Explain this ordinary detail.", turn_id: "turn-2" }).systemMessage).toBeUndefined();
      const tool = { turn_id: "turn-2", tool_name: "request_user_input", tool_use_id: "ordinary",
        tool_input: { questions: [{ id: "detail", question: "Which ordinary format?" }] } };
      hook("PreToolUse", tool);
      hook("PostToolUse", { ...tool, tool_response: { answers: { detail: { answers: ["Short"] } } } });
      expect(JSON.parse(fs.readFileSync(session(), "utf8")).turn.answers.ordinary.status).toBe("complete");
      expect(hook("Stop", { turn_id: "turn-2", last_assistant_message: "Short explanation." })).toEqual({});
      expect(accept("design.md", "implementation_contract", candidate, "--approval-text", approval).status).not.toBe(0);
      return;
    }
    if (["direct-text", "stale-direct-text", "legacy-direct-text", "missing-source",
      "changed-missing-source", "direct-read-failed", "direct-write-followup", "direct-decline",
      "direct-unconsumed-followup", "direct-formal-text-decline"].includes(mode)) {
      if (mode === "direct-read-failed") fs.unlinkSync(file("design-review.json"));
      start({ prompt: approval, turn_id: "turn-2" });
      if (mode === "direct-read-failed") {
        fs.writeFileSync(file("design-review.json"), JSON.stringify({ candidate, blockers: [], finding: "Ready." }));
      }
      if (["legacy-direct-text", "missing-source", "changed-missing-source"].includes(mode)) {
        // A previous hook's accurate receipt remains usable; no receipt is not assent.
        const script = "import json,sys; from pathlib import Path\n" +
          "p=Path(sys.argv[1]); data=json.loads(p.read_text()); source=data['turn'].pop('approval_source'); " +
          "data['turn'].pop('foreground_wait_at_start'); " +
          "data.pop('approval_answer',None); " +
          "data.update(approval_answer=source) if sys.argv[2]=='legacy-direct-text' else None; p.write_text(json.dumps(data))";
        execFileSync("python3", ["-c", script, session(), mode], { cwd: root, env });
      }
      expect(accept("design.md", "implementation_contract", candidate,
        "--approval-text", "Yes.", "--includes-implementation-approval", "--approval-ref", "fixture:user").stderr)
        .toContain("TASK_PHASE_APPROVAL_ANSWER_REQUIRED");
      if (mode === "stale-direct-text" || mode === "changed-missing-source") {
        fs.appendFileSync(file("design.md"), "\nA different execution scope.\n");
        bind("design.md");
        fs.writeFileSync(file("design-review.json"), JSON.stringify({ candidate: preview(), blockers: [], finding: "Reviewed changed scope." }));
      }
      if (mode === "direct-write-followup") {
        const result = spawnSync("python3", ["-c",
          "import runpy,sys\nfrom unittest.mock import patch\nsys.path.insert(0,'.trellis/scripts')\n" +
          "sys.argv=['.trellis/scripts/task.py']+sys.argv[1:]\n" +
          "with patch('common.task_workflow.write_json',return_value=False): runpy.run_path(sys.argv[0],run_name='__main__')",
          "phase", "accept", taskRef, "--expected-route-revision", "1",
          "--expected-input-revision", candidate.input_revision, "--artifact-revision", candidate.artifact_revision,
          "--result-ref", "design.md", "--outcome-kind", "implementation_contract",
          "--evidence-ref", "fixture:user", "--approval-text", approval,
          "--includes-implementation-approval", "--approval-ref", "fixture:user",
        ], { cwd: root, env: sessionEnv(), encoding: "utf8" });
        expect(result.stderr).toContain("TASK_PHASE_WRITE_FAILED");
      }
      if (mode === "direct-write-followup" || mode === "direct-unconsumed-followup") {
        start({ prompt: "Why is registration still pending?", turn_id: "turn-3" });
        start({ prompt: "What is the status now?", turn_id: "turn-4" });
        const source = JSON.parse(fs.readFileSync(session(), "utf8")).approval_answer;
        const digest = createHash("sha256").update(JSON.stringify(approval)).digest("hex");
        expect(source.sources[digest]).toBe("turn-2");
      }
      if (mode === "direct-decline" || mode === "direct-formal-text-decline") {
        const tool = { turn_id: "turn-2", tool_name: "request_user_input", tool_use_id: "new-decision",
          tool_input: { questions: [{ id: "trellis_design_accept", question: "Continue accepting?",
            options: [{ label: "Accept and authorize implementation (Recommended)" }, { label: "Keep reviewing" }] }] } };
        expect(hook("PreToolUse", tool).hookSpecificOutput?.permissionDecision).toBeUndefined();
        hook("PostToolUse", { ...tool, tool_response: { answers: {
          trellis_design_accept: { answers: [mode === "direct-decline" ? "Keep reviewing" : "Do not implement; keep reviewing."] },
        } } });
      }
      const accepted = accept("design.md", "implementation_contract", preview(),
        "--approval-text", approval, "--includes-implementation-approval", "--approval-ref", "fixture:user");
      if (["stale-direct-text", "missing-source", "changed-missing-source", "direct-read-failed", "direct-decline", "direct-formal-text-decline"].includes(mode)) {
        expect(accepted.stderr).toContain("TASK_PHASE_APPROVAL_ANSWER_REQUIRED");
      } else {
        expect(accepted.status, accepted.stderr).toBe(0);
        expect(JSON.parse(accepted.stdout)).toMatchObject({
          current_phase_id: "task_implementation",
          implementation_authorization: { approval_ref: "fixture:user" },
        });
      }
      return;
    }
    const authorizeInNativeTool = () => {
      const id = "trellis_implementation_authorize";
      const label = "Authorize implementation (Recommended)";
      const options = [{ label }, { label: "Keep reviewing" }];
      const tool = { tool_name: "request_user_input", tool_use_id: "authorization", tool_input: {
        questions: [{ id, question: "Authorize this contract?", options }],
      } };
      expect(hook("PreToolUse", tool).hookSpecificOutput?.permissionDecision).toBeUndefined();
      hook("PostToolUse", { ...tool, tool_response: { answers: {} } });
      expect(authorize().stderr).toContain("TASK_PHASE_APPROVAL_ANSWER_REQUIRED");
      const retry = { ...tool, tool_use_id: "authorization-explicit" };
      expect(hook("PreToolUse", retry).hookSpecificOutput?.permissionDecision).toBeUndefined();
      hook("PostToolUse", { ...retry, tool_response: { answers: { [id]: { answers: [label] } } } });
      const approved = authorize();
      expect(approved.status, approved.stderr).toBe(0);
    };
    if (mode === "omitted") {
      authorizeInNativeTool();
      return;
    }
    if (mode === "native" || mode === "native-text" || mode === "legacy-combined") {
      const label = "Accept and authorize implementation (Recommended)";
      const tool = { tool_name: "request_user_input", tool_use_id: "combined", tool_input: {
        questions: [{ id: "trellis_design_accept", question: "Accept and authorize?",
          options: [{ label }, ...(mode === "legacy-combined" ? [{ label: "Accept this candidate" }] : []), { label: "Keep reviewing" }] }],
      } };
      if (mode === "legacy-combined") {
        seedInFlightDesign(tool, candidate, true);
        expect(hook("PreToolUse", { ...tool, tool_use_id: "new-old-form" }).hookSpecificOutput?.permissionDecision).toBe("deny");
      }
      expect(hook("PreToolUse", tool).hookSpecificOutput?.permissionDecision).toBeUndefined();
      expect(authorize().stderr).toContain("TASK_PHASE_CONTRACT_NOT_ACCEPTED");
      const metadata = JSON.parse(fs.readFileSync(file("task.json"), "utf8"));
      fs.writeFileSync(file("task.json"), JSON.stringify({ ...metadata, description: "Unrelated task metadata" }));
      const explicitText = mode === "native-text";
      hook("PostToolUse", { ...tool, tool_response: { answers: {
        trellis_design_accept: { answers: [explicitText ? approval : label] },
      } } });
      if (explicitText) {
        expect(accept("design.md", "implementation_contract", candidate).stderr)
          .toContain("TASK_PHASE_APPROVAL_ANSWER_REQUIRED");
      }
      if (mode === "native") {
        const before = fs.readFileSync(file("task.json"), "utf8");
        const original = path.join(root, ".trellis/scripts/task.py");
        const failWrite = spawnSync(
          "python3",
          [
            "-c",
            `
import sys
from unittest.mock import patch
from runpy import run_path
sys.path.insert(0, ".trellis/scripts")
sys.argv = sys.argv[1:]
with patch("common.task_workflow.write_json", return_value=False):
    run_path(sys.argv[0], run_name="__main__")
`,
            original,
            "phase",
            "accept",
            taskRef,
            "--expected-route-revision",
            "1",
            "--expected-input-revision",
            candidate.input_revision,
            "--artifact-revision",
            candidate.artifact_revision,
            "--outcome-kind",
            "implementation_contract",
            "--result-ref",
            "design.md",
            "--includes-implementation-approval",
            "--approval-ref",
            "fixture:user",
            "--evidence-ref",
            "fixture:user",
          ],
          { cwd: root, env: sessionEnv(), encoding: "utf8" },
        );
        expect(failWrite.stderr).toContain("TASK_PHASE_WRITE_FAILED");
        expect(fs.readFileSync(file("task.json"), "utf8")).toBe(before);
        start({ prompt: "Why did registration fail?", turn_id: "turn-status" });
      }
      const result = accept("design.md", "implementation_contract", candidate,
        "--includes-implementation-approval", "--approval-ref", "fixture:user",
        ...(explicitText ? ["--approval-text", approval] : []));
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        current_phase_id: "task_implementation",
        implementation_authorization: { approval_ref: "fixture:user" },
      });
      expect(authorize().stderr).toContain("TASK_PHASE_APPROVAL_ANSWER_REQUIRED");
      start({ turn_id: "turn-2" });
      const assess = (id: string) => JSON.parse(taskOk("phase", "assess", taskRef, "--step", id)).status;
      expect(assess("sync")).toBe("covered");
      expect(assess("board")).toBe("reserved");
      expect(assess("unknown")).toBe("unlisted");
      const question = (ref: string) => ({
        turn_id: "turn-2", tool_name: "request_user_input", tool_use_id: ref,
        tool_input: { questions: [{ id: `trellis_step_approval:${ref}`, question: "Change this step?" }] },
      });
      for (const ref of [`${taskRef}:sync`, `${taskRef}:missing`, `${taskRef}:`, `${taskRef}-other:board`]) {
        expect(hook("PreToolUse", question(ref)).hookSpecificOutput?.permissionDecision).toBe("deny");
      }
      expect(hook("PreToolUse", question(`${taskRef}:board`)).hookSpecificOutput?.permissionDecision).toBeUndefined();
      expect(hook("PreToolUse", { ...question(`${taskRef}:board`),
        tool_input: { questions: [{ id: `trellis_step_approval:${taskRef}:board`, question: "Changed" }] },
      }).hookSpecificOutput?.permissionDecision).toBe("deny");
      taskOk("start", taskRef);
      if (mode === "native") {
        // A local remote is a real Git endpoint; no live service or hardware is involved.
        const git = (...args: string[]) =>
          execFileSync("git", args, { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        git("init", "-q", "--initial-branch=main");
        git("init", "-q", "--bare", "remote.git");
        fs.writeFileSync(path.join(root, "payload.txt"), "approved sync");
        git("add", "--", "payload.txt");
        git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
          "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
        git("push", "remote.git", "HEAD:refs/heads/main");
        expect(git("--git-dir=remote.git", "show", "main:payload.txt")).toBe("approved sync");

        // Another owner refuses its native operation. That does not invalidate
        // the task approval or stop independent local verification.
        const nativeGate = path.join(root, "native-gate.py");
        fs.writeFileSync(nativeGate, "from pathlib import Path\nimport sys\n"
          + "if not Path('owner-clearance').is_file(): sys.exit(7)\n"
          + "Path('external-result').write_text('native operation')\n");
        const invoke = () => spawnSync("python3", [nativeGate], { cwd: root, env });
        expect(invoke().status).toBe(7);
        expect(fs.existsSync(path.join(root, "external-result"))).toBe(false);
        expect(JSON.parse(taskOk("phase", "assess", "turn-fixture", "--step", "verify")).status).toBe("covered");
        fs.writeFileSync(path.join(root, "verified.txt"), git("show", "HEAD:payload.txt"));
        taskOk("phase", "block", "turn-fixture", "--expected-route-revision", "1",
          "--reason", "Native owner has not cleared fixture", "--evidence-ref", "verified.txt");
        fs.writeFileSync(path.join(root, "owner-clearance"), "native fixture clearance");
        taskOk("phase", "resume", "turn-fixture", "--expected-route-revision", "1");
        expect(invoke().status).toBe(0);
        expect(fs.readFileSync(path.join(root, "verified.txt"), "utf8")).toBe("approved sync");
        expect(JSON.parse(taskOk("phase", "assess", "turn-fixture", "--step", "board")).status).toBe("reserved");
      }
      return;
    }
    if (mode === "text") {
      taskOk("phase", "wait", taskRef, "--expected-route-revision", "1", "--reason", "Only text can be used here.");
      askInText();
      start({ prompt: approval, turn_id: "turn-2" });
      taskOk("phase", "resume", taskRef, "--expected-route-revision", "1");
      const accepted = accept("design.md", "implementation_contract", preview(),
        "--approval-text", approval, "--includes-implementation-approval");
      expect(accepted.status, accepted.stderr).toBe(0);
    } else if (["presentation", "stale-presentation", "status-then-approval", "interrupt-then-approval"].includes(mode)) {
      const marker = `Candidate design.md, input revision ${candidate.input_revision}.`;
      const show = `--kind bounded_reply --scope candidate_review --evidence-ref design.md --presentation '${marker}' --approval-result-ref design.md --approval-artifact-revision ${candidate.artifact_revision} --approval-outcome implementation_contract`;
      expect(record(`${show} --user-instruction 'Different request.'`).status).not.toBe(0);
      const evidence = record(`${show} --user-instruction 'Inspect this synthetic fixture.'`);
      expect(evidence.status, evidence.stderr).toBe(0);
      expect(hook("Stop", { last_assistant_message: "No candidate presented." }).decision).toBe("block");
      expect(hook("Stop", { last_assistant_message: `${marker} Here is the scope.` })).toEqual({});
      // Owner metadata changes neither the displayed candidate nor user intent.
      const data = JSON.parse(fs.readFileSync(file("task.json"), "utf8"));
      fs.writeFileSync(file("task.json"), JSON.stringify({ ...data, description: "Updated bookkeeping" }));
      if (mode === "stale-presentation") {
        fs.appendFileSync(file("design.md"), "\nA changed scope.\n");
        bind("design.md");
        fs.writeFileSync(file("design-review.json"), JSON.stringify({ candidate: preview(), blockers: [], finding: "Ready." }));
      }
      if (mode === "status-then-approval") {
        start({ prompt: "What is the current status?", turn_id: "status" });
        expect(hook("Stop", { turn_id: "status", last_assistant_message: "The candidate is unchanged." })).toEqual({});
      }
      if (mode === "interrupt-then-approval") hook("Interrupt");
      start({ prompt: approval, turn_id: "turn-2" });
      const accepted = accept("design.md", "implementation_contract", preview(),
        "--approval-text", approval, "--includes-implementation-approval");
      if (mode === "stale-presentation") {
        expect(accepted.stderr).toContain("TASK_PHASE_APPROVAL_ANSWER_REQUIRED");
        return;
      }
      expect(accepted.status, accepted.stderr).toBe(0);
    } else {
      const tool_input = { questions: [{ id: "trellis_design_accept", question: "Accept?",
        options: [{ label: "Accept this candidate" }, { label: "Keep reviewing" }] }] };
      const tool = { tool_name: "request_user_input", tool_use_id: "formal", tool_input };
      expect(hook("PreToolUse", tool).hookSpecificOutput?.permissionDecision).toBe("deny");
      seedInFlightDesign(tool, candidate, false);
      expect(hook("PreToolUse", tool).hookSpecificOutput?.permissionDecision).toBeUndefined();
      hook("PostToolUse", { ...tool, tool_response: { answers: {
        trellis_design_accept: { answers: ["Accept this candidate"] },
      } } });
      expect(accept("design.md", "implementation_contract", preview(),
        "--includes-implementation-approval", "--approval-ref", "fixture:user").stderr)
        .toContain("TASK_PHASE_APPROVAL_ANSWER_REQUIRED");
      const accepted = accept("design.md", "implementation_contract", preview());
      expect(accepted.status, accepted.stderr).toBe(0);
      expect(authorize(approval).stderr).toContain("TASK_PHASE_APPROVAL_ANSWER_REQUIRED");
      if (mode === "standalone") {
        authorizeInNativeTool();
        return;
      }
      askInText();
      start({ prompt: approval, turn_id: "turn-2" });
    }
    expect(authorize("Yes.").stderr).toContain("TASK_PHASE_APPROVAL_ANSWER_REQUIRED");
    const approved = authorize(approval);
    expect(approved.status, approved.stderr).toBe(0);
    expect(authorize(approval).stderr).toContain("TASK_PHASE_APPROVAL_ANSWER_REQUIRED");

    function seedInFlightDesign(tool: {tool_use_id: string; tool_input: object},
                              oldCandidate: object, offered: boolean): void {
      // Fixture for a tool already displayed by the previous release. Compute the
      // old receipt with the real format, not by asking the new guard to display it.
      const script = "import json,sys; from pathlib import Path; from common.task_turn import _digest\n" +
        "p=Path(sys.argv[1]); context=json.loads(p.read_text()); turn=context['turn'];\n" +
        "tool,candidate,offered=json.load(sys.stdin); call=tool['tool_use_id'];\n" +
        "turn['answers'][call]=dict(input_digest=_digest(tool['tool_input']),response_digest=None,status='pending');\n" +
        "context['design_acceptance']=dict(call_id=call,turn_id=turn['turn_id'],session_id=turn['session_id']," +
        "question_id='trellis_design_accept',candidate_digest=_digest(candidate),task_id='turn-fixture'," +
        "task_path=context['current_task'],offers_implementation_authorization=offered);\n" +
        "p.write_text(json.dumps(context))";
      const seeded = spawnSync("python3", ["-c", script, session()], {
        cwd: root, env: { ...env, PYTHONPATH: path.join(root, ".trellis/scripts") },
        input: JSON.stringify([tool, oldCandidate, offered]), encoding: "utf8",
      });
      expect(seeded.status, seeded.stderr).toBe(0);
    }
  });

  it("deduplicates real answers, invalidates waits and never treats empty answers as complete", () => {
    start();
    expect(record().status).toBe(0);
    const response = { tool_name: "request_user_input", tool_use_id: "question-1",
      tool_input: { questions: [{ id: "choice", header: "Choice", question: "Choose?" }] },
      tool_response: JSON.stringify({ answers: { choice: { answers: ["Second"] } } }) };
    hook("PreToolUse", response);
    const output = hook("PostToolUse", response);
    expect(output.hookSpecificOutput.additionalContext).toContain("real answer");
    expect(hook("PostToolUse", response)).toEqual({});
    let state = JSON.parse(fs.readFileSync(session(), "utf-8")).turn;
    expect(state.evidence).toBeNull();
    expect(state.answers["question-1"].status).toBe("complete");
    expect(record().status).toBe(0);
    hook("PostToolUse", response);
    expect(hook("Stop")).toEqual({});
    const empty = { ...response, tool_use_id: "question-2", tool_response: "{}" };
    hook("PreToolUse", empty);
    hook("PostToolUse", empty);
    state = JSON.parse(fs.readFileSync(session(), "utf-8")).turn;
    expect(state.answers["question-2"].status).toBe("incomplete");
    expect(state.evidence).toBeNull();
    expect(fs.readFileSync(session(), "utf-8")).not.toContain("Second");
  });

  it("invalidates evidence before a question so cancellation without PostToolUse cannot retain an old exit", () => {
    start();
    expect(record().status).toBe(0);
    hook("PreToolUse", { tool_name: "request_user_input", tool_use_id: "cancelled",
      tool_input: { questions: [{ id: "choice", question: "Choose?" }] } });
    const state = JSON.parse(fs.readFileSync(session(), "utf-8")).turn;
    expect(state.answers.cancelled.status).toBe("pending");
    expect(state.evidence).toBeNull();
    expect(hook("Stop").decision).toBe("block");
  });

  it("does not replace an unknown pending question with a new bounded exit", () => {
    start();
    bindTask();
    const question = { tool_name: "request_user_input", tool_use_id: "pending-question",
      tool_input: { questions: [{ id: "choice", question: "Choose?" }] } };
    hook("PreToolUse", question);
    expect(record().status).toBe(1);
    const turn = JSON.parse(fs.readFileSync(session(), "utf8")).turn;
    expect(turn.answers["pending-question"].status).toBe("pending");
    expect(turn.evidence).toBeNull();
    expect(hook("Stop").decision).toBe("block");
    hook("PostToolUse", { ...question, tool_response: "{}" });
    expect(JSON.parse(fs.readFileSync(session(), "utf8")).turn.answers["pending-question"].status).toBe("incomplete");
    expect(record().status).toBe(0);
    expect(hook("Stop")).toEqual({});
  });

  it.each([
    { response: { answers: {} }, position: null },
    { response: { answers: { first: { answers: ["First"] } } }, position: 1 },
    { response: { answers: { first: { answers: [""] }, second: { answers: ["Second"] } } }, position: 2 },
    { response: { answers: { first: { answers: ["First"] }, other: { answers: ["Second"] } } }, position: null },
  ])("keeps an incomplete batch non-authorizing while identifying valid positions", ({ response, position }) => {
    start();
    const event = { tool_name: "request_user_input", tool_use_id: "questions",
      tool_input: { questions: [{ id: "first", question: "First?" }, { id: "second", question: "Second?" }] },
      tool_response: response };
    hook("PreToolUse", event);
    const output = hook("PostToolUse", event).hookSpecificOutput?.additionalContext;
    if (position !== null) {
      expect(output).toContain(`answer present at position(s) ${position}`);
      expect(output).toContain("Do not repeat answered items");
    } else {
      expect(output).toContain("No complete answer");
    }
    expect(output).not.toContain("First");
    expect(output).not.toContain("Second");
    expect(JSON.parse(fs.readFileSync(session(), "utf-8")).turn.answers.questions.status).toBe("incomplete");
  });

  it("withholds unsolicited and conflicting answer receipts instead of silently replacing decisions", () => {
    start();
    const event = { tool_name: "request_user_input", tool_use_id: "question",
      tool_input: { questions: [{ id: "choice", question: "Choose?" }] },
      tool_response: { answers: { choice: { answers: ["First"] } } } };
    expect(hook("PostToolUse", event).systemMessage).toContain("PROTECTION_FAILED");
    hook("PreToolUse", event);
    hook("PostToolUse", event);
    expect(record().status).toBe(0);
    const conflict = { ...event, tool_response: { answers: { choice: { answers: ["Second"] } } } };
    expect(hook("PostToolUse", conflict).systemMessage).toContain("PROTECTION_FAILED");
    expect(hook("Stop").decision).toBe("block");
  });

  it("preserves the current correction count on a repeated prompt/compaction and resets only for actual new input", () => {
    start();
    bindTask();
    hook("Stop", { last_assistant_message: "" });
    start();
    expect(JSON.parse(fs.readFileSync(session(), "utf-8")).turn.corrections).toBe(1);
    start({ turn_id: "turn-new", prompt: "New real user input." });
    expect(JSON.parse(fs.readFileSync(session(), "utf-8")).turn.corrections).toBe(0);
    expect(JSON.parse(fs.readFileSync(session(), "utf-8")).turn.evidence).toBeNull();
  });

  it("refuses different prompt content under the same native identity without erasing interruption or answers", () => {
    start();
    bindTask();
    hook("PreToolUse", { tool_name: "request_user_input", tool_use_id: "pending-question",
      tool_input: { questions: [{ id: "choice", question: "Choose?" }] } });
    hook("Stop");
    hook("Interrupt");
    const before = fs.readFileSync(session(), "utf8");
    const result = hook("UserPromptSubmit", { prompt: "Different text under the same native turn." });
    expect(result.systemMessage).toContain("TASK_TURN_WITHHELD");
    expect(fs.readFileSync(session(), "utf8")).toBe(before);
    start();
    expect(fs.readFileSync(session(), "utf8")).toBe(before);
  });

  it("refuses a new turn that would replace another stored native session", () => {
    start();
    const context = JSON.parse(fs.readFileSync(session(), "utf8"));
    context.turn.session_id = "another-native-session";
    const before = JSON.stringify(context);
    fs.writeFileSync(session(), before);
    const result = hook("UserPromptSubmit", { prompt: "New native turn.", turn_id: "turn-2" });
    expect(result.systemMessage).toContain("TASK_TURN_WITHHELD");
    expect(fs.readFileSync(session(), "utf8")).toBe(before);
  });

  it("caps correction in the native turn without trusting stop_hook_active as a success signal", () => {
    start();
    bindTask();
    const first = hook("Stop", { last_assistant_message: "" });
    expect(first.decision).toBe("block");
    const second = hook("Stop", { stop_hook_active: true, last_assistant_message: "" });
    expect(second.decision).toBe("block");
    const final = hook("Stop", { stop_hook_active: true, last_assistant_message: "" });
    expect(final.continue).toBe(false);
    expect(final.systemMessage).toContain("PROTECTION_FAILED");
    expect(final.decision).toBeUndefined();
  });

  it("preserves interruption and exposes corrupt/missing-identity protection failures", () => {
    start();
    hook("Interrupt");
    expect(hook("Stop").continue).toBe(false);
    expect(rewrite(recordCommand).hookSpecificOutput.permissionDecision).toBe("deny");
    fs.writeFileSync(session(), "broken");
    const failed = hook("Stop");
    expect(failed.continue).toBe(false);
    expect(failed.systemMessage).toContain("PROTECTION_FAILED");
    expect(fs.readFileSync(session(), "utf-8")).toBe("broken");
    expect(hook("Stop", { turn_id: null }).continue).toBe(false);
  });

  it("keeps windows isolated and preserves turn fields through native pointer changes", () => {
    start();
    bindTask();
    const before = JSON.parse(fs.readFileSync(session(), "utf-8")).turn;
    taskOk("finish");
    expect(JSON.parse(fs.readFileSync(session(), "utf-8")).turn).toEqual(before);
    start({ session_id: "other" });
    expect(record().status).toBe(0);
    expect(hook("Stop", { session_id: "other" })).toEqual({});
    expect(hook("Stop")).toEqual({});
    expect(JSON.parse(fs.readFileSync(session("other"), "utf-8")).turn.evidence.kind).toBe("native_taskless_reply");
  });

  it("does not overwrite main-session state from native subagent hook events", () => {
    start();
    const before = fs.readFileSync(session(), "utf-8");
    expect(start({ agent_id: "child", prompt: "Subagent package", turn_id: "child-turn" })).toEqual({});
    expect(hook("Stop", { agent_id: "child", turn_id: "child-turn" })).toEqual({});
    expect(hook("PostToolUse", { agent_id: "child", turn_id: "child-turn" })).toEqual({});
    expect(rewrite("python3 .trellis/scripts/task.py turn show", { agent_id: "child" })).toEqual({});
    expect(fs.readFileSync(session(), "utf-8")).toBe(before);
  });

  it("invalidates an issued exit after native task relocation without dropping the current turn", () => {
    start();
    bindTask();
    expect(record().status).toBe(0);
    const before = JSON.parse(fs.readFileSync(session(), "utf-8")).turn.turn_id;
    taskOk("rename", taskRef, "turn-fixture-renamed");
    expect(JSON.parse(fs.readFileSync(session(), "utf-8")).turn.turn_id).toBe(before);
    expect(hook("Stop").decision).toBe("block");
    expect(record().status).toBe(0);
    expect(hook("Stop")).toEqual({});
  });

  it.each([false, true])("records native completion after relocation (task bound mid-turn: %s)", (midTurn) => {
    if (!midTurn) bindTask();
    start();
    if (midTurn) bindTask();
    for (const outcome of ["accepted", "delivery_ready"]) {
      const revision = JSON.parse(taskOk("phase", "artifact", taskRef,
        "--expected-route-revision", "1", "--artifact-ref", "prd.md")).artifact_revision;
      taskOk("phase", "accept", taskRef, "--expected-route-revision", "1",
        "--artifact-revision", revision, "--result-ref", "prd.md",
        "--outcome-kind", outcome, "--evidence-ref", "fixture:actual-acceptance",
        ...(outcome === "delivery_ready" ? ["--closeout-disposition", "delivery_ready"] : []));
    }
    expect(record("--kind task_complete --evidence-ref prd.md").status).toBe(1);
    if (midTurn) {
      expect(hook("UserPromptSubmit", { session_id: "other", prompt: "Another turn." })).toBeDefined();
      const other = JSON.parse(fs.readFileSync(session("other"), "utf-8"));
      fs.writeFileSync(session("other"), JSON.stringify({ ...other, current_task: taskRef }));
    }
    taskOk("complete", taskRef);
    const completed = JSON.parse(fs.readFileSync(session(), "utf-8"));
    expect(completed.current_task).toBeUndefined();
    expect(completed.turn.turn_id).toBe("turn-1");
    expect(completed.turn.observed_task).toMatch(/\/completed\/.+\/11-28-turn-fixture$/);
    if (midTurn) {
      const other = JSON.parse(fs.readFileSync(session("other"), "utf-8"));
      expect(other.current_task).toBeUndefined();
      expect(other.turn.observed_task).toBeNull();
    }
    expect(record("--kind task_complete --evidence-ref prd.md").status).toBe(0);
    expect(hook("Stop")).toEqual({});
    start({ turn_id: "turn-2", prompt: "A new request." });
    const stale = rewrite("python3 .trellis/scripts/task.py turn record --kind task_complete --evidence-ref prd.md", {
      turn_id: "turn-2",
    });
    const result = spawnSync("bash", ["-c", stale.hookSpecificOutput.updatedInput.command],
      { cwd: root, env, encoding: "utf-8" });
    expect(result.stderr).toContain("no task was observed for this turn");
  });

  it("binds a bounded result and a specific taskless blocker without manufacturing a task", () => {
    start();
    const bounded = record();
    expect(bounded.status).toBe(0);
    expect(JSON.parse(bounded.stdout).required_final_text).toBe("Inspection complete.");
    expect(hook("Stop")).toEqual({});
    const pending = "--kind external_block --no-independent-work --blocker 'Cannot read `$HOME`.' --evidence-ref fixture:failed";
    const blocked = record(pending);
    expect(blocked.status).toBe(0);
    expect(JSON.parse(blocked.stdout)).not.toHaveProperty("required_final_text");
    expect(hook("Stop", { last_assistant_message: "Cannot read `$HOME`." })).toEqual({});
  });

  it("echoes the literal bounded result and repairs only missing text without recording again", () => {
    start();
    bindTask();
    const guidance = start().hookSpecificOutput.additionalContext;
    expect(guidance).toContain("without turn record");
    expect(guidance).toContain("in-scope read-only");
    const result = "检查完成：保留 **原文** 与 `标记`。";
    const recorded = record(`--kind bounded_reply --user-instruction-file user-instruction.txt --result '${result}' --evidence-ref fixture:literal`);
    expect(recorded.status).toBe(0);
    expect(JSON.parse(recorded.stdout).required_final_text).toBe(result);
    expect(fs.readFileSync(session(), "utf8")).not.toContain(result);
    const correction = hook("Stop", { last_assistant_message: "检查完成：保留原文与标记。" });
    expect(correction).toMatchObject({
      decision: "block",
      reason: expect.stringContaining("Do not repeat the full reply"),
    });
    expect(hook("Stop", { last_assistant_message: result })).toEqual({});
    expect(JSON.parse(fs.readFileSync(session(), "utf8")).turn.corrections).toBe(1);
  });

  it.each(["maintenance", "inspection", "explanation", "handoff_admission"].flatMap(
    (scope) => ["bounded_reply", "waiting_input", "external_block"].map((kind) => ({ scope, kind })),
  ))("rejects retired $kind scope $scope in the CLI and in old evidence", ({ scope, kind }) => {
    start();
    bindTask();
    expect(record(`--kind ${kind} --scope ${scope} --no-independent-work --evidence-ref fixture:retired`).status).not.toBe(0);
    expect(record().status).toBe(0);
    const context = JSON.parse(fs.readFileSync(session(), "utf8"));
    context.turn.evidence = { kind, scope, no_independent_work: true,
      evidence_refs: ["fixture:retired"], snapshot_digest: context.turn.evidence.snapshot_digest };
    fs.writeFileSync(session(), JSON.stringify(context));
    expect(hook("Stop").decision).toBe("block");
  });

  it("requires the actual full request and final result without changing an unrelated task", () => {
    start();
    bindTask();
    const before = fs.readFileSync(path.join(root, taskRef, "task.json"), "utf8");
    expect(record("--kind bounded_reply --result 'Inspection complete.' --evidence-ref fixture:missing").status).toBe(1);
    expect(record("--kind bounded_reply --user-instruction 'A different instruction.' --result 'Inspection complete.' --evidence-ref fixture:wrong").status).toBe(1);
    expect(record("--kind bounded_reply --user-instruction-file user-instruction.txt --evidence-ref fixture:missing-result").status).toBe(1);
    expect(record().status).toBe(0);
    expect(hook("Stop", { last_assistant_message: "Only a progress update." })).toMatchObject({
      decision: "block", reason: expect.stringContaining("recorded bounded result"),
    });
    expect(hook("Stop")).toEqual({});
    expect(fs.readFileSync(path.join(root, taskRef, "task.json"), "utf8")).toBe(before);
  });

  it.each([
    { kind: "waiting_input", text: "--question 'Which fixture format?'", final: "Which fixture format?" },
    { kind: "external_block", text: "--blocker 'The fixture service is unavailable.'", final: "The fixture service is unavailable." },
  ])("binds a separate $kind instead of freezing the active task", ({ kind, text, final }) => {
    start();
    bindTask();
    const file = path.join(root, taskRef, "task.json");
    const before = fs.readFileSync(file, "utf8");
    const args = `--kind ${kind} ${text} --evidence-ref fixture:separate`;
    expect(record(`${args} --no-independent-work`).status).toBe(1);
    expect(record(`${args} --user-instruction-file user-instruction.txt`).status).toBe(1);
    expect(record(`${args} --no-independent-work --user-instruction-file user-instruction.txt`).status).toBe(0);
    expect(hook("Stop", { last_assistant_message: final })).toEqual({});
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(JSON.parse(fs.readFileSync(session(), "utf8")).current_task).toBe(taskRef);
  });

  it("requires the native blocked phase for a task-bound external blocker", () => {
    start();
    bindTask();
    const args = "--kind external_block --no-independent-work --blocker 'Fixture access requires the owner.' --evidence-ref prd.md";
    expect(record(args).status).toBe(1);
    taskOk("phase", "block", taskRef, "--expected-route-revision", "1",
      "--reason", "Fixture access requires the owner.", "--evidence-ref", "prd.md");
    expect(record(args).status).toBe(0);
    expect(hook("Stop", { last_assistant_message: "Fixture access requires the owner." })).toEqual({});
  });

  it("preserves multiline and long native instructions without widening shell syntax", () => {
    const instruction = "只读检查，不实施。\r\n包含 ' 引号、$ 变量和 `标记`。\n" + "原文".repeat(70000);
    start({ prompt: instruction });
    expect(record().status).toBe(0);
    expect(hook("Stop")).toEqual({});
    expect(fs.readFileSync(session(), "utf8")).not.toContain("只读检查");
    expect(rewrite("python3 .trellis/scripts/task.py turn show\ntrue")
      .hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it.each(["missing", "directory", "symlink", "invalid-utf8", "oversized", "too-many-characters", "different"])(
    "rejects a %s instruction file without falling back to another prompt",
    (variant) => {
      start();
      const file = path.join(root, "bad-instruction.txt");
      if (variant === "directory") fs.mkdirSync(file);
      if (variant === "symlink") {
        fs.writeFileSync(path.join(root, "target.txt"), prompt);
        fs.symlinkSync("target.txt", file);
      }
      if (variant === "invalid-utf8") fs.writeFileSync(file, Buffer.from([0xff]));
      if (variant === "oversized") fs.writeFileSync(file, "x".repeat(4 * 1024 * 1024 + 1));
      if (variant === "too-many-characters") fs.writeFileSync(file, "x".repeat(1024 * 1024 + 1));
      if (variant === "different") fs.writeFileSync(file, "A different native instruction.");
      const result = record("--kind bounded_reply --user-instruction-file bad-instruction.txt --result 'Inspection complete.' --evidence-ref fixture:file");
      expect(result.status).toBe(1);
      expect(JSON.parse(fs.readFileSync(session(), "utf8")).turn.evidence).toBeNull();
      expect(hook("Stop").decision).toBe("block");
    },
  );

  it("does not mistake a search for a native turn invocation", () => {
    start();
    const result = rewrite("rg 'task.py turn record' .trellis");
    expect(result.hookSpecificOutput?.permissionDecision).toBeUndefined();
    expect(result.hookSpecificOutput?.updatedInput).toBeUndefined();
  });
});
