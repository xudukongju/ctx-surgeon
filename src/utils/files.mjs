import fs from 'node:fs';
import readline from 'node:readline';

/**
 * Extract likely file paths referenced by tool invocations (Read, view_file, cat, sed, head, tail, nl, etc.).
 * Returns normalized paths for repeated-read detection and modified-file tracking.
 */

const READ_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'readfile',
  'view_file',
  'open_file',
  'get_file',
  'cat',
  'file_read'
]);

const WRITE_TOOL_NAMES = new Set([
  'write',
  'write_file',
  'writefile',
  'edit',
  'edit_file',
  'editfile',
  'multiedit',
  'multi_edit',
  'apply_patch',
  'patch',
  'create_file',
  'replace_in_file'
]);

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'shell',
  'shell_command',
  'exec',
  'exec_command',
  'local_shell',
  'run_command',
  'terminal'
]);

const PATH_KEYS = ['file_path', 'filePath', 'path', 'Path', 'target_file', 'targetFile', 'filename'];

/**
 * @param {string} toolName
 * @returns {'read' | 'write' | 'shell' | 'other'}
 */
export function classifyToolKind(toolName) {
  const lower = String(toolName || '').toLowerCase().replace(/^functions\./, '');
  if (READ_TOOL_NAMES.has(lower)) return 'read';
  if (WRITE_TOOL_NAMES.has(lower)) return 'write';
  if (SHELL_TOOL_NAMES.has(lower)) return 'shell';
  return 'other';
}

/**
 * Normalize a file path string so repeated reads of the same file match consistently.
 * @param {string} raw
 * @returns {string | null}
 */
