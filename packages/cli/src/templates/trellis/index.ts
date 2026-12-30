/**
 * Trellis workflow templates
 *
 * These are GENERIC templates for user projects.
 * Do NOT use Trellis project's own .trellis/ directory (which may be customized).
 *
 * Directory structure:
 *   trellis/
 *   ├── scripts/
 *   │   ├── __init__.py
 *   │   ├── common/           # Shared utilities (Python)
 *   │   └── *.py              # Main scripts (Python)
 *   ├── agents/                # Teamwork runtime agent definitions
 *   │   └── *.md               # Loaded by `trellis teamwork spawn --agent <name>`
 *   ├── scripts-shell-archive/ # Archived shell scripts (for reference)
 *   ├── workflow.md           # Workflow guide
 *   ├── config.yaml            # Trellis configuration
 *   ├── gitignore.txt         # .gitignore content
 *   └── gitattributes.txt     # project-root .gitattributes content
 */

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function readTemplate(relativePath: string): string {
  return readFileSync(join(__dirname, relativePath), "utf-8");
}

// Python scripts - package init
export const scriptsInit = readTemplate("scripts/__init__.py");

// Python scripts - common
export const commonInit = readTemplate("scripts/common/__init__.py");
export const commonPaths = readTemplate("scripts/common/paths.py");
export const commonDeveloper = readTemplate("scripts/common/developer.py");
export const commonGitContext = readTemplate("scripts/common/git_context.py");
export const commonTaskQueue = readTemplate("scripts/common/task_queue.py");
export const commonTaskUtils = readTemplate("scripts/common/task_utils.py");
export const commonTaskLayout = readTemplate("scripts/common/task_layout.py");
export const commonTaskMove = readTemplate("scripts/common/task_move.py");
export const commonActiveTask = readTemplate("scripts/common/active_task.py");
export const commonSessionIdentity = readTemplate(
  "scripts/common/session_identity.py",
);
export const commonCliAdapter = readTemplate("scripts/common/cli_adapter.py");
export const commonConfig = readTemplate("scripts/common/config.py");
export const commonIo = readTemplate("scripts/common/io.py");
export const commonLog = readTemplate("scripts/common/log.py");
export const commonGit = readTemplate("scripts/common/git.py");
export const commonTypes = readTemplate("scripts/common/types.py");
export const commonTasks = readTemplate("scripts/common/tasks.py");
export const commonTaskContext = readTemplate("scripts/common/task_context.py");
export const commonTaskRuntime = readTemplate("scripts/common/task_runtime.py");
export const commonTaskStore = readTemplate("scripts/common/task_store.py");
export const commonTaskWorkflow = readTemplate(
  "scripts/common/task_workflow.py",
);
export const commonTaskContinuity = readTemplate(
  "scripts/common/task_continuity.py",
);
export const commonSessionContext = readTemplate(
  "scripts/common/session_context.py",
);
export const commonPackagesContext = readTemplate(
  "scripts/common/packages_context.py",
);
export const commonWorkflowPhase = readTemplate(
  "scripts/common/workflow_phase.py",
);
export const commonWorkflowSelection = readTemplate(
  "scripts/common/workflow_selection.py",
);
export const commonTrellisConfig = readTemplate(
  "scripts/common/trellis_config.py",
);
export const commonSpecMatch = readTemplate("scripts/common/spec_match.py");
export const commonSpecInject = readTemplate("scripts/common/spec_inject.py");
export const commonSafeCommit = readTemplate("scripts/common/safe_commit.py");

// Python scripts - main
export const getDeveloperScript = readTemplate("scripts/get_developer.py");
export const initDeveloperScript = readTemplate("scripts/init_developer.py");
export const taskScript = readTemplate("scripts/task.py");
export const getContextScript = readTemplate("scripts/get_context.py");
export const addSessionScript = readTemplate("scripts/add_session.py");
export const linearSyncScript = readTemplate("scripts/hooks/linear_sync.py");

// Configuration files
export const workflowMdTemplate = readTemplate("workflow.md");
export const configYamlTemplate = readTemplate("config.yaml");
export const teamworkConfigTemplate = readTemplate("teamwork.json");
export const gitignoreTemplate = readTemplate("gitignore.txt");
export const gitattributesTemplate = readTemplate("gitattributes.txt");

// Project agent roles loaded from `.trellis/agents/`.
export const teammateAgentTemplate = readTemplate("agents/teammate.md");
export const delegatedWorktreeAgentTemplate = readTemplate(
  "agents/delegated-worktree-primary-agent.md",
);
export const teammateProfilesTemplate = readTemplate(
  "agents/teammate-profiles.json",
);

