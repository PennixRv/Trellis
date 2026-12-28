import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const templates = path.resolve(__dirname, "../../src/templates");
const python = process.platform === "win32" ? "python" : "python3";
const distinctNativeSessions = [
  "id:1",
  "id?1",
  " id",
  "id ",
  `${"a".repeat(160)}1`,
  `${"a".repeat(160)}2`,
];

describe("session pointer diagnostics", () => {
  let root: string;
  let pointer: string;
  const env = (): NodeJS.ProcessEnv => ({
    ...process.env,
    TRELLIS_CONTEXT_ID: "pointer-fixture",
    PYTHONDONTWRITEBYTECODE: "1",
  });
  const run = (
    script: string,
    ...args: string[]
  ): ReturnType<typeof spawnSync<string>> =>
    spawnSync(python, [path.join(root, ".trellis/scripts", script), ...args], {
      cwd: root,
      env: env(),
      encoding: "utf8",
    });
  const snippet = (
    source: string,
    input: unknown = distinctNativeSessions,
  ): ReturnType<typeof spawnSync<string>> =>
    spawnSync(
      python,
      [
        "-c",
        [
          "import json, os, sys",
          "from pathlib import Path",
          "root = Path(sys.argv[1])",
          "sys.path.insert(0, str(root / '.trellis/scripts'))",
          "input_data = json.loads(sys.argv[2])",
          "os.environ.pop('TRELLIS_CONTEXT_ID', None)",
          "os.environ.pop('TRELLIS_NATIVE_IDENTITY', None)",
          source,
        ].join("\n"),
        root,
        JSON.stringify(input),
      ],
      {
        cwd: root,
        env: env(),
        encoding: "utf8",
      },
    );

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-pointer-"));
    fs.cpSync(
      path.join(templates, "trellis/scripts"),
      path.join(root, ".trellis/scripts"),
      {
        recursive: true,
        filter: (source) => !source.includes("__pycache__"),
      },
    );
    fs.copyFileSync(
      path.join(templates, "trellis/workflow.md"),
      path.join(root, ".trellis/workflow.md"),
    );
    pointer = path.join(
      root,
      ".trellis/.runtime/sessions/pointer-fixture.json",
    );
    fs.mkdirSync(path.dirname(pointer), { recursive: true });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("does not collapse punctuation, whitespace or long native session identities before storage", () => {
    const result = snippet(
      [
        "from common.active_task import resolve_context_key",
        "keys = [resolve_context_key({'session_id': value}, platform='codex', allow_environment_context=False) for value in input_data]",
        "print(json.dumps(keys))",
      ].join("\n"),
    );
    expect(result.status, result.stderr).toBe(0);
    const keys = JSON.parse(result.stdout) as string[];
    expect(new Set(keys).size).toBe(distinctNativeSessions.length);
  });

  it("does not encode or truncate an already normalized subprocess key a second time", () => {
    const result = snippet(
      [
        "from common.active_task import resolve_context_key",
        "key = resolve_context_key({'session_id': 'a' * 160}, platform='codex', allow_environment_context=False)",
        "os.environ['TRELLIS_CONTEXT_ID'] = key",
        "print(json.dumps({'native': key, 'subprocess': resolve_context_key()}))",
      ].join("\n"),
    );
    expect(result.status, result.stderr).toBe(0);
    const keys = JSON.parse(result.stdout) as {
      native: string;
      subprocess: string;
    };
    expect(keys.subprocess).toBe(keys.native);
  });

  it("persists separate original turn facts for distinct native sessions", () => {
    const result = snippet(
      [
        "from common.task_turn import begin",
        "for index, session in enumerate(input_data):",
        "    begin(root, {'session_id': session, 'turn_id': 'turn', 'prompt': 'Request ' + str(index)})",
        "records = [json.loads(file.read_text()) for file in (root / '.trellis/.runtime/sessions').glob('*.json')]",
        "print(json.dumps({'turns': [record['turn']['session_id'] for record in records], 'identities': [record['native_identity'] for record in records]}))",
      ].join("\n"),
    );
    expect(result.status, result.stderr).toBe(0);
    const records = JSON.parse(result.stdout) as {
      turns: string[];
      identities: { platform: string; kind: string; value: string }[];
    };
    expect(records.turns.sort()).toEqual([...distinctNativeSessions].sort());
    expect(records.identities.map((identity) => identity.value).sort()).toEqual(
      [...distinctNativeSessions].sort(),
    );
    expect(
      records.identities.every(
        (identity) =>
          identity.platform === "codex" && identity.kind === "session",
      ),
    ).toBe(true);
  });

  it.each([
    { current_task: "preserve-original", unknown: { retained: true } },
    {
      native_identity: { platform: "codex", kind: "session", value: "other" },
      unknown: "preserve-original",
    },
  ])(
    "does not replace an unproven or conflicting original identity record: %j",
    (context) => {
      const result = snippet(
        [
          "from common.active_task import resolve_context_key",
          "from common.task_turn import begin",
          "key = resolve_context_key({'session_id': 'current'}, platform='codex', allow_environment_context=False)",
          "file = root / '.trellis/.runtime/sessions' / (key + '.json')",
          "file.write_text(json.dumps(input_data))",
          "try:",
          "    begin(root, {'session_id': 'current', 'turn_id': 'turn', 'prompt': 'continue'})",
          "except ValueError as error:",
          "    print(json.dumps({'error': str(error), 'record': json.loads(file.read_text())}))",
        ].join("\n"),
        context,
      );
      expect(result.status, result.stderr).toBe(0);
      const rejected = JSON.parse(result.stdout) as {
        error: string;
        record: unknown;
      };
      expect(rejected.error).toContain("identity");
      expect(rejected.error).toMatch(/unproven|conflicts/);
      expect(rejected.record).toEqual(context);
    },
  );

  it("reads a proven legacy address without moving turn, approval or ownership evidence", () => {
    const original = {
      platform: "codex",
      session_id: "native:old",
      current_task: "original",
      approval_wait: { retain: true },
      unknown: [1, 2],
    };
    const result = snippet(
      [
        "from common.active_task import resolve_context_key, _context_path",
        "file = root / '.trellis/.runtime/sessions/codex_native_old.json'",
        "file.write_text(json.dumps(input_data))",
        "key = resolve_context_key({'session_id': 'native:old'}, platform='codex', allow_environment_context=False)",
        "print(json.dumps({'key': key, 'path': _context_path(root, key).name, 'record': json.loads(file.read_text())}))",
      ].join("\n"),
      original,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      key: "codex_native_old",
      path: "codex_native_old.json",
      record: original,
    });
  });

  it.each(["pi", "python"])(
    "reads Pi's proven historical %s address with the same subprocess identity",
    (source) => {
      const result = snippet(
        [
          "from common.active_task import resolve_session_context",
          "from common.session_identity import native_session_identity, native_session_key, legacy_session_keys",
          "identity = native_session_identity('pi', 'session', 'native:old')",
          "keys = legacy_session_keys(identity)",
          "key = keys[-1] if input_data == 'pi' else keys[0]",
          "file = root / '.trellis/.runtime/sessions' / (key + '.json')",
          "record = {'platform': 'pi', 'session_id': 'native:old', 'current_task': 'original', 'approval_wait': {'retain': True}}",
          "file.write_text(json.dumps(record))",
          "os.environ['TRELLIS_CONTEXT_ID'] = native_session_key(identity)",
          "os.environ['TRELLIS_NATIVE_IDENTITY'] = json.dumps(identity)",
          "resolved, proof = resolve_session_context(repo_root=root)",
          "print(json.dumps({'key': resolved, 'expected': key, 'proof': proof, 'unchanged': json.loads(file.read_text()) == record}))",
        ].join("\n"),
        source,
      );
      expect(result.status, result.stderr).toBe(0);
      const value = JSON.parse(result.stdout);
      expect(value.key).toBe(value.expected);
      expect(value.proof).toEqual({
        platform: "pi",
        kind: "session",
        value: "native:old",
      });
      expect(value.unchanged).toBe(true);
    },
  );

  it("retains both original Pi records rather than guessing between historical addresses", () => {
    const result = snippet(
      [
        "from common.active_task import resolve_active_task",
        "from common.session_identity import native_session_identity, legacy_session_keys",
        "identity = native_session_identity('pi', 'session', 'native:old')",
        "files = [root / '.trellis/.runtime/sessions' / (key + '.json') for key in legacy_session_keys(identity)]",
        "for file in files: file.write_text(json.dumps({'native_identity': identity, 'current_task': 'original'}))",
        "active = resolve_active_task(root, {'session_id': 'native:old'}, platform='pi', allow_environment_context=False)",
        "print(json.dumps({'error': active.error['message'], 'files': sum(file.exists() for file in files)}))",
      ].join("\n"),
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      error: expect.stringContaining("Multiple legacy"),
      files: 2,
    });
  });

  it.each(["record", "sessions"])(
    "refuses redirected %s paths without reading another session",
    (redirect) => {
      const result = snippet(
        [
          "from common.active_task import resolve_active_task",
          "from common.session_identity import native_session_identity, native_session_key",
          "identity = native_session_identity('codex', 'session', 'redirected')",
          "directory = root / '.trellis/.runtime/sessions'",
          "file = directory / (native_session_key(identity) + '.json')",
          "record = json.dumps({'native_identity': identity, 'current_task': 'foreign', 'approval_wait': {'retain': True}})",
          "if input_data == 'record':",
          "    target = root / 'original.json'; target.write_text(record); file.symlink_to(target)",
          "else:",
          "    target_dir = root / 'original-sessions'; target_dir.mkdir(); target = target_dir / file.name; target.write_text(record)",
          "    directory.rmdir(); directory.symlink_to(target_dir, target_is_directory=True)",
          "active = resolve_active_task(root, {'session_id': 'redirected'}, platform='codex', allow_environment_context=False)",
          "print(json.dumps({'reason': active.error['reason'], 'task': active.task_path, 'unchanged': target.read_text() == record}))",
        ].join("\n"),
        redirect,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        reason: "identity-unproven",
        task: null,
        unchanged: true,
      });
    },
  );

  it("persists both identity fields through Claude's actual env-file bridge without duplicate exports", () => {
    const hookDir = path.join(root, ".claude/hooks");
    fs.mkdirSync(hookDir, { recursive: true });
    const hook = path.join(hookDir, "session-start.py");
    fs.copyFileSync(
      path.join(templates, "shared-hooks/session-start.py"),
      hook,
    );
    const envFile = path.join(root, "claude-env.sh");
    const value = " 原生/会话' ";
    const childEnv = {
      ...env(),
      TRELLIS_CONTEXT_ID: "",
      TRELLIS_NATIVE_IDENTITY: "",
      CLAUDE_ENV_FILE: envFile,
    };
    for (let i = 0; i < 2; i++) {
      const start = spawnSync(python, [hook], {
        cwd: root,
        env: childEnv,
        encoding: "utf8",
        input: JSON.stringify({
          session_id: value,
          cwd: root,
          hook_event_name: "SessionStart",
        }),
      });
      expect(start.status, start.stderr).toBe(0);
    }
    expect(fs.readFileSync(envFile, "utf8").trim().split("\n")).toHaveLength(2);
    const result = spawnSync(
      "bash",
      [
        "-c",
        "source \"$CLAUDE_ENV_FILE\"; python3 -c 'import json;from common.active_task import resolve_session_context;print(json.dumps(resolve_session_context(),ensure_ascii=False))'",
      ],
      {
        cwd: root,
        env: { ...childEnv, PYTHONPATH: path.join(root, ".trellis/scripts") },
        encoding: "utf8",
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const [key, identity] = JSON.parse(result.stdout);
    expect(key).toMatch(/^ctx2_[a-f0-9]{64}$/);
    expect(identity).toEqual({ platform: "claude", kind: "session", value });
  });

  it.each([
    { current_task: "original", approval_wait: { retain: true } },
    { platform: "codex", session_id: "native?old", current_task: "other" },
  ])(
    "refuses an unproven or mismatching legacy alias and keeps original data: %j",
    (original) => {
      const result = snippet(
        [
          "from common.active_task import resolve_active_task",
          "file = root / '.trellis/.runtime/sessions/codex_native_old.json'",
          "file.write_text(json.dumps(input_data))",
          "active = resolve_active_task(root, {'session_id': 'native:old'}, platform='codex', allow_environment_context=False)",
          "print(json.dumps({'error': active.error['message'], 'file': active.error['file'], 'record': json.loads(file.read_text())}))",
        ].join("\n"),
        original,
      );
      expect(result.status, result.stderr).toBe(0);
      const rejected = JSON.parse(result.stdout) as {
        error: string;
        file: string;
        record: unknown;
      };
      expect(rejected.error).toContain(
        "Legacy session identity is unproven or conflicts",
      );
      expect(rejected.file).toBe(
        path.join(root, ".trellis/.runtime/sessions/codex_native_old.json"),
      );
      expect(rejected.record).toEqual(original);
    },
  );

  it("explicitly rebinds through the real CLI without copying ambiguous legacy approval or turn evidence", () => {
    const identity = {
      platform: "codex",
      kind: "session",
      value: "native:old",
    };
    const encoded = snippet(
      [
        "from common.session_identity import native_session_identity, native_session_key",
        "print(native_session_key(native_session_identity('codex', 'session', 'native:old')))",
      ].join("\n"),
    );
    expect(encoded.status, encoded.stderr).toBe(0);
    const key = encoded.stdout.trim();
    const oldFile = path.join(
      root,
      ".trellis/.runtime/sessions/codex_native_old.json",
    );
    const oldContents = JSON.stringify({
      current_task: "unknown-owner",
      approval_wait: { retained: true },
      turn: { unknown: true },
    });
    fs.writeFileSync(oldFile, oldContents);
    const environment = {
      ...env(),
      TRELLIS_CONTEXT_ID: key,
      TRELLIS_NATIVE_IDENTITY: JSON.stringify(identity),
    };
    const command = (...args: string[]) =>
      spawnSync(
        python,
        [path.join(root, ".trellis/scripts/task.py"), ...args],
        { cwd: root, env: environment, encoding: "utf8" },
      );
    const created = command(
      "create",
      "Session rebind",
      "--description",
      "Verify an explicit session rebind without adopting ambiguous history",
      "--slug",
      "identity-rebind",
      "--assignee",
      "fixture",
      "--no-start",
    );
    expect(created.status, created.stderr).toBe(0);
    const taskName = fs
      .readdirSync(path.join(root, ".trellis/tasks/planning"))
      .find((name) => name.endsWith("identity-rebind"));
    if (!taskName) throw new Error("Missing native task fixture");
    const task = `.trellis/tasks/planning/${taskName}`;
    const rejected = command("start", task);
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain("Legacy session identity is unproven");
    const bound = command("start", task, "--rebind-session");
    expect(bound.status, bound.stderr).toBe(0);
    expect(fs.readFileSync(oldFile, "utf8")).toBe(oldContents);
    const pointerFile = path.join(
      root,
      `.trellis/.runtime/sessions/${key}.json`,
    );
    const current = JSON.parse(fs.readFileSync(pointerFile, "utf8")) as Record<
      string,
      unknown
    >;
    expect(current.native_identity).toEqual(identity);
    expect(current.current_task).toBe(task);
    expect(current).not.toHaveProperty("turn");
    expect(current).not.toHaveProperty("approval_wait");
    const before = fs.readFileSync(pointerFile);
    expect(command("start", task, "--rebind-session").status).toBe(1);
    expect(fs.readFileSync(pointerFile)).toEqual(before);
  });

  it.each([undefined, "{}", '{"current_task":null}', '{"current_task":""}'])(
    "retains legitimate no-task semantics for %s",
    (contents) => {
      if (contents !== undefined) fs.writeFileSync(pointer, contents);
      const result = run("task.py", "current", "--json");
      expect(result.status, result.stderr).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        current_task: null,
        source: "none",
        stale: false,
      });
      expect(JSON.parse(result.stdout)).not.toHaveProperty("error");
      expect(run("get_context.py", "--mode", "phase").status).toBe(0);
    },
  );

  it.each([
    ["{broken", "invalid"],
    ["[]", "not-object"],
    ['{"current_task":12}', "invalid-current-task"],
    [Buffer.from([0xff]), "undecodable"],
  ])(
    "reports a corrupt pointer without clearing or replacing it: %s",
    (contents, reason) => {
      fs.writeFileSync(pointer, contents);
      const before = fs.readFileSync(pointer);
      const result = run("task.py", "current", "--json");
      expect(result.status, result.stderr).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        current_task: null,
        source: "session-error:pointer-fixture",
        stale: true,
        error: {
          file: pointer,
          reason,
          message: expect.stringContaining("Preserve the file"),
        },
      });
      for (const command of ["current", "finish", "start", "workflow"]) {
        const rejected = run(
          "task.py",
          command,
          ...(command === "start"
            ? ["some-task"]
            : command === "workflow"
              ? ["native"]
              : []),
        );
        expect(rejected.status).toBe(1);
        expect(rejected.stderr).toContain(pointer);
      }
      const context = run("get_context.py", "--mode", "phase");
      expect(context.status).toBe(1);
      expect(context.stderr).toContain(pointer);
      const hook = spawnSync(
        python,
        [path.join(templates, "shared-hooks/inject-workflow-state.py")],
        {
          cwd: root,
          env: env(),
          encoding: "utf8",
          input: JSON.stringify({
            cwd: root,
            platform: "codex",
            prompt: "continue",
          }),
        },
      );
      expect(hook.status, hook.stderr).toBe(0);
      const output = JSON.parse(hook.stdout).hookSpecificOutput
        .additionalContext as string;
      expect(output).toContain("task_error");
      expect(output).toContain(pointer);
      expect(output).toContain("Preserve the file");
      expect(output).not.toContain("Status: no_task");
      expect(fs.readFileSync(pointer)).toEqual(before);
    },
  );

  it("never resolves a non-task pointer for current or workflow writes", () => {
    const file = path.join(root, "notes/task.json");
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, '{"workflow":"preserve"}');
    fs.writeFileSync(pointer, JSON.stringify({ current_task: "notes" }));
    const current = run("task.py", "current", "--json");
    expect(current.status).toBe(1);
    expect(JSON.parse(current.stdout)).toMatchObject({ current_task: null, stale: true });
    expect(run("task.py", "workflow", "--clear").status).toBe(1);
    expect(fs.readFileSync(file, "utf8")).toBe('{"workflow":"preserve"}');
  });

  it("still resolves a valid direct task", () => {
    const task = ".trellis/tasks/planning/valid";
    fs.mkdirSync(path.join(root, task), { recursive: true });
    fs.writeFileSync(
      path.join(root, task, "task.json"),
      JSON.stringify({
        id: "valid",
        name: "valid",
        title: "Valid",
        status: "planning",
        meta: {},
      }),
    );
    fs.writeFileSync(pointer, JSON.stringify({ current_task: task }));
    const result = run("task.py", "current", "--json");
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      current_task: { dir: task, id: "valid" },
      source: "session:pointer-fixture",
      stale: false,
    });
    expect(run("task.py", "finish").status).toBe(0);
    const cleared = JSON.parse(run("task.py", "current", "--json").stdout);
    expect(cleared).toMatchObject({
      current_task: null,
      source: "none",
      stale: false,
    });
    expect(cleared).not.toHaveProperty("error");
  });
});
