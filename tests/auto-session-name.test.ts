import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import ext, {
  generateName,
  sanitizeName,
} from '../extensions/auto-session-name/index.ts';
import { ctxWithStream, textDelta } from './helpers.ts';

type Handler = (event: any, ctx: any) => any;

function createNamingStub(
  opts: {
    initialName?: string;
    nameAfterStream?: string;
    switchSessionAfterTrigger?: boolean;
    mode?: string;
  } = {},
) {
  const handlers = new Map<string, Handler[]>();
  const state = {
    name: opts.initialName as string | undefined,
    sessionId: 's1',
    notified: [] as string[],
    named: undefined as string | undefined,
  };

  const pi = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    getSessionName: () => state.name,
    setSessionName: (name: string) => {
      state.named = name;
      state.name = name;
    },
  } as unknown as any;

  let streamStarted = false;
  const ctx = {
    mode: opts.mode ?? 'tui',
    sessionManager: {
      getBranch: () => [] as any[],
      getSessionId: () => {
        if (opts.switchSessionAfterTrigger && streamStarted) return 's2';
        return state.sessionId;
      },
    },
    modelRegistry: {
      find: () => ({ id: 'glm-5.3-flash' }),
      streamSimple: () => {
        streamStarted = true;
        return (async function* () {
          yield textDelta('"Fix auth token refresh"');
          if (opts.nameAfterStream) state.name = opts.nameAfterStream;
        })();
      },
    },
    ui: { notify: (msg: string) => void state.notified.push(msg) },
  };

  const dispatch = (prompt: string) =>
    Promise.all(
      (handlers.get('before_agent_start') ?? []).map((h) => h({ prompt }, ctx)),
    );

  return { pi, state, dispatch, ctx };
}

/** Let the fire-and-forget naming chain settle. */
const settle = () => new Promise((r) => setTimeout(r, 20));

describe('sanitizeName', () => {
  it('strips wrapping quotes, markdown, and trailing punctuation', () => {
    assert.equal(
      sanitizeName('"Fix auth token refresh"'),
      'Fix auth token refresh',
    );
    assert.equal(sanitizeName('`Add docker build`'), 'Add docker build');
    assert.equal(sanitizeName('**Refactor parser.**'), 'Refactor parser');
  });

  it('collapses whitespace onto one line', () => {
    assert.equal(
      sanitizeName('Fix\n  the   token\nrefresh '),
      'Fix the token refresh',
    );
  });

  it('truncates long titles at a word boundary', () => {
    const out = sanitizeName('word '.repeat(30).trim());
    assert.ok(out!.length <= 60);
    assert.ok(!out!.endsWith(' '));
  });

  it('rejects empty or too-short output', () => {
    assert.equal(sanitizeName(''), undefined);
    assert.equal(sanitizeName('   '), undefined);
    assert.equal(sanitizeName('"x"'), undefined);
  });
});

describe('generateName', () => {
  it('returns a sanitized title from the stream', async () => {
    const ctx = ctxWithStream([textDelta('"Write parser tests"')]);
    assert.equal(
      await generateName(ctx, 'please write tests for the parser'),
      'Write parser tests',
    );
  });

  it("uses the active provider's fast tier", async () => {
    const ctx = ctxWithStream([textDelta('Write parser tests')]);
    ctx.model = { provider: 'anthropic', id: 'claude-sonnet-5-5' };
    await generateName(ctx, 'please write tests for the parser');
    assert.deepEqual(ctx.finds, ['anthropic/claude-haiku-5-5']);
  });

  it('returns undefined when no model is available', async () => {
    const ctx = ctxWithStream([]);
    ctx.modelRegistry.find = () => undefined;
    assert.equal(await generateName(ctx, 'anything'), undefined);
  });

  it('returns undefined on stream errors', async () => {
    const ctx = ctxWithStream([
      { type: 'error', error: { errorMessage: 'boom' } },
    ]);
    assert.equal(await generateName(ctx, 'anything'), undefined);
  });
});

describe('before_agent_start handler', () => {
  it('names a fresh session and notifies in tui mode', async () => {
    const { pi, state, dispatch } = createNamingStub();
    ext(pi);
    await dispatch('please fix the auth token refresh bug');
    await settle();
    assert.equal(state.named, 'Fix auth token refresh');
    assert.deepEqual(state.notified, ['Session named: Fix auth token refresh']);
  });

  it('stays silent in non-tui modes', async () => {
    const { pi, state, dispatch } = createNamingStub({ mode: 'print' });
    ext(pi);
    await dispatch('please fix the auth token refresh bug');
    await settle();
    assert.equal(state.named, 'Fix auth token refresh');
    assert.deepEqual(state.notified, []);
  });

  it('skips sessions that already have a name', async () => {
    const { pi, state, dispatch } = createNamingStub({ initialName: 'Manual' });
    ext(pi);
    await dispatch('please fix the auth token refresh bug');
    await settle();
    assert.equal(state.named, undefined);
  });

  it('skips blank prompts', async () => {
    const { pi, state, dispatch } = createNamingStub();
    ext(pi);
    await dispatch('   ');
    await settle();
    assert.equal(state.named, undefined);
  });

  it('never overwrites a manual name that lands mid-flight', async () => {
    const { pi, state, dispatch } = createNamingStub({
      nameAfterStream: 'Manual',
    });
    ext(pi);
    await dispatch('please fix the auth token refresh bug');
    await settle();
    assert.equal(state.named, undefined);
  });

  it('discards the name when the session switched mid-flight', async () => {
    const { pi, state, dispatch } = createNamingStub({
      switchSessionAfterTrigger: true,
    });
    ext(pi);
    await dispatch('please fix the auth token refresh bug');
    await settle();
    assert.equal(state.named, undefined);
  });
});

describe('first-prompt detection', () => {
  it('skips sessions with prior user messages (resume/fork)', async () => {
    const handlers = new Map<string, Handler[]>();
    const pi = {
      on: (e: string, h: Handler) => handlers.set(e, [h]),
    } as unknown as any;
    let findCalls = 0;
    const ctx = {
      mode: 'tui',
      sessionManager: {
        getBranch: () => [{ type: 'message', message: { role: 'user' } }],
        getSessionId: () => 's1',
      },
      modelRegistry: {
        find: () => (findCalls++, {}),
        streamSimple: () => null,
      },
      ui: { notify: () => {} },
    };
    pi.getSessionName = () => undefined;
    pi.setSessionName = () => {
      throw new Error('must not be called');
    };
    ext(pi);
    await (handlers.get('before_agent_start') ?? [])[0](
      { prompt: 'second prompt' },
      ctx,
    );
    await settle();
    assert.equal(findCalls, 0);
  });
});
