# Migration Task: Upgrade to v0.7.2-beta.69

**Created**: 2026-12-24
**From Version**: 0.7.2-beta.64
**To Version**: 0.7.2-beta.69
**Assignee**: penn

## Status

- [ ] Review migration guide
- [ ] Update custom files
- [ ] Run `trellis update --migrate`
- [ ] Test workflows

---

## v0.7.2-beta.68 Migration Guide

## Codex turn evidence interface

Update managed assets together. Ordinary bounded_reply no longer accepts inspection, explanation, maintenance or handoff_admission scopes. Supply the complete current native user instruction and --result containing an exact final-reply result excerpt. Use mutually exclusive --user-instruction-file for UTF-8 multiline or long instructions. Old scope-based evidence is no longer valid; record current evidence again. Candidate review and independent_task_intake retain their specialized scope semantics; intake now also binds the current request.

Task-bound waits use native phase state. A separate bounded request may bind its current instruction without freezing an unrelated task. Native task and turn top-level schemas, historical acceptance and authorization do not change. No filesystem rename/delete migration or automatic compatibility layer is needed; review custom callers explicitly.

### AI Assistant Instructions

When helping with this migration:

Keep automatic bounded replies available for genuine short requests during active tasks. Do not treat instruction/result hashes as semantic completion. Answer status questions and continue authorized work; apply same-scope supplements and consume synchronous answers. Review custom turn commands and remove retired ordinary scopes. Do not edit task history or manufacture prompt events to renew evidence. Identify the actual dependency/resume entry for real waits and never promise an unarranged automatic wake.
