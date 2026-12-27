import crypto from "node:crypto";
import { isMap } from "yaml";

import {
  parseProjectConfig,
  readProjectConfig,
} from "../../utils/project-config.js";
import { parseDuration } from "./wait.js";
import {
  DEFAULT_TEAMWORK_CONFIG,
  readCoordinationConfig,
  type CoordinationMode,
} from "./coordination.js";

export interface TeammateConfig {
  maxConcurrency: number;
}

export interface TeammateGuardConfig {
  maxLiveTeammates: number;
  nonBatchReserved: number;
}

export interface TeammateRuntimeConfig {
  teammate: TeammateConfig;
  guard: TeammateGuardConfig;
  sourceDigest?: string;
  source?: string;
  diagnostics?: string[];
}

const DEFAULT_CONFIG: TeammateRuntimeConfig = {
  teammate: {
    maxConcurrency: DEFAULT_TEAMWORK_CONFIG.modes.general.max_concurrency,
  },
  guard: {
    maxLiveTeammates: DEFAULT_TEAMWORK_CONFIG.resources.max_live_teammates,
    nonBatchReserved: DEFAULT_TEAMWORK_CONFIG.resources.non_batch_reserved,
  },
};

function integer(
  value: number | undefined,
  field: string,
  positive = false,
): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || (positive ? value <= 0 : value < 0)) {
    throw new Error(
      `${field} must be a ${positive ? "positive" : "non-negative"} integer`,
    );
  }
  return value;
}

export function parseTeammateYamlConfig(
  content: string,
  legacyCapacity = true,
): {
  maxConcurrency?: number;
  maxLiveTeammates?: number;
  nonBatchReserved?: number;
  idleTimeoutMs?: number;
  hasLegacyCapacity: boolean;
} {
  const document = parseProjectConfig(content);
  for (const address of [
    ["teamwork"],
    ["teamwork", "teammate"],
    ["teamwork", "teammate_guard"],
  ]) {
    const node = document.getIn(address, true);
    if (node !== undefined && !isMap(node))
      throw new Error(`${address.join(".")} must contain a mapping`);
  }
  const value = (section: string, key: string): unknown =>
    document.getIn(["teamwork", section, key]);
  const capacity = (
    section: string,
    key: string,
    positive = false,
  ): number | undefined => {
    if (!legacyCapacity || !document.hasIn(["teamwork", section, key]))
      return undefined;
    const raw = value(section, key);
    const number =
      typeof raw === "number"
        ? raw
        : typeof raw === "string" && /^-?\d+$/.test(raw.trim())
          ? Number(raw)
          : NaN;
    return integer(number, `teamwork.${section}.${key}`, positive);
  };
  const idle = value("teammate_guard", "idle_timeout");
  let idleTimeoutMs: number | undefined;
  if (document.hasIn(["teamwork", "teammate_guard", "idle_timeout"])) {
    if (typeof idle !== "number" && typeof idle !== "string")
      throw new Error(
        "teamwork.teammate_guard.idle_timeout must be a non-negative duration",
      );
    const raw = String(idle).trim();
    idleTimeoutMs = /^\d+$/.test(raw) ? Number(raw) : parseDuration(raw);
    if (
      idleTimeoutMs === undefined ||
      !Number.isSafeInteger(idleTimeoutMs) ||
      idleTimeoutMs < 0
    )
      throw new Error(
        "teamwork.teammate_guard.idle_timeout must be a non-negative duration",
      );
  }
  return {
    maxConcurrency: capacity("teammate", "max_concurrency", true),
    maxLiveTeammates: capacity("teammate_guard", "max_live_teammates"),
    nonBatchReserved: capacity("teammate_guard", "non_batch_reserved"),
    idleTimeoutMs,
    hasLegacyCapacity: [
      ["teammate", "max_concurrency"],
      ["teammate_guard", "max_live_teammates"],
      ["teammate_guard", "non_batch_reserved"],
    ].some(([section, key]) => document.hasIn(["teamwork", section, key])),
  };
}

