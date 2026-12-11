import path from "node:path";
import { AI_TOOLS } from "../types/ai-tools.js";
import {
  getAllHooks,
  getConfigTemplate,
  getHooksConfig,
} from "../templates/codex/index.js";
import { ensureDir, recordWrite } from "../utils/file-writer.js";
import { writeFileAtomic } from "../utils/atomic-write.js";
import {
  CODEX_CONFIG_PATH,
  readCodexConfig,
} from "../utils/codex-config-ownership.js";
import {
  resolvePlaceholders,
  resolveAllAsSkillsNeutral,
  resolveBundledSkills,
  collectSkillTemplates,
  collectSharedHooks,
  renderTemplateMap,
  writeTemplateMap,
} from "./shared.js";

// Codex launches commands from the session cwd, not from the hook's config
// directory. Resolve the Git boundary without depending on the host shell.
const hookLauncher = [
  "from pathlib import Path",
  "import runpy, sys",
  "cwd = Path.cwd()",
  "root = next((p for p in (cwd, *cwd.parents) if (p / '.git').exists()), cwd)",
  "script = root / sys.argv[1]",
  "sys.argv = sys.argv[1:]",
  "sys.path.insert(0, str(script.parent))",
  "runpy.run_path(str(script), run_name='__main__')",
].join("; ");

/**
 * The Codex file set — written at init and diffed by `trellis update`.
 * - .agents/skills/ — shared skills from common source, rendered with the
 *   neutral placeholder resolver so the auto-triggered skill templates from
 *   `common/skills/` are byte-identical regardless of which platform writes
 *   them (Gemini CLI 0.40+ and Pi target `.agents/skills/` too, and
 *   last-writer-wins is only safe when both writers produce identical output).
 * - .codex/agents/ — custom agent profiles. Native Codex SubagentStart hooks
 *   push role-specific context; each profile also carries a marker-gated pull
 *   fallback for untrusted or unavailable hooks, so no unconditional prelude.
 * - .codex/hooks/, hooks.json — hooks.json registers UserPromptSubmit for the
 *   main session; SubagentStart is registered for role-specific shared context.
 * - .codex/config.toml — platform config.
 */
export function collectCodexTemplates(): Map<string, string> {
  const files = new Map<string, string>();
  const ctx = AI_TOOLS.codex.templateContext;

  for (const [filePath, content] of collectSkillTemplates(
    ".agents/skills",
    resolveAllAsSkillsNeutral(ctx),
    resolveBundledSkills(ctx),
  )) {
    files.set(filePath, content);
  }
  for (const hook of getAllHooks()) {
    files.set(`.codex/hooks/${hook.name}`, hook.content);
  }
  // Shared hooks (inject-workflow-state.py + native SubagentStart context).
  for (const [k, v] of collectSharedHooks(".codex/hooks", "codex")) {
    files.set(k, v);
  }
  files.set(
    ".codex/hooks.json",
    resolvePlaceholders(getHooksConfig()).replaceAll(
      " -X utf8 .codex/hooks/",
      ` -I -X utf8 -c \\"${hookLauncher}\\" .codex/hooks/`,
    ),
  );
  const config = getConfigTemplate();
  files.set(`.codex/${config.targetPath}`, config.content);

  return files;
}

/**
 * Configure Codex by writing `collectCodexTemplates`, plus the one piece of
 * behavior a `Map<path, content>` cannot carry.
 */
export async function configureCodex(cwd: string): Promise<void> {
  const files = renderTemplateMap(collectCodexTemplates());
  const config = files.get(CODEX_CONFIG_PATH);
  const configPath = path.join(cwd, CODEX_CONFIG_PATH);
  files.delete(CODEX_CONFIG_PATH);
  await writeTemplateMap(cwd, files);
  if (config !== undefined && readCodexConfig(configPath) === null) {
    writeFileAtomic(configPath, config, undefined, true);
    recordWrite(configPath);
  }

  // RESIDUAL — not expressible as a path→content pair: a directory with no
  // files in it. Trellis ships no Codex-specific skills (the workflow skills
  // all land in .agents/skills/, which Codex reads too), but users need the
  // conventional place for their own, and manifest-prune.ts treats
  // `.codex/skills/<custom>/` as user-owned data the manifest must not claim.
  ensureDir(path.join(cwd, ".codex", "skills"));

  // NOTE: Codex hooks require `features.hooks = true` in the user's
  // ~/.codex/config.toml (Codex 0.129+). The legacy `features.codex_hooks = true`
  // still works on 0.129+ but emits a deprecation warning; pre-0.129 only
  // accepts `codex_hooks`. Without this flag the hooks.json is ignored and
  // inject-workflow-state.py will never fire. Codex 0.129+ also gates each
  // installed hook behind a one-time `/hooks` review — until the user approves
  // it the workflow breadcrumb won't auto-inject (the trellis-bootstrap
  // fallback in inject-workflow-state.py covers this case). Documented in
  // spec/cli/backend/platform-integration.md.
  if (!process.env.VITEST && !process.env.TRELLIS_QUIET) {
    process.stderr.write(
      "⚠️  Codex hooks require `features.hooks = true` in your " +
        "~/.codex/config.toml (Codex 0.129+; older versions: `codex_hooks = true`). " +
        "When automatic project setup is unselected, review the project " +
        "and its Trellis hooks in Codex before use. Init reports automatic setup separately. " +
        "See Trellis docs for details.\n",
    );
  }
}
