/**
 * Fast, dependency-free token estimator calibrated for mixed prose, code, JSON, and CJK text.
 * Designed to stay O(n) with low allocation overhead on 150MB+ JSONL logs.
 */

const SAMPLE_THRESHOLD = 32768;

/**
 * Estimate token count for a string without external tokenizer dependencies.
 * - ASCII prose/code averages ~3.8 chars/token (~3.4 for dense JSON/code)
 * - CJK ideographs average ~1.4 chars/token
 * For very large strings (>32KB), samples head + middle + tail to stay ultra-fast.
 *
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  if (!text || typeof text !== 'string') return 0;
  const len = text.length;
  if (len === 0) return 0;

  if (len <= SAMPLE_THRESHOLD) {
    return estimateSlice(text);
  }

  // Sample 3 slices of 8KB each (head, middle, tail) and scale linearly
  const chunk = 8192;
  const mid = Math.floor((len - chunk) / 2);
  const s1 = text.slice(0, chunk);
  const s2 = text.slice(mid, mid + chunk);
  const s3 = text.slice(len - chunk);
  const sampledTokens = estimateSlice(s1) + estimateSlice(s2) + estimateSlice(s3);
  const ratio = sampledTokens / (chunk * 3);
  return Math.max(1, Math.round(len * ratio));
}

/**
 * @param {string} str
 * @returns {number}
 */
function estimateSlice(str) {
  let cjk = 0;
  let symbols = 0;
  let ascii = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjk++;
    } else if (
      code === 123 || code === 125 || code === 91 || code === 93 ||
      code === 58 || code === 44 || code === 34 || code === 59 ||
      code === 40 || code === 41 || code === 61 || code === 47
    ) {
      symbols++;
    } else {
      ascii++;
    }
  }
  const tokens = cjk / 1.45 + symbols / 2.2 + ascii / 3.9;
  return Math.max(1, Math.round(tokens));
}

/**
 * Estimate tokens for an arbitrary JSON value without stringifying huge objects unnecessarily.
 * @param {unknown} value
 * @returns {number}
 */
export function estimateValueTokens(value) {
  if (value == null) return 0;
  if (typeof value === 'string') return estimateTokens(value);
  if (typeof value === 'number' || typeof value === 'boolean') return 1;
  try {
    return estimateTokens(JSON.stringify(value));
  } catch {
    return 0;
  }
}

/**
 * Format token count cleanly for CLI & UI displays.
 * @param {number} n
 * @returns {string}
 */
export function formatTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 10_000) return `${(num / 1_000).toFixed(1)}k`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(2)}k`;
  return String(Math.round(num));
}

/**
 * Format byte sizes into human-readable units.
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b >= 1024 * 1024 * 1024) return `${(b / (1024 ** 3)).toFixed(2)} GB`;
  if (b >= 1024 * 1024) return `${(b / (1024 ** 2)).toFixed(1)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${b} B`;
}

/**
 * Build the canonical 1-line surgical trim stub.
 * @param {string} label
 * @param {number} origTokens
 * @param {string} [note]
 * @returns {string}
 */
export function buildTrimStub(label, origTokens, note = '') {
  const cleanLabel = String(label || 'output').replace(/[\r\n]+/g, ' ').slice(0, 64);
  const suffix = note ? ` | ${String(note).replace(/[\r\n]+/g, ' ').slice(0, 100)}` : '';
  return `[ctx-surgeon trimmed: ${cleanLabel} ${origTokens}t -> ~25t${suffix}]`;
}
