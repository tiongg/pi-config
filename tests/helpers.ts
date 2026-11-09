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

type StreamEvents = any[] | 'hang';

/**
 * modelRegistry stub whose streamSimple replays `events` (or `events(call)`
 * per call, 0-based); "hang" never yields. find() resolves any model as an
 * anthropic-messages model and records each lookup as "provider/id".
 */
export function ctxWithStream(
  events: StreamEvents | ((call: number) => StreamEvents),
) {
  let calls = 0;
  const finds: string[] = [];
  const options: any[] = [];
  return {
    calls: () => calls,
    finds,
    options,
    modelRegistry: {
      find: (provider: string, id: string) => {
        finds.push(`${provider}/${id}`);
        return { provider, id, api: 'anthropic-messages' };
      },
      streamSimple: (_model: any, _context: any, opts: any) => {
        const current = typeof events === 'function' ? events(calls) : events;
        calls++;
        options.push(opts);
        return (async function* () {
          if (current === 'hang') await new Promise(() => {});
          for (const ev of current) yield ev;
        })();
      },
    },
    ui: { confirm: async () => false },
  } as any;
}

export const textDelta = (delta: string) => ({ type: 'text_delta', delta });
