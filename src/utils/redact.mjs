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