export function normalizePathToken(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let cleaned = raw.trim().replace(/^["'`]|["'`]$/g, '');
  cleaned = cleaned.replace(/:\d+(?:-\d+)?$/, '');
  if (!cleaned || cleaned.length > 320) return null;
  if (cleaned.startsWith('-') || cleaned.startsWith('http://') || cleaned.startsWith('https://')) return null;
  if (!cleaned.includes('/') && !cleaned.includes('\\') && !/\.[a-z0-9]{1,8}$/i.test(cleaned)) return null;
  return cleaned.replace(/^\.\//, '');
}

/**
 * Extract read and write file paths from a tool call's name and args/input.
 * @param {string} toolName
 * @param {unknown} rawArgs
 * @returns {{ readPaths: string[], writePaths: string[] }}
 */
export function extractToolFilePaths(toolName, rawArgs) {
  const readPaths = new Set();
  const writePaths = new Set();
  const kind = classifyToolKind(toolName);

  let argsObj = rawArgs;
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (trimmed.startsWith('{')) {
      try {
        argsObj = JSON.parse(trimmed);
      } catch {
        argsObj = { raw: rawArgs };
      }
    } else {
      argsObj = { raw: rawArgs };
    }
  }

  if (argsObj && typeof argsObj === 'object') {
    // Check standard path keys
    for (const key of PATH_KEYS) {
      const val = argsObj[key];
      if (typeof val === 'string') {
        const norm = normalizePathToken(val);
        if (norm) {
          if (kind === 'write') writePaths.add(norm);
          else if (kind === 'read') readPaths.add(norm);
        }
      }
    }

    // apply_patch style unified patch text in raw or input
    const patchText = typeof argsObj.input === 'string'
      ? argsObj.input
      : (typeof argsObj.raw === 'string' ? argsObj.raw : (typeof argsObj.patch === 'string' ? argsObj.patch : ''));
    if (patchText && (kind === 'write' || patchText.includes('*** Update File:') || patchText.includes('*** Add File:'))) {
      const patchRe = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/gm;
      let m;
      while ((m = patchRe.exec(patchText)) !== null) {
        const norm = normalizePathToken(m[1]);
        if (norm) writePaths.add(norm);
      }
    }

    // Shell command heuristics for file reads (cat/sed/head/tail/nl/less/bat)
    let cmd = argsObj.command || argsObj.cmd || argsObj.CommandLine || (kind === 'shell' ? argsObj.raw : '');
    if (Array.isArray(cmd)) {
      const cIdx = cmd.findIndex((t) => t === '-c' || t === '-lc');
      cmd = cIdx >= 0 && typeof cmd[cIdx + 1] === 'string' ? cmd[cIdx + 1] : cmd.join(' ');
    }
    if (typeof cmd === 'string' && cmd.length > 0) {
      extractShellReadPaths(cmd, readPaths);
    }
  }

  return {
    readPaths: [...readPaths],
    writePaths: [...writePaths]
  };
}

/**
 * Extract file paths read via common shell commands like `cat`, `sed -n`, `head`, `tail`, `nl`.
 * @param {string} cmd
 * @param {Set<string>} out
 */
function extractShellReadPaths(cmd, out) {
  const segments = cmd.split(/&&|\|\||;|\n/);
  for (const seg of segments) {
    const trimmed = seg.trim();
    const match = trimmed.match(/^(cat|head|tail|nl|sed|bat|less)\b(.*)$/);
    if (!match) continue;
    const bin = match[1];
    const rest = match[2] || '';
    const beforePipe = rest.split('|')[0].split('>')[0];
    const tokens = beforePipe.match(/(?:"[^"]+"|'[^']+'|\S+)/g) || [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.startsWith('-')) {
        if ((bin === 'head' || bin === 'tail') && /^-[nc]$/.test(tok)) i++;
        else if (bin === 'sed' && /^-[ef]$/.test(tok)) i++;
        continue;
      }
      const unquoted = tok.replace(/^['"]|['"]$/g, '');
      if (bin === 'sed' && /^[\d$,]+p$|^[syd]\//.test(unquoted)) continue;
      const norm = normalizePathToken(tok);
      if (norm) out.add(norm);
    }
  }
}

/**
 * Stream a JSONL file line by line without loading the entire file into memory.
 * @param {string} filePath
 * @param {(line: string, lineNumber: number, byteLength: number) => void | Promise<void>} onLine
 * @returns {Promise<{ totalLines: number, invalidLines: number }>}
 */
export async function streamLines(filePath, onLine) {
  const input = fs.createReadStream(filePath, { encoding: 'utf8', highWaterMark: 256 * 1024 });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let lineNumber = 0;
  let invalidLines = 0;

  try {
    for await (const line of rl) {
      lineNumber++;
      if (!line || !line.trim()) continue;
      const byteLength = Buffer.byteLength(line, 'utf8');
      try {
        await onLine(line, lineNumber, byteLength);
      } catch {
        invalidLines++;
      }
    }
  } finally {
    rl.close();
    input.destroy();
  }

  return { totalLines: lineNumber, invalidLines };
}

/**
 * Read bounded head and tail chunks of a file for fast metadata indexing without full scan.
 * @param {string} filePath
 * @param {number} [headBytes=16384]
 * @param {number} [tailBytes=16384]
 * @returns {Promise<{ size: number, mtimeMs: number, headLines: string[], tailLines: string[] }>}
 */
export async function peekHeadAndTail(filePath, headBytes = 16384, tailBytes = 16384) {
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const stat = await fh.stat();
    const size = stat.size;
    const headLen = Math.min(size, headBytes);
    const headBuf = Buffer.alloc(headLen);
    if (headLen > 0) {
      await fh.read(headBuf, 0, headLen, 0);
    }
    const headText = headBuf.toString('utf8');
    const headRaw = headText.split(/\r?\n/);
    // Drop possibly truncated last line if we didn't read the full file
    if (headLen < size && headRaw.length > 1) headRaw.pop();
    const headLines = headRaw.filter((l) => l.trim().length > 0);

    let tailLines = [];
    if (size > headLen) {
      const tailLen = Math.min(size, tailBytes);
      const tailPos = Math.max(0, size - tailLen);
      const tailBuf = Buffer.alloc(tailLen);
      await fh.read(tailBuf, 0, tailLen, tailPos);
      const tailText = tailBuf.toString('utf8');
      const tailRaw = tailText.split(/\r?\n/);
      if (tailPos > 0 && tailRaw.length > 1) tailRaw.shift();
      tailLines = tailRaw.filter((l) => l.trim().length > 0);
    } else {
      tailLines = headLines;
    }

    return { size, mtimeMs: stat.mtimeMs, headLines, tailLines };
  } finally {
    await fh.close();
  }
}

/**
 * Flatten string or array content blocks into plain text.
 * @param {unknown} content
 * @returns {string}
 */
export function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) {
    if (content && typeof content === 'object') {
      if (typeof content.text === 'string') return content.text;
      if (typeof content.output === 'string') return content.output;
      if (typeof content.thinking === 'string') return content.thinking;
      if (typeof content.think === 'string') return content.think;
    }
    return '';
  }
  const parts = [];
  for (const item of content) {
    if (typeof item === 'string') {
      parts.push(item);
    } else if (item && typeof item === 'object') {
      if (typeof item.text === 'string') parts.push(item.text);
      else if (typeof item.thinking === 'string') parts.push(item.thinking);
      else if (typeof item.think === 'string') parts.push(item.think);
      else if (typeof item.output === 'string') parts.push(item.output);
      else if (typeof item.content === 'string') parts.push(item.content);
    }
  }
  return parts.join('\n');
}
