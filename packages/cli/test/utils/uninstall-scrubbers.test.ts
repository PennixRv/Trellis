/**
 * Unit tests for uninstall-scrubbers.
 *
 * Each scrubber gets coverage for:
 *  - Strips trellis content
 *  - Preserves user-added content
 *  - Reports `fullyEmpty: true` when nothing meaningful remains
 */

import { describe, it, expect } from "vitest";
import {
  scrubHooksJson as scrubOwnedHooksJson,
  scrubOpencodePackageJson,
  scrubPiSettings,
  scrubManagedMarkdownBlock,
} from "../../src/utils/uninstall-scrubbers.js";
import { managedHookConfig } from "../../src/utils/managed-removal.js";

function scrubHooksJson(
  content: string,
  deletedPaths: readonly string[],
  mode: "nested" | "flat" | "zcode",
) {
  const relative = deletedPaths[0].startsWith(".claude/")
    ? ".claude/settings.json"
    : deletedPaths[0].startsWith(".cursor/")
      ? ".cursor/hooks.json"
      : deletedPaths[0].startsWith(".zcode/")
        ? ".zcode/config.json"
        : ".github/copilot/hooks.json";
  return scrubOwnedHooksJson(
    content,
    deletedPaths,
    mode,
    managedHookConfig(relative, mode),
  );
}

const CLAUDE_DELETE_PATHS = [
  ".claude/hooks/session-start.py",
  ".claude/hooks/inject-subagent-context.py",
  ".claude/hooks/inject-workflow-state.py",
  ".claude/hooks/statusline.py",
];

const CURSOR_DELETE_PATHS = [
  ".cursor/hooks/inject-subagent-context.py",
  ".cursor/hooks/session-start.py",
  ".cursor/hooks/inject-workflow-state.py",
  ".cursor/hooks/inject-shell-session-context.py",
];

const TEST_BLOCK_START = "<!-- TRELLIS:TEST:START -->";
const TEST_BLOCK_END = "<!-- TRELLIS:TEST:END -->";