export function resolveTeammateRuntimeConfig(
  cwd = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
  mode?: CoordinationMode,
): TeammateRuntimeConfig {
  const content = readProjectConfig(cwd).content ?? "";
  const resolved = readCoordinationConfig(cwd);
  const selected = mode ?? resolved.config.default_mode;
  const legacy = parseTeammateYamlConfig(content, resolved.legacy);
  const diagnostics: string[] = [];
  if (legacy.hasLegacyCapacity)
    diagnostics.push(
      resolved.legacy
        ? "Legacy YAML capacity is active; migrate to .trellis/teamwork.json schema 2."
        : "Legacy YAML capacity keys are ignored by teamwork.json schema 2; review trellis update output and merge custom config.yaml manually if needed.",
    );
  if (resolved.legacy && resolved.source !== "built-in")
    diagnostics.push(
      "Legacy teamwork.json schema 1; update to schema 2 for mode-specific capacity.",
    );
  for (const key of [
    "TRELLIS_TEAMWORK_TEAMMATE_MAX_CONCURRENCY",
    "TRELLIS_TEAMWORK_MAX_LIVE_TEAMMATES",
    "TRELLIS_TEAMWORK_TEAMMATE_RESERVED",
  ])
    if (env[key])
      diagnostics.push(
        `${key} explicitly overrides the project capacity policy.`,
      );
  const maxConcurrency =
    integer(
      env.TRELLIS_TEAMWORK_TEAMMATE_MAX_CONCURRENCY
        ? Number(env.TRELLIS_TEAMWORK_TEAMMATE_MAX_CONCURRENCY)
        : resolved.legacy && legacy.maxConcurrency !== undefined
          ? legacy.maxConcurrency
          : resolved.config.modes[selected].max_concurrency,
      "teamwork.teammate.max_concurrency",
      true,
    ) ?? DEFAULT_CONFIG.teammate.maxConcurrency;
  const maxLiveTeammates =
    integer(
      env.TRELLIS_TEAMWORK_MAX_LIVE_TEAMMATES
        ? Number(env.TRELLIS_TEAMWORK_MAX_LIVE_TEAMMATES)
        : resolved.legacy && legacy.maxLiveTeammates !== undefined
          ? legacy.maxLiveTeammates
          : resolved.config.resources.max_live_teammates,
      "teamwork.teammate_guard.max_live_teammates",
    ) ?? DEFAULT_CONFIG.guard.maxLiveTeammates;
  const nonBatchReserved =
    integer(
      env.TRELLIS_TEAMWORK_TEAMMATE_RESERVED
        ? Number(env.TRELLIS_TEAMWORK_TEAMMATE_RESERVED)
        : resolved.legacy && legacy.nonBatchReserved !== undefined
          ? legacy.nonBatchReserved
          : resolved.config.resources.non_batch_reserved,
      "teamwork.teammate_guard.non_batch_reserved",
    ) ?? DEFAULT_CONFIG.guard.nonBatchReserved;
  return {
    teammate: { maxConcurrency },
    guard: { maxLiveTeammates, nonBatchReserved },
    source: resolved.source,
    diagnostics,
    sourceDigest: crypto
      .createHash("sha256")
      .update(
        content +
          resolved.configDigest +
          JSON.stringify({
            maxConcurrency,
            maxLiveTeammates,
            nonBatchReserved,
          }),
      )
      .digest("hex"),
  };
}

export function effectiveTeammateCapacity(input: {
  requested?: number;
  assignmentCount?: number;
  config: TeammateRuntimeConfig;
  verifiedHostCap: number;
}): number {
  integer(
    input.config.teammate.maxConcurrency,
    "teamwork.teammate.max_concurrency",
    true,
  );
  integer(
    input.config.guard.maxLiveTeammates,
    "teamwork.teammate_guard.max_live_teammates",
  );
  integer(
    input.config.guard.nonBatchReserved,
    "teamwork.teammate_guard.non_batch_reserved",
  );
  const requested = input.requested ?? input.config.teammate.maxConcurrency;
  integer(requested, "batch.requested_capacity", true);
  integer(input.verifiedHostCap, "verified_host_cap", true);
  const availableGuard =
    input.config.guard.maxLiveTeammates === 0
      ? Infinity
      : input.config.guard.maxLiveTeammates -
        input.config.guard.nonBatchReserved;
  if (availableGuard <= 0) {
    throw new Error(
      "teamwork.teammate_guard has no capacity after non-batch reservations",
    );
  }
  const capacity = Math.min(
    requested,
    input.config.teammate.maxConcurrency,
    availableGuard,
    input.verifiedHostCap,
  );
  if (capacity <= 0)
    throw new Error("effective teammate capacity must be positive");
  if (input.requested !== undefined && input.requested > capacity) {
    throw new Error(
      `requested teammate capacity ${input.requested} exceeds verified limit ${capacity}`,
    );
  }
  if (input.assignmentCount !== undefined)
    integer(input.assignmentCount, "batch.assignment_count", true);
  return Math.min(capacity, input.assignmentCount ?? capacity);
}
