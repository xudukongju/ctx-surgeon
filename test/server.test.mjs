import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(__dirname, 'fixtures');
const BIN = path.join(__dirname, '..', 'bin', 'ctx-surgeon.mjs');

/**
 * Raw HTTP helper so tests can transmit arbitrary Host / Origin / Sec-Fetch-Site / Content-Type headers.
 */
function rawRequest({ port, method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test('Local HTTP server serves UI with injected CSRF token and executes allowlisted REST APIs', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ctx-surgeon-http-'));
  const sessionDir = path.join(tmp, 'sessions');
  await fs.promises.mkdir(sessionDir, { recursive: true });
  const claudeCopy = path.join(sessionDir, 'session-api.jsonl');
  await fs.promises.copyFile(path.join(FIXTURES, 'claude-sample.jsonl'), claudeCopy);

  const srv = await startServer({ port: 0, defaultDir: sessionDir, homeDir: tmp });
  try {
    // 1. Static HTML UI returns 200 with Cache-Control: no-store and injected meta token
    const uiRes = await rawRequest({
      port: srv.port,
      reqPath: '/',
      headers: { Host: `127.0.0.1:${srv.port}` }
    });
    assert.equal(uiRes.status, 200);
    assert.match(uiRes.headers['cache-control'] || '', /no-store/i);
    const tokenMatch = uiRes.text.match(/<meta name="ctx-surgeon-token" content="([0-9a-f]+)"/i);
    assert.ok(tokenMatch, 'index.html must include injected ctx-surgeon-token meta tag');
    const token = tokenMatch[1];

    const authHeaders = {
      Host: `127.0.0.1:${srv.port}`,
      'X-Ctx-Surgeon-Token': token,
      'Content-Type': 'application/json'
    };

    // 2. /api/sessions (no ?dir= needed; scans server-configured defaultDir)
    const listRes = await rawRequest({ port: srv.port, reqPath: '/api/sessions', headers: authHeaders });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.sessions.length, 1);

    // 3. /api/analyze
    const analyzeRes = await rawRequest({
      port: srv.port,
      reqPath: `/api/analyze?file=${encodeURIComponent(claudeCopy)}`,
      headers: authHeaders
    });
    assert.equal(analyzeRes.status, 200);
    const report = analyzeRes.json;
    assert.equal(report.meta.agent, 'claude');
    assert.ok(report.recommendedTrimIds.length >= 3);

    // 4. /api/preview-trim
    const previewRes = await rawRequest({
      port: srv.port,
      method: 'POST',
      reqPath: '/api/preview-trim',
      headers: authHeaders,
      body: JSON.stringify({ file: claudeCopy, ids: report.recommendedTrimIds })
    });
    assert.equal(previewRes.status, 200);
    assert.ok(previewRes.json.savedPct > 60);

    // 5. /api/fork (same-directory safe copy only)
    const forkRes = await rawRequest({
      port: srv.port,
      method: 'POST',
      reqPath: '/api/fork',
      headers: authHeaders,
      body: JSON.stringify({ file: claudeCopy, ids: report.recommendedTrimIds })
    });
    assert.equal(forkRes.status, 200);
    assert.equal(forkRes.json.validated, true);
    assert.ok(fs.existsSync(forkRes.json.destPath));
    assert.equal(path.dirname(fs.realpathSync(forkRes.json.destPath)), fs.realpathSync(sessionDir));

    // 6. /api/handoff
    const handoffRes = await rawRequest({
      port: srv.port,
      method: 'POST',
      reqPath: '/api/handoff',
      headers: authHeaders,
      body: JSON.stringify({ file: claudeCopy, to: 'codex' })
    });
    assert.equal(handoffRes.status, 200);
    assert.equal(handoffRes.json.target, 'codex');
    assert.match(handoffRes.json.content, /## 1\. Goal/);

    // 7. /api/archive (writes strictly to server-configured archive root)
    const archiveRes = await rawRequest({
      port: srv.port,
      method: 'POST',
      reqPath: '/api/archive',
      headers: authHeaders,
      body: JSON.stringify({ file: claudeCopy })
    });
    assert.equal(archiveRes.status, 200);
    assert.ok(fs.existsSync(archiveRes.json.archivePath));
    assert.ok(fs.realpathSync(archiveRes.json.archivePath).startsWith(fs.realpathSync(tmp)));

    // 8. Built-in demo endpoint
    const demoRes = await rawRequest({
      port: srv.port,
      reqPath: '/api/analyze?demo=1',
      headers: authHeaders
    });
    assert.equal(demoRes.status, 200);
    assert.equal(demoRes.json.meta.sessionId, 'demo-orders-n-plus-one');
    assert.equal(demoRes.json.cacheAutopsy.turnCount, 12);

    // 9. /api/preflight (authorized workspace root + noHome=1)
    await fs.promises.writeFile(path.join(sessionDir, 'CLAUDE.md'), '# Project Rule\nTest rule.\n', 'utf8');
    const preflightRes = await rawRequest({
      port: srv.port,
      reqPath: `/api/preflight?dir=${encodeURIComponent(sessionDir)}&noHome=1`,
      headers: authHeaders
    });
    assert.equal(preflightRes.status, 200);
    assert.equal(preflightRes.json.includeHome, false);
    assert.equal(preflightRes.json.totals.instructionFilesCount, 1);

    // 10. /api/report (demo + allowlisted session)
    const reportDemoRes = await rawRequest({
      port: srv.port,
      method: 'POST',
      reqPath: '/api/report',
      headers: authHeaders,
      body: JSON.stringify({ demo: true, anonymize: true })
    });
    assert.equal(reportDemoRes.status, 200);
    assert.equal(/<script\b/i.test(reportDemoRes.json.html), false);
    assert.match(reportDemoRes.json.html, /ctx-surgeon · Session Autopsy Card/);

    const reportFileRes = await rawRequest({
      port: srv.port,
      method: 'POST',
      reqPath: '/api/report',
      headers: authHeaders,
      body: JSON.stringify({ file: claudeCopy, anonymize: true })
    });
    assert.equal(reportFileRes.status, 200);
    assert.equal(reportFileRes.json.stats.anonymized, true);
  } finally {
    await srv.close();
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test('HTTP security negative tests block Host spoofing, cross-site Origin/Sec-Fetch-Site, CSRF, text/plain, path traversal, and client write overrides', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ctx-surgeon-sec-'));
  const allowedDir = path.join(tmp, 'allowed');
  const outsideDir = path.join(tmp, 'outside');
  await fs.promises.mkdir(allowedDir, { recursive: true });
  await fs.promises.mkdir(outsideDir, { recursive: true });

  const allowedFile = path.join(allowedDir, 'good.jsonl');
  const outsideFile = path.join(outsideDir, 'secret.jsonl');
  const nonJsonlFile = path.join(allowedDir, 'notes.txt');
  const symlinkEscape = path.join(allowedDir, 'escape.jsonl');
  await fs.promises.copyFile(path.join(FIXTURES, 'claude-sample.jsonl'), allowedFile);
  await fs.promises.copyFile(path.join(FIXTURES, 'claude-sample.jsonl'), outsideFile);
  await fs.promises.writeFile(nonJsonlFile, 'private text', 'utf8');
  let hasFileSymlink = false;
  try {
    await fs.promises.symlink(outsideFile, symlinkEscape);
    hasFileSymlink = true;
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }

  const originalAllowedBytes = await fs.promises.readFile(allowedFile);
  const srv = await startServer({ port: 0, defaultDir: allowedDir, homeDir: tmp });

  try {
    // Extract real token via valid loopback request
    const uiRes = await rawRequest({ port: srv.port, reqPath: '/', headers: { Host: `127.0.0.1:${srv.port}` } });
    assert.equal(uiRes.status, 200);
    const token = uiRes.text.match(/<meta name="ctx-surgeon-token" content="([0-9a-f]+)"/i)[1];
    const goodHost = `127.0.0.1:${srv.port}`;

    // 1. Forged Host header -> 403 on both UI and API
    const badHostUi = await rawRequest({ port: srv.port, reqPath: '/', headers: { Host: 'evil.example.com' } });
    assert.equal(badHostUi.status, 403);
    const badHostApi = await rawRequest({
      port: srv.port,
      reqPath: '/api/sessions',
      headers: { Host: 'evil.example.com', 'X-Ctx-Surgeon-Token': token }
    });
    assert.equal(badHostApi.status, 403);

    // 2. Cross-site Origin -> 403
    const badOrigin = await rawRequest({
      port: srv.port,
      reqPath: '/api/sessions',
      headers: { Host: goodHost, Origin: 'https://evil.example.com', 'X-Ctx-Surgeon-Token': token }
    });
    assert.equal(badOrigin.status, 403);

    // 3. Sec-Fetch-Site: cross-site -> 403
    const crossSite = await rawRequest({
      port: srv.port,
      reqPath: '/',
      headers: { Host: goodHost, 'Sec-Fetch-Site': 'cross-site' }
    });
    assert.equal(crossSite.status, 403);

    // 4. Missing or invalid X-Ctx-Surgeon-Token -> 403
    const noToken = await rawRequest({ port: srv.port, reqPath: '/api/sessions', headers: { Host: goodHost } });
    assert.equal(noToken.status, 403);
    const wrongToken = await rawRequest({
      port: srv.port,
      reqPath: '/api/sessions',
      headers: { Host: goodHost, 'X-Ctx-Surgeon-Token': '0'.repeat(48) }
    });
    assert.equal(wrongToken.status, 403);

    // 5. POST /api/fork with Content-Type: text/plain -> 403
    const textPlainPost = await rawRequest({
      port: srv.port,
      method: 'POST',
      reqPath: '/api/fork',
      headers: { Host: goodHost, 'X-Ctx-Surgeon-Token': token, 'Content-Type': 'text/plain' },
      body: JSON.stringify({ file: allowedFile })
    });
    assert.equal(textPlainPost.status, 403);

    // 6. Client ?dir= on /api/sessions -> 403
    const clientDirRes = await rawRequest({
      port: srv.port,
      reqPath: `/api/sessions?dir=${encodeURIComponent(outsideDir)}`,
      headers: { Host: goodHost, 'X-Ctx-Surgeon-Token': token }
    });
    assert.equal(clientDirRes.status, 403);

    // 7. Out-of-allowlist file, non-.jsonl file, and symlink escape -> 403
    const badFilePaths = hasFileSymlink
      ? [outsideFile, nonJsonlFile, symlinkEscape]
      : [outsideFile, nonJsonlFile];
    for (const badPath of badFilePaths) {
      const r = await rawRequest({
        port: srv.port,
        reqPath: `/api/analyze?file=${encodeURIComponent(badPath)}`,
        headers: { Host: goodHost, 'X-Ctx-Surgeon-Token': token }
      });
      assert.equal(r.status, 403, `expected 403 for ${badPath}`);
    }

    // 8. Client outPath and inPlace on /api/fork -> 403 and no arbitrary write / no in-place overwrite
    const evilOut = path.join(outsideDir, 'pwned.jsonl');
    const forkOutRes = await rawRequest({
      port: srv.port,
      method: 'POST',
      reqPath: '/api/fork',
      headers: { Host: goodHost, 'X-Ctx-Surgeon-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: allowedFile, outPath: evilOut })
    });
    assert.equal(forkOutRes.status, 403);
    assert.equal(fs.existsSync(evilOut), false);

    const forkInPlaceRes = await rawRequest({
      port: srv.port,
      method: 'POST',
      reqPath: '/api/fork',
      headers: { Host: goodHost, 'X-Ctx-Surgeon-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: allowedFile, inPlace: true })
    });
    assert.equal(forkInPlaceRes.status, 403);
    assert.ok(originalAllowedBytes.equals(await fs.promises.readFile(allowedFile)));

    // 9. Client archiveDir on /api/archive -> 403 and no write to arbitrary directory
    const evilArchive = path.join(outsideDir, 'evil-archives');
    const archiveOverrideRes = await rawRequest({
      port: srv.port,
      method: 'POST',
      reqPath: '/api/archive',
      headers: { Host: goodHost, 'X-Ctx-Surgeon-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: allowedFile, archiveDir: evilArchive })
    });
    assert.equal(archiveOverrideRes.status, 403);
    assert.equal(fs.existsSync(evilArchive), false);

    // 10. /api/preflight security: out-of-bounds dir, symlink dir escape, missing token -> 403
    const symlinkDirEscape = path.join(allowedDir, 'escape-dir');
    let hasDirSymlink = false;
    try {
      await fs.promises.symlink(outsideDir, symlinkDirEscape, process.platform === 'win32' ? 'junction' : 'dir');
      hasDirSymlink = true;
    } catch (err) {
      if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
    }
    const badDirs = hasDirSymlink
      ? [outsideDir, '/etc', symlinkDirEscape]
      : [outsideDir, '/etc'];
    for (const badDir of badDirs) {
      const pfBad = await rawRequest({
        port: srv.port,
        reqPath: `/api/preflight?dir=${encodeURIComponent(badDir)}&noHome=1`,
        headers: { Host: goodHost, 'X-Ctx-Surgeon-Token': token }
      });
      assert.equal(pfBad.status, 403, `expected 403 for preflight dir ${badDir}`);
    }
    const pfNoToken = await rawRequest({
      port: srv.port,
      reqPath: '/api/preflight?noHome=1',
      headers: { Host: goodHost }
    });
    assert.equal(pfNoToken.status, 403);

    // 11. /api/report security: out-of-allowlist file and text/plain Content-Type -> 403
    const reportOutside = await rawRequest({
      port: srv.port,
      method: 'POST',
      reqPath: '/api/report',
      headers: { Host: goodHost, 'X-Ctx-Surgeon-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: outsideFile })
    });
    assert.equal(reportOutside.status, 403);

    const reportTextPlain = await rawRequest({
      port: srv.port,
      method: 'POST',
      reqPath: '/api/report',
      headers: { Host: goodHost, 'X-Ctx-Surgeon-Token': token, 'Content-Type': 'text/plain' },
      body: JSON.stringify({ demo: true })
    });
    assert.equal(reportTextPlain.status, 403);
  } finally {
    await srv.close();
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test('CLI commands execute end-to-end (scan, inspect, trim --dry-run, handoff)', async () => {
  const { stdout: inspectOut } = await execFileAsync(process.execPath, [
    BIN, 'inspect', path.join(FIXTURES, 'codex-sample.jsonl'), '--json'
  ]);
  const parsed = JSON.parse(inspectOut);
  assert.equal(parsed.meta.agent, 'codex');
  assert.ok(parsed.bloat.giantToolOutputs.length >= 1);

  const { stdout: trimOut } = await execFileAsync(process.execPath, [
    BIN, 'trim', path.join(FIXTURES, 'claude-sample.jsonl'), '--gt', '5000', '--dedupe-reads', '--dry-run', '--json'
  ]);
  const trimParsed = JSON.parse(trimOut);
  assert.equal(trimParsed.dryRun, true);
  assert.ok(trimParsed.simulation.savedPct > 60);

  const { stdout: handoffOut } = await execFileAsync(process.execPath, [
    BIN, 'handoff', path.join(FIXTURES, 'kiki-wire-sample.jsonl'), '--to', 'markdown'
  ]);
  assert.match(handoffOut, /# Session Handoff Pack/);

  // v0.2 CLI commands: cache, preflight --no-home, report --out
  const { stdout: cacheOut } = await execFileAsync(process.execPath, [
    BIN, 'cache', path.join(FIXTURES, 'codex-sample.jsonl'), '--json'
  ]);
  const cacheParsed = JSON.parse(cacheOut);
  assert.equal(cacheParsed.meta.agent, 'codex');
  assert.ok('cacheAutopsy' in cacheParsed);

  const tmpCli = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ctx-cli-v02-'));
  try {
    await fs.promises.writeFile(path.join(tmpCli, 'AGENTS.md'), '# Test Agents\nRule 1.\n', 'utf8');
    const { stdout: preflightOut } = await execFileAsync(process.execPath, [
      BIN, 'preflight', tmpCli, '--no-home', '--json'
    ]);
    const pfParsed = JSON.parse(preflightOut);
    assert.equal(pfParsed.includeHome, false);
    assert.equal(pfParsed.totals.instructionFilesCount, 1);

    const outHtml = path.join(tmpCli, 'autopsy.html');
    await execFileAsync(process.execPath, [
      BIN, 'report', path.join(FIXTURES, 'claude-sample.jsonl'), '--out', outHtml
    ]);
    const htmlContent = await fs.promises.readFile(outHtml, 'utf8');
    assert.match(htmlContent, /<!doctype html>/i);
    assert.equal(/<script\b/i.test(htmlContent), false);
  } finally {
    await fs.promises.rm(tmpCli, { recursive: true, force: true });
  }
});
