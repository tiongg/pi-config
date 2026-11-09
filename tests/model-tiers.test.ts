import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveModel } from '../extensions/lib/model-tiers.ts';

/** Context whose registry holds exactly `registered` (as "provider/id"). */
function ctxWith(
  active: { provider: string; id: string } | undefined,
  registered: string[],
) {
  const finds: string[] = [];
  return {
    finds,
    model: active,
    modelRegistry: {
      find: (provider: string, id: string) => {
        finds.push(`${provider}/${id}`);
        return registered.includes(`${provider}/${id}`)
          ? { provider, id }
          : undefined;
      },
    },
  } as any;
}

describe('resolveModel', () => {
  it("maps each tier to the active provider's model", () => {
    const ctx = ctxWith({ provider: 'anthropic', id: 'claude-opus-5-5' }, [
      'anthropic/claude-haiku-5-5',
      'anthropic/claude-sonnet-5-5',
      'anthropic/claude-opus-5-5',
    ]);
    assert.equal(resolveModel(ctx, 'fast')?.id, 'claude-haiku-5-5');
    assert.equal(resolveModel(ctx, 'normal')?.id, 'claude-sonnet-5-5');
    assert.equal(resolveModel(ctx, 'high')?.id, 'claude-opus-5-5');
  });

  it('maps zai tiers', () => {
    const ctx = ctxWith({ provider: 'zai', id: 'glm-5.3' }, [
      'zai/glm-5.3-flash',
      'zai/glm-5.3',
    ]);
    assert.equal(resolveModel(ctx, 'fast')?.id, 'glm-5.3-flash');
    assert.equal(resolveModel(ctx, 'high')?.id, 'glm-5.3');
  });

  it('falls back to the active model for an unknown provider', () => {
    const active = { provider: 'openrouter', id: 'some-model' };
    const ctx = ctxWith(active, []);
    assert.equal(resolveModel(ctx, 'fast'), active);
    assert.deepEqual(ctx.finds, []);
  });

  it('falls back to the active model when the mapped model is not registered', () => {
    const active = { provider: 'zai', id: 'glm-5.3' };
    const ctx = ctxWith(active, []);
    assert.equal(resolveModel(ctx, 'fast'), active);
    assert.deepEqual(ctx.finds, ['zai/glm-5.3-flash']);
  });

  it('tries the anthropic map when no model is active', () => {
    const ctx = ctxWith(undefined, ['anthropic/claude-haiku-5-5']);
    assert.equal(resolveModel(ctx, 'fast')?.id, 'claude-haiku-5-5');
  });

  it('returns undefined when nothing is available', () => {
    const ctx = ctxWith(undefined, []);
    assert.equal(resolveModel(ctx, 'fast'), undefined);
  });
});