/**
 * Get all script templates as a map of relative path to content
 */
export function getAllScripts(): Map<string, string> {
  const scripts = new Map<string, string>();

  // Package init
  scripts.set("__init__.py", scriptsInit);

  // Common
  scripts.set("common/__init__.py", commonInit);
  scripts.set("common/paths.py", commonPaths);
  scripts.set("common/developer.py", commonDeveloper);
  scripts.set("common/git_context.py", commonGitContext);
  scripts.set("common/task_queue.py", commonTaskQueue);
  scripts.set("common/task_utils.py", commonTaskUtils);
  scripts.set("common/task_layout.py", commonTaskLayout);
  scripts.set("common/task_move.py", commonTaskMove);
  scripts.set("common/active_task.py", commonActiveTask);
  scripts.set("common/session_identity.py", commonSessionIdentity);
  scripts.set("common/cli_adapter.py", commonCliAdapter);
  scripts.set("common/config.py", commonConfig);
  scripts.set("common/io.py", commonIo);
  scripts.set("common/log.py", commonLog);
  scripts.set("common/git.py", commonGit);
  scripts.set("common/types.py", commonTypes);
  scripts.set("common/tasks.py", commonTasks);
  scripts.set("common/task_context.py", commonTaskContext);
  scripts.set("common/task_runtime.py", commonTaskRuntime);
  scripts.set(
    "common/task_turn.py",
    readTemplate("scripts/common/task_turn.py"),
  );
  scripts.set("common/task_store.py", commonTaskStore);
  scripts.set("common/task_workflow.py", commonTaskWorkflow);
  scripts.set(
    "common/markdown_format.py",
    readTemplate("scripts/common/markdown_format.py"),
  );
  scripts.set("markdown_format.py", readTemplate("scripts/markdown_format.py"));
  scripts.set("common/task_continuity.py", commonTaskContinuity);
  scripts.set(
    "teamwork_historical_owner.py",
    readTemplate("scripts/teamwork_historical_owner.py"),
  );
  scripts.set("teamwork_review.py", readTemplate("scripts/teamwork_review.py"));
  scripts.set(
    "teamwork_cleanup_window.py",
    readTemplate("scripts/teamwork_cleanup_window.py"),
  );
  scripts.set(
    "common/worktree_delegation.py",
    readTemplate("scripts/common/worktree_delegation.py"),
  );
  scripts.set(
    "common/worktree_delegation_contract.py",
    readTemplate("scripts/common/worktree_delegation_contract.py"),
  );
  scripts.set(
    "common/worktree_delegation_messages.py",
    readTemplate("scripts/common/worktree_delegation_messages.py"),
  );
  scripts.set(
    "common/worktree_delegation_capsule.py",
    readTemplate("scripts/common/worktree_delegation_capsule.py"),
  );
  scripts.set(
    "common/worktree_delegation_transport.py",
    readTemplate("scripts/common/worktree_delegation_transport.py"),
  );
  scripts.set("common/session_context.py", commonSessionContext);
  scripts.set("common/packages_context.py", commonPackagesContext);
  scripts.set("common/workflow_phase.py", commonWorkflowPhase);
  scripts.set("common/workflow_selection.py", commonWorkflowSelection);
  scripts.set("common/trellis_config.py", commonTrellisConfig);
  scripts.set("common/spec_match.py", commonSpecMatch);
  scripts.set("common/spec_inject.py", commonSpecInject);
  scripts.set("common/safe_commit.py", commonSafeCommit);

  // Main
  scripts.set("get_developer.py", getDeveloperScript);
  scripts.set("init_developer.py", initDeveloperScript);
  scripts.set("task.py", taskScript);
  scripts.set("get_context.py", getContextScript);
  scripts.set("add_session.py", addSessionScript);
  scripts.set("hooks/linear_sync.py", linearSyncScript);

  return scripts;
}

/**
 * Get project agent role assets as a map of relative path
 * (under `.trellis/agents/`) to content.
 *
 * Consumed by `trellis init` (to dispatch on first install) and by
 * `trellis update` (to backfill missing files and surface conflicts on edited
 * ones via the standard hash machinery).
 */
export function getAllAgents(): Map<string, string> {
  const agents = new Map<string, string>();
  function collect(directory: string): void {
    for (const entry of readdirSync(join(__dirname, "agents", directory), {
      withFileTypes: true,
    })) {
      const relative = join(directory, entry.name);
      if (entry.isDirectory()) collect(relative);
      else if (entry.isFile())
        agents.set(relative, readTemplate(join("agents", relative)));
      else throw new Error(`unsupported agent template: ${relative}`);
    }
  }
  collect("");
  return agents;
}
