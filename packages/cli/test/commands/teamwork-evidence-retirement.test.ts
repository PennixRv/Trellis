import path from "node:path";
import { expect, it } from "vitest";
import { planEvidenceRetirement } from "../../src/commands/teamwork/evidence-retirement.js";
import type { EvidenceReferenceCheck } from "../../src/commands/teamwork/evidence-references.js";

function fixture(edges: [string, string][]) {
  const cwd = path.resolve("project");
  const candidates = ["c", "b", "a", "independent"].map((name) => ({
    absolute: path.join(cwd, name),
    reasons: [] as string[],
  }));
  const references: EvidenceReferenceCheck = {
    scope: [],
    complete: true,
    issues: [],
    mentions: [],
    protected: edges.map(([source, target]) => ({
      source,
      target: path.join(cwd, target),
      role: "evidence",
    })),
  };
  return { candidates, ...planEvidenceRetirement(cwd, candidates, references) };
}

it("orders referencers first even when candidates arrive in the reverse order", () => {
  const { ordered } = fixture([
    ["a", "b"],
    ["b", "c"],
  ]);
  expect(ordered.map((item) => path.basename(item.absolute))).toEqual([
    "a",
    "independent",
    "b",
    "c",
  ]);
});

it("protects the entire cross-page dependency closure of an external retained source", () => {
  const { candidates, ordered } = fixture([
    ["external", "a"],
    ["a", "b"],
    ["b", "c"],
  ]);
  expect(ordered.map((item) => path.basename(item.absolute))).toEqual([
    "independent",
  ]);
  expect(candidates.slice(0, 3).every((item) => item.reasons.length)).toBe(
    true,
  );
});

it("preserves a failed referencer's dependency while independent work remains eligible", () => {
  const { candidates, ordered, retain } = fixture([
    ["a", "b"],
    ["b", "c"],
  ]);
  const first = ordered.find((item) => path.basename(item.absolute) === "a");
  const failed = ordered.find((item) => path.basename(item.absolute) === "b");
  if (!first || !failed) throw new Error("missing deletion order");
  retain(failed, "second deletion failed");
  expect(first.reasons).toEqual([]);
  expect(
    candidates.find((item) => path.basename(item.absolute) === "c")?.reasons,
  ).toEqual(["second deletion failed"]);
  expect(
    candidates.find((item) => path.basename(item.absolute) === "independent")
      ?.reasons,
  ).toEqual([]);
});

it.each(
  (
    [
      [
        ["a", "b"],
        ["b", "a"],
        ["b", "c"],
      ],
      [
        ["a", "a"],
        ["a", "b"],
        ["b", "c"],
      ],
    ] as [string, string][][]
  ).map((edges) => ({ edges })),
)(
  "retains cycles and all their dependencies without a multi-file transaction: %j",
  ({ edges }) => {
    const { ordered, candidates } = fixture(edges);
    expect(ordered.map((item) => path.basename(item.absolute))).toEqual([
      "independent",
    ]);
    expect(
      candidates
        .slice(0, 3)
        .every((item) => item.reasons.join().includes("Cyclic")),
    ).toBe(true);
  },
);