describe("scrubHooksJson — nested schema", () => {
  it("keeps a user-modified timeout even when the command matches", () => {
    const content = JSON.stringify({
      hooks: {
        SessionStart: [
          {
            matcher: "startup",
            hooks: [
              {
                type: "command",
                command: "python3 .claude/hooks/session-start.py",
                timeout: 91,
              },
            ],
          },
        ],
      },
    });
    expect(scrubHooksJson(content, CLAUDE_DELETE_PATHS, "nested").content).toBe(
      content,
    );
  });
  it.each([
    "echo .claude/hooks/session-start.py",
    "echo ready && python3 .claude/hooks/session-start.py",
    "my-python .claude/hooks/session-start.py",
    "python3 /user/project/.claude/hooks/session-start.py",
    "python3 .claude/hooks/session-start.py --user-mode",
  ])("preserves user invocation %j byte-for-byte", (command) => {
    const content =
      JSON.stringify(
        {
          hooks: {
            SessionStart: [
              { matcher: "startup", hooks: [{ type: "command", command }] },
            ],
          },
        },
        null,
        4,
      ) + "\r\n";
    expect(scrubHooksJson(content, CLAUDE_DELETE_PATHS, "nested").content).toBe(
      content,
    );
  });

  it.each([
    { event: "UserEvent", matcher: "startup" },
    { event: "SessionStart", matcher: "user" },
  ])(
    "preserves the same script in a user registration: %j",
    ({ event, matcher }) => {
      const content = JSON.stringify({
        hooks: {
          [event]: [
            {
              matcher,
              hooks: [{ command: "python3 .claude/hooks/session-start.py" }],
            },
          ],
        },
      });
      expect(
        scrubHooksJson(content, CLAUDE_DELETE_PATHS, "nested").content,
      ).toBe(content);
    },
  );

  it("preserves unrelated empty containers and CRLF after a removal", () => {
    const input = {
      permissions: { allow: [] },
      hooks: {
        SessionStart: [
          {
            matcher: "startup",
            hooks: [{ command: "python3 .claude/hooks/session-start.py" }],
          },
          { matcher: "user", hooks: [] },
        ],
        UserEvent: [],
      },
    };
    const result = scrubHooksJson(
      JSON.stringify(input, null, 2).replaceAll("\n", "\r\n"),
      CLAUDE_DELETE_PATHS,
      "nested",
    );
    expect(JSON.parse(result.content)).toEqual({
      permissions: input.permissions,
      hooks: { SessionStart: [{ matcher: "user", hooks: [] }], UserEvent: [] },
    });
    expect(result.content.replaceAll("\r\n", "")).not.toContain("\n");
    expect(
      scrubHooksJson(result.content, CLAUDE_DELETE_PATHS, "nested").content,
    ).toBe(result.content);
  });

  it("does not collapse preexisting empty hooks when only a statusLine was removed", () => {
    const input = {
      hooks: {},
      statusLine: {
        type: "command",
        command: "python3 .claude/hooks/statusline.py",
      },
    };
    expect(
      JSON.parse(
        scrubHooksJson(JSON.stringify(input), CLAUDE_DELETE_PATHS, "nested")
          .content,
      ),
    ).toEqual({ hooks: {} });
  });

  it("retains unknown entry fields and matcher-block fields", () => {
    const unknownEntry = {
      command: "python3 .claude/hooks/session-start.py",
      user: "keep",
    };
    const input = {
      hooks: {
        SessionStart: [
          { matcher: "startup", hooks: [unknownEntry] },
          {
            matcher: "startup",
            hooks: [{ command: "python3 .claude/hooks/session-start.py" }],
            user: [],
          },
        ],
      },
    };
    expect(
      JSON.parse(
        scrubHooksJson(JSON.stringify(input), CLAUDE_DELETE_PATHS, "nested")
          .content,
      ),
    ).toEqual({
      hooks: {
        SessionStart: [
          input.hooks.SessionStart[0],
          { matcher: "startup", hooks: [], user: [] },
        ],
      },
    });
  });

  it("strips trellis hook entries from a Claude-style file", () => {
    const input = {
      env: { CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1" },
      hooks: {
        SessionStart: [
          {
            matcher: "startup",
            hooks: [
              {
                type: "command",
                command: "python3 .claude/hooks/session-start.py",
                timeout: 30,
              },
            ],
          },
        ],
        UserPromptSubmit: [
          {
            hooks: [
              {
                type: "command",
                command: "python3 .claude/hooks/inject-workflow-state.py",
                timeout: 15,
              },
            ],
          },
        ],
      },
      enabledPlugins: {},
    };

    const { content, fullyEmpty } = scrubHooksJson(
      JSON.stringify(input, null, 2),
      CLAUDE_DELETE_PATHS,
      "nested",
    );
    const parsed = JSON.parse(content);
    expect(parsed.hooks).toBeUndefined();
    expect(parsed.env).toEqual(input.env);
    expect(parsed.enabledPlugins).toEqual({});
    expect(fullyEmpty).toBe(false);
  });

  it("removes the exact opt-in Trellis statusLine while preserving other settings", () => {
    const input = {
      env: { USER_VALUE: "keep" },
      statusLine: {
        type: "command",
        command: "python3 .claude/hooks/statusline.py",
      },
    };
    const { content, fullyEmpty } = scrubHooksJson(
      JSON.stringify(input),
      CLAUDE_DELETE_PATHS,
      "nested",
    );
    expect(JSON.parse(content)).toEqual({ env: input.env });
    expect(fullyEmpty).toBe(false);
  });

  it("preserves a user-owned Claude statusLine command", () => {
    const input = {
      statusLine: {
        type: "command",
        command: "python3 .claude/hooks/my-statusline.py",
      },
    };
    const { content, fullyEmpty } = scrubHooksJson(
      JSON.stringify(input),
      CLAUDE_DELETE_PATHS,
      "nested",
    );
    expect(JSON.parse(content)).toEqual(input);
    expect(fullyEmpty).toBe(false);
  });

  it("preserves the Trellis-shaped statusLine when the manifest does not own it", () => {
    const input = {
      statusLine: {
        type: "command",
        command: "python3 .claude/hooks/statusline.py",
      },
    };
    const { content, fullyEmpty } = scrubHooksJson(
      JSON.stringify(input),
      CLAUDE_DELETE_PATHS.filter(
        (managedPath) => managedPath !== ".claude/hooks/statusline.py",
      ),
      "nested",
    );
    expect(JSON.parse(content)).toEqual(input);
    expect(fullyEmpty).toBe(false);
  });

  it("preserves user-added hook entry inside the same matcher block", () => {
    const input = {
      hooks: {
        SessionStart: [
          {
            matcher: "startup",
            hooks: [
              {
                type: "command",
                command: "python3 .claude/hooks/session-start.py",
                timeout: 30,
              },
              {
                type: "command",
                command: "python3 .claude/hooks/my-custom-hook.py",
                timeout: 5,
              },
            ],
          },
        ],
      },
    };

    const { content, fullyEmpty } = scrubHooksJson(
      JSON.stringify(input, null, 2),
      CLAUDE_DELETE_PATHS,
      "nested",
    );
    const parsed = JSON.parse(content);
    expect(parsed.hooks.SessionStart).toHaveLength(1);
    expect(parsed.hooks.SessionStart[0].hooks).toHaveLength(1);
    expect(parsed.hooks.SessionStart[0].hooks[0].command).toBe(
      "python3 .claude/hooks/my-custom-hook.py",
    );
    expect(fullyEmpty).toBe(false);
  });

  it("reports fullyEmpty when only trellis hooks existed", () => {
    const input = {
      hooks: {
        SessionStart: [
          {
            matcher: "startup",
            hooks: [
              {
                type: "command",
                command: "python3 .claude/hooks/session-start.py",
                timeout: 30,
              },
            ],
          },
        ],
      },
    };

    const { content, fullyEmpty } = scrubHooksJson(
      JSON.stringify(input, null, 2),
      CLAUDE_DELETE_PATHS,
      "nested",
    );
    expect(fullyEmpty).toBe(true);
    // Content should still be valid JSON (an empty object).
    expect(JSON.parse(content)).toEqual({});
  });

  it("does NOT strip hook entries that merely mention a deleted path inside a string argument", () => {
    // Regression: substring-only matching would incorrectly delete a user
    // hook whose command happens to embed a manifest path in an echo/log arg.
    const input = {
      hooks: {
        SessionStart: [
          {
            matcher: "startup",
            hooks: [
              {
                type: "command",
                command:
                  'echo "see .claude/hooks/session-start.py for inspiration" && python3 my-hook.py',
              },
            ],
          },
        ],
      },
    };
    const { content, fullyEmpty } = scrubHooksJson(
      JSON.stringify(input, null, 2),
      CLAUDE_DELETE_PATHS,
      "nested",
    );
    const parsed = JSON.parse(content);
    // Token-based matcher should preserve the user's hook intact.
    expect(parsed.hooks.SessionStart).toHaveLength(1);
    expect(parsed.hooks.SessionStart[0].hooks).toHaveLength(1);
    expect(fullyEmpty).toBe(false);
  });

  it("collapses empty matcher blocks (whole block dropped when its hooks list goes to 0)", () => {
    const input = {
      hooks: {
        SessionStart: [
          {
            matcher: "startup",
            hooks: [
              {
                type: "command",
                command: "python3 .claude/hooks/session-start.py",
              },
            ],
          },
          {
            matcher: "user",
            hooks: [
              { type: "command", command: "python3 .claude/hooks/user.py" },
            ],
          },
        ],
      },
    };
    const { content } = scrubHooksJson(
      JSON.stringify(input, null, 2),
      CLAUDE_DELETE_PATHS,
      "nested",
    );
    const parsed = JSON.parse(content);
    expect(parsed.hooks.SessionStart).toHaveLength(1);
    expect(parsed.hooks.SessionStart[0].matcher).toBe("user");
  });
});

describe("scrubHooksJson — flat schema", () => {
  it("preserves a Copilot entry if either shell command is user-owned", () => {
    const input = JSON.stringify({
      hooks: {
        userPromptSubmitted: [
          {
            type: "command",
            bash: "python3 .github/copilot/hooks/inject-workflow-state.py",
            powershell: "Write-Host user",
          },
        ],
      },
    });
    expect(
      scrubHooksJson(
        input,
        [".github/copilot/hooks/inject-workflow-state.py"],
        "flat",
      ).content,
    ).toBe(input);
  });

  it("strips trellis hook entries from a Cursor-style file", () => {
    const input = {
      version: 1,
      hooks: {
        preToolUse: [
          {
            command: "python3 .cursor/hooks/inject-subagent-context.py",
            matcher: "Task|Subagent",
            timeout: 30,
          },
        ],
        sessionStart: [
          { command: "python3 .cursor/hooks/session-start.py", timeout: 30 },
        ],
      },
    };

    const { content, fullyEmpty } = scrubHooksJson(
      JSON.stringify(input, null, 2),
      CURSOR_DELETE_PATHS,
      "flat",
    );
    const parsed = JSON.parse(content);
    expect(parsed.hooks).toBeUndefined();
    expect(parsed.version).toBe(1);
    expect(fullyEmpty).toBe(false);
  });

  it("preserves user-added flat hook entries", () => {
    const input = {
      hooks: {
        preToolUse: [
          {
            command: "python3 .cursor/hooks/inject-subagent-context.py",
            matcher: "Task|Subagent",
          },
          { command: "python3 .cursor/hooks/my-rule.py" },
        ],
      },
    };
    const { content, fullyEmpty } = scrubHooksJson(
      JSON.stringify(input, null, 2),
      CURSOR_DELETE_PATHS,
      "flat",
    );
    const parsed = JSON.parse(content);
    expect(parsed.hooks.preToolUse).toHaveLength(1);
    expect(parsed.hooks.preToolUse[0].command).toBe(
      "python3 .cursor/hooks/my-rule.py",
    );
    expect(fullyEmpty).toBe(false);
  });

  it("matches Copilot bash/powershell command fields", () => {
    const copilotPaths = [
      ".github/copilot/hooks/session-start.py",
      ".github/copilot/hooks/inject-workflow-state.py",
    ];
    const input = {
      hooks: {
        SessionStart: [
          {
            type: "command",
            command: "python3 .github/copilot/hooks/session-start.py",
            timeout: 30,
          },
        ],
        userPromptSubmitted: [
          {
            type: "command",
            bash: "python3 .github/copilot/hooks/inject-workflow-state.py",
            powershell:
              "python3 .github/copilot/hooks/inject-workflow-state.py",
            timeoutSec: 15,
          },
        ],
      },
    };
    const { content, fullyEmpty } = scrubHooksJson(
      JSON.stringify(input, null, 2),
      copilotPaths,
      "flat",
    );
    expect(fullyEmpty).toBe(true);
    expect(JSON.parse(content)).toEqual({});
  });

  it("reports fullyEmpty when only trellis hooks existed", () => {
    const input = {
      hooks: {
        sessionStart: [
          { command: "python3 .cursor/hooks/session-start.py", timeout: 30 },
        ],
      },
    };
    const { fullyEmpty } = scrubHooksJson(
      JSON.stringify(input, null, 2),
      CURSOR_DELETE_PATHS,
      "flat",
    );
    expect(fullyEmpty).toBe(true);
  });
});

describe("scrubHooksJson — ZCode schema", () => {
  it("preserves ZCode wrapper fields and user events", () => {
    const hook = {
      type: "command",
      command: 'py -3 "${ZCODE_PROJECT_DIR}/.zcode/hooks/session-start.py"',
      timeout: 30,
    };
    const input = {
      model: "user-model",
      hooks: {
        enabled: true,
        user: [],
        events: {
          SessionStart: [{ matcher: "startup|clear|compact", hooks: [hook] }],
          UserEvent: [],
        },
      },
    };
    const result = scrubHooksJson(
      JSON.stringify(input),
      [".zcode/hooks/session-start.py"],
      "zcode",
    );
    expect(JSON.parse(result.content)).toEqual({
      model: "user-model",
      hooks: { enabled: true, user: [], events: { UserEvent: [] } },
    });
  });
});

describe("scrubOpencodePackageJson", () => {
  it("preserves an unrelated empty dependency map and original formatting", () => {
    const input = '{\r\n\t"dependencies": {},\r\n\t"user": []\r\n}\r\n';
    expect(scrubOpencodePackageJson(input)).toEqual({
      content: input,
      fullyEmpty: false,
    });
  });

  it("removes @opencode-ai/plugin and reports fullyEmpty", () => {
    const input = { dependencies: { "@opencode-ai/plugin": "1.1.40" } };
    const { content, fullyEmpty } = scrubOpencodePackageJson(
      JSON.stringify(input, null, 2),
    );
    expect(fullyEmpty).toBe(true);
    expect(JSON.parse(content)).toEqual({});
  });

  it("preserves other deps and other top-level fields", () => {
    const input = {
      name: "my-project",
      dependencies: {
        "@opencode-ai/plugin": "1.1.40",
        lodash: "^4.0.0",
      },
    };
    const { content, fullyEmpty } = scrubOpencodePackageJson(
      JSON.stringify(input, null, 2),
    );
    const parsed = JSON.parse(content);
    expect(parsed.name).toBe("my-project");
    expect(parsed.dependencies).toEqual({ lodash: "^4.0.0" });
    expect(fullyEmpty).toBe(false);
  });
});

describe("scrubManagedMarkdownBlock", () => {
  it("removes the managed block and preserves user markdown", () => {
    const input = `# User Guidance

Keep this.

${TEST_BLOCK_START}
# Managed
Remove this.
${TEST_BLOCK_END}

## Tail

Also keep this.
`;

    const { content, fullyEmpty } = scrubManagedMarkdownBlock(
      input,
      TEST_BLOCK_START,
      TEST_BLOCK_END,
    );

    expect(content).toBe(`# User Guidance

Keep this.



## Tail

Also keep this.
`);
    expect(fullyEmpty).toBe(false);
  });

  it("reports fullyEmpty when only the managed block remains", () => {
    const { content, fullyEmpty } = scrubManagedMarkdownBlock(
      `${TEST_BLOCK_START}\nmanaged\n${TEST_BLOCK_END}\n`,
      TEST_BLOCK_START,
      TEST_BLOCK_END,
    );

    expect(content).toBe("\n");
    expect(fullyEmpty).toBe(true);
  });

  it("refuses malformed marker pairs", () => {
    const input = `${TEST_BLOCK_START}\nmanaged\n`;
    expect(() =>
      scrubManagedMarkdownBlock(input, TEST_BLOCK_START, TEST_BLOCK_END),
    ).toThrow("Malformed");
  });
});

describe("scrubPiSettings", () => {
  it("preserves empty user arrays, an explicit false flag and CRLF", () => {
    const input = {
      enableSkillCommands: false,
      extensions: [],
      packages: [],
      user: [],
      skills: ["./skills", "./user-skills"],
    };
    const result = scrubPiSettings(
      JSON.stringify(input, null, 2).replaceAll("\n", "\r\n"),
    );
    expect(JSON.parse(result.content)).toEqual({
      ...input,
      skills: ["./user-skills"],
    });
    expect(result.content.replaceAll("\r\n", "")).not.toContain("\n");
    expect(scrubPiSettings(result.content).content).toBe(result.content);
  });

  it("keeps user additions to a Pi package registration", () => {
    const input = JSON.stringify({
      packages: [{ source: "npm:pi-subagents", custom: true }],
    });
    expect(scrubPiSettings(input).content).toBe(input);
  });

  it("strips trellis entries and reports fullyEmpty", () => {
    const input = {
      enableSkillCommands: true,
      extensions: ["./extensions/trellis/index.ts"],
      skills: ["./skills"],
      prompts: ["./prompts"],
      packages: [
        {
          source: "npm:pi-subagents",
          extensions: [],
          skills: [],
          prompts: [],
          themes: [],
        },
      ],
    };
    const { content, fullyEmpty } = scrubPiSettings(
      JSON.stringify(input, null, 2),
    );
    expect(fullyEmpty).toBe(true);
    expect(JSON.parse(content)).toEqual({});
  });

  it("preserves user-added array entries", () => {
    const input = {
      enableSkillCommands: true,
      extensions: ["./extensions/trellis/index.ts", "./extensions/my-ext"],
      skills: ["./skills", "./other-skills"],
      prompts: ["./prompts"],
      packages: [
        {
          source: "npm:pi-subagents",
          extensions: [],
          skills: [],
          prompts: [],
          themes: [],
        },
        {
          source: "npm:user-package",
          skills: ["./pkg-skills"],
        },
      ],
      otherField: "user-value",
    };
    const { content, fullyEmpty } = scrubPiSettings(
      JSON.stringify(input, null, 2),
    );
    const parsed = JSON.parse(content);
    expect(parsed.enableSkillCommands).toBeUndefined();
    expect(parsed.extensions).toEqual(["./extensions/my-ext"]);
    expect(parsed.skills).toEqual(["./other-skills"]);
    expect(parsed.prompts).toBeUndefined();
    expect(parsed.packages).toEqual([
      {
        source: "npm:user-package",
        skills: ["./pkg-skills"],
      },
    ]);
    expect(parsed.otherField).toBe("user-value");
    expect(fullyEmpty).toBe(false);
  });
});
