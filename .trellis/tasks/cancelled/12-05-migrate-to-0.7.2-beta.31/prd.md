# Migration Task: Upgrade to v0.7.2-beta.31

**Created**: 2026-12-05
**From Version**: 0.7.2-beta.22
**To Version**: 0.7.2-beta.31
**Assignee**: penn

## Status

- [ ] Review migration guide
- [ ] Update custom files
- [ ] Run `trellis update --migrate`
- [ ] Test workflows

---

## v0.7.2-beta.30 Migration Guide

Upgrade the optional adapter together with CLI/core through the beta channel. The adapter requires Node >=22.16.0 and public Paseo queue, timeline and background-work operations; official Paseo 0.19.1 supplies these. Use Pennix Lifecycle for system installation and the native trellis update preview/apply route for project assets. New bindings require an accepted delegation-packages.json attachment, explicit settings and requirements, and exact child branches. Existing format-2 or task-meta records remain available for original preservation and safe closure; do not rewrite them into new-format message evidence or resume them as new execution. Close old resources before creating a new binding. Preserve the Paseo home and follow its native data compatibility constraints rather than assuming a package downgrade restores queued work.

### AI Assistant Instructions

When helping with this migration:

The parent task owns package approval, current authorization and exact source acceptance. Use task.py delegate-* rather than editing runtime records. Directory targets reuse the existing checkout and branch without creating a worktree. Create identity before sending preparation, persist each messageId, use native queue behavior and reconcile unknown writes without replay. Runtime closure is not UI archival: official 0.19.1 hides archived inventories. Keep the Agent nonarchived so queues and daemon-work summaries remain inspectable; refuse unsupported closed-state semantics rather than treating errors as empty. Consume complete timeline pages and match each batch to its candidate. Retain dirty source without accepting it; stop exact queue/background resources and close the agent runtime through the public native MCP kill_agent tool before releasing its checkout claim. Only explicitly reuse a normally closed, owner-accepted matching agent for another approved package. Lifecycle's configured single home governs new work; historical safety closure stays in its original home.

