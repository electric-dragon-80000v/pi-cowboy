/**
 * result-renderer.test.ts — the subagent-result message renderer: one table of
 * input → rendered rows, so every scenario gets its own reported test. Each case
 * carries the report kind in the message details, which picks the mark, colour
 * and background; the headline text never does. Inputs and expected rows are
 * spelled out literally — duplication is cheaper than indirection when reading
 * a test case.
 */

import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";

import { renderSubagentResult } from "../src/agents/result-renderer.js";

// getMarkdownTheme() reads pi's module-global theme; without this it throws.
initTheme("dark");

/** Colour tokens are visible in the rows, so a test can assert which mark painted what. */
const THEME = {
  fg: (color: string, text: string) => `<${color}>${text}</>`,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => `**${text}**`,
} as unknown as Theme;

type Case = {
  name: string;
  input: unknown;
  /** Report kind in the message details; omitted means the message has no details. */
  report?: unknown;
  output: string[];
};

const CASES: Case[] = [
  {
    name: "collapsed report",
    input: `[Cowboy agent "Explore" a1 finished]

## Findings

- \`foo.ts:12\` calls **bar()**
- \`baz.ts:7\` is unused

### Notes

Some prose with \`inline code\` and **bold** text.`,
    report: "completed",
    output: [
      ' <success>✓</> <toolTitle>**[Cowboy agent "Explore" a1 finished]**</>',
      "",
      " Findings",
      "",
      " - foo.ts:12 calls bar()",
      " - baz.ts:7 is unused",
      " <muted>... (4 more lines,</> <dim>ctrl+o</> to expand<muted>)</>",
    ],
  },

  // A report that fits inside the preview has nothing to expand.
  {
    name: "report shorter than the preview",
    input: `headline\n\nline one\nline two`,
    report: "completed",
    output: [
      " <success>✓</> <toolTitle>**headline**</>",
      "",
      " line one",
      " line two",
    ],
  },

  {
    name: "error report",
    input: `[Cowboy agent "Explore" a1 error]\n\nboom`,
    report: "error",
    output: [
      ' <error>✗</> <toolTitle>**[Cowboy agent "Explore" a1 error]**</>',
      "",
      " boom",
    ],
  },
  {
    name: "stopped report",
    input: `[Cowboy agent "Explore" a1 stopped]\n\nbody`,
    report: "stopped",
    output: [
      ' <dim>■</> <toolTitle>**[Cowboy agent "Explore" a1 stopped]**</>',
      "",
      " body",
    ],
  },
  {
    name: "stalled report",
    input: `[Cowboy agent "Explore" a1 stalled]\n\nbody`,
    report: "stalled",
    output: [
      ' <warning>!</> <toolTitle>**[Cowboy agent "Explore" a1 stalled]**</>',
      "",
      " body",
    ],
  },
  {
    name: "follow-up report",
    input: `[Cowboy agent "Explore" a1 reported again after settling]\n\nbody`,
    report: "follow-up",
    output: [
      ' <success>✓</> <toolTitle>**[Cowboy agent "Explore" a1 reported again after settling]**</>',
      "",
      " body",
    ],
  },

  // The report kind decides the style, not the headline text.
  {
    name: "error report with a finished headline",
    input: `[Cowboy agent "Explore" a1 completed]\n\nbody`,
    report: "error",
    output: [
      ' <error>✗</> <toolTitle>**[Cowboy agent "Explore" a1 completed]**</>',
      "",
      " body",
    ],
  },
  {
    name: "completed report with an ERROR headline",
    input: `[Cowboy agent "Explore" a1 ERROR]\n\nbody`,
    report: "completed",
    output: [
      ' <success>✓</> <toolTitle>**[Cowboy agent "Explore" a1 ERROR]**</>',
      "",
      " body",
    ],
  },
  {
    name: "error only in the body",
    input: `[Cowboy agent "Explore" a1 finished]\n\nerror: none found`,
    report: "completed",
    output: [
      ' <success>✓</> <toolTitle>**[Cowboy agent "Explore" a1 finished]**</>',
      "",
      " error: none found",
    ],
  },
  {
    name: "error inside an agent name",
    input: `[Cowboy agent "ErrorBot" a1 finished]\n\nbody`,
    report: "completed",
    output: [
      ' <success>✓</> <toolTitle>**[Cowboy agent "ErrorBot" a1 finished]**</>',
      "",
      " body",
    ],
  },

  // Missing or unknown report kind: neutral style, never red.
  {
    name: "no report kind",
    input: `[Cowboy agent "Explore" a1 error]\n\nbody`,
    output: [
      ' <muted>•</> <toolTitle>**[Cowboy agent "Explore" a1 error]**</>',
      "",
      " body",
    ],
  },
  {
    name: "unknown report kind",
    input: `headline\n\nbody`,
    report: "something-else",
    output: [" <muted>•</> <toolTitle>**headline**</>", "", " body"],
  },

  // Missing, empty or malformed content still renders something.
  {
    name: "no separator",
    input: "just a headline",
    report: "completed",
    output: [" <success>✓</> <toolTitle>**just a headline**</>"],
  },
  {
    name: "empty report",
    input: `headline\n\n`,
    report: "completed",
    output: [" <success>✓</> <toolTitle>**headline**</>"],
  },
  {
    name: "content is not a string",
    input: [{ type: "text", text: "hello" }],
    report: "completed",
    output: [" <success>✓</> <toolTitle>**Cowboy agent report**</>"],
  },
  {
    name: "empty content",
    input: "",
    report: "completed",
    output: [" <success>✓</> <toolTitle>**Cowboy agent report**</>"],
  },
];

