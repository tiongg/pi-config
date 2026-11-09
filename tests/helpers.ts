import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

type Handler = (event: any, ctx: any) => any;

export function createPiStub() {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, any>();
  const shortcuts = new Map<string, any>();
  const entries: Array<{ type: string; data: unknown }> = [];
  const pi = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {
        handlers.set(
          event,
          (handlers.get(event) ?? []).filter((h) => h !== handler),
        );
      };
    },
    registerCommand: (name: string, def: any) => void commands.set(name, def),
    registerShortcut: (key: string, def: any) => void shortcuts.set(key, def),
    registerToolRenderer: () => {},
    registerEntryRenderer: () => {},
    appendEntry: (type: string, data: unknown) =>
      void entries.push({ type, data }),
  } as unknown as ExtensionAPI;

  const dispatch = async (event: string, payload: unknown, ctx: any = {}) => {
    return Promise.all((handlers.get(event) ?? []).map((h) => h(payload, ctx)));
  };

  return { pi, commands, shortcuts, entries, dispatch };
}

/** Passthrough theme: rendered strings stay plain text, widths stay exact. */
export const plainTheme: any = { fg: (_color: string, text: string) => text };

/**
 * modelRegistry stub whose streamSimple replays `events`; "hang" never yields.
 * find() resolves any model and records each lookup as "provider/id".
 */
export function ctxWithStream(events: any[] | 'hang') {
  let calls = 0;
  const finds: string[] = [];
  return {
    calls: () => calls,
    finds,
    modelRegistry: {
      find: (provider: string, id: string) => {
        finds.push(`${provider}/${id}`);
        return { provider, id };
      },
      streamSimple: () => {
        calls++;
        return (async function* () {
          if (events === 'hang') await new Promise(() => {});
          for (const ev of events) yield ev;
        })();
      },
    },
    ui: { confirm: async () => false },
  } as any;
}

export const textDelta = (delta: string) => ({ type: 'text_delta', delta });
