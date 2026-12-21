---
name: trellis-finish-work
description: "Record verified progress, remaining work, and blockers in the developer session journal. Does not change task lifecycle or phase state. Use when ending a session."
---

# Finish Work

Record progress in the developer session journal when ending this session. This command does not change task status, phase state, or implementation authorization. Task completion and cancellation are handled during Delivery Review and On-Site Closeout Phase through Trellis CLI.

## Review the current session

Run:

    python3 ./.trellis/scripts/get_context.py --mode record

Review the current task, repository changes, and recent commits. Make the journal summary clear about completed work, remaining work, and blockers. A clean working tree or committed changes do not by themselves mean the task is complete.

## Record the journal

    python3 ./.trellis/scripts/add_session.py \
      --title "Session title" \
      --commit "hash1,hash2" \
      --summary "Progress, remaining work, and blockers" \
      --no-commit

Use `--no-commit` when the request only authorizes the journal write. Omitting it can stage and commit journal and task files when session auto-commit is enabled. Use the repository's Git workflow and reuse current authorization when it already covers that write. Pass only hashes that belong to this session. Omit `--commit` when no relevant commit exists. Leave task state to Trellis CLI and formal session handoff to its separate, explicitly requested workflow.
