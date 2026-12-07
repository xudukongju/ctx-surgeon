/**
 * High-risk secret, token, API key, JWT, Cookie, and private key redaction.
 * Applied to Handoff Packs, diagnostic previews, and surgical summaries.
 */

const REDACTION_RULES = [
  {
    name: 'private-key',
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED:PRIVATE_KEY]'
  },
  {
    name: 'anthropic-key',
    pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
    replacement: '[REDACTED:ANTHROPIC_KEY]'
  },
  {
    name: 'openai-key',
    pattern: /\bsk-(?:proj-|svcacct-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
    replacement: '[REDACTED:API_KEY]'
  },
  {
    name: 'github-token',
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}\b/g,
    replacement: '[REDACTED:GITHUB_TOKEN]'
  },
  {
    name: 'aws-access-key',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: '[REDACTED:AWS_KEY]'
  },
  {
    name: 'slack-token',
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g,
    replacement: '[REDACTED:SLACK_TOKEN]'
  },
  {
    name: 'google-api-key',
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replacement: '[REDACTED:GOOGLE_API_KEY]'
  },
  {
    name: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: '[REDACTED:JWT]'
  },
  {
    name: 'bearer-header',
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}\b/gi,
    replacement: '$1[REDACTED:BEARER_TOKEN]'
  },
  {
    name: 'cookie-header',
    pattern: /\b((?:Set-)?Cookie\s*[:=]\s*)([^\r\n;]{8,}(?:;\s*[^\r\n;]+)*)/gi,
    replacement: '$1[REDACTED:COOKIE]'
  },
  {
    name: 'url-credentials',
    pattern: /([a-z][a-z0-9+.-]*:\/\/)([^:\s/@"'<>]+):([^@\s/"'<>]+)@/gi,
    replacement: '$1[REDACTED:URL_CREDS]@'
  },
  {
    name: 'auth-env-kv',
    pattern: /\b((?:API_KEY|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|REFRESH_TOKEN|PRIVATE_KEY|DB_PASSWORD|DATABASE_URL|SESSION_COOKIE|CSRF_TOKEN)\s*[:=]\s*["']?)([^\s"'`,;]{8,})(["']?)/gi,
    replacement: '$1[REDACTED:SECRET]$3'
  }
];

/**
 * Redact high-risk credentials/cookies from text and report what matched.
 * @param {string} text
 * @returns {{ text: string, redactions: number, matchedTypes: string[] }}
 */
export function redactSecretsWithReport(text) {
  if (!text || typeof text !== 'string') {
    return { text: '', redactions: 0, matchedTypes: [] };
  }
  let output = text;
  let redactions = 0;
  const matched = new Set();

  for (const rule of REDACTION_RULES) {
    rule.pattern.lastIndex = 0;
    output = output.replace(rule.pattern, (...args) => {
      redactions++;
      matched.add(rule.name);
      if (typeof rule.replacement === 'string' && rule.replacement.includes('$1')) {
        return rule.replacement
          .replace('$1', args[1] ?? '')
          .replace('$2', args[2] ?? '')
          .replace('$3', args[3] ?? '');
      }
      return rule.replacement;
    });
  }

  return {
    text: output,
    redactions,
    matchedTypes: [...matched]
  };
}

/**
 * Convenience wrapper returning redacted text only.
 * @param {string} text
 * @returns {string}
 */
export function redactSecrets(text) {
  return redactSecretsWithReport(text).text;
}

/**
 * Truncate text into a single-line safe preview with secrets redacted.
 * @param {string} text
 * @param {number} [maxChars=220]
 * @returns {string}
 */
export function makeSafePreview(text, maxChars = 220) {
  if (!text || typeof text !== 'string') return '';
  const slice = text.length > maxChars * 2 ? text.slice(0, maxChars * 2) : text;
  const cleaned = redactSecrets(slice).replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1)}…`;
}

/**
 * Strict HTML entity escaping for safe static HTML/SVG interpolation.
 * @param {unknown} value
 * @returns {string}
 */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/`/g, '&#96;');
}

/**
 * Anonymize filesystem paths for safe external sharing:
 * - Replaces explicit cwd prefix with `~/workspace`
 * - Replaces `/Users/<name>/...`, `/home/<name>/...`, `C:\Users\<name>\...` with `~/...`
 * - Collapses deep absolute paths outside home/workspace to `…/<parent>/<basename>`
 *
 * @param {string | null | undefined} rawPath
 * @param {{ cwd?: string | null, homeDir?: string | null, compact?: boolean }} [options]
 * @returns {string}
 */
