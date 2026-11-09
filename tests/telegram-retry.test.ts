import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
// Deep path as a relative file import: bare "grammy" does not resolve from
// tests/ (it is hoisted into extensions/node_modules, not the repo root) and
// package exports block deep specifiers.
// Default-interop destructure because mod.js re-exports via defineProperty.
import grammy from '../extensions/node_modules/grammy/out/mod.js';
import { TelegramTransport } from '../extensions/telegram-remote/telegram.ts';

const { HttpError } = grammy;

type ApiCall = { method: string };

/**
 * A transport whose Bot API is mocked through a grammY transformer.
 * `fail` decides per call (by method and attempt count) whether to force
 * a network-level failure (HttpError, fetch never reached Telegram) or an
 * API-level one ({ ok: false }, grammy turns it into GrammyError).
 */
function mockTransport(
  fail?: (method: string, attempt: number) => 'network' | 'api' | undefined,
  onError?: (err: Error) => void,
) {
  const calls: ApiCall[] = [];
  const transport = new TelegramTransport({
    botToken: '1:test',
    chatId: -100,
    onError,
    retry: { baseMs: 1, maxMs: 2 },
  });
  const bot = (
    transport as unknown as {
      bot: { api: { config: { use: (fn: unknown) => void } } };
    }
  ).bot;
  const attempts = new Map<string, number>();
  bot.api.config.use((_prev: unknown, method: string) => {
    const attempt = (attempts.get(method) ?? 0) + 1;
    attempts.set(method, attempt);
    calls.push({ method });
    const mode = fail?.(method, attempt);
    if (mode === 'network') {
      return Promise.reject(
        new HttpError(
          `Network request for '${method}' failed!`,
          new Error('fetch failed'),
        ),
      );
    }
    if (mode === 'api') {
      return Promise.resolve({
        ok: false,
        error_code: 400,
        description: 'mock failure',
      });
    }
    return Promise.resolve({ ok: true, result: { message_id: 42 } });
  });
  return { transport, calls, attempts: (m: string) => attempts.get(m) ?? 0 };
}

describe('TelegramTransport retry profiles', () => {
  it('rides out network failures with extra attempts, then delivers', async () => {
    // Two consecutive network blips; defaults give 5 extra attempts.
    const { transport, attempts } = mockTransport((method, attempt) =>
      method === 'sendMessage' && attempt <= 2 ? 'network' : undefined,
    );
    await transport.sendToTopic(7, 'hello');
    assert.equal(attempts('sendMessage'), 3);
  });

  it('gives network failures more attempts than API failures', async () => {
    const errors: Error[] = [];
    const network = mockTransport(
      () => 'network',
      (e) => errors.push(e),
    );
    await network.transport.sendToTopic(7, 'hello');
    // 1 initial + 5 network retries.
    assert.equal(network.attempts('sendMessage'), 6);

    const api = mockTransport(
      () => 'api',
      (e) => errors.push(e),
    );
    await api.transport.sendToTopic(7, 'hello');
    // 1 initial + 2 API retries.
    assert.equal(api.attempts('sendMessage'), 3);
    assert.ok(errors.every((e) => /sendMessage/.test(e.message)));
  });

  it('reports through onError once network retries are exhausted', async () => {
    const reported: Error[] = [];
    const { transport } = mockTransport(
      () => 'network',
      (e) => reported.push(e),
    );
    await transport.sendToTopic(7, 'hello');
    assert.equal(reported.length, 1);
    assert.match(
      reported[0].message,
      /Network request for 'sendMessage' failed/,
    );
  });

  it('keeps the API-error path at linear backoff timings (ask send)', async () => {
    const { transport } = mockTransport((method) =>
      method === 'sendMessage' ? 'api' : undefined,
    );
    const ask = transport.askInTopic(
      7,
      '<b>q</b>',
      [{ label: 'A', data: 'a' }],
      {
        timeoutMs: 60_000,
      },
    );
    assert.equal(await ask.result, undefined);
  });
});
