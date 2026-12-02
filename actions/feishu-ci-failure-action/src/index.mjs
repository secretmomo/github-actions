import { constants, realpathSync } from 'node:fs';
import { appendFile, open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv, stripVTControlCharacters } from 'node:util';

const FALLBACK_REASON = '未提供可用的检查日志，请查看 CI 运行详情。';
const LOG_WINDOW_BYTES = 64 * 1024;
const LOG_WINDOW_MAX_BYTES = 1024 * 1024;
const ENV_FILE_MAX_BYTES = 1024 * 1024;
const CONTROL_CHAR = /[\u0000-\u001f\u007f-\u009f]/;
const CONTROLS = new RegExp(CONTROL_CHAR.source, 'g');
const OSC = /(?:\u001b\]|\u009d)[^\u001b\u0007\u009c\u009d]*(?:\u0007|\u001b\\|\u009c)/g;
const DEFAULT_MASK = '[已隐藏]';

class DiagnosticError extends Error {}

/** The encoding argument is retained for existing readers. Files are decoded as UTF-8. */
export async function readEnvFile(path, _encoding = 'utf8', openFile = open) {
  const file = await openFile(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > ENV_FILE_MAX_BYTES) throw new Error();
    // One extra byte detects growth without allowing an unbounded readFile.
    const bytes = Buffer.alloc(stat.size + 1);
    let total = 0;
    while (total < bytes.length) {
      const { bytesRead } = await file.read(bytes, total, bytes.length - total, total);
      if (!bytesRead) break;
      total += bytesRead;
    }
    if (total !== stat.size) throw new Error();
    return bytes.subarray(0, total).toString('utf8');
  } finally {
    await file.close();
  }
}

function nextLineStart(bytes, allowCR) {
  const lf = bytes.indexOf(10);
  const cr = allowCR ? bytes.indexOf(13) : -1;
  if (cr >= 0 && (lf < 0 || cr < lf)) return cr + (bytes[cr + 1] === 10 ? 2 : 1);
  return lf < 0 ? -1 : lf + 1;
}

/** The encoding argument is retained for existing readers. Files are decoded as UTF-8. */
export function readLogWindow(path, _encoding = 'utf8', openFile = open, allowCR = true, secrets = []) {
  return readWindow(path, openFile, allowCR, prepareSecrets(secrets));
}

async function readWindow(path, openFile, allowCR, redaction) {
  // Opening first avoids a stat/open race. O_NONBLOCK prevents a FIFO without
  // a writer from hanging before fstat can reject it; Windows may omit the flag.
  const file = await openFile(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return '';
    // Include one leading context byte in the I/O budget, alongside the log window.
    let size = Math.min(stat.size, LOG_WINDOW_BYTES + 1);
    let start = stat.size;
    let bytes = Buffer.alloc(0);
    let displayStart;
    for (;;) {
      const nextStart = stat.size - size;
      // Only read the new prefix when expanding, keeping total I/O <= 1 MiB.
      const prefix = Buffer.alloc(start - nextStart);
      let total = 0;
      while (total < prefix.length) {
        const { bytesRead } = await file.read(prefix, total, prefix.length - total, nextStart + total);
        if (!bytesRead) break;
        total += bytesRead;
      }
      if (total !== prefix.length) return ''; // File was truncated during reading.
      bytes = Buffer.concat([prefix, bytes]);
      start = nextStart;
      // If the first byte is a separator, every byte after it belongs to a
      // complete record. Otherwise skip the first incomplete record.
      const boundary = start === 0 ? 0 : nextLineStart(bytes, allowCR);
      if (boundary >= 0 || displayStart !== undefined) {
        const canExpand = start > 0 && size < LOG_WINDOW_MAX_BYTES;
        const offset = displayStart === undefined ? boundary : displayStart - start;
        const preview = previewWindow(bytes, offset, redaction, start > 0, canExpand);
        if (preview === undefined) {
          // Read more context for a possible crossing match while keeping the
          // same display boundary. If the prefix never fits, mask the suffix.
          displayStart = start + offset;
        } else if (cleanLogText(preview).trim() || (start === 0 && !offset)) {
          return preview;
        } else if (displayStart !== undefined) {
          // That display window was empty. Reconsider the newly read records.
          displayStart = undefined;
          continue;
        }
      }
      if (size >= LOG_WINDOW_MAX_BYTES) {
        if (!cleanLogText(bytes.toString('utf8')).trim()) {
          throw new DiagnosticError('日志末尾 1 MiB 读取范围内仅有空白，已停止回溯更早的内容。请查看 CI 运行详情。');
        }
        if (!allowCR && boundary < 0 && bytes.includes(13)) {
          throw new DiagnosticError('日志读取达到 1 MiB 上限，未找到可安全展示的完整行。配置值含换行时仅按 LF 划分展示行。');
        }
        if (boundary >= 0) {
          throw new DiagnosticError('日志读取达到 1 MiB 上限，未找到可安全展示的完整非空行。请查看 CI 运行详情。');
        }
        throw new DiagnosticError('日志末尾的单行超过读取上限（1 MiB），已安全省略日志。请查看 CI 运行详情。');
      }
      size = Math.min(stat.size, LOG_WINDOW_MAX_BYTES, size * 2);
    }
  } finally {
    await file.close();
  }
}

