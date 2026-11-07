import {
  estimateTokens,
  type BuildSystemPromptOptions,
  type ContextUsage,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import type { Breakdown, Category, Item } from "./context.types.ts";

type AgentMessage = ReturnType<
  ExtensionCommandContext["sessionManager"]["buildSessionProjection"]
>["messages"][number];

export type BreakdownInput = {
  systemPrompt: string;
  promptOptions: Pick<BuildSystemPromptOptions, "contextFiles" | "hiddenTools">;
  activeTools: string[];
  allTools: Pick<ToolInfo, "name" | "description" | "parameters">[];
  messages: AgentMessage[];
  usage: ContextUsage | undefined;
  model: { id: string; contextWindow?: number } | undefined;
};

const SKILLS_SECTION = /<skills>\n[\s\S]*?\n<\/skills>/;

const charsToTokens = (chars: number) => Math.ceil(chars / 4);

const byTokensDesc = (a: Item, b: Item) => b.tokens - a.tokens;

function systemPromptParts(input: BreakdownInput) {
  const prompt = input.systemPrompt;
  const contextFiles: Item[] = [];
  for (const { path, content } of input.promptOptions.contextFiles ?? []) {
    const block = `<project_instructions path="${path}">\n${content}\n</project_instructions>`;
    if (prompt.includes(block)) {
      contextFiles.push({ label: path, tokens: charsToTokens(block.length) });
    }
  }
  const skills = charsToTokens(prompt.match(SKILLS_SECTION)?.[0].length ?? 0);
  const filesTotal = contextFiles.reduce((sum, f) => sum + f.tokens, 0);
  const base = Math.max(0, charsToTokens(prompt.length) - filesTotal - skills);
  return { base, skills, contextFiles: contextFiles.sort(byTokensDesc) };
}

function toolItems(input: BreakdownInput): Item[] {
  const hidden = new Set(input.promptOptions.hiddenTools ?? []);
  const declared = new Set(input.activeTools.filter((name) => !hidden.has(name)));
  return input.allTools
    .filter((tool) => declared.has(tool.name))
    .map((tool) => ({
      label: tool.name,
      tokens: charsToTokens(
        tool.name.length +
          (tool.description?.length ?? 0) +
          JSON.stringify(tool.parameters ?? {}).length,
      ),
    }))
    .sort(byTokensDesc);
}

function messageParts(messages: AgentMessage[]): Item[] {
  const parts = {
    user: 0,
    assistant: 0,
    thinking: 0,
    toolCalls: 0,
    toolResults: 0,
    custom: 0,
    summaries: 0,
  };

  for (const message of messages) {
    switch (message.role) {
      case "user":
        parts.user += estimateTokens(message);
        break;
      case "assistant": {
        let text = 0;
        let thinking = 0;
        let calls = 0;
        for (const block of message.content) {
          if (block.type === "text") text += block.text.length;
          else if (block.type === "thinking") thinking += block.thinking.length;
          else if (block.type === "toolCall") {
            calls += block.name.length + JSON.stringify(block.arguments).length;
          }
        }
        parts.assistant += charsToTokens(text);
        parts.thinking += charsToTokens(thinking);
        parts.toolCalls += charsToTokens(calls);
        break;
      }
      case "toolResult":
        parts.toolResults += estimateTokens(message);
        break;
      case "bashExecution":
        if (!message.excludeFromContext) parts.custom += estimateTokens(message);
        break;
      case "custom":
        parts.custom += estimateTokens(message);
        break;
      case "branchSummary":
      case "compactionSummary":
        parts.summaries += estimateTokens(message);
        break;
    }
  }

  return [
    { label: "User", tokens: parts.user },
    { label: "Assistant text", tokens: parts.assistant },
    { label: "Thinking", tokens: parts.thinking },
    { label: "Tool calls", tokens: parts.toolCalls },
    { label: "Tool results", tokens: parts.toolResults },
    { label: "Custom", tokens: parts.custom },
    { label: "Summaries", tokens: parts.summaries },
  ].filter((item) => item.tokens > 0);
}

const sum = (items: Item[]) => items.reduce((total, item) => total + item.tokens, 0);

export function computeBreakdown(input: BreakdownInput): Breakdown {
  const prompt = systemPromptParts(input);
  const tools = toolItems(input);
  const messages = messageParts(input.messages);

  const categories: Category[] = [
    { key: "system", label: "System prompt", tokens: prompt.base },
    { key: "contextFiles", label: "Context files", tokens: sum(prompt.contextFiles) },
    { key: "skills", label: "Skills", tokens: prompt.skills },
    { key: "tools", label: "Tools", tokens: sum(tools) },
    { key: "messages", label: "Messages", tokens: sum(messages) },
  ];

  return {
    model: input.model?.id,
    contextWindow: input.usage?.contextWindow ?? input.model?.contextWindow ?? 0,
    actualTokens: input.usage?.tokens ?? null,
    estimatedTokens: categories.reduce((total, c) => total + c.tokens, 0),
    categories,
    messageParts: messages,
    contextFiles: prompt.contextFiles,
    tools,
  };
}

export function gatherBreakdown(pi: ExtensionAPI, ctx: ExtensionCommandContext): Breakdown {
  return computeBreakdown({
    systemPrompt: ctx.getSystemPrompt(),
    promptOptions: ctx.getSystemPromptOptions(),
    activeTools: pi.getActiveTools(),
    allTools: pi.getAllTools(),
    messages: ctx.sessionManager.buildSessionProjection().messages,
    usage: ctx.getContextUsage(),
    model: ctx.model,
  });
}

/** Tokens in use: the provider-reported total when known, else the estimate. */
export const usedTokens = (b: Breakdown) => b.actualTokens ?? b.estimatedTokens;
