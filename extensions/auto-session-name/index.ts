/**
 * Names a fresh session from its first prompt with the fast-tier model so the
 * /resume picker shows a real title. Fire-and-forget, never overwrites a
 * manual /name, and fails silently.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { resolveModel } from '../lib/model-tiers.ts';

const NAMING_TIMEOUT_MS = 10_000;
const NAMING_MAX_TOKENS = 1024;
const INPUT_CHAR_LIMIT = 4000;
const NAME_CHAR_LIMIT = 60;

const NAMING_PROMPT = `You generate names for AI coding sessions, shown in a terminal session picker.

Given the first user prompt of a new session, reply with a short title that identifies the task.

Rules:
- 3 to 6 words of plain text
- Same language as the prompt
- No quotes, no markdown, no emoji, no trailing punctuation
- Describe the task, not the prompt's format (e.g. "Fix auth token refresh")
- Reply with the title only`;

let inFlight = false;

export function sanitizeName(raw: string): string | undefined {
  let name = raw.trim();
  // Models love wrapping answers in quotes or markdown despite instructions.
  name = name.replace(/^[ "'`*_<]+/, '').replace(/[ "'`*_>]+$/, '');
  name = name.replace(/\s+/g, ' ').trim();
  name = name.replace(/[.\s]+$/, '');
  if (name.length > NAME_CHAR_LIMIT) {
    name = name.slice(0, NAME_CHAR_LIMIT);
    const cut = name.lastIndexOf(' ');
    if (cut > NAME_CHAR_LIMIT / 2) name = name.slice(0, cut);
    name = name.replace(/[.,;:\s]+$/, '');
  }
  return name.length >= 2 ? name : undefined;
}

export async function generateName(
  ctx: any,
  prompt: string,
): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const model = resolveModel(ctx, 'fast');
    if (!model) return;

    const shown =
      prompt.length > INPUT_CHAR_LIMIT
        ? prompt.slice(0, INPUT_CHAR_LIMIT) + '\n[truncated]'
        : prompt;
    const context = {
      messages: [
        { role: 'system', content: NAMING_PROMPT, timestamp: Date.now() },
        { role: 'user', content: shown, timestamp: Date.now() },
      ],
    };

    let text = '';
    let timedOut = false;
    const readStream = async () => {
      const stream = ctx.modelRegistry.streamSimple(model, context, {
        maxTokens: NAMING_MAX_TOKENS,
        reasoning: 'low',
      });
      for await (const ev of stream) {
        if (timedOut) break; // race lost: stop consuming the stream
        if (ev.type === 'text_delta') {
          text += ev.delta;
          if (text.length >= 300) break;
        } else if (ev.type === 'error') {
          throw new Error(ev.error?.errorMessage ?? 'naming stream error');
        }
      }
    };
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error('naming timeout'));
      }, NAMING_TIMEOUT_MS);
    });
    await Promise.race([readStream(), timeout]);

    return sanitizeName(text);
  } catch {
    return;
  } finally {
    clearTimeout(timer);
  }
}

export default function (pi: ExtensionAPI) {
  pi.on('before_agent_start', async (event, ctx) => {
    if (inFlight) return;
    if (event.messageType !== 'user') return;
    if (!event.prompt.trim()) return;
    if (pi.getSessionName()) return;

    // Only the session's first prompt: the user message is persisted
    // after this event, so zero user messages on the branch identifies it.
    const hasUserMessage = ctx.sessionManager
      .getBranch()
      .some(
        (entry) => entry.type === 'message' && entry.message.role === 'user',
      );
    if (hasUserMessage) return;

    const sessionId = ctx.sessionManager.getSessionId();
    inFlight = true;
    void generateName(ctx, event.prompt)
      .then((name) => {
        if (!name) return;
        // The session may have been switched (e.g. /new) while the call
        // was in flight; never name the wrong one, and never overwrite
        // a manual /name that landed meanwhile.
        if (ctx.sessionManager.getSessionId() !== sessionId) return;
        if (pi.getSessionName()) return;
        pi.setSessionName(name);
        if (ctx.mode === 'tui') ctx.ui.notify(`Session named: ${name}`, 'info');
      })
      .finally(() => {
        inFlight = false;
      });
  });
}
