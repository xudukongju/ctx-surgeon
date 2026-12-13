import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { discoverSessions, getDefaultAgentRoots } from './discovery.mjs';
import { analyzeSession, simulateTrim } from './engine/analyzer.mjs';
import { scanTurn0Preflight } from './engine/preflight.mjs';
import { generateHtmlReport } from './engine/report.mjs';
import { generateMarkdownReport } from './engine/markdown-report.mjs';
import { summarizeFleet } from './engine/fleet.mjs';
import { forkCleanSession, archiveSnapshot } from './engine/surgeon.mjs';
import { generateHandoffPack } from './engine/handoff.mjs';
import { buildDemoReport } from './utils/demo.mjs';

const SERVER_VERSION = '0.3.0';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = fs.realpathSync(path.join(__dirname, 'ui'));

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8'
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * Canonicalize a directory path resolving symlinks on the deepest existing ancestor
 * (handles macOS /var -> /private/var even when leaf directories do not yet exist).
 * @param {string} rawDir
 * @returns {string}
 */
function canonicalizePath(rawDir) {
  const abs = path.resolve(rawDir);
  try {
    return fs.realpathSync(abs);
  } catch {
    // Walk upward until we hit an existing ancestor to resolve symlinks cleanly
    const parts = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      parts.unshift(path.basename(cur));
      cur = parent;
      try {
        const realBase = fs.realpathSync(cur);
        return path.join(realBase, ...parts);
      } catch {
        // Keep walking up
      }
    }
  }
}

/**
 * Build the canonicalized allowlist of local session root directories.
 * @param {{ defaultDir?: string, extraDirs?: string[], homeDir?: string }} options
 * @returns {string[]}
 */
function buildAllowedRoots(options = {}) {
  const roots = new Set();
  const agentRoots = getDefaultAgentRoots(options.homeDir || os.homedir());
  for (const list of Object.values(agentRoots)) {
    for (const dir of list) roots.add(canonicalizePath(dir));
  }
  if (options.defaultDir) {
    roots.add(canonicalizePath(options.defaultDir));
  }
  if (Array.isArray(options.extraDirs)) {
    for (const dir of options.extraDirs) {
      if (typeof dir === 'string' && dir.trim()) {
        roots.add(canonicalizePath(dir));
      }
    }
  }
  return [...roots];
}

/**
 * Check whether a canonical path is strictly inside one of the allowed roots.
 * @param {string} targetPath
 * @param {string[]} allowedRoots
 * @returns {boolean}
 */
function isWithinAllowedRoots(targetPath, allowedRoots) {
  const isWin = process.platform === 'win32';
  const normTarget = isWin ? targetPath.toLowerCase() : targetPath;
  for (const root of allowedRoots) {
    const normRoot = isWin ? root.toLowerCase() : root;
    const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
    if (normTarget.startsWith(prefix)) return true;
  }
  return false;
}