// GitHub workflow commands must escape line breaks, including in secret values.
function commandData(value) {
  return value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

function secretValues(webhook, extra, fileValues = []) {
  return [...new Set([webhook, ...extra.split(/\r?\n/), ...fileValues].filter((value) => value.trim()))]
    .sort((a, b) => b.length - a.length);
}

function redactionMarker(secrets) {
  // Keep the visible marker disjoint from configured values, including values
  // that could form across a marker boundary. A filled block is the fallback.
  if (!secrets.some((secret) => /[\[\]已隐藏]/.test(secret))) return DEFAULT_MASK;
  const used = new Set(secrets.join(''));
  if (!used.has('█')) return '█';
  let code = 0xe000;
  while (used.has(String.fromCodePoint(code))) code++;
  return String.fromCodePoint(code);
}

function prefixFailure(pattern) {
  const failure = new Uint32Array(pattern.length);
  for (let i = 1, matched = 0; i < pattern.length; i++) {
    while (matched && pattern[i] !== pattern[matched]) matched = failure[matched - 1];
    if (pattern[i] === pattern[matched]) matched++;
    failure[i] = matched;
  }
  return failure;
}

function matchEnds(text, needles, leadingEnd = 0) {
  let ends = leadingEnd ? new Uint32Array(text.length) : undefined;
  if (ends) ends[0] = leadingEnd;
  for (const needle of needles) {
    if (!needle || needle.length > text.length) continue;
    // The native search is useful for short absent needles. Long, nearly
    // matching periodic needles go directly to the linear scan.
    const start = needle.length <= 64 ? text.indexOf(needle) : 0;
    if (start < 0) continue;
    // Keeping the failure link after a match finds self-overlaps in linear time.
    const failure = prefixFailure(needle);
    for (let i = start, matched = 0; i < text.length; i++) {
      while (matched && text[i] !== needle[matched]) matched = failure[matched - 1];
      if (text[i] === needle[matched]) matched++;
      if (matched === needle.length) {
        ends ??= new Uint32Array(text.length);
        const at = i + 1 - needle.length;
        ends[at] = Math.max(ends[at], i + 1);
        matched = failure[matched - 1];
      }
    }
  }
  return ends;
}

function prepareMatcher(values) {
  const needles = [...new Set(values.filter(Boolean))];
  const maxLength = needles.reduce((max, value) => Math.max(max, value.length), 0);
  let findMany;
  return {
    needles,
    maxLength,
    match(text, leadingEnd = 0) {
      // Keep the small-set path cheap, and scan large windows with many
      // configured values in one pass instead of once per value.
      if (needles.length <= 32 || text.length < 4096) return matchEnds(text, needles, leadingEnd);
      findMany ??= createMultiMatcher(needles);
      return findMany(text, leadingEnd);
    },
  };
}

function createMultiMatcher(needles) {
  // Trie transitions use UTF-16 code units, as do the output offsets.
  const capacity = needles.reduce((size, needle) => size + needle.length, 1);
  const firstChild = new Uint32Array(capacity);
  const nextSibling = new Uint32Array(capacity);
  const characters = new Uint16Array(capacity);
  const failures = new Uint32Array(capacity);
  const lengths = new Uint32Array(capacity);
  const transitions = new Map();
  const key = (state, character) => state * 65536 + character;
  let states = 1;
  for (const needle of needles) {
    let state = 0;
    for (let i = 0; i < needle.length; i++) {
      const character = needle.charCodeAt(i);
      const edge = key(state, character);
      let child = transitions.get(edge);
      if (child === undefined) {
        child = states++;
        transitions.set(edge, child);
        characters[child] = character;
        nextSibling[child] = firstChild[state];
        firstChild[state] = child;
      }
      state = child;
    }
    lengths[state] = needle.length;
  }
  function advance(state, character) {
    let child = transitions.get(key(state, character));
    while (child === undefined && state) {
      state = failures[state];
      child = transitions.get(key(state, character));
    }
    return child ?? 0;
  }
  const queue = new Uint32Array(states);
  let end = 1;
  for (let i = 0; i < end; i++) {
    const state = queue[i];
    for (let child = firstChild[state]; child; child = nextSibling[child]) {
      const failure = state ? advance(failures[state], characters[child]) : 0;
      failures[child] = failure;
      // At a given end offset any shorter matches are contained in this one.
      lengths[child] = Math.max(lengths[child], lengths[failure]);
      queue[end++] = child;
    }
  }
  return (text, leadingEnd) => {
    let ends = leadingEnd ? new Uint32Array(text.length) : undefined;
    if (ends) ends[0] = leadingEnd;
    for (let i = 0, state = 0; i < text.length; i++) {
      state = advance(state, text.charCodeAt(i));
      const length = lengths[state];
      if (length) {
        ends ??= new Uint32Array(text.length);
        const start = i + 1 - length;
        ends[start] = Math.max(ends[start], i + 1);
      }
    }
    return ends;
  };
}

function renderMatches(text, ends, mask, from = 0) {
  if (!ends) return text.slice(from);
  const parts = [];
  let cursor = from;
  for (let start = 0; start < ends.length;) {
    if (!ends[start]) { start++; continue; }
    let end = ends[start];
    for (let i = start + 1; i < end; i++) end = Math.max(end, ends[i]);
    if (end > from) {
      parts.push(text.slice(cursor, Math.max(cursor, start)), mask);
      cursor = end;
    }
    start = end;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

function normalizeControls(text) {
  return text.replace(CONTROLS, (character) => '\t\n\r'.includes(character) ? character : '')
    .replace(/\r\n?/g, '\n');
}

function stripTerminalSequences(text) {
  // Older Node 24 releases handle some OSC forms (such as window titles)
  // only partially. Remove complete OSC before using the built-in stripper.
  return stripVTControlCharacters(text.replace(OSC, ''));
}

function cleanLogText(text) {
  return normalizeControls(stripTerminalSequences(text));
}

function prepareSecrets(secrets) {
  const literals = secrets.map(stripTerminalSequences);
  const compacts = literals.map((literal) => literal.replace(CONTROLS, ''));
  const literal = prepareMatcher(literals);
  const compact = compacts.every((value, i) => value === literals[i]) ? literal : prepareMatcher(compacts);
  return { literal, compact, mask: redactionMarker(secrets) };
}

function redactLog(text, redaction, compact = text.replace(CONTROLS, ''), from = 0, leadingEnd = 0) {
  const compactEnds = redaction.compact.match(compact, leadingEnd);
  if (compact === text) return renderMatches(text, compactEnds, redaction.mask, from);

  let ends = redaction.literal.match(text);
  if (compactEnds) {
    // Map compact matches back to text, then union them with literal matches
    // before writing any placeholder. Preserve separators outside the union.
    const offsets = new Uint32Array(compact.length);
    for (let i = 0, j = 0; i < text.length; i++) {
      if (!CONTROL_CHAR.test(text[i])) offsets[j++] = i;
    }
    ends ??= new Uint32Array(text.length);
    for (let i = 0; i < compactEnds.length; i++) {
      if (!compactEnds[i]) continue;
      const start = offsets[i];
      ends[start] = Math.max(ends[start], offsets[compactEnds[i] - 1] + 1);
    }
  }
  return normalizeControls(renderMatches(text, ends, redaction.mask, from));
}

function sanitizeText(text, redaction) {
  return redactLog(stripTerminalSequences(text), redaction);
}

function longestLeadingSuffix(compact, { needles, maxLength }) {
  // Only the start of the raw buffer lacks context. Newlines and other
  // controls may occur anywhere within a configured value in the log.
  if (!compact.length || !maxLength) return 0;
  compact = compact.slice(0, maxLength);
  const failure = prefixFailure(compact);
  let leadingEnd = 0;
  for (const secret of needles) {
    let matched = 0;
    for (let i = 0; i < secret.length; i++) {
      while (matched && (matched === compact.length || secret[i] !== compact[matched])) matched = failure[matched - 1];
      if (secret[i] === compact[matched]) matched++;
    }
    if (matched < secret.length) leadingEnd = Math.max(leadingEnd, matched);
  }
  return leadingEnd;
}

function previewWindow(bytes, offset, redaction, partial, canExpand) {
  const visible = bytes.subarray(offset).toString('utf8');
  if (!redaction.literal.needles.length && !redaction.compact.needles.length) return visible;
  // The raw window can start mid-code-point. The display boundary still
  // starts on a complete line, so discard orphaned UTF-8 bytes in context.
  let start = 0;
  while (partial && start < offset && (bytes[start] & 0xc0) === 0x80) start++;
  const fragment = bytes.subarray(start, offset).toString('utf8');
  const context = stripTerminalSequences(fragment);
  const text = context + stripTerminalSequences(visible);
  const compact = text.replace(CONTROLS, '');
  let leadingEnd = 0;
  if (partial) {
    const contextLength = context.replace(CONTROLS, '').length;
    leadingEnd = longestLeadingSuffix(compact, redaction.compact);
    // An incomplete CSI or OSC may leave printable bytes at the start of
    // discarded context. Test the suffix after that fragment as well.
    const csi = /^(?:\[)?[0-?]*[ -/]*[@-~]/.exec(fragment);
    const oscEnd = /\u0007|\u001b\\|\u009c/.exec(fragment);
    for (const end of [csi?.[0].length, oscEnd && oscEnd.index + oscEnd[0].length]) {
      if (!end) continue;
      const rest = stripTerminalSequences(fragment.slice(end)).replace(CONTROLS, '');
      if (rest.length >= contextLength || !compact.startsWith(rest, contextLength - rest.length)) continue;
      const removed = contextLength - rest.length;
      const suffix = longestLeadingSuffix(compact.slice(removed), redaction.compact);
      if (suffix > rest.length) leadingEnd = Math.max(leadingEnd, removed + suffix);
    }
    if (canExpand && leadingEnd > contextLength) return undefined;
  }
  return redactLog(text, redaction, compact, context.length, leadingEnd);
}

// Metadata can contain user-controlled branch names. Keep it literal in Markdown.
function markdownText(value) {
  return String(value || '未知')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replace(/[\\`*_\[\]()~]/g, '\\$&').replace(/[\r\n]/g, ' ');
}

export function logTail(path, secrets, read) {
  return previewLogTail(path, secrets, prepareSecrets(secrets), read);
}

async function previewLogTail(path, secrets, redaction, read) {
  if (!path) return sanitizeText(FALLBACK_REASON, redaction);
  try {
    // Redact before truncating so a secret straddling the cutoff cannot leak.
    // Literal CR and multiline secrets require LF display boundaries.
    const allowCR = !secrets.some((value) => /[\r\n]/.test(value));
    const log = read
      ? sanitizeText(await read(path, 'utf8', open, allowCR, secrets), redaction)
      : cleanLogText(await readWindow(path, open, allowCR, redaction));
    let tail = log.trim().split(/\r?\n/).slice(-25).join('\n');
    if (tail.length > 2800) {
      const start = tail.length - 2800;
      const atLineStart = tail[start - 1] === '\n';
      tail = tail.slice(start);
      const newline = tail.indexOf('\n');
      if (!atLineStart && newline >= 0) tail = tail.slice(newline + 1);
      const first = tail.charCodeAt(0);
      if (first >= 0xdc00 && first <= 0xdfff) tail = tail.slice(1);
    }
    return tail || sanitizeText(FALLBACK_REASON, redaction);
  } catch (error) {
    return sanitizeText(error instanceof DiagnosticError ? error.message : FALLBACK_REASON, redaction);
  }
}

export function buildNotification(env, checkStep, reason, secrets = []) {
  const redaction = prepareSecrets(secrets);
  return notificationCard(env, checkStep, sanitizeText(reason, redaction), redaction);
}

function notificationCard(env, checkStep, reason, redaction) {
  const clean = (text) => sanitizeText(text, redaction);
  const ticks = (reason.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
  const fence = '`'.repeat(Math.max(3, ticks + 1));
  const runUrl = `${env.GITHUB_SERVER_URL || 'https://github.com'}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  const details = [
    ['仓库', env.GITHUB_REPOSITORY],
    ['工作流', env.GITHUB_WORKFLOW],
    ['Job', env.GITHUB_JOB],
    ['Runner', [env.RUNNER_OS, env.RUNNER_ARCH].filter(Boolean).join(' / ')],
    ['失败步骤', checkStep],
    ['分支 / 引用', env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME || env.GITHUB_REF],
    ['提交', env.GITHUB_SHA?.slice(0, 12)],
    ['触发者', env.GITHUB_ACTOR],
    ['运行次数', env.GITHUB_RUN_ATTEMPT || '1'],
  ].map(([label, value]) => {
    const escaped = markdownText(clean(String(value || '未知')));
    // Mask the whole field if escaping recreates a configured value. A
    // partial replacement here could leave an unterminated Markdown escape.
    const content = clean(escaped) === escaped ? escaped : redaction.mask;
    return `**${clean(label)}：** ${content}`;
  }).join('\n');
  const elements = [
    { tag: 'markdown', content: details },
    { tag: 'markdown', content: `**${clean('失败原因（日志末尾）')}**\n\n${fence}\n${reason}\n${fence}` },
  ];
  if (clean(runUrl) === runUrl) {
    elements.push({
      tag: 'button',
      text: { tag: 'plain_text', content: clean('查看 CI 运行') },
      type: 'danger',
      behaviors: [{ type: 'open_url', default_url: runUrl }],
    });
  }

  return {
    schema: '2.0',
    header: { title: { tag: 'plain_text', content: clean('CI 检查失败') }, template: 'red' },
    body: {
      direction: 'vertical',
      elements,
    },
  };
}

export async function run({ env = process.env, post = fetch, read, readEnv = readEnvFile, log = console.log } = {}) {
  const input = (name) => {
    const key = 'INPUT_' + name.toUpperCase();
    return env[key] ?? env[key.replaceAll('-', '_')] ?? '';
  };
  const webhook = input('webhook').trim();
  const redactValues = input('redact-values');
  let secrets = secretValues(webhook, redactValues);
  let redaction;
  const getRedaction = () => redaction ??= prepareSecrets(secrets);
  const maskValues = secrets.filter((value) => value.trim().length >= 4);
  for (const value of maskValues) log(`::add-mask::${commandData(value)}`);
  const warning = (message) => log(`::warning::${commandData(sanitizeText(message, getRedaction()))}`);

  if (!webhook) {
    log('未配置 FEISHU_CI_FAILURE_WEBHOOK，跳过飞书通知。');
    return 'skipped';
  }

  try {
    const checkStep = input('check-step').trim() || 'check';
    let outcome = input('outcome').trim();
    if (!outcome) {
      let steps;
      try { steps = JSON.parse(input('steps') || '{}'); }
      catch { throw new DiagnosticError('steps 不是有效 JSON，请传入 toJSON(steps)。'); }
      if (!steps || typeof steps !== 'object' || Array.isArray(steps)) {
        throw new DiagnosticError('steps 必须是步骤上下文对象，请传入 toJSON(steps)。');
      }
      if (!Object.hasOwn(steps, checkStep)) {
        throw new DiagnosticError('未找到目标检查步骤，请传入 outcome，或检查 check-step 和 steps 输入。');
      }
      outcome = steps[checkStep]?.outcome;
    }
    if (!['success', 'failure', 'cancelled', 'skipped'].includes(outcome)) {
      throw new DiagnosticError('目标步骤 outcome 无效，应为 success、failure、cancelled 或 skipped。');
    }
    if (outcome !== 'failure') {
      log('目标检查步骤未失败，跳过飞书通知。');
      return 'skipped';
    }
    let url;
    try { url = new URL(webhook); } catch { throw new DiagnosticError('webhook 必须是有效的 HTTPS URL。'); }
    if (url.protocol !== 'https:' || url.username || url.password) {
      throw new DiagnosticError('webhook 必须是有效的 HTTPS URL，且不能包含用户凭据。');
    }
    let configWarning = false;
    const envFile = input('redact-env-file').trim();
    if (envFile) {
      try {
        // Only read the explicitly configured, maintainer-trusted path. Keep
        // parsed values as array entries so multiline secrets remain intact.
        const values = Object.values(parseEnv(await readEnv(resolve(env.GITHUB_WORKSPACE || process.cwd(), envFile), 'utf8')));
        if (!values.length) throw new Error();
        const previous = new Set(secrets);
        secrets = secretValues(webhook, redactValues, values.filter((value) => value.length >= 8));
        for (const value of secrets) {
          if (!previous.has(value) && value.trim().length >= 4) log(`::add-mask::${commandData(value)}`);
        }
      } catch {
        // Neither paths nor parser/filesystem exceptions are safe diagnostics.
        // Without the configured secrets we must not read or send check logs.
        configWarning = true;
        warning('无法安全加载 redact-env-file，已省略检查日志。');
      }
    }
    const shortValues = secrets.filter((value) => value.trim().length < 4).length;
    if (shortValues) {
      warning(`有 ${shortValues} 个过短的脱敏值未注册为全局掩码，仍会从通知内容中隐藏。`);
    }
    const logFile = input('log-file').trim();
    const logPath = logFile ? resolve(env.GITHUB_WORKSPACE || process.cwd(), logFile) : '';
    const prepared = getRedaction();
    const reason = configWarning
      ? sanitizeText(FALLBACK_REASON, prepared)
      : await previewLogTail(logPath, secrets, prepared, read);
    const card = notificationCard(env, checkStep, reason, prepared);
    // Redact metadata too. Never print the payload or a raw network/API error.
    const body = JSON.stringify({ msg_type: 'interactive', card });
    let response;
    try {
      response = await post(webhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      throw new DiagnosticError('飞书请求失败：网络异常、请求超时或被拒绝的重定向。');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new DiagnosticError(`飞书请求失败：HTTP ${response.status}。`);
    }
    let result;
    try { result = await response.json(); } catch { throw new DiagnosticError('飞书返回了无效的 JSON 响应。'); }
    if (result?.code !== 0) throw new DiagnosticError('飞书拒绝消息，请检查机器人 webhook 及安全设置。');
    log('飞书 CI 失败通知已发送。');
    return configWarning ? 'warning' : 'sent';
  } catch (error) {
    if (error instanceof DiagnosticError) {
      warning(error.message);
    } else {
      warning('飞书通知发生内部异常，请开启步骤调试日志并检查 Action 实现。');
      const type = error instanceof TypeError ? 'TypeError' : error instanceof RangeError ? 'RangeError' : 'Error';
      log(`::debug::通知内部异常类型：${type}；为避免泄漏敏感信息，未输出异常原文。`);
    }
    return 'warning';
  }
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  const status = await run();
  if (process.env.GITHUB_OUTPUT) {
    try { await appendFile(process.env.GITHUB_OUTPUT, `status=${status}\n`); }
    catch { console.log('::warning::无法写入 Action 的 status 输出。'); }
  }
}
