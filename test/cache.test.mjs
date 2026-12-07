import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyzeCacheCliffs, lookupReferencePricing } from '../src/engine/cache.mjs';
import { parseCodexSession } from '../src/adapters/codex.mjs';
import { parseKikiSession } from '../src/adapters/kiki.mjs';
import { parseClaudeSession } from '../src/adapters/claude.mjs';
import { buildDemoReport } from '../src/utils/demo.mjs';

test('analyzeCacheCliffs detects all 5 root-cause classes strictly from observable evidence', () => {
  const t0 = Date.parse('2026-12-01T10:00:00Z');
  const iso = (secOffset) => new Date(t0 + secOffset * 1000).toISOString();

  const turns = [
    // T1: cold build
    { turnIndex: 1, timestamp: iso(0), model: 'claude-sonnet-4-5', uncachedInput: 500, cacheCreation: 20000, cacheRead: 0, output: 300 },
    // T2: warm hit (95%)
    { turnIndex: 2, timestamp: iso(30), model: 'claude-sonnet-4-5', uncachedInput: 500, cacheCreation: 500, cacheRead: 20000, output: 400 },
    // T3: TTL_GAP_5M (>300s, <=3600s) -> cold drop
    { turnIndex: 3, timestamp: iso(30 + 480), model: 'claude-sonnet-4-5', uncachedInput: 600, cacheCreation: 21000, cacheRead: 0, output: 400 },
    // T4: warm hit again
    { turnIndex: 4, timestamp: iso(540), model: 'claude-sonnet-4-5', uncachedInput: 400, cacheCreation: 600, cacheRead: 21600, output: 300 },
    // T5: TTL_GAP_1H (>3600s) -> cold drop
    { turnIndex: 5, timestamp: iso(540 + 4200), model: 'claude-sonnet-4-5', uncachedInput: 500, cacheCreation: 22000, cacheRead: 0, output: 300 },
    // T6: warm hit again
    { turnIndex: 6, timestamp: iso(4770), model: 'claude-sonnet-4-5', uncachedInput: 400, cacheCreation: 500, cacheRead: 22500, output: 300 },
    // T7: MODEL_SWITCH -> cold drop within 20s
    { turnIndex: 7, timestamp: iso(4790), model: 'claude-opus-4-5', uncachedInput: 500, cacheCreation: 23000, cacheRead: 0, output: 300 },
    // T8: warm hit on opus
    { turnIndex: 8, timestamp: iso(4820), model: 'claude-opus-4-5', uncachedInput: 400, cacheCreation: 600, cacheRead: 23500, output: 300 },
    // T9: COMPACTION_RESET -> takes precedence even if gap is large
    { turnIndex: 9, timestamp: iso(4820 + 600), model: 'claude-opus-4-5', uncachedInput: 500, cacheCreation: 12000, cacheRead: 0, output: 300, hadCompactionBefore: true },
    // T10: warm hit post-compaction
    { turnIndex: 10, timestamp: iso(5450), model: 'claude-opus-4-5', uncachedInput: 300, cacheCreation: 400, cacheRead: 12500, output: 300 },
    // T11: UNEXPLAINED_PREFIX_BREAK (same model, no compaction, 35s gap)
    { turnIndex: 11, timestamp: iso(5485), model: 'claude-opus-4-5', uncachedInput: 400, cacheCreation: 13000, cacheRead: 0, output: 300 }
  ];

  const result = analyzeCacheCliffs(turns);
  assert.equal(result.hasUsageData, true);
  assert.equal(result.turnCount, 11);
  assert.equal(result.cliffs.length, 5);

  assert.deepEqual(
    result.cliffs.map((c) => c.cause),
    ['TTL_GAP_5M', 'TTL_GAP_1H', 'MODEL_SWITCH', 'COMPACTION_RESET', 'UNEXPLAINED_PREFIX_BREAK']
  );

  // Known public models compute non-null estimated USD
  assert.ok(result.cliffs.every((c) => typeof c.estimatedExtraUsd === 'number' && c.estimatedExtraUsd > 0));
  assert.ok(result.summary.totalEstimatedExtraUsd > 0);
  assert.equal(result.summary.usdPartial, false);
});

