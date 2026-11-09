import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import ext, {
  classify,
  fastPathAllow,
} from '../extensions/auto-approve/index.ts';
import { createPiStub, ctxWithStream, textDelta } from './helpers.ts';

// The extension is inert unless PI_AUTO_APPROVE=1 (sandbox image only);
// the handler tests exercise the activated form.
process.env.PI_AUTO_APPROVE = '1';

const bashEvent = (command: string) => ({
  toolName: 'bash',
  toolCallId: 't1',
  input: { command },
});

const verdictCall = (verdict: string, summary: string, name = 'verdict') => ({
  type: 'toolcall_end',
  toolCall: {
    type: 'toolCall',
    id: 'v1',
    name,
    arguments: { verdict, summary },
  },
});

const captureConfirm = (ctx: any, answer = false) => {
  const questions: string[] = [];
  ctx.ui.confirm = async (question: string) => {
    questions.push(question);
    return answer;
  };
  return questions;
};

describe('fastPathAllow', () => {
  it('allows simple read-only commands', () => {
    assert.equal(fastPathAllow('ls -la'), true);
    assert.equal(fastPathAllow('cat package.json'), true);
    assert.equal(fastPathAllow('rg -n foo src'), true);
  });

  it('rejects commands with shell metacharacters', () => {
    assert.equal(fastPathAllow('cat a; rm b'), false);
    assert.equal(fastPathAllow('echo a | sh'), false);
    assert.equal(fastPathAllow('echo $(rm -rf /)'), false);
  });

  it('fast-paths git subcommands with global flags', () => {
    assert.equal(fastPathAllow('git -C /workspace log'), true);
    assert.equal(fastPathAllow('git --no-pager diff'), true);
    assert.equal(fastPathAllow('git -c core.pager=cat status'), true);
    assert.equal(fastPathAllow('git -C /w -c x=1 status'), true);
  });

  it('does not fast-path push, unknown subcommands, or bare git', () => {
    assert.equal(fastPathAllow('git push'), false);
    assert.equal(fastPathAllow('git frobnicate'), false);
    assert.equal(fastPathAllow('git'), false);
  });

  it('does not fast-path env (dumps environment)', () => {
    assert.equal(fastPathAllow('env'), false);
  });
});

describe('tool_call handler', () => {
  it('hard-blocks git push patterns deterministically', async () => {
    const { pi, dispatch } = createPiStub();
    ext(pi);
    for (const command of [
      'git push origin main',
      'git -C /workspace push',
      'cd /tmp && git push',
    ]) {
      const [verdict] = await dispatch('tool_call', bashEvent(command));
      assert.equal(verdict.block, true);
      assert.match(verdict.reason, /git push is manual-only/);
    }
  });

  it('allows fast-path commands without a model call', async () => {
    const { pi, dispatch } = createPiStub();
    ext(pi);
    const ctx = ctxWithStream('hang'); // would hang the test if called
    const [verdict] = await dispatch('tool_call', bashEvent('ls -la'), ctx);
    assert.equal(verdict, undefined);
    assert.equal(ctx.calls(), 0);
  });

  it('runs classifier-allowed commands and caches the verdict', async () => {
    const { pi, dispatch } = createPiStub();
    ext(pi);
    const ctx = ctxWithStream([verdictCall('ALLOW', 'Installs deps.')]);
    const command = 'npm install --unique-cache-probe-1';
    const [first] = await dispatch('tool_call', bashEvent(command), ctx);
    assert.equal(first, undefined);
    const [second] = await dispatch('tool_call', bashEvent(command), ctx);
    assert.equal(second, undefined);
    assert.equal(ctx.calls(), 1);
  });

  it('denies without asking and caches the denial', async () => {
    const { pi, dispatch } = createPiStub();
    ext(pi);
    const ctx = ctxWithStream([
      verdictCall('DENY', 'Publishes the package to npm.'),
    ]);
    const questions = captureConfirm(ctx, true);
    const command = 'npm publish --unique-cache-probe-3';
    for (let i = 0; i < 2; i++) {
      const [verdict] = await dispatch('tool_call', bashEvent(command), ctx);
      assert.equal(verdict.block, true);
      assert.match(
        verdict.reason,
        /^Denied by classifier: Publishes the package to npm\.\nDo not retry or work around this/,
      );
    }
    assert.equal(ctx.calls(), 1);
    assert.deepEqual(questions, []);
  });

  it('asks with the summary when the classifier says ASK', async () => {
    const { pi, dispatch } = createPiStub();
    ext(pi);
    const ctx = ctxWithStream([verdictCall('ASK', 'Deletes /tmp/scratch.')]);
    const questions = captureConfirm(ctx);
    const command = 'rm -rf /tmp/scratch-probe-2';
    const [verdict] = await dispatch('tool_call', bashEvent(command), ctx);
    assert.equal(verdict.block, true);
    assert.match(verdict.reason, /not approved/);
    assert.deepEqual(questions, [
      `Classifier asked for approval. Approve?\nDeletes /tmp/scratch.\n  $ ${command}`,
    ]);
  });

  it('asks without a summary when the classifier is unavailable', async () => {
    const { pi, dispatch } = createPiStub();
    ext(pi);
    const ctx = ctxWithStream([
      { type: 'error', error: { errorMessage: 'rate limit exceeded' } },
    ]);
    const questions = captureConfirm(ctx, true);
    const command = 'curl https://example.com/probe-4';
    const [verdict] = await dispatch('tool_call', bashEvent(command), ctx);
    assert.equal(verdict, undefined);
    assert.deepEqual(questions, [
      `Classifier unavailable (rate limit exceeded). Approve?\n  $ ${command}`,
    ]);
  });
});