const EXPANDED_CASES: Case[] = [
  {
    name: "report as markdown",
    input: `[Cowboy agent "Explore" a1 finished]

## Findings

- \`foo.ts:12\` calls **bar()**
- \`baz.ts:7\` is unused

### Notes

Some prose with \`inline code\` and **bold** text.`,
    report: "completed",
    output: [
      ' <success>✓</> <toolTitle>**[Cowboy agent "Explore" a1 finished]**</>',
      "",
      " Findings",
      "",
      " - foo.ts:12 calls bar()",
      " - baz.ts:7 is unused",
      "",
      " ### Notes",
      "",
      " Some prose with inline code and bold text.",
    ],
  },
  {
    name: "unclosed code fence",
    input: `headline\n\n\`\`\`ts\nconst x = 1;`,
    report: "completed",
    output: [
      " <success>✓</> <toolTitle>**headline**</>",
      "",
      " ```ts",
      "   const x = 1;",
      " ```",
    ],
  },
  {
    name: "unclosed bold",
    input: `headline\n\n**bold without close`,
    report: "completed",
    output: [
      " <success>✓</> <toolTitle>**headline**</>",
      "",
      " **bold without close",
    ],
  },
];

function render(
  content: unknown,
  options: { report?: unknown; expanded?: boolean; outputPad?: number } = {},
): string[] {
  const hasReport = "report" in options;
  const component = renderSubagentResult(
    {
      customType: "subagent-result",
      content,
      ...(hasReport ? { details: { report: options.report } } : {}),
    } as never,
    {
      expanded: options.expanded ?? false,
      outputPad: options.outputPad ?? 1,
      keyHint: () => "<dim>ctrl+o</> to expand",
    } as never,
    THEME,
  );
  return component!
    .render(200)
    .map((line) => stripTerminalSequences(line).trimEnd());
}

describe("renderSubagentResult", () => {
  it.each(CASES)("$name", (testCase) => {
    const { input, output } = testCase;
    const options = "report" in testCase ? { report: testCase.report } : {};
    expect(render(input, options)).toEqual(output);
  });

  it.each(EXPANDED_CASES)("expanded: $name", ({ input, report, output }) => {
    expect(render(input, { report, expanded: true })).toEqual(output);
  });

  it.each([
    { name: "completed", report: "completed", expected: "toolSuccessBg" },
    { name: "follow-up", report: "follow-up", expected: "toolSuccessBg" },
    { name: "error", report: "error", expected: "toolErrorBg" },
    { name: "stopped", report: "stopped", expected: "toolPendingBg" },
    { name: "stalled", report: "stalled", expected: "toolPendingBg" },
  ])("paints the $name report with its background", ({ report, expected }) => {
    const backgrounds: string[] = [];
    const theme = {
      fg: (color: string, text: string) => `<${color}>${text}</>`,
      bold: (text: string) => `**${text}**`,
      bg: (color: string, text: string) => {
        backgrounds.push(color);
        return text;
      },
    } as unknown as Theme;
    renderSubagentResult(
      {
        customType: "subagent-result",
        content: "headline\n\nbody",
        details: { report },
      } as never,
      { expanded: false, outputPad: 1, keyHint: () => "hint" } as never,
      theme,
    )!.render(200);
    expect(new Set(backgrounds)).toEqual(new Set([expected]));
  });

  it("paints a report with no kind with the neutral background", () => {
    const backgrounds: string[] = [];
    const theme = {
      fg: (color: string, text: string) => `<${color}>${text}</>`,
      bold: (text: string) => `**${text}**`,
      bg: (color: string, text: string) => {
        backgrounds.push(color);
        return text;
      },
    } as unknown as Theme;
    renderSubagentResult(
      {
        customType: "subagent-result",
        content: "headline\n\nbody",
        details: {},
      } as never,
      { expanded: false, outputPad: 1, keyHint: () => "hint" } as never,
      theme,
    )!.render(200);
    expect(new Set(backgrounds)).toEqual(new Set(["customMessageBg"]));
  });

  it("honors outputPad", () => {
    expect(
      render(`headline\n\nbody`, { report: "completed", outputPad: 2 }),
    ).toEqual(["  <success>✓</> <toolTitle>**headline**</>", "", "  body"]);
  });
});
