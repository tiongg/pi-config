/**
 * pi auto-session-name extension
 *
 * Names fresh sessions from their first prompt using a fast model
 * (zai glm-5.3-flash), so the /resume picker shows a real title instead
 * of the first-message preview.
 *
 * Behavior:
 *   - Triggers on the first user prompt of a session that has no prior
 *     user messages on the active branch and no existing name. Brand-new
 *     and /new sessions qualify; resumed sessions, forks, and sessions
 *     started with --name are left alone.
 *   - Fire-and-forget: the naming call runs alongside the real response
 *     and never delays it. A session that exits before the call resolves
 *     simply stays unnamed.
 *   - A manual /name always wins: the name is checked before firing and
 *     again before setting, and auto-naming never overwrites one.
 *   - Any failure (model missing, API error, 10s timeout, empty/garbage
 *     output) is silent with no retry; the picker falls back to its
 *     default first-message preview.
 *
 * Runs in every mode (TUI, RPC, JSON, print). Only TUI gets a toast when
 * a name lands.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const NAMING_PROVIDER = "zai";
const NAMING_MODEL = "glm-5.3-flash";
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

/** True while a naming call is in flight for this session. */
let inFlight = false;

/** Normalize model output into a picker-friendly title, or undefined if unusable. */
export function sanitizeName(raw: string): string | undefined {
  let name = raw.trim();
  // Models love wrapping answers in quotes or markdown despite instructions.
  name = name.replace(/^[ "'`*_<]+/, "").replace(/[ "'`*_>]+$/, "");
  name = name.replace(/\s+/g, " ").trim();
  name = name.replace(/[.\s]+$/, "");
  if (name.length > NAME_CHAR_LIMIT) {
    name = name.slice(0, NAME_CHAR_LIMIT);
    const cut = name.lastIndexOf(" ");
    if (cut > NAME_CHAR_LIMIT / 2) name = name.slice(0, cut);
    name = name.replace(/[.,;:\s]+$/, "");
  }
  return name.length >= 2 ? name : undefined;
}

/** Ask the naming model for a title. Returns undefined on any failure. */
export async function generateName(
  ctx: any,
  prompt: string,
): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const model = ctx.modelRegistry.find(NAMING_PROVIDER, NAMING_MODEL);
    if (!model) return;

    const shown =
      prompt.length > INPUT_CHAR_LIMIT
        ? prompt.slice(0, INPUT_CHAR_LIMIT) + "\n[truncated]"
        : prompt;
    const context = {
      messages: [
        { role: "system", content: NAMING_PROMPT, timestamp: Date.now() },
        { role: "user", content: shown, timestamp: Date.now() },
      ],
    };

    let text = "";
    let timedOut = false;
    const readStream = async () => {
      const stream = ctx.modelRegistry.streamSimple(model, context, {
        maxTokens: NAMING_MAX_TOKENS,
        reasoning: "low",
      });
      for await (const ev of stream) {
        if (timedOut) break; // race lost: stop consuming the stream
        if (ev.type === "text_delta") {
          text += ev.delta;
          if (text.length >= 300) break;
        } else if (ev.type === "error") {
          throw new Error(ev.error?.errorMessage ?? "naming stream error");
        }
      }
    };
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error("naming timeout"));
      }, NAMING_TIMEOUT_MS);
    });
    await Promise.race([readStream(), timeout]);

    return sanitizeName(text);
  } catch {
    return; // silent give-up: session stays unnamed
  } finally {
    clearTimeout(timer);
  }
}

export default function (pi: ExtensionAPI) {
  pi.on("before_agent_start", async (event, ctx) => {
    if (inFlight) return;
    if (!event.prompt.trim()) return;
    if (pi.getSessionName()) return;

    // Only the session's first prompt: the user message is persisted
    // after this event, so zero user messages on the branch identifies it.
    const hasUserMessage = ctx.sessionManager
      .getBranch()
      .some(
        (entry) => entry.type === "message" && entry.message.role === "user",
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
        if (ctx.mode === "tui") ctx.ui.notify(`Session named: ${name}`, "info");
      })
      .finally(() => {
        inFlight = false;
      });
  });
}