function isSameOrWithinRoots(targetPath, allowedRoots) {
  const isWin = process.platform === 'win32';
  const normTarget = isWin ? targetPath.toLowerCase() : targetPath;
  for (const root of allowedRoots) {
    const normRoot = isWin ? root.toLowerCase() : root;
    if (normTarget === normRoot) return true;
    const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
    if (normTarget.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Validate a directory path for GET /api/preflight against pre-authorized workspace roots.
 * Prevents arbitrary filesystem probing and symlink escapes.
 */
function validateAllowedPreflightDir(rawDir, preflightRoots, defaultDir) {
  if (rawDir === null || rawDir === undefined || rawDir === '') {
    return defaultDir;
  }
  if (typeof rawDir !== 'string' || !rawDir.trim() || rawDir.includes('\0')) {
    throw new HttpError(400, 'Invalid "dir" parameter.');
  }

  const candidateAbs = path.resolve(rawDir);
  const candidateCanonical = canonicalizePath(candidateAbs);
  if (!isSameOrWithinRoots(candidateCanonical, preflightRoots)) {
    throw new HttpError(403, 'Forbidden: directory is outside authorized workspace roots.');
  }

  let realDir;
  try {
    realDir = fs.realpathSync(candidateAbs);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new HttpError(404, 'Target directory not found.');
    }
    throw new HttpError(403, 'Forbidden: unable to resolve directory.');
  }

  if (!isSameOrWithinRoots(realDir, preflightRoots)) {
    throw new HttpError(403, 'Forbidden: resolved directory escapes authorized workspace roots.');
  }

  const st = fs.statSync(realDir);
  if (!st.isDirectory()) {
    throw new HttpError(403, 'Forbidden: target path is not a directory.');
  }

  return realDir;
}

/**
 * Validate a client-supplied session file path against the server root allowlist.
 * Resolves symlinks with fs.realpathSync to block symlink escapes, and enforces .jsonl suffix.
 * Always returns 403 for paths outside the allowlist (avoiding file-existence oracles).
 *
 * @param {unknown} rawFilePath
 * @param {string[]} allowedRoots
 * @returns {string}
 */
function validateAllowedSessionFile(rawFilePath, allowedRoots) {
  if (typeof rawFilePath !== 'string' || !rawFilePath.trim() || rawFilePath.includes('\0')) {
    throw new HttpError(400, 'Missing or invalid "file" parameter.');
  }

  const candidateAbs = path.resolve(rawFilePath);
  const candidateCanonical = canonicalizePath(candidateAbs);

  // Check allowlist BEFORE exposing ENOENT to prevent filesystem probing outside roots
  if (!isWithinAllowedRoots(candidateCanonical, allowedRoots)) {
    throw new HttpError(403, 'Forbidden: file path is outside allowed session directories.');
  }

  if (!candidateCanonical.toLowerCase().endsWith('.jsonl')) {
    throw new HttpError(403, 'Forbidden: only .jsonl session files may be accessed.');
  }

  let realPath;
  try {
    realPath = fs.realpathSync(candidateAbs);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new HttpError(404, 'Session file not found.');
    }
    throw new HttpError(403, 'Forbidden: unable to resolve session file.');
  }

  // Re-verify post-realpath in case of symlink escape or extension swap
  if (!isWithinAllowedRoots(realPath, allowedRoots) || !realPath.toLowerCase().endsWith('.jsonl')) {
    throw new HttpError(403, 'Forbidden: resolved session path is outside allowed directories.');
  }

  const st = fs.statSync(realPath);
  if (!st.isFile()) {
    throw new HttpError(403, 'Forbidden: target path is not a regular file.');
  }

  return realPath;
}

/**
 * Constant-time token comparison.
 * @param {string} provided
 * @param {string} expected
 * @returns {boolean}
 */
function verifyTokenConstantTime(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Enforce strict loopback Host, Origin, and Sec-Fetch-Site validation on every request.
 * @param {http.IncomingMessage} req
 * @param {number} actualPort
 */
function assertLoopbackHeaders(req, actualPort) {
  const host = String(req.headers.host || '').trim().toLowerCase();
  const allowedHosts = new Set([
    `127.0.0.1:${actualPort}`,
    `localhost:${actualPort}`,
    `[::1]:${actualPort}`
  ]);
  if (!host || !allowedHosts.has(host)) {
    throw new HttpError(403, 'Forbidden: invalid Host header.');
  }

  const origin = req.headers.origin;
  if (origin !== undefined) {
    const normOrigin = String(origin).trim().toLowerCase();
    const allowedOrigins = new Set([
      `http://127.0.0.1:${actualPort}`,
      `http://localhost:${actualPort}`,
      `http://[::1]:${actualPort}`
    ]);
    if (!allowedOrigins.has(normOrigin)) {
      throw new HttpError(403, 'Forbidden: invalid Origin header.');
    }
  }

  const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    throw new HttpError(403, 'Forbidden: cross-site requests are blocked.');
  }
}

/**
 * Simple bounded LRU cache for parsed reports so UI preview-trim & handoff calls are instant
 * without re-streaming 150MB files on every checkbox click.
 */
class ReportCache {
  constructor(maxEntries = 4) {
    this.maxEntries = maxEntries;
    this.map = new Map();
  }

  async get(filePath, gt) {
    if (filePath === 'demo' || filePath === 'demo://orders-n-plus-one-session.jsonl') {
      return buildDemoReport();
    }
    const resolved = path.resolve(filePath);
    const stat = await fs.promises.stat(resolved);
    const key = `${resolved}::${stat.mtimeMs}::${stat.size}::${gt || 5000}`;
    if (this.map.has(key)) {
      const val = this.map.get(key);
      this.map.delete(key);
      this.map.set(key, val);
      return val;
    }
    const report = await analyzeSession(resolved, { giantThreshold: gt });
    this.map.set(key, report);
    if (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
    return report;
  }
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY'
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 2 * 1024 * 1024) {
      throw new HttpError(413, 'Request payload too large');
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Malformed JSON request body.');
  }
}

/**
 * Create the local 127.0.0.1 HTTP server for ctx-surgeon with defense-in-depth security.
 * @param {{
 *   defaultDir?: string,
 *   extraDirs?: string[],
 *   homeDir?: string,
 *   archiveDir?: string,
 *   sessionToken?: string
 * }} [options]
 */
export function createAppServer(options = {}) {
  const cache = new ReportCache(4);
  const sessionToken = options.sessionToken || crypto.randomBytes(24).toString('hex');
  const allowedRoots = buildAllowedRoots(options);
  const defaultPreflightDir = canonicalizePath(options.workspaceDir || options.defaultDir || process.cwd());
  const preflightRoots = [...new Set([
    defaultPreflightDir,
    ...(options.defaultDir ? [canonicalizePath(options.defaultDir)] : []),
    ...(Array.isArray(options.extraDirs) ? options.extraDirs.filter((d) => typeof d === 'string' && d.trim()).map(canonicalizePath) : [])
  ])];
  const serverArchiveDir = options.archiveDir
    ? path.resolve(options.archiveDir)
    : (options.homeDir ? path.join(options.homeDir, '.ctx-surgeon', 'archives') : undefined);

  const server = http.createServer(async (req, res) => {
    try {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : 0;
      if (actualPort > 0) {
        assertLoopbackHeaders(req, actualPort);
      }

      const url = new URL(req.url || '/', `http://127.0.0.1:${actualPort || 4318}`);
      const pathname = url.pathname;
      const method = (req.method || 'GET').toUpperCase();

      // --- API routes: require per-session CSRF token (+ JSON Content-Type on POST) ---
      if (pathname.startsWith('/api/')) {
        const providedToken = req.headers['x-ctx-surgeon-token'];
        if (!verifyTokenConstantTime(String(providedToken || ''), sessionToken)) {
          throw new HttpError(403, 'Forbidden: missing or invalid X-Ctx-Surgeon-Token.');
        }

        if (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') {
          const contentType = String(req.headers['content-type'] || '').trim().toLowerCase();
          if (!contentType.startsWith('application/json')) {
            throw new HttpError(403, 'Forbidden: Content-Type must be application/json.');
          }
        }

        if (pathname === '/api/health' && method === 'GET') {
          return sendJson(res, 200, { ok: true, service: 'ctx-surgeon', version: SERVER_VERSION });
        }

        if (pathname === '/api/preflight' && method === 'GET') {
          const rawDir = url.searchParams.get('dir');
          const safeDir = validateAllowedPreflightDir(rawDir, preflightRoots, defaultPreflightDir);
          const noHomeParam = url.searchParams.get('noHome') === '1' || url.searchParams.get('includeHome') === 'false';
          const includeHome = noHomeParam ? false : (options.preflightIncludeHome !== false);
          const preflight = scanTurn0Preflight(safeDir, {
            includeHome,
            homeDir: options.homeDir
          });
          return sendJson(res, 200, preflight);
        }

        if (pathname === '/api/sessions' && method === 'GET') {
          if (url.searchParams.has('dir')) {
            throw new HttpError(403, 'Forbidden: client-controlled "dir" parameter is disabled over HTTP.');
          }
          const agent = url.searchParams.get('agent') || 'all';
          const limit = Number(url.searchParams.get('limit')) || 40;
          const sort = url.searchParams.get('sort') || 'mtime';
          const includeSubagents = url.searchParams.get('includeSubagents') === '1' || url.searchParams.get('includeSubagents') === 'true';
          const result = await discoverSessions({
            agent,
            limit,
            sort,
            includeSubagents,
            dir: options.defaultDir || undefined,
            homeDir: options.homeDir
          });
          return sendJson(res, 200, result);
        }

        if (pathname === '/api/summary' && method === 'GET') {
          if (url.searchParams.has('dir')) {
            throw new HttpError(403, 'Forbidden: client-controlled "dir" parameter is disabled over HTTP.');
          }
          const daysRaw = Number(url.searchParams.get('days'));
          const days = Number.isFinite(daysRaw) && daysRaw > 0 ? Math.min(daysRaw, 365) : 7;
          const agent = url.searchParams.get('agent') || 'all';
          const limitRaw = Number(url.searchParams.get('limit'));
          const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 500) : 200;
          const summary = await summarizeFleet({
            days,
            agent,
            limit,
            dir: options.defaultDir || undefined,
            homeDir: options.homeDir
          });
          return sendJson(res, 200, summary);
        }

        if ((pathname === '/api/analyze' || pathname === '/api/inspect') && (method === 'GET' || method === 'POST')) {
          const body = method === 'POST' ? await readJsonBody(req) : {};
          const isDemo = url.searchParams.get('demo') === '1' || body.demo === true;
          const rawFile = isDemo ? 'demo' : (url.searchParams.get('file') || body.file);
          const gt = Number(url.searchParams.get('gt') || body.gt) || 5000;
          const safeFile = isDemo ? 'demo' : validateAllowedSessionFile(rawFile, allowedRoots);
          const report = await cache.get(safeFile, gt);
          return sendJson(res, 200, report);
        }

        if (pathname === '/api/preview-trim' && method === 'POST') {
          const body = await readJsonBody(req);
          const isDemo = body.demo === true || body.file === 'demo';
          const safeFile = isDemo ? 'demo' : validateAllowedSessionFile(body.file, allowedRoots);
          const report = await cache.get(safeFile, body.gt);
          const sim = simulateTrim(report, body.ids || []);
          return sendJson(res, 200, sim);
        }

        if (pathname === '/api/fork' && method === 'POST') {
          const body = await readJsonBody(req);
          if ('outPath' in body || 'inPlace' in body) {
            throw new HttpError(403, 'Forbidden: outPath and inPlace are not permitted over HTTP API.');
          }
          if (body.demo || body.file === 'demo' || body.file === 'demo://orders-n-plus-one-session.jsonl') {
            const demoReport = await buildDemoReport();
            const sim = simulateTrim(demoReport, body.ids || demoReport.recommendedTrimIds);
            return sendJson(res, 200, {
              mode: 'fork',
              demo: true,
              dryRun: true,
              agent: 'claude',
              destPath: '~/.claude/projects/acme-commerce-api/demo-clean-fork.jsonl',
              trimmedCount: sim.selectedCount,
              validated: true,
              simulation: sim
            });
          }
          const safeFile = validateAllowedSessionFile(body.file, allowedRoots);
          const report = await cache.get(safeFile, body.gt);
          const result = await forkCleanSession(safeFile, {
            ids: body.ids,
            gt: body.gt,
            dedupeReads: Boolean(body.dedupeReads),
            dryRun: Boolean(body.dryRun),
            report
          });
          return sendJson(res, 200, result);
        }

        if (pathname === '/api/handoff' && method === 'POST') {
          const body = await readJsonBody(req);
          const isDemo = body.demo === true || body.file === 'demo';
          const safeFile = isDemo ? 'demo' : validateAllowedSessionFile(body.file, allowedRoots);
          const report = await cache.get(safeFile, body.gt);
          const pack = await generateHandoffPack(report, {
            to: body.to || 'markdown',
            selectedIds: body.ids
          });
          return sendJson(res, 200, pack);
        }

        if (pathname === '/api/report' && method === 'POST') {
          const body = await readJsonBody(req);
          const isDemo = body.demo === true || body.file === 'demo' || body.file === 'demo://orders-n-plus-one-session.jsonl';
          const safeFile = isDemo ? 'demo' : validateAllowedSessionFile(body.file, allowedRoots);
          const report = await cache.get(safeFile, body.gt);
          const anonymize = body.anonymize !== false;
          const format = String(body.format || 'html').toLowerCase();
          if (format !== 'html' && format !== 'md' && format !== 'markdown') {
            throw new HttpError(400, 'Invalid "format" parameter. Use "html" or "md".');
          }
          const baseSlug = isDemo
            ? 'demo-orders-n-plus-one'
            : String(report.meta.agent || 'session') + '-autopsy';
          if (format === 'md' || format === 'markdown') {
            const md = generateMarkdownReport(report, { anonymize });
            return sendJson(res, 200, {
              format: 'md',
              markdown: md.markdown,
              filename: `${baseSlug}${anonymize ? '-anonymized' : ''}.md`,
              stats: md.stats
            });
          }
          const card = generateHtmlReport(report, { anonymize });
          return sendJson(res, 200, {
            format: 'html',
            html: card.html,
            filename: `${baseSlug}${anonymize ? '-anonymized' : ''}.html`,
            stats: card.stats
          });
        }

        if (pathname === '/api/archive' && method === 'POST') {
          const body = await readJsonBody(req);
          if ('archiveDir' in body) {
            throw new HttpError(403, 'Forbidden: custom archiveDir is not permitted over HTTP API.');
          }
          if (body.demo || body.file === 'demo' || body.file === 'demo://orders-n-plus-one-session.jsonl') {
            return sendJson(res, 200, {
              demo: true,
              agent: 'claude',
              archivePath: '~/.ctx-surgeon/archives/claude/demo-orders-n-plus-one.jsonl',
              bytes: 294410,
              sha256: 'demo-checksum-preview-only'
            });
          }
          const safeFile = validateAllowedSessionFile(body.file, allowedRoots);
          const report = await cache.get(safeFile, body.gt);
          const result = await archiveSnapshot(safeFile, {
            archiveDir: serverArchiveDir,
            report
          });
          return sendJson(res, 200, result);
        }

        return sendJson(res, 404, { error: 'Not Found' });
      }

      // --- Static UI files ---
      const safeRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      if (safeRel.includes('..') || safeRel.includes('\0')) {
        throw new HttpError(403, 'Forbidden');
      }
      const targetPath = path.resolve(UI_DIR, safeRel);
      if (!targetPath.startsWith(UI_DIR + path.sep)) {
        throw new HttpError(403, 'Forbidden');
      }

      if (fs.existsSync(targetPath) && fs.statSync(targetPath).isFile()) {
        const ext = path.extname(targetPath);
        if (safeRel === 'index.html') {
          const rawHtml = await fs.promises.readFile(targetPath, 'utf8');
          const demoMeta = options.demo ? '  <meta name="ctx-surgeon-demo" content="1" />\n' : '';
          const tokenMeta = `  <meta name="ctx-surgeon-token" content="${sessionToken}" />\n${demoMeta}</head>`;
          const injectedHtml = rawHtml.includes('</head>')
            ? rawHtml.replace('</head>', tokenMeta)
            : `${rawHtml}\n<meta name="ctx-surgeon-token" content="${sessionToken}" />${options.demo ? '\n<meta name="ctx-surgeon-demo" content="1" />' : ''}`;
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY'
          });
          return res.end(injectedHtml);
        }

        const data = await fs.promises.readFile(targetPath);
        res.writeHead(200, {
          'Content-Type': STATIC_MIME[ext] || 'application/octet-stream',
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff'
        });
        return res.end(data);
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    } catch (err) {
      if (err instanceof HttpError) {
        return sendJson(res, err.status, { error: err.message });
      }
      const message = err instanceof Error ? err.message : String(err);
      const status = /not found|ENOENT/i.test(message) ? 404 : (/does not support|Missing/i.test(message) ? 400 : 500);
      sendJson(res, status, { error: message });
    }
  });

  server.sessionToken = sessionToken;
  server.allowedRoots = allowedRoots;
  return server;
}

/**
 * Start the local 127.0.0.1 HTTP server with automatic port-conflict fallback.
 * Strictly binds to loopback 127.0.0.1 only (never 0.0.0.0).
 *
 * @param {{
 *   port?: number,
 *   defaultDir?: string,
 *   extraDirs?: string[],
 *   homeDir?: string,
 *   archiveDir?: string
 * }} [options]
 * @returns {Promise<{ server: http.Server, port: number, url: string, sessionToken: string, allowedRoots: string[], close: () => Promise<void> }>}
 */
export async function startServer(options = {}) {
  const requestedPort = options.port !== undefined ? Number(options.port) : 4318;
  const server = createAppServer(options);

  const tryListen = (port) => new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });

  let boundPort;
  try {
    boundPort = await tryListen(requestedPort);
  } catch (err) {
    if (err && err.code === 'EADDRINUSE' && requestedPort !== 0) {
      boundPort = await tryListen(0);
    } else {
      throw err;
    }
  }

  return {
    server,
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}`,
    sessionToken: server.sessionToken,
    allowedRoots: server.allowedRoots,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  };
}
