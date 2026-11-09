import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TelegramTransport } from '../extensions/telegram-remote/telegram.ts';

type ApiCall = { method: string; payload: Record<string, unknown> };

/**
 * A transport whose Bot API is mocked through a grammY transformer:
 * sendMessage succeeds with a canned message id; every other method is
 * recorded and returns an empty result. `fail` forces failures by method.
 */
function mockTransport(fail?: (method: string) => boolean) {
  const calls: ApiCall[] = [];
  const transport = new TelegramTransport({ botToken: '1:test', chatId: -100 });
  const bot = (
    transport as unknown as {
      bot: { api: { config: { use: (fn: unknown) => void } } };
    }
  ).bot;
  bot.api.config.use(
    (_prev: unknown, method: string, payload: Record<string, unknown>) => {
      calls.push({ method, payload });
      if (fail?.(method)) {
        return Promise.resolve({
          ok: false,
          error_code: 400,
          description: 'mock failure',
        });
      }
      return Promise.resolve({
        ok: true,
        result: method === 'sendMessage' ? { message_id: 42 } : {},
      });
    },
  );
  const sent = (m: string) => calls.filter((c) => c.method === m);
  return { transport, calls, sent };
}

const buttons = [
  { label: 'Allow', data: 'allow' },
  { label: 'Deny', data: 'deny' },
];

describe('TelegramTransport.askInTopic', () => {
  it('cancel() settles the ask as undefined, strips buttons, appends the note', async () => {
    const { transport, sent } = mockTransport();
    const ask = transport.askInTopic(7, '<b>q</b>', buttons, {
      timeoutMs: 60_000,
    });
    await Promise.resolve(); // let the mock send settle
    ask.cancel('<i>answered in the TUI</i>');
    assert.equal(await ask.result, undefined);
    assert.equal(sent('editMessageReplyMarkup').length, 1);
    const edit = sent('editMessageText')[0];
    assert.ok(edit);
    assert.equal(edit.payload.text, '<b>q</b>\n<i>answered in the TUI</i>');
    // A second cancel is a no-op.
    ask.cancel('again');
    assert.equal(sent('editMessageText').length, 1);
  });

  it('cancel() before the send completes still settles undefined and strips buttons', async () => {
    const { transport, sent } = mockTransport();
    const ask = transport.askInTopic(7, '<b>q</b>', buttons, {
      timeoutMs: 60_000,
    });
    ask.cancel(); // send still in flight
    assert.equal(await ask.result, undefined);
    assert.equal(sent('editMessageReplyMarkup').length, 1);
    assert.equal(sent('editMessageText').length, 0);
  });

  it('times out with "timeout" (deny) and strips buttons', async () => {
    const { transport, sent } = mockTransport();
    const ask = transport.askInTopic(7, '<b>q</b>', buttons, { timeoutMs: 10 });
    assert.equal(await ask.result, 'timeout');
    assert.equal(sent('editMessageReplyMarkup').length, 1);
  });

  it('resolves undefined when the message cannot be sent', async () => {
    const { transport } = mockTransport((method) => method === 'sendMessage');
    const ask = transport.askInTopic(7, '<b>q</b>', buttons, {
      timeoutMs: 60_000,
    });
    assert.equal(await ask.result, undefined);
  });

  it('resolves the tapped button via the callback handler', async () => {
    const { transport, calls } = mockTransport();
    const ask = transport.askInTopic(7, '<b>q</b>', buttons, {
      timeoutMs: 60_000,
      accept: (cb) => cb.fromUserId === 991,
    });
    await Promise.resolve(); // message registered
    const bot = (
      transport as unknown as {
        bot: {
          botInfo: unknown;
          handleUpdate: (u: unknown) => Promise<void>;
        };
      }
    ).bot;
    bot.botInfo = { id: 1, is_bot: true, first_name: 't', username: 't' };
    await bot.handleUpdate({
      update_id: 1,
      callback_query: {
        id: 'cq1',
        from: { id: 991, is_bot: false, first_name: 'u' },
        message: {
          message_id: 42,
          chat: { id: -100, type: 'supergroup' },
          date: 0,
          text: 'q',
        },
        data: 'allow',
      },
    });
    const outcome = await ask.result;
    assert.ok(outcome && outcome !== 'timeout' && outcome.data === 'allow');
    assert.ok(calls.some((c) => c.method === 'answerCallbackQuery'));
  });
});