export function anonymizePath(rawPath, options = {}) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  let normalized = redactSecrets(rawPath).trim();
  if (!normalized) return '';

  const cwd = typeof options.cwd === 'string' && options.cwd.trim() ? options.cwd.trim() : null;
  const homeDir = typeof options.homeDir === 'string' && options.homeDir.trim() ? options.homeDir.trim() : null;

  const toSlash = (p) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const normSlash = toSlash(normalized);

  if (cwd) {
    const cwdSlash = toSlash(cwd);
    if (normSlash === cwdSlash) return '~/workspace';
    if (normSlash.startsWith(`${cwdSlash}/`)) {
      return `~/workspace/${normSlash.slice(cwdSlash.length + 1)}`;
    }
  }

  if (homeDir) {
    const homeSlash = toSlash(homeDir);
    if (normSlash === homeSlash) return '~';
    if (normSlash.startsWith(`${homeSlash}/`)) {
      return `~/${normSlash.slice(homeSlash.length + 1)}`;
    }
  }

  // Generic OS home-directory scrubbing (macOS, Linux, Windows)
  normalized = normSlash
    .replace(/^\/Users\/[^/]+(?=\/|$)/, '~')
    .replace(/^\/home\/[^/]+(?=\/|$)/, '~')
    .replace(/^[A-Za-z]:\/Users\/[^/]+(?=\/|$)/, '~');

  if (options.compact && normalized.startsWith('/')) {
    const parts = normalized.split('/').filter(Boolean);
    if (parts.length > 2) {
      return `…/${parts.slice(-2).join('/')}`;
    }
  }

  return normalized;
}

/**
 * Anonymize free-form metadata text (session labels, notes, paths) for shareable reports:
 * scrubs secrets, URL credentials, home/workspace paths, email addresses, and long hex/base64 blobs.
 *
 * @param {string | null | undefined} text
 * @param {{ cwd?: string | null, homeDir?: string | null }} [options]
 * @returns {string}
 */
export function anonymizeText(text, options = {}) {
  if (!text || typeof text !== 'string') return '';
  let out = redactSecrets(text);

  if (options.cwd && typeof options.cwd === 'string' && options.cwd.length > 1) {
    const cwdPosix = options.cwd.replace(/\\/g, '/').replace(/\/+$/, '');
    const cwdWin = cwdPosix.replace(/\//g, '\\');
    out = out.split(options.cwd).join('~/workspace');
    if (cwdPosix !== options.cwd) out = out.split(cwdPosix).join('~/workspace');
    if (cwdWin !== options.cwd) out = out.split(cwdWin).join('~/workspace');
  }

  if (options.homeDir && typeof options.homeDir === 'string' && options.homeDir.length > 1) {
    const homePosix = options.homeDir.replace(/\\/g, '/').replace(/\/+$/, '');
    out = out.split(options.homeDir).join('~');
    if (homePosix !== options.homeDir) out = out.split(homePosix).join('~');
  }

  // Scrub macOS / Linux / Windows user home paths inside strings
  out = out
    .replace(/\/Users\/[^/\s"'`<>]+/g, '~')
    .replace(/\/home\/[^/\s"'`<>]+/g, '~')
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`<>]+/g, '~')
    .replace(/[A-Za-z]:\/Users\/[^/\s"'`<>]+/g, '~');

  // Scrub email addresses
  out = out.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED:EMAIL]');

  // Scrub standalone high-entropy hex (>=40 chars) and base64-like (>=48 chars with mixed classes) tokens
  out = out.replace(/\b[0-9a-fA-F]{40,}\b/g, '[REDACTED:HEX]');
  out = out.replace(/(?<![A-Za-z0-9_./:-])[A-Za-z0-9+/=_-]{48,}(?![A-Za-z0-9_./:-])/g, (tok) => {
    const hasUpper = /[A-Z]/.test(tok);
    const hasLower = /[a-z]/.test(tok);
    const hasDigit = /[0-9]/.test(tok);
    if ((hasUpper && hasLower && hasDigit) || tok.endsWith('==')) {
      return '[REDACTED:TOKEN]';
    }
    return tok;
  });

  return out;
}