test('analyzeCacheCliffs does NOT false-positive on pure append of a giant tool output when warm prefix still hits', () => {
  const turns = [
    // T1: warm 20k cache read
    { turnIndex: 1, timestamp: '2026-12-01T10:00:00Z', model: 'claude-sonnet-4-5', uncachedInput: 500, cacheCreation: 500, cacheRead: 20000, output: 300 },
    // T2: huge 40k new tool output appended, so hitRatePct drops from 95.2% to 33.1%,
    // BUT cacheRead is STILL 20,000 (>= 75% of prior 20,000) — prefix did NOT break!
    { turnIndex: 2, timestamp: '2026-12-01T10:00:25Z', model: 'claude-sonnet-4-5', uncachedInput: 400, cacheCreation: 40000, cacheRead: 20000, output: 300 }
  ];

  const result = analyzeCacheCliffs(turns);
  assert.equal(result.cliffs.length, 0);
  assert.equal(result.turns[1].isCliff, false);
});

test('analyzeCacheCliffs returns null USD for unknown/custom/internal models without guessing prices', () => {
  assert.equal(lookupReferencePricing('my-internal-llm-v9'), null);
  assert.equal(lookupReferencePricing('gpt-6.2-sol'), null);
  assert.ok(lookupReferencePricing('claude-sonnet-4-5-20250929'));
  assert.ok(lookupReferencePricing('openai/gpt-5.1-codex'));

  const turns = [
    { turnIndex: 1, timestamp: '2026-12-01T10:00:00Z', model: 'my-private-model-v3', uncachedInput: 200, cacheCreation: 0, cacheRead: 18000, output: 200 },
    { turnIndex: 2, timestamp: '2026-12-01T10:08:00Z', model: 'my-private-model-v3', uncachedInput: 19000, cacheCreation: 0, cacheRead: 0, output: 200 }
  ];

  const result = analyzeCacheCliffs(turns);
  assert.equal(result.cliffs.length, 1);
  assert.equal(result.cliffs[0].cause, 'TTL_GAP_5M');
  assert.equal(result.cliffs[0].estimatedExtraUsd, null);
  assert.equal(result.summary.totalEstimatedExtraUsd, null);
});

