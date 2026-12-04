import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectAgentForFile, detectAdapter, parseSession, peekSession } from '../src/adapters/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(__dirname, 'fixtures');

test('Claude Code adapter auto-detects, peeks metadata, and parses full JSONL stream', async () => {
  const file = path.join(FIXTURES, 'claude-sample.jsonl');
  assert.equal(await detectAgentForFile(file), 'claude');

  const peek = await peekSession(file);
  assert.equal(peek.agent, 'claude');
  assert.equal(peek.sessionId, '11111111-1111-4111-8111-111111111111');
  assert.equal(peek.model, 'claude-sonnet-4-5');
  assert.equal(peek.capabilities.forkTrim, true);

  const parsed = await parseSession(file);
  assert.equal(parsed.agent, 'claude');
  assert.equal(parsed.invalidLines, 0);
  assert.ok(parsed.events.some((e) => e.kind === 'thinking'));
  assert.ok(parsed.events.some((e) => e.kind === 'tool_output' && e.toolName === 'Bash' && e.tokens > 5000));
  assert.ok(parsed.compactions.length === 1);
  assert.deepEqual(parsed.modifiedFiles, ['src/orders.ts']);
  assert.ok(parsed.reportedUsage.inputTokens > 0);
});

test('Codex CLI adapter auto-detects and parses session_meta, response_item, compacted, and token records', async () => {
  const file = path.join(FIXTURES, 'codex-sample.jsonl');
  assert.equal(await detectAgentForFile(file), 'codex');

  const peek = await peekSession(file);
  assert.equal(peek.agent, 'codex');
  assert.equal(peek.sessionId, '22222222-2222-4222-8222-222222222222');
  assert.equal(peek.model, 'gpt-5-codex');
  assert.equal(peek.capabilities.forkTrim, true);

  const parsed = await parseSession(file);
  assert.equal(parsed.agent, 'codex');
  assert.equal(parsed.contextWindow, 272000);
  assert.ok(parsed.events.some((e) => e.kind === 'tool_output' && e.toolName === 'exec_command' && e.tokens > 5000));
  assert.ok(parsed.events.some((e) => e.kind === 'thinking'));
  assert.equal(parsed.compactions.length, 1);
  assert.equal(parsed.compactions[0].tokensBefore, 45200);
  assert.deepEqual(parsed.modifiedFiles, ['src/auth.ts']);
  assert.equal(parsed.reportedUsage.lastContextTokens, 18500);
});

test('Kiki wire.jsonl adapter parses loop events and explicitly disables forkTrim', async () => {
  const file = path.join(FIXTURES, 'kiki-wire-sample.jsonl');
  assert.equal(await detectAgentForFile(file), 'kiki');

  const parsed = await parseSession(file);
  assert.equal(parsed.agent, 'kiki');
  assert.equal(parsed.capabilities.forkTrim, false);
  assert.equal(parsed.capabilities.inPlaceTrim, false);
  assert.equal(parsed.capabilities.handoff, true);
  assert.equal(parsed.capabilities.archive, true);
  assert.match(parsed.capabilities.trimDisabledReason, /event-sourced/i);
  assert.equal(parsed.model, 'gemini-4-neon');
  assert.equal(parsed.compactions.length, 1);
  assert.equal(parsed.compactions[0].tokensBefore, 38000);
  assert.equal(parsed.compactions[0].tokensAfter, 2400);
  assert.deepEqual(parsed.modifiedFiles, ['src/queue.mjs']);
});

test('detectAdapter accurately identifies renamed Codex logs with 30KB and 80KB line-1 session_meta', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ctx-detect-'));
  try {
    for (const padBytes of [30_000, 80_000]) {
      const file = path.join(tmp, `copied-session-${padBytes}.jsonl`);
      const line1 = JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-05-12T10:00:00.000Z',
        payload: {
          id: '33333333-3333-4333-8333-333333333333',
          cwd: '/workspace/demo-big-meta',
          base_instructions: 'x'.repeat(padBytes)
        }
      });
      const line2 = JSON.stringify({
        type: 'response_item',
        timestamp: '2026-05-12T10:00:02.000Z',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }
      });
      await fs.promises.writeFile(file, `${line1}\n${line2}\n`, 'utf8');

      assert.equal(await detectAdapter(file), 'codex', `expected codex for ${padBytes}B session_meta`);
      assert.equal(await detectAgentForFile(file), 'codex');
    }
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});
