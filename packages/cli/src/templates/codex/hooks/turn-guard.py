#!/usr/bin/env python3
"""Codex native turn observation and bounded Stop continuation."""

from __future__ import annotations

import json
import os
from pathlib import Path
import sys


def main() -> int:
    if os.environ.get("TRELLIS_HOOKS") == "0" or os.environ.get("TRELLIS_DISABLE_HOOKS") == "1":
        return 0
    event = {}
    result: dict = {}
    try:
        event = json.load(sys.stdin)
        if not isinstance(event, dict):
            raise ValueError("invalid hook envelope")
        if event.get("agent_id") is not None:
            return 0
        cwd = Path(str(event.get("cwd", os.getcwd()))).resolve()
        root = Path(__file__).resolve().parents[2] if os.environ.get("TRELLIS_DELEGATION_CONTEXT") else cwd
        while not (root / ".trellis").is_dir():
            if root == root.parent:
                return 0
            root = root.parent
        sys.path.insert(0, str(root / ".trellis/scripts"))
        if os.environ.get("TRELLIS_DELEGATION_CONTEXT"):
            from common.worktree_delegation import node_context  # type: ignore[import-not-found]

            os.chdir(cwd)
            node_context()
            return 0
        from common.task_turn import begin, interrupt, is_guarded_question, observe, question_started, stop  # type: ignore[import-not-found]

        name = event.get("hook_event_name")
        if name == "UserPromptSubmit":
            turn = begin(root, event)
            from common.task_turn import _session, _identity, _taskless_eligible  # type: ignore[import-not-found]

            key, session, _ = _identity(event, root)
            _, context = _session(root, key, session)
            taskless = _taskless_eligible(context, turn, None)
            exit_guidance = (
                "This native turn is taskless. Answer directly without turn record; native Stop observes "
                "the actual reply. This observation is not proof of semantic completion or permission. "
                "If this turn binds a task, use the task-bound exit contract even after clearing its pointer. "
                if taskless else
                "This turn requires explicit exit evidence. Only when actually ending the turn, use one direct Python "
                ".trellis/scripts/task.py turn record command from the project root "
                "(see turn record --help), and check that it succeeded before sending the final reply. "
                "If it is rejected, correct that specific cause, never reuse a ticket or repeat an unchanged failing call. "
                "Ordinary bounded_reply has no scope: bind the complete current instruction "
                "(--user-instruction-file for multiline text) and --result. "
                "Include the successful receipt's required_final_text verbatim in the final reply, not a paraphrase. "
            )
            result = {"hookSpecificOutput": {"hookEventName": name, "additionalContext":
                      "Use an explicit current human approval bound to the verified candidate without asking again. "
                      "If a necessary user choice is ready and native synchronous input is allowed, "
                      "call request_user_input directly: ask once, without a preliminary text question, "
                      "phase wait, or turn record. Record the real answer and continue authorized work. "
                      "Use a text question only when needed under the host rules. If no independent "
                      "authorized work remains and the text question must end this turn, record the "
                      "wait and ask once in the final response. "
                      + exit_guidance +
                      "Deliver the full answer only once, after any required recording; "
                      "progress updates must not prepublish that answer. "
                      "Perform clearly in-scope read-only checks without asking for extra authorization; "
                      "respect actual access denials and ask only about material scope or consequence changes. "
                      "A matching instruction and result do not justify dropping unfinished authorized work. "
                      "This guard grants no permission or task-phase acceptance."}}
        elif name == "PostToolUse":
            result = observe(root, event)
        elif name == "PreToolUse" and event.get("tool_name") == "request_user_input":
            try:
                question_started(root, event)
            except Exception as error:
                tool_input = event.get("tool_input")
                questions = tool_input.get("questions") if isinstance(tool_input, dict) else None
                if not isinstance(questions, list) or not any(is_guarded_question(q) for q in questions):
                    raise
                reason = str(error) if str(error).startswith("TASK_TURN_") else "The current design review is missing, out of date, or blocked."
                result = {"hookSpecificOutput": {"hookEventName": name, "permissionDecision": "deny",
                          "permissionDecisionReason": reason}}
        elif name == "Interrupt":
            interrupt(root, event)
            result = {}
        elif name == "Stop":
            result = stop(root, event)
        else:
            return 0
    except Exception as error:
        # Native Stop failure is visible and finite, never a successful exit proof.
        detail = str(error) if isinstance(error, ValueError) and str(error).startswith("TASK_TURN_") else type(error).__name__
        result = {"systemMessage": "TASK_TURN_PROTECTION_FAILED: " + detail
                  + "; inspect native turn state. No completion or approval is established."}
        if isinstance(event, dict) and event.get("hook_event_name") == "Stop":
            result["continue"] = False
    if result:
        print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
