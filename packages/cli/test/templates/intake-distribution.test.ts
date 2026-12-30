import { describe, expect, it } from "vitest";
import {
  collectPlatformTemplates,
  PLATFORM_IDS,
} from "../../src/configurators/index.js";

describe("request intake distribution", () => {
  it.each(PLATFORM_IDS)(
    "%s installs intake and all five phase Skills without an active legacy brainstorm entry",
    (id) => {
      const templates = collectPlatformTemplates(id);
      expect(templates).toBeDefined();
      const entries = [...(templates ?? new Map<string, string>())];
      expect(
        entries.some(([relative]) => relative.includes("/trellis-brainstorm/")),
      ).toBe(false);
      const intake = entries.find(([relative]) =>
        relative.endsWith("/trellis-request-intake/SKILL.md"),
      );
      expect(intake?.[1]).toContain("earliest affected phase");
      expect(intake?.[1]).toContain("do not repeat session initialization");
      expect(intake?.[1]).toContain(
        "ask for creation approval before `create`",
      );
      expect(intake?.[1]).toContain("User authorization alone is not sufficient");
      expect(intake?.[1]).toContain("lifecycle action only");
      expect(intake?.[1]).toContain("durable governance record");
      expect(intake?.[1]).toContain("dedicated rollback plan");
      for (const phase of [
        "goal-exploration-and-requirements",
        "decision-space-construction-and-merging",
        "solution-design-and-convergence",
        "task-implementation",
        "delivery-review-and-closeout",
      ]) {
        expect(
          entries.some(([relative]) =>
            relative.endsWith(`/trellis-${phase}/SKILL.md`),
          ),
          phase,
        ).toBe(true);
      }
    },
  );

  it("renders scoped continuation, checks and historical reading without granting work", () => {
    const templates = collectPlatformTemplates("codex");
    if (!templates) throw new Error("Codex templates must be available");
    const content = (suffix: string): string => {
      const entry = [...templates].find(([relative]) => relative.endsWith(suffix));
      if (!entry) throw new Error(`Missing template: ${suffix}`);
      return entry[1];
    };
    expect(content("/trellis-start/SKILL.md")).toContain(
      "A taskless reply has no phase cursor and is not an error",
    );
    expect(content("/trellis-continue/SKILL.md")).toContain(
      "有界只读请求不自动续旧写入",
    );
    expect(content("/trellis-check/SKILL.md")).toContain(
      "read-only",
    );
    const history = content("/trellis-session-insight/SKILL.md");
    expect(history).toContain("只有具体缺口才查询");
    expect(history).toContain("全局");
    const design = content("/trellis-solution-design-and-convergence/workflow.md");
    expect(design).toContain("保留明确整体批准并完成补证");
    expect(design).toContain("旧批准不覆盖修改");
    const closeout = content("/trellis-delivery-review-and-closeout/workflow.md");
    expect(closeout).toContain('wait -->|"取得新证据或相关状态已改变"|');
    expect(closeout).not.toContain("user_wait --> candidate");
    expect(content("/trellis-spec-bootstrap/SKILL.md")).toContain(
      "identifying a placeholder does not itself authorize deletion",
    );
  });
});
