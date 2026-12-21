---
name: trellis-start
description: "Initializes session context from .trellis/, including workflow, developer identity, git status, tasks and guidelines. Routes new requests through trellis-request-intake and existing work through trellis-continue. Use when beginning a session or re-establishing missing project context."
---

# Start Session

Load the session's Trellis context. Route a new request through `trellis-request-intake`; resume existing work through `trellis-continue` and the task record's current phase. Do not repeat initialization when context and ownership have already been established.

## Load context

- If the project or active task is not established, run `python3 ./.trellis/scripts/get_context.py` once.
- Use the current phase breadcrumb to find the phase Skill and its `workflow.md`. If the breadcrumb is unavailable, `python3 ./.trellis/scripts/get_context.py --mode phase` locates the phase guide; use `task.py phase show <task>` for the native task cursor. When the target has no Trellis assets, inspect its own instructions without initializing it unless the user asked.
- Pass the established context to intake or resume. Reload only the part that is missing or whose project, task, phase, or workflow source has changed.

## Route the current request

After identifying the request and native phase, select only host-declared auxiliary Skills that fit the current problem. Direct matches need no router; unclear combinations or responsibilities may use an available workflow router. Do not preload all methods or require a particular optional collection. Reuse valid decisions and authorization, and return method results to the current request or phase.

- New request: use `trellis-request-intake` to determine whether it changes the current goal, is independent work, or qualifies for the taskless route. Reuse existing authorization and evidence.
- Task with no initialized route: inspect its current requirements, choose the applicable ordered phases with evidence for omissions, then initialize the route through task.py phase init.
- Goal Exploration and Requirements Confirmation Phase: load `trellis-goal-exploration-and-requirements`. Do not leave until the user confirms the current requirements artifact revision.
- Decision Space Construction and Consolidation Phase: load `trellis-decision-space-construction-and-merging`.
- Solution Design and Convergence Phase: load `trellis-solution-design-and-convergence`. An accepted implementation contract still requires separate implementation authorization.
- Task Implementation and Test Verification Phase: load `trellis-task-implementation` and the target repository's applicable specs.
- Delivery Review and On-Site Closeout Phase: load `trellis-delivery-review-and-closeout`.

Task lifecycle status does not replace the business phase route. Use Trellis CLI to inspect or change task and phase state.

## Spec context

Before editing, read the applicable project indexes if they exist. Use `python3 ./.trellis/scripts/get_context.py --mode packages` if the scope or available indexes are unclear. Missing optional indexes do not prevent working with the selected workflow.