test('Codex adapter extracts per-turn usage from token_usage_record and last_token_usage (never cumulative totals) and deduplicates heartbeats', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ctx-codex-cache-'));
  const file = path.join(tmp, 'rollout-cache.jsonl');
  const lines = [
    JSON.stringify({ timestamp: '2026-12-01T10:00:00Z', type: 'session_meta', payload: { id: 'codex-cache-1', cwd: '/tmp/app' } }),
    JSON.stringify({ timestamp: '2026-12-01T10:00:01Z', type: 'turn_context', payload: { model: 'gpt-5-codex' } }),
    // Per-turn token_usage_record: input_tokens (22000) includes cached_input_tokens (20000) => uncached = 2000
    JSON.stringify({
      timestamp: '2026-12-01T10:00:10Z',
      type: 'token_usage_record',
      payload: {
        model: 'gpt-5-codex',
        usage: { input_tokens: 22000, cached_input_tokens: 20000, output_tokens: 400 }
      }
    }),
    // Duplicate token_count right after token_usage_record (should be deduped!)
    JSON.stringify({
      timestamp: '2026-12-01T10:00:10.500Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 22000, cached_input_tokens: 20000, output_tokens: 400 },
          total_token_usage: { input_tokens: 22000, cached_input_tokens: 20000, output_tokens: 400 }
        }
      }
    }),
    // Heartbeat token_count with identical total_token_usage (should be deduped!)
    JSON.stringify({
      timestamp: '2026-12-01T10:00:12Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 22000, cached_input_tokens: 20000, output_tokens: 400 },
          total_token_usage: { input_tokens: 22000, cached_input_tokens: 20000, output_tokens: 400 }
        }
      }
    }),
    // Compaction event before next turn
    JSON.stringify({ timestamp: '2026-12-01T10:01:00Z', type: 'compacted', payload: { summary: 'compacted' } }),
    // Next turn only via event_msg:token_count where total_token_usage is 100k+ cumulative, last_token_usage is 15000
    JSON.stringify({
      timestamp: '2026-12-01T10:01:20Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 15000, cached_input_tokens: 0, output_tokens: 500 },
          total_token_usage: { input_tokens: 137000, cached_input_tokens: 20000, output_tokens: 900 }
        }
      }
    })
  ];
  await fs.promises.writeFile(file, lines.join('\n') + '\n', 'utf8');

  try {
    const parsed = await parseCodexSession(file);
    assert.equal(parsed.usageTurns.length, 2, 'must deduplicate mirrored token_count and unchanged heartbeats');
    assert.equal(parsed.usageTurns[0].uncachedInput, 2000);
    assert.equal(parsed.usageTurns[0].cacheRead, 20000);
    assert.equal(parsed.usageTurns[1].uncachedInput, 15000, 'must use last_token_usage, never cumulative 137000');
    assert.equal(parsed.usageTurns[1].hadCompactionBefore, true);

    const cache = analyzeCacheCliffs(parsed);
    assert.equal(cache.cliffs.length, 1);
    assert.equal(cache.cliffs[0].cause, 'COMPACTION_RESET');
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test('Kiki adapter handles both camelCase usage.record and snake_case StatusUpdate with compaction & model switches', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ctx-kiki-cache-'));
  const file = path.join(tmp, 'wire.jsonl');
  const lines = [
    JSON.stringify({ type: 'metadata', session_id: 'kiki-cache-1', cwd: '/tmp/kiki' }),
    JSON.stringify({ timestamp: 1764583200, message: { type: 'profile.bind', payload: { model: 'claude-sonnet-4-5' } } }),
    JSON.stringify({
      timestamp: 1764583210,
      message: {
        type: 'usage.record',
        payload: {
          model: 'claude-sonnet-4-5',
          usage: { inputOther: 500, inputCacheRead: 24000, inputCacheCreation: 500, output: 300 }
        }
      }
    }),
    JSON.stringify({
      timestamp: 1764583240,
      message: {
        type: 'agent.model_switch',
        payload: { to_model: 'claude-opus-4-5' }
      }
    }),
    JSON.stringify({
      timestamp: 1764583250,
      message: {
        type: 'StatusUpdate',
        payload: {
          token_usage: { input_other: 600, input_cache_read: 0, input_cache_creation: 25000, output: 400 }
        }
      }
    })
  ];
  await fs.promises.writeFile(file, lines.join('\n') + '\n', 'utf8');

  try {
    const parsed = await parseKikiSession(file);
    assert.equal(parsed.usageTurns.length, 2);
    assert.equal(parsed.usageTurns[0].cacheRead, 24000);
    assert.equal(parsed.usageTurns[1].model, 'claude-opus-4-5');
    assert.equal(parsed.usageTurns[1].cacheCreation, 25000);

    const cache = analyzeCacheCliffs(parsed);
    assert.equal(cache.cliffs.length, 1);
    assert.equal(cache.cliffs[0].cause, 'MODEL_SWITCH');
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test('Claude adapter deduplicates streaming usage chunks sharing message.id and tracks compact_boundary', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ctx-claude-cache-'));
  const file = path.join(tmp, 'session.jsonl');
  const lines = [
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-01T10:00:00Z',
      message: {
        id: 'msg_1',
        model: 'claude-sonnet-4-5',
        content: [{ type: 'thinking', thinking: 'plan' }],
        usage: { input_tokens: 400, cache_read_input_tokens: 18000, cache_creation_input_tokens: 600, output_tokens: 10 }
      }
    }),
    // Second streaming chunk for same msg_1 with higher output_tokens
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-01T10:00:02Z',
      message: {
        id: 'msg_1',
        model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'Done.' }],
        usage: { input_tokens: 400, cache_read_input_tokens: 18000, cache_creation_input_tokens: 600, output_tokens: 240 }
      }
    }),
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', timestamp: '2026-12-01T10:01:00Z', content: 'compacted' }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-01T10:01:10Z',
      message: {
        id: 'msg_2',
        model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'Continuing.' }],
        usage: { input_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 12000, output_tokens: 180 }
      }
    })
  ];
  await fs.promises.writeFile(file, lines.join('\n') + '\n', 'utf8');

  try {
    const parsed = await parseClaudeSession(file);
    assert.equal(parsed.usageTurns.length, 2);
    assert.equal(parsed.usageTurns[0].output, 240);
    assert.equal(parsed.usageTurns[0].hasThinking, true);
    assert.equal(parsed.usageTurns[1].hadCompactionBefore, true);

    const cache = analyzeCacheCliffs(parsed);
    assert.equal(cache.cliffs.length, 1);
    assert.equal(cache.cliffs[0].cause, 'COMPACTION_RESET');
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test('Demo session ships 12 realistic cache usage turns including TTL_GAP_5M, UNEXPLAINED_PREFIX_BREAK, and COMPACTION_RESET', async () => {
  const demo = await buildDemoReport();
  assert.equal(demo.cacheAutopsy.hasUsageData, true);
  assert.equal(demo.cacheAutopsy.turnCount, 12);
  const causes = demo.cacheAutopsy.cliffs.map((c) => c.cause);
  assert.ok(causes.includes('TTL_GAP_5M'));
  assert.ok(causes.includes('UNEXPLAINED_PREFIX_BREAK'));
  assert.ok(causes.includes('COMPACTION_RESET'));
  assert.ok(demo.cacheAutopsy.summary.totalEstimatedExtraUsd > 0);
});
