/**
 * Auto-approves bash tool calls a fast-tier classifier deems safe, denies
 * clearly destructive ones, and asks the user about the rest. Not a security
 * boundary: the Docker container is, so a wrong approval can only damage the
 * container.
 *
 * Override the classifier with PI_APPROVAL_PROVIDER + PI_APPROVAL_MODEL
 * (both required, otherwise the fast tier is used).
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { resolveModel } from '../lib/model-tiers.ts';
import { askUser } from '../lib/remote-ask.ts';
import {
  CLASSIFIER_PROMPT,
  VERDICT_TOOL,
  VERDICT_TOOL_NAME,
  VERDICTS,
} from './prompt.ts';
import { SAFE_COMMANDS, SAFE_GIT_SUBCOMMANDS } from './safe-commands.ts';

const CLASSIFIER_TIMEOUT_MS = 20_000;
const CLASSIFIER_MAX_TOKENS = 2048;
const CLASSIFIER_ATTEMPTS = 3;
const SUMMARY_MAX_LEN = 200;
const CAUSE_MAX_LEN = 120;

const HARD_BLOCKS: { test: RegExp; reason: string }[] = [
  {
    // Matches `git push`, `git -C /workspace push`, `... && git push origin`.
    // May occasionally false-positive (e.g. `git log --grep push`); that is
    // an acceptable trade-off for a deterministic guarantee.
    test: /\bgit\b[^;|&\n]*\bpush\b/,
    reason:
      'git push is manual-only policy: pushing to remotes is always done by the user on the host, never by the agent.',
  },
];

const SHELL_METACHARS = /[;&|<>`$()\n\r]/;

// streamSimple's toolChoice is typed "auto" | "none", but adapters forward it
// verbatim, so a provider-specific object forces the verdict tool call.
const TOOL_CHOICE_BY_API: Record<string, unknown> = {
  'anthropic-messages': { type: 'tool', name: VERDICT_TOOL_NAME },
  'openai-completions': {
    type: 'function',
    function: { name: VERDICT_TOOL_NAME },
  },
};

type Verdict = (typeof VERDICTS)[number];

export type Classification =
  { kind: Verdict; summary: string } | { kind: 'UNAVAILABLE'; cause: string };

const VERDICT_SET = new Set<string>(VERDICTS);

const cache = new Map<string, Classification>();

export function fastPathAllow(cmd: string): boolean {
  if (SHELL_METACHARS.test(cmd)) return false;
  const words = cmd.trim().split(/\s+/);
  const first = words[0];
  if (!first) return false;
  if (first === 'git') {
    let i = 1;
    // skip global flags (e.g. `git -C /workspace log`); -C and -c consume
    // a value. Unknown value-taking flags fall through to the classifier.
    while (i < words.length) {
      if (words[i] === '-C' || words[i] === '-c') i += 2;
      else if (words[i].startsWith('-')) i++;
      else break;
    }
    const sub = words[i];
    return !!sub && SAFE_GIT_SUBCOMMANDS.has(sub);
  }
  return SAFE_COMMANDS.has(first);
}

function classifierModel(ctx: any) {
  const provider = process.env.PI_APPROVAL_PROVIDER;
  const id = process.env.PI_APPROVAL_MODEL;
  if (provider && id) return ctx.modelRegistry.find(provider, id);
  return resolveModel(ctx, 'fast');
}

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? line.slice(0, max - 3) + '...' : line;
}

function parseVerdict(args: any): Classification | undefined {
  const verdict = String(args?.verdict ?? '').toUpperCase();
  const summary = typeof args?.summary === 'string' ? args.summary : '';
  if (!VERDICT_SET.has(verdict) || !summary.trim()) return undefined;
  return {
    kind: verdict as Verdict,
    summary: oneLine(summary, SUMMARY_MAX_LEN),
  };
}

/** Resolves undefined on an invalid response; throws on stream errors and timeouts. */
async function requestVerdict(
  ctx: any,
  model: any,
  toolChoice: unknown,
  command: string,
  timeoutMs: number,
): Promise<Classification | undefined> {
  const shown =
    command.length > 2000 ? command.slice(0, 2000) + '\n[truncated]' : command;
  const context = {
    messages: [
      {
        role: 'system',
        content: CLASSIFIER_PROMPT,
        toolsAdded: [VERDICT_TOOL],
        timestamp: Date.now(),
      },
      { role: 'user', content: shown, timestamp: Date.now() },
    ],
  };

  // Aborted on timeout and once a verdict is in, so the provider stops
  // generating instead of streaming into a request nobody reads.
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const readStream = async () => {
    // Reasoning stays off: Anthropic rejects forced tool use with thinking.
    const stream = ctx.modelRegistry.streamSimple(model, context, {
      maxTokens: CLASSIFIER_MAX_TOKENS,
      toolChoice,
      signal,
    });
    for await (const ev of stream) {
      if (signal.aborted) break; // race lost: stop consuming the stream
      if (ev.type === 'toolcall_end') {
        if (ev.toolCall?.name !== VERDICT_TOOL_NAME) return undefined;
        return parseVerdict(ev.toolCall.arguments);
      }
      if (ev.type === 'error') {
        throw new Error(ev.error?.errorMessage ?? 'classifier stream error');
      }
    }
    return undefined;
  };
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('timeout'));
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([readStream(), timeout]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export async function classify(
  ctx: any,
  command: string,
  timeoutMs: number = CLASSIFIER_TIMEOUT_MS,
): Promise<Classification> {
  const unavailable = (cause: string): Classification => ({
    kind: 'UNAVAILABLE',
    cause: oneLine(cause, CAUSE_MAX_LEN),
  });

  const model = classifierModel(ctx);
  if (!model) return unavailable('no classifier model');
  const toolChoice = TOOL_CHOICE_BY_API[model.api];
  if (!toolChoice) return unavailable(`unsupported api: ${model.api}`);
  // The Anthropic adapter only sends `thinking: disabled` when the model can
  // turn it off; otherwise adaptive thinking applies and the forced tool
  // choice is rejected. The z.ai adapter always disables it, so GLM is fine.
  if (
    model.api === 'anthropic-messages' &&
    model.reasoning &&
    model.thinkingLevelMap?.off === null
  ) {
    return unavailable(
      `${model.id} cannot disable thinking; use a model that can as PI_APPROVAL_MODEL`,
    );
  }

  for (let attempt = 0; attempt < CLASSIFIER_ATTEMPTS; attempt++) {
    try {
      const result = await requestVerdict(
        ctx,
        model,
        toolChoice,
        command,
        timeoutMs,
      );
      if (result) return result;
    } catch (err) {
      return unavailable(err instanceof Error ? err.message : String(err));
    }
  }
  return unavailable(`invalid response after ${CLASSIFIER_ATTEMPTS} attempts`);
}

function approvalQuestion(result: Classification, command: string): string {
  const lines =
    result.kind === 'UNAVAILABLE'
      ? [`Classifier unavailable (${result.cause}). Approve?`]
      : ['Classifier asked for approval. Approve?', result.summary];
  return [...lines, `  $ ${command}`].join('\n');
}

export default function (pi: ExtensionAPI) {
  // Only activate inside the sandbox image. Loading is harmless elsewhere,
  // but auto-approving without the container boundary would be unsound.
  if (process.env.PI_AUTO_APPROVE !== '1') return;

  pi.on('tool_call', async (event, ctx) => {
    // Only gate model-issued shell commands. User-typed `!` commands go
    // through user_bash and are not classified (the user ran them directly).
    if (event.toolName !== 'bash' && event.toolName !== 'powershell') return;
    const command = String((event.input as any)?.command ?? '');
    if (!command.trim()) return;

    for (const hb of HARD_BLOCKS) {
      if (hb.test.test(command)) {
        return { block: true, reason: hb.reason };
      }
    }

    if (fastPathAllow(command)) return;

    let result = cache.get(command);
    if (!result) {
      result = await classify(ctx, command);
      if (result.kind === 'ALLOW' || result.kind === 'DENY') {
        if (cache.size > 500) cache.clear();
        cache.set(command, result);
      }
    }

    if (result.kind === 'ALLOW') return;
    if (result.kind === 'DENY') {
      return {
        block: true,
        reason: `Denied by classifier: ${result.summary}\nDo not retry or work around this; tell the user if it is needed.`,
      };
    }

    const ok = await askUser(ctx, approvalQuestion(result, command), {
      detail: event.toolName,
    });
    if (ok) return;
    return { block: true, reason: `Command was not approved: ${command}` };
  });
}