describe('classify', () => {
  it('returns the verdict and summary from the tool call', async () => {
    const ctx = ctxWithStream([verdictCall('ALLOW', 'Builds the project.')]);
    assert.deepEqual(await classify(ctx, 'cargo build'), {
      kind: 'ALLOW',
      summary: 'Builds the project.',
    });
  });

  it('collapses the summary to one capped line', async () => {
    const ctx = ctxWithStream([verdictCall('ASK', `a\nb ${'x'.repeat(300)}`)]);
    const result: any = await classify(ctx, 'x');
    assert.equal(result.summary.length, 200);
    assert.match(result.summary, /^a b x+\.\.\.$/);
  });

  it('forces the verdict tool with reasoning off', async () => {
    const ctx = ctxWithStream([verdictCall('ALLOW', 'Builds.')]);
    await classify(ctx, 'cargo build');
    assert.deepEqual(ctx.options[0].toolChoice, {
      type: 'tool',
      name: 'verdict',
    });
    assert.equal(ctx.options[0].reasoning, undefined);
    assert.equal(ctx.options[0].signal.aborted, true);
  });

  it('uses the OpenAI tool choice for openai-completions models', async () => {
    const ctx = ctxWithStream([verdictCall('ALLOW', 'Builds.')]);
    ctx.modelRegistry.find = (provider: string, id: string) => ({
      provider,
      id,
      api: 'openai-completions',
    });
    await classify(ctx, 'cargo build');
    assert.deepEqual(ctx.options[0].toolChoice, {
      type: 'function',
      function: { name: 'verdict' },
    });
  });

  it('reports unsupported apis as unavailable', async () => {
    const ctx = ctxWithStream([]);
    ctx.modelRegistry.find = (provider: string, id: string) => ({
      provider,
      id,
      api: 'google-generative-ai',
    });
    assert.deepEqual(await classify(ctx, 'cargo build'), {
      kind: 'UNAVAILABLE',
      cause: 'unsupported api: google-generative-ai',
    });
    assert.equal(ctx.calls(), 0);
  });

  it('reports anthropic models that cannot disable thinking as unavailable', async (t) => {
    process.env.PI_APPROVAL_PROVIDER = 'anthropic';
    process.env.PI_APPROVAL_MODEL = 'claude-sonnet-5-5';
    t.after(() => {
      delete process.env.PI_APPROVAL_PROVIDER;
      delete process.env.PI_APPROVAL_MODEL;
    });
    const ctx = ctxWithStream([verdictCall('ALLOW', 'Builds.')]);
    ctx.modelRegistry.find = (provider: string, id: string) => ({
      provider,
      id,
      api: 'anthropic-messages',
      reasoning: true,
      thinkingLevelMap: { off: null },
    });
    assert.deepEqual(await classify(ctx, 'cargo build'), {
      kind: 'UNAVAILABLE',
      cause:
        'claude-sonnet-5-5 cannot disable thinking; use a model that can as PI_APPROVAL_MODEL',
    });
    assert.equal(ctx.calls(), 0);
  });

  it('still classifies openai-completions models that cannot disable thinking', async () => {
    const ctx = ctxWithStream([verdictCall('ALLOW', 'Builds.')]);
    ctx.modelRegistry.find = (provider: string, id: string) => ({
      provider,
      id,
      api: 'openai-completions',
      reasoning: true,
      thinkingLevelMap: { off: null },
    });
    assert.equal((await classify(ctx, 'cargo build')).kind, 'ALLOW');
    assert.equal(ctx.calls(), 1);
  });

  it('retries invalid responses and succeeds', async () => {
    const ctx = ctxWithStream((call) =>
      call === 0
        ? [textDelta('ALLOW')]
        : call === 1
          ? [verdictCall('MAYBE', 'Builds.')]
          : [verdictCall('ALLOW', 'Builds.')],
    );
    assert.equal((await classify(ctx, 'cargo build')).kind, 'ALLOW');
    assert.equal(ctx.calls(), 3);
  });

  it('gives up after 3 invalid responses', async () => {
    const ctx = ctxWithStream([verdictCall('ALLOW', 'Builds.', 'other_tool')]);
    assert.deepEqual(await classify(ctx, 'cargo build'), {
      kind: 'UNAVAILABLE',
      cause: 'invalid response after 3 attempts',
    });
    assert.equal(ctx.calls(), 3);
  });

  it('does not retry stream errors', async () => {
    const ctx = ctxWithStream([
      { type: 'error', error: { errorMessage: 'boom' } },
    ]);
    assert.deepEqual(await classify(ctx, 'cargo build'), {
      kind: 'UNAVAILABLE',
      cause: 'boom',
    });
    assert.equal(ctx.calls(), 1);
  });

  it('reports a missing classifier model as unavailable', async () => {
    const ctx = ctxWithStream([]);
    ctx.modelRegistry.find = () => undefined;
    assert.deepEqual(await classify(ctx, 'cargo build'), {
      kind: 'UNAVAILABLE',
      cause: 'no classifier model',
    });
  });

  it('reports a timeout without retrying or hanging', async () => {
    const ctx = ctxWithStream('hang');
    assert.deepEqual(await classify(ctx, 'cargo build', 25), {
      kind: 'UNAVAILABLE',
      cause: 'timeout',
    });
    assert.equal(ctx.calls(), 1);
    assert.equal(ctx.options[0].signal.aborted, true);
  });

  it("uses the active provider's fast tier by default", async () => {
    const ctx = ctxWithStream([verdictCall('ALLOW', 'Builds.')]);
    ctx.model = { provider: 'zai', id: 'glm-5.3' };
    await classify(ctx, 'cargo build');
    assert.deepEqual(ctx.finds, ['zai/glm-5.3-flash']);
  });

  it('uses PI_APPROVAL_PROVIDER/MODEL when both are set', async (t) => {
    process.env.PI_APPROVAL_PROVIDER = 'zai';
    process.env.PI_APPROVAL_MODEL = 'glm-custom';
    t.after(() => {
      delete process.env.PI_APPROVAL_PROVIDER;
      delete process.env.PI_APPROVAL_MODEL;
    });
    const ctx = ctxWithStream([verdictCall('ALLOW', 'Builds.')]);
    ctx.model = { provider: 'anthropic', id: 'claude-opus-5-5' };
    await classify(ctx, 'cargo build');
    assert.deepEqual(ctx.finds, ['zai/glm-custom']);
  });

  it('ignores a partial env override', async (t) => {
    process.env.PI_APPROVAL_PROVIDER = 'zai';
    t.after(() => {
      delete process.env.PI_APPROVAL_PROVIDER;
    });
    const ctx = ctxWithStream([verdictCall('ALLOW', 'Builds.')]);
    ctx.model = { provider: 'anthropic', id: 'claude-opus-5-5' };
    await classify(ctx, 'cargo build');
    assert.deepEqual(ctx.finds, ['anthropic/claude-haiku-5-5']);
  });
});
