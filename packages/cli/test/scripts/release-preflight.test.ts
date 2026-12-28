import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  npmVersionMatches,
  npmVersionValue,
  retry,
} from "../../scripts/release-preflight.js";

const PREFLIGHT_SCRIPT = path.resolve(
  __dirname,
  "../../scripts/release-preflight.js",
);

describe("release npm visibility verification", () => {
  it("retries asynchronous registry visibility errors and stops after success", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const probe = vi
        .fn()
        .mockRejectedValueOnce(new Error("E404"))
        .mockRejectedValueOnce(
          new Error("tag still points to previous version"),
        )
        .mockResolvedValue("visible");
      const pending = retry("registry", probe);
      await vi.runAllTimersAsync();
      await expect(pending).resolves.toBe("visible");
      expect(probe).toHaveBeenCalledTimes(3);
      const failedProbe = vi.fn().mockRejectedValue(new Error("not visible"));
      const failed = expect(retry("registry", failedProbe)).rejects.toThrow(
        "not visible",
      );
      await vi.runAllTimersAsync();
      await failed;
      expect(failedProbe).toHaveBeenCalledTimes(18);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });
  it("accepts npm's exact-version JSON string and single-item array forms", () => {
    expect(
      npmVersionMatches('"0.7.0-beta.4.pennix.1"', "0.7.0-beta.4.pennix.1"),
    ).toBe(true);
    expect(
      npmVersionMatches('["0.7.0-beta.4.pennix.1"]', "0.7.0-beta.4.pennix.1"),
    ).toBe(true);
    expect(
      npmVersionMatches(
        '["0.7.0-beta.4.pennix.1", "other"]',
        "0.7.0-beta.4.pennix.1",
      ),
    ).toBe(false);
    expect(npmVersionMatches("not-json", "0.7.0-beta.4.pennix.1")).toBe(false);
  });

  it("waits through the bounded public-registry propagation window", () => {
    const source = fs.readFileSync(PREFLIGHT_SCRIPT, "utf-8");

    expect(source).toContain("const attempts = 18;");
    expect(source).toContain("10_000");
  });

  it.skipIf(process.platform === "win32")(
    "revalidates the registry for publish probes instead of reusing cached metadata",
    () => {
      const home = fs.mkdtempSync(
        path.join(os.tmpdir(), "trellis-release-probe-"),
      );
      try {
        fs.writeFileSync(
          path.join(home, "npm"),
          [
            "#!/bin/sh",
            'case "$*" in *--prefer-online*) ;; *) exit 42;; esac',
            'case "$3" in versions) echo \'["0.7.2-beta.43"]\';; *) exit 42;; esac',
          ].join("\n"),
          { mode: 0o700 },
        );
        const program = `import { npmVersionExists } from ${JSON.stringify(PREFLIGHT_SCRIPT)};
        if (!npmVersionExists("@pennixrv/trellis", "0.7.2-beta.43")) process.exit(1);`;
        const result = spawnSync(
          process.execPath,
          ["--input-type=module", "-e", program],
          {
            env: {
              ...process.env,
              PATH: `${home}${path.delimiter}${process.env.PATH}`,
            },
            encoding: "utf8",
          },
        );
        expect(result.status, result.stderr).toBe(0);
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    },
  );

  it("normalizes npm's single-item version arrays", () => {
    expect(npmVersionValue(["0.7.0-beta.6"])).toBe("0.7.0-beta.6");
    expect(npmVersionValue("0.7.0-beta.6")).toBe("0.7.0-beta.6");
    expect(npmVersionValue([])).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "does not treat ambiguous registry responses as an unpublished version",
    () => {
      const home = fs.mkdtempSync(
        path.join(os.tmpdir(), "trellis-release-unknown-"),
      );
      try {
        fs.writeFileSync(
          path.join(home, "npm"),
          [
            "#!/bin/sh",
            'case "$PROBE" in',
            "  missing) echo 'E404 not found' >&2; exit 1;;",
            "  empty) echo '[]';;",
            '  wrong) echo \'{"version":"0.7.2-beta.43"}\';;',
            "  valid) echo '[\"0.7.2-beta.42\"]';;",
            "esac",
          ].join("\n"),
          { mode: 0o700 },
        );
        const program = `import { npmVersionExists } from ${JSON.stringify(PREFLIGHT_SCRIPT)};
        if (npmVersionExists("@pennixrv/trellis", "0.7.2-beta.43")) process.exit(2);`;
        for (const probe of ["missing", "empty", "wrong", "valid"]) {
          const result = spawnSync(
            process.execPath,
            ["--input-type=module", "-e", program],
            {
              env: {
                ...process.env,
                PROBE: probe,
                PATH: `${home}${path.delimiter}${process.env.PATH}`,
              },
              encoding: "utf8",
            },
          );
          if (probe === "valid") expect(result.status, result.stderr).toBe(0);
          else expect(result.status, probe).toBe(1);
        }
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "allows offline drafting only for an absent manifest and rejects a tag bypass",
    () => {
      const root = fs.mkdtempSync(
        path.join(os.tmpdir(), "trellis-manifest-offline-"),
      );
      try {
        const scripts = path.join(root, "scripts");
        const manifests = path.join(root, "src/migrations/manifests");
        fs.mkdirSync(scripts);
        fs.mkdirSync(manifests, { recursive: true });
        for (const name of [
          "create-manifest.js",
          "release-preflight.js",
          "check-manifest-continuity.js",
        ])
          fs.copyFileSync(
            path.join(path.dirname(PREFLIGHT_SCRIPT), name),
            path.join(scripts, name),
          );
        fs.writeFileSync(
          path.join(root, "package.json"),
          '{"type":"module","version":"0.7.2-beta.73"}',
        );
        fs.writeFileSync(path.join(root, "npm"), "#!/bin/sh\nexit 1\n", {
          mode: 0o700,
        });
        const run = (name: string, option: string, description: string) =>
          spawnSync(process.execPath, [path.join(scripts, name), option], {
            env: {
              ...process.env,
              SKIP_MANIFEST_CONTINUITY: "1",
              PATH: `${root}${path.delimiter}${process.env.PATH}`,
            },
            input: JSON.stringify({
              version: "0.7.2-beta.74",
              description,
              changelog: "new",
              force: true,
            }),
            encoding: "utf8",
          });
        const first = run("create-manifest.js", "--stdin", "new");
        expect(first.status, first.stderr).toBe(0);
        const file = path.join(manifests, "0.7.2-beta.74.json");
        expect(run("create-manifest.js", "--stdin", "replacement").status).toBe(
          1,
        );
        expect(JSON.parse(fs.readFileSync(file, "utf8")).description).toBe(
          "new",
        );
        expect(run("check-manifest-continuity.js", "--strict", "").status).toBe(
          1,
        );
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
