import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";

export interface ProviderScope {
  unit: string;
  boot: string;
}
export const workerScopeSuffix = "provider-scope";
export const unknownProviderExitSuffix = "provider-exit-unverified";
const validUnit = /^trellis-provider-[a-f0-9-]{36}\.scope$/;
const validBoot = /^[a-f0-9-]{36}$/;

function bootId(): string | undefined {
  try {
    return (
      fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() ||
      undefined
    );
  } catch {
    return undefined;
  }
}

export function providerScopeForHost(): (() => ProviderScope) | undefined {
  if (process.platform !== "linux") return undefined;
  const boot = bootId();
  if (!boot || !fs.existsSync("/sys/fs/cgroup/cgroup.controllers"))
    return undefined;
  try {
    const manager = execFileSync(
      "systemctl",
      ["--user", "show", "--property=ControlGroup", "--value", "app.slice"],
      { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    if (!manager.startsWith("/") || !manager.endsWith("/app.slice"))
      return undefined;
    execFileSync("systemd-run", ["--version"], {
      timeout: 2_000,
      stdio: "ignore",
    });
  } catch {
    return undefined;
  }
  return () => ({ unit: `trellis-provider-${randomUUID()}.scope`, boot });
}

export function scopedProviderCommand(
  command: string,
  args: string[],
  scope?: ProviderScope,
): {
  command: string;
  args: string[];
} {
  return scope
    ? {
        command: "systemd-run",
        args: [
          "--user",
          "--scope",
          "--quiet",
          "--collect",
          "--slice=app.slice",
          `--unit=${scope.unit}`,
          "--property=KillMode=control-group",
          "--property=TimeoutStopSec=3s",
          "--",
          command,
          ...args,
        ],
      }
    : { command, args };
}

export function readProviderScope(file: string): ProviderScope | undefined {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (stat.isFile() && stat.size <= 4096) {
    const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (
      value &&
      typeof value === "object" &&
      "unit" in value &&
      "boot" in value &&
      typeof value.unit === "string" &&
      validUnit.test(value.unit) &&
      typeof value.boot === "string" &&
      validBoot.test(value.boot)
    )
      return { unit: value.unit, boot: value.boot };
  }
  throw new Error(
    "Cannot verify teammate process scope; recovery files preserved",
  );
}

export async function providerScopeState(
  unit: string,
  boot: string,
): Promise<"exited" | "active" | "unknown"> {
  if (!validUnit.test(unit) || !validBoot.test(boot)) return "unknown";
  const current = bootId();
  if (!current) return "unknown";
  if (current !== boot) return "exited";
  const state = await new Promise<string | undefined>((resolve) => {
    execFile(
      "systemctl",
      ["--user", "show", "--property=LoadState,ActiveState,ControlGroup", unit],
      { timeout: 2_000 },
      (error, stdout) => resolve(error ? undefined : stdout),
    );
  });
  if (!state) return "unknown";
  const fields = Object.fromEntries(
    state
      .trimEnd()
      .split("\n")
      .map((line) => line.split("=", 2)),
  );
  if (
    fields.LoadState === "not-found" &&
    fields.ActiveState === "inactive" &&
    !fields.ControlGroup
  )
    return "exited";
  const group = fields.ControlGroup;
  if (
    !group?.startsWith("/") ||
    !group.endsWith(`/app.slice/${unit}`) ||
    group.split("/").includes("..")
  )
    return "unknown";
  try {
    const events = fs.readFileSync(
      `/sys/fs/cgroup${group}/cgroup.events`,
      "utf8",
    );
    if (/^populated 0$/m.test(events)) return "exited";
    if (/^populated 1$/m.test(events)) return "active";
  } catch {
    // The group may have disappeared while being read; a later query can settle it.
  }
  return "unknown";
}

export function stopProviderScope(unit: string): Promise<void> {
  return new Promise((resolve) => {
    execFile("systemctl", ["--user", "stop", unit], { timeout: 5_000 }, () =>
      resolve(),
    );
  });
}
