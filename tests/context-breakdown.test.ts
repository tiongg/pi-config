import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { computeBreakdown, type BreakdownInput } from "../extensions/context-breakdown/context.service.ts";
import { breakdownText } from "../extensions/context-breakdown/context.text.ts";
import { ContextBreakdownView } from "../extensions/context-breakdown/context.view.ts";
import { plainTheme } from "./helpers.ts";

const file = { path: "/a/AGENTS.md", content: "x".repeat(400) };
const fileBlock = `<project_instructions path="${file.path}">\n${file.content}\n</project_instructions>`;
const skills = `<skills>\n${"s".repeat(200)}\n</skills>`;
const systemPrompt = `${"p".repeat(800)}\n${fileBlock}\n${skills}`;

const input = (over: Partial<BreakdownInput> = {}): BreakdownInput => ({
  systemPrompt,
  promptOptions: { contextFiles: [file], hiddenTools: ["secret"] },
  activeTools: ["read", "bash", "secret"],
  allTools: [
    { name: "read", description: "r".repeat(100), parameters: {} as any },
    { name: "bash", description: "b".repeat(400), parameters: {} as any },
    { name: "secret", description: "h".repeat(400), parameters: {} as any },
    { name: "inactive", description: "i".repeat(400), parameters: {} as any },
  ],
  messages: [
    { role: "user", content: "u".repeat(40), timestamp: 0 },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "t".repeat(80) },
        { type: "text", text: "a".repeat(40) },
        { type: "toolCall", id: "c1", name: "read", arguments: { path: "src/big.ts" } },
      ],
    },
    { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "r".repeat(4000) }] },
    { role: "bashExecution", command: "ls", output: "x".repeat(400), excludeFromContext: true },
    { role: "compactionSummary", summary: "c".repeat(120) },
  ] as any,
  usage: { tokens: 5000, contextWindow: 100_000, percent: 5 },
  model: { id: "test-model", contextWindow: 100_000 },
  ...over,
});

describe("computeBreakdown", () => {
  it("splits the system prompt into base, context files and skills", () => {
    const b = computeBreakdown(input());
    const byKey = Object.fromEntries(b.categories.map((c) => [c.key, c.tokens]));
    assert.equal(b.contextFiles[0]?.label, file.path);
    assert.equal(byKey.contextFiles, Math.ceil(fileBlock.length / 4));
    assert.equal(byKey.skills, Math.ceil(skills.length / 4));
    assert.equal(
      byKey.system,
      Math.ceil(systemPrompt.length / 4) - byKey.contextFiles - byKey.skills,
    );
  });

  it("skips context files that are not in the prompt", () => {
    const b = computeBreakdown(input({ systemPrompt: "plain" }));
    assert.deepEqual(b.contextFiles, []);
  });

  it("counts only declared tools, largest first", () => {
    const b = computeBreakdown(input());
    assert.deepEqual(b.tools.map((t) => t.label), ["bash", "read"]);
  });

  it("buckets messages by kind", () => {
    const b = computeBreakdown(input());
    assert.deepEqual(b.messageParts.map((p) => p.label), [
      "User",
      "Assistant text",
      "Thinking",
      "Tool calls",
      "Tool results",
      "Summaries",
    ]);
  });

  it("uses the provider total when known and falls back to the window from the model", () => {
    const b = computeBreakdown(input({ usage: undefined }));
    assert.equal(b.actualTokens, null);
    assert.equal(b.contextWindow, 100_000);
    assert.equal(b.estimatedTokens, b.categories.reduce((s, c) => s + c.tokens, 0));
  });
});

describe("rendering", () => {
  it("text output lists categories, free space and drill-downs", () => {
    const text = breakdownText(computeBreakdown(input()));
    assert.match(text, /^Context test-model {2}5\.0k \/ 100k \(5\.0%\)/);
    assert.match(text, /Free\s+95k\s+95\.0%/);
    assert.doesNotMatch(text, /Largest tool results/);
  });

  it("caps drill-downs at five items", () => {
    const allTools = Array.from({ length: 8 }, (_, i) => ({
      name: `t${i}`,
      description: "d".repeat(400),
      parameters: {} as any,
    }));
    const text = breakdownText(
      computeBreakdown(input({ allTools, activeTools: allTools.map((t) => t.name) })),
    );
    assert.match(text, /t4\s+101\n {2}\+3 more \(303\)/);
  });

  it("overlay lines fit the given width", () => {
    const theme = { ...plainTheme, bold: (s: string) => s };
    const lines = new ContextBreakdownView(computeBreakdown(input()), theme, () => {}).render(60);
    assert.ok(lines.every((line) => visibleWidth(line) === 60));
  });
});
