import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attemptArtifactPath,
  writeTeammateClaim,
  writeTeammateLaunchIntent,
  readTeammateLaunchIntent,
} from "../../src/commands/teamwork/artifact.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});

function fixture(): Parameters<typeof writeTeammateLaunchIntent>[0] {
  const taskRoot = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-intent-"));
  roots.push(taskRoot);
  const input = {
    taskRoot,
    briefPath: "teammates/batch/work/brief.json",
    identity: {
      taskId: "task",
      batchId: "batch",
      assignmentId: "work",
      attemptId: "attempt",
      teammateId: "teammate",
    },
    planHash: "a".repeat(64),
    sourceDigest: "b".repeat(64),
    briefDigest: "c".repeat(64),
    slot: 0,
  };
  return {
    ...input,
    claim: writeTeammateClaim(input),
    invocation: {
      command: "provider",
      args: ["--private-input", "not persisted"],
    },
  };
}

function artifact(input: ReturnType<typeof fixture>, name: string): string {
  return attemptArtifactPath(
    input.taskRoot,
    input.briefPath,
    input.identity.attemptId,
    name,
  );
}

describe("independent provider launch intent", () => {
  it("publishes the exact claim, plan and scope binding once without storing invocation contents", () => {
    const input = fixture();
    input.scope = {
      unit: "trellis-provider-11111111-1111-1111-1111-111111111111.scope",
      boot: "22222222-2222-2222-2222-222222222222",
    };
    const binding = writeTeammateLaunchIntent(input);
    expect(
      readTeammateLaunchIntent({ ...input, sha256: binding.sha256 }),
    ).toEqual({ scope: input.scope });
    const raw = fs.readFileSync(artifact(input, "launch-intent.json"));
    expect(binding).toEqual({
      bytes: raw.length,
      sha256: crypto.createHash("sha256").update(raw).digest("hex"),
    });
    expect(JSON.parse(raw.toString())).toMatchObject({
      status: "dispatch_intent",
      plan_hash: input.planHash,
      claim_sha256: input.claim.sha256,
      claim_bytes: input.claim.bytes,
      process_scope: input.scope,
    });
    expect(raw.toString()).not.toContain("not persisted");
    expect(() => writeTeammateLaunchIntent(input)).toThrow(
      "artifact already exists",
    );
    expect(
      fs.readFileSync(artifact(input, "launch-intent.json")).equals(raw),
    ).toBe(true);
    fs.appendFileSync(artifact(input, "claim.json"), "\n");
    expect(() =>
      readTeammateLaunchIntent({ ...input, sha256: binding.sha256 }),
    ).toThrow("claim changed");
  });

  it.each([
    "bytes",
    "content",
    "identity",
    "plan",
    "source",
    "brief",
    "link",
  ] as const)(
    "preserves the original claim and does not publish an intent on %s drift",
    (drift) => {
      const input = fixture();
      const claimFile = artifact(input, "claim.json");
      const original = fs.readFileSync(claimFile);
      if (drift === "bytes") fs.appendFileSync(claimFile, "\n");
      if (drift === "content")
        fs.writeFileSync(
          claimFile,
          original.toString().replace('"slot":0', '"slot":1'),
        );
      if (drift === "identity") input.identity.teammateId = "other";
      if (drift === "plan") input.planHash = "d".repeat(64);
      if (drift === "source") input.sourceDigest = "d".repeat(64);
      if (drift === "brief") input.briefDigest = "d".repeat(64);
      if (drift === "link") {
        fs.renameSync(claimFile, `${claimFile}.original`);
        fs.symlinkSync(`${claimFile}.original`, claimFile);
      }
      expect(() => writeTeammateLaunchIntent(input)).toThrow();
      expect(fs.existsSync(artifact(input, "launch-intent.json"))).toBe(false);
      if (drift !== "bytes" && drift !== "content")
        expect(fs.readFileSync(claimFile).equals(original)).toBe(true);
    },
  );

  it("cleans only its temporary publication after an I/O failure and permits the unsent retry", () => {
    const input = fixture();
    const link = vi.spyOn(fs, "linkSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("intent disk failure"), { code: "EIO" });
    });
    expect(() => writeTeammateLaunchIntent(input)).toThrow(
      "intent disk failure",
    );
    expect(fs.readdirSync(path.dirname(artifact(input, "claim.json")))).toEqual(
      ["claim.json"],
    );
    link.mockRestore();
    writeTeammateLaunchIntent(input);
    expect(
      JSON.parse(fs.readFileSync(artifact(input, "launch-intent.json"), "utf8"))
        .process_scope,
    ).toBeNull();
  });
});
