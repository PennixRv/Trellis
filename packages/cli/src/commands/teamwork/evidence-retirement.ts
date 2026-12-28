import path from "node:path";
import type { EvidenceReferenceCheck } from "./evidence-references.js";

interface Candidate {
  absolute: string;
  reasons: string[];
}

/** Standard directed-graph order: remove a referencer before its dependencies. */
export function planEvidenceRetirement<T extends Candidate>(
  cwd: string,
  candidates: T[],
  references: EvidenceReferenceCheck,
): { ordered: T[]; retain: (item: T, reason: string) => void } {
  const nodes = new Map(candidates.map((item) => [item.absolute, item]));
  const dependencies = new Map<T, Set<T>>();
  const external: { item: T; reason: string }[] = [];
  for (const edge of references.protected) {
    const target = nodes.get(edge.target);
    if (!target) continue;
    const source = nodes.get(path.resolve(cwd, edge.source));
    if (!source) {
      external.push({ item: target, reason: `${edge.role}: ${edge.source}` });
    } else {
      const targets = dependencies.get(source) ?? new Set<T>();
      targets.add(target);
      dependencies.set(source, targets);
    }
  }
  const retain = (item: T, reason: string): void => {
    const pending = [item];
    const seen = new Set<T>();
    while (pending.length) {
      const current = pending.pop();
      if (!current || seen.has(current)) continue;
      seen.add(current);
      if (!current.reasons.includes(reason)) current.reasons.push(reason);
      pending.push(...(dependencies.get(current) ?? []));
    }
  };
  for (const item of candidates)
    if (item.reasons.length) retain(item, item.reasons[0]);
  for (const { item, reason } of external) retain(item, reason);
  const eligible = candidates.filter((item) => !item.reasons.length);
  const incoming = new Map(eligible.map((item) => [item, 0]));
  for (const item of eligible)
    for (const target of dependencies.get(item) ?? [])
      if (incoming.has(target))
        incoming.set(target, (incoming.get(target) ?? 0) + 1);
  const ordered = eligible.filter((item) => incoming.get(item) === 0);
  for (const item of ordered)
    for (const target of dependencies.get(item) ?? []) {
      const count = incoming.get(target);
      if (count === undefined) continue;
      incoming.set(target, count - 1);
      if (count === 1) ordered.push(target);
    }
  for (const [item, count] of incoming)
    if (count)
      retain(
        item,
        "Cyclic evidence dependencies; retain their reachable proof",
      );
  return { ordered, retain };
}
