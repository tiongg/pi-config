import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Handler = (event: any, ctx: any) => any;

/**
 * Recording stub for ExtensionAPI: captures registrations so tests can
 * dispatch synthetic events and inspect what the extension registered.
 */
export function createPiStub() {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, any>();
  const entries: Array<{ type: string; data: unknown }> = [];
  const pi = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {
        handlers.set(event, (handlers.get(event) ?? []).filter((h) => h !== handler));
      };
    },
    registerCommand: (name: string, def: any) => void commands.set(name, def),
    registerToolRenderer: () => {},
    registerEntryRenderer: () => {},
    appendEntry: (type: string, data: unknown) => void entries.push({ type, data }),
  } as unknown as ExtensionAPI;

  const dispatch = async (event: string, payload: unknown, ctx: any = {}) => {
    return Promise.all((handlers.get(event) ?? []).map((h) => h(payload, ctx)));
  };

  return { pi, commands, entries, dispatch };
}

/** Passthrough theme: rendered strings stay plain text, widths stay exact. */
export const plainTheme: any = { fg: (_color: string, text: string) => text };

/** modelRegistry stub whose streamSimple replays `events`; "hang" never yields. */
export function ctxWithStream(events: any[] | "hang") {
  let calls = 0;
  return {
    calls: () => calls,
    modelRegistry: {
      find: () => ({ id: "glm-test-flash" }),
      streamSimple: () => {
        calls++;
        return (async function* () {
          if (events === "hang") await new Promise(() => {});
          for (const ev of events) yield ev;
        })();
      },
    },
    ui: { confirm: async () => false },
  } as any;
}

export const textDelta = (delta: string) => ({ type: "text_delta", delta });
