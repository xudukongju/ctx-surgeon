import test from 'node:test';
import assert from 'node:assert/strict';
import { generateHtmlReport } from '../src/engine/report.mjs';
import { buildDemoReport } from '../src/utils/demo.mjs';

test('generateHtmlReport produces an offline, script-free, anonymized HTML autopsy card with zero raw prose', async () => {
  const demo = await buildDemoReport();
  // Inject private sensitive fields to verify anonymization & non-export of raw conversation text
  demo.meta.cwd = '/Users/alice_secret_user/corp/top-secret-repo';
  demo.meta.filePath = '/Users/alice_secret_user/.claude/projects/corp/12345678-aaaa-bbbb-cccc-1234567890ef.jsonl';
  demo.capabilities.demo = false;
  demo.bloat.giantToolOutputs[0].preview = 'PRIVATE_PROSE_DO_NOT_EXPORT sk-ant-api03-1234567890abcdefghij alice@corp.example';
  demo.bloat.giantToolOutputs[0].filePaths = ['/Users/alice_secret_user/corp/top-secret-repo/src/billing/invoice.ts'];

  const { html, stats } = generateHtmlReport(demo, { anonymize: true });
  assert.equal(stats.anonymized, true);
  assert.ok(stats.bytes > 2000);

  // Offline & zero-script invariants
  assert.equal(/<script\b/i.test(html), false, 'HTML report must contain zero <script> tags');
  assert.equal(/<(?:link|img|iframe|object|embed)\b[^>]+https?:\/\//i.test(html), false, 'HTML report must load zero external assets');
  assert.equal(/url\(\s*['"]?https?:\/\//i.test(html), false, 'CSS must not fetch remote fonts or images');
  assert.match(html, /<svg\b/);

  // Anonymization invariants: no raw prose, no OS username, no raw secret/email
  assert.equal(html.includes('PRIVATE_PROSE_DO_NOT_EXPORT'), false);
  assert.equal(html.includes('alice_secret_user'), false);
  assert.equal(html.includes('sk-ant-api03-'), false);
  assert.equal(html.includes('alice@corp.example'), false);
  assert.match(html, /Anonymized · No Prose Exported/);
});

test('generateHtmlReport strictly escapes malicious XSS payloads across model, tool, file, and session fields', () => {
  const xssPayload = '"><script>alert("xss")</script><img src=x onerror=alert(1)>';
  const syntheticReport = {
    meta: {
      agent: 'claude',
      sessionId: xssPayload,
      filePath: `/tmp/${xssPayload}.jsonl`,
      fileSize: 4096,
      cwd: `/Users/dev/${xssPayload}`,
      model: xssPayload,
      eventCount: 2
    },
    capabilities: { forkTrim: true },
    totals: {
      tokens: 12000,
      toolOutputSharePct: 80,
      recommendedSavings: 8000,
      recommendedSavingsPct: 66.7
    },
    bloat: {
      giantToolOutputs: [
        {
          id: 'L2:B0',
          toolName: xssPayload,
          tokens: 8000,
          filePaths: [`/Users/dev/project/${xssPayload}.ts`],
          preview: xssPayload
        }
      ],
      repeatedFileReads: [
        {
          filePath: `/Users/dev/project/${xssPayload}.ts`,
          readCount: 3,
          wastedTokens: 2000
        }
      ],
      cliffs: []
    },
    timeline: [
      { kind: 'tool_output', tokens: 8000, flags: ['giant_tool_output'] }
    ],
    cacheAutopsy: {
      hasUsageData: true,
      turnCount: 2,
      totals: {
        cacheRead: 10000,
        cacheCreation: 12000,
        uncachedInput: 500,
        totalInput: 22500,
        peakCacheRead: 10000,
        overallHitRatePct: 44.4
      },
      cliffs: [
        {
          turnIndex: 2,
          lineNumber: 4,
          cause: 'MODEL_SWITCH',
          causeLabel: 'Model Switch',
          prevModel: xssPayload,
          model: 'claude-opus-4-5',
          prevHitRatePct: 95,
          hitRatePct: 0,
          extraUncachedTokens: 10000,
          estimatedExtraUsd: 0.05
        }
      ],
      summary: {
        cliffCount: 1,
        totalExtraTokens: 10000,
        totalEstimatedExtraUsd: 0.05
      },
      turns: [
        { turnIndex: 1, hitRatePct: 95, cacheRead: 10000, totalInput: 10500, isCliff: false },
        { turnIndex: 2, hitRatePct: 0, cacheRead: 0, totalInput: 12000, isCliff: true, cliffCause: 'MODEL_SWITCH' }
      ]
    }
  };

  const { html: anonHtml } = generateHtmlReport(syntheticReport, { anonymize: true });
  const { html: fullHtml } = generateHtmlReport(syntheticReport, { anonymize: false });

  for (const out of [anonHtml, fullHtml]) {
    assert.equal(out.includes('<script>alert("xss")</script>'), false, 'raw <script> must be escaped');
    assert.equal(out.includes('<img src=x onerror=alert(1)>'), false, 'raw <img onerror> must be escaped');
    assert.equal(/<script\b/i.test(out), false);
    assert.match(out, /&lt;script&gt;alert\(&quot;xss&quot;\)&lt;\/script&gt;/);
  }
});
