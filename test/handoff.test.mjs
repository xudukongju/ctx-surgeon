import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateHandoffPack } from '../src/engine/handoff.mjs';
import { redactSecretsWithReport } from '../src/utils/redact.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(__dirname, 'fixtures');

test('Handoff Pack supports claude, codex, and markdown targets with required structured sections', async () => {
  const claudeFixture = path.join(FIXTURES, 'claude-sample.jsonl');

  for (const target of ['claude', 'codex', 'markdown']) {
    const pack = await generateHandoffPack(claudeFixture, { to: target });
    assert.equal(pack.target, target);
    assert.match(pack.content, /## 1\. Goal/);
    assert.match(pack.content, /## 2\. Workspace & Modified Files/);
    assert.match(pack.content, /## 3\. Key Decisions & Constraints/);
    assert.match(pack.content, /## 4\. Open Issues/);
    assert.match(pack.content, /## 5\. Selected High-Signal Context/);
    assert.match(pack.content, /src\/orders\.ts/);

    // Must NOT leak dummy secrets from fixture
    assert.doesNotMatch(pack.content, /sk-ant-demoFAKEKEY/);
    assert.doesNotMatch(pack.content, /demo_secret_cookie_12345/);
    assert.ok(pack.stats.compressionPct > 70, `expected >70% compression, got ${pack.stats.compressionPct}%`);
  }

  const claudeTarget = await generateHandoffPack(claudeFixture, { to: 'claude' });
  assert.match(claudeTarget.content, /<session_handoff/);
  assert.match(claudeTarget.content, /<\/session_handoff>/);
});

test('Handoff Pack redacts JWT and Bearer secrets from Codex sessions and works on Kiki sessions', async () => {
  const codexPack = await generateHandoffPack(path.join(FIXTURES, 'codex-sample.jsonl'), { to: 'claude' });
  assert.doesNotMatch(codexPack.content, /eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9/);
  assert.match(codexPack.content, /\[REDACTED:(?:JWT|BEARER_TOKEN)\]/);

  const kikiPack = await generateHandoffPack(path.join(FIXTURES, 'kiki-wire-sample.jsonl'), { to: 'codex' });
  assert.equal(kikiPack.sourceAgent, 'kiki');
  assert.match(kikiPack.content, /src\/queue\.mjs/);
  assert.match(kikiPack.content, /30s/);
});

test('redactSecretsWithReport catches API keys, GitHub tokens, AWS keys, JWTs, cookies, and private keys', () => {
  const sample = [
    'ANTHROPIC=sk-ant-api03-FAKEVALUE1234567890abcdef12345',
    'GH=ghp_1234567890abcdefghijklmnopQRSTUV',
    'AWS=AKIAIOSFODNN7EXAMPLE',
    'Cookie: sid=super_secret_cookie_value; theme=dark',
    '-----BEGIN RSA PRIVATE KEY-----\nFAKEKEYBODY\n-----END RSA PRIVATE KEY-----'
  ].join('\n');

  const res = redactSecretsWithReport(sample);
  assert.ok(res.redactions >= 5);
  assert.doesNotMatch(res.text, /FAKEVALUE1234567890/);
  assert.doesNotMatch(res.text, /ghp_1234567890/);
  assert.doesNotMatch(res.text, /AKIAIOSFODNN7EXAMPLE/);
  assert.doesNotMatch(res.text, /super_secret_cookie_value/);
  assert.doesNotMatch(res.text, /FAKEKEYBODY/);
});
