import { constants, realpathSync } from 'node:fs';
import { appendFile, open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv, stripVTControlCharacters } from 'node:util';

const FALLBACK_REASON = '未提供可用的检查日志，请查看 CI 运行详情。';
const LOG_WINDOW_BYTES = 64 * 1024;
const LOG_WINDOW_MAX_BYTES = 1024 * 1024;
const ENV_FILE_MAX_BYTES = 1024 * 1024;
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;
const DEFAULT_MASK = '[已隐藏]';

class DiagnosticError extends Error {}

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

export async function readLogWindow(path, _encoding = 'utf8', openFile = open, allowCR = true, secrets = []) {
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
    const prepared = prepareSecrets(secrets);
    const mask = redactionMarker(secrets);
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
      // The first byte is context, not log content. A preceding separator proves
      // the first record is complete; otherwise discard only the partial record.
      const context = bytes[0];
      const window = bytes.subarray(1);
      const atLineStart = context === 10 || (allowCR && context === 13);
      const lf = window.indexOf(10);
      const cr = allowCR ? window.indexOf(13) : -1;
      const newline = lf < 0 ? cr : cr < 0 ? lf : Math.min(lf, cr);
      if (start === 0 || displayStart !== undefined || atLineStart || newline >= 0) {
        const canExpand = start > 0 && size < LOG_WINDOW_MAX_BYTES;
        const boundary = start === 0 ? 0 : atLineStart
          ? (context === 13 && window[0] === 10 ? 2 : 1)
          : newline + (window[newline] === 13 && window[newline + 1] === 10 ? 3 : 2);
        const offset = displayStart === undefined ? boundary : displayStart - start;
        const preview = previewWindow(bytes, offset, prepared, mask, start > 0, canExpand);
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
        if (newline >= 0 || bytes.includes(13)) {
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

function redact(text, secrets) {
  return renderMatches(text, matchEnds(text, secrets), redactionMarker(secrets));
}

function normalizeControls(text) {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
    .replace(/\r\n?/g, '\n');
}

function cleanLogText(text) {
  return normalizeControls(stripVTControlCharacters(text));
}

function prepareSecrets(secrets) {
  return secrets.map((secret) => {
    const literal = stripVTControlCharacters(secret);
    return { literal, compact: literal.replace(CONTROLS, '') };
  });
}

function redactLog(text, prepared, mask, from = 0, leadingEnd = 0) {
  const compact = text.replace(CONTROLS, '');
  const compactEnds = matchEnds(compact, prepared.map((value) => value.compact), leadingEnd);
  if (compact === text) return renderMatches(text, compactEnds, mask, from);

  let ends = matchEnds(text, prepared.map((value) => value.literal));
  if (compactEnds) {
    // Map compact matches back to text, then union them with literal matches
    // before writing any placeholder. Preserve separators outside the union.
    const offsets = new Uint32Array(compact.length);
    for (let i = 0, j = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code > 31 && (code < 127 || code > 159)) offsets[j++] = i;
    }
    ends ??= new Uint32Array(text.length);
    for (let i = 0; i < compactEnds.length; i++) {
      if (!compactEnds[i]) continue;
      const start = offsets[i];
      ends[start] = Math.max(ends[start], offsets[compactEnds[i] - 1] + 1);
    }
  }
  return normalizeControls(renderMatches(text, ends, mask, from));
}

function sanitizeText(text, secrets) {
  return redactLog(stripVTControlCharacters(text), prepareSecrets(secrets), redactionMarker(secrets));
}

function longestLeadingSuffix(compact, prepared) {
  // Only the start of the raw buffer lacks context. Newlines and other
  // controls may occur anywhere within a configured value in the log.
  if (!compact.length) return 0;
  const failure = prefixFailure(compact);
  let leadingEnd = 0;
  for (const { compact: secret } of prepared) {
    let matched = 0;
    for (let i = 0; i < secret.length; i++) {
      while (matched && (matched === compact.length || secret[i] !== compact[matched])) matched = failure[matched - 1];
      if (secret[i] === compact[matched]) matched++;
    }
    if (matched < secret.length) leadingEnd = Math.max(leadingEnd, matched);
  }
  return leadingEnd;
}

function previewWindow(bytes, offset, prepared, mask, partial, canExpand) {
  const visible = bytes.subarray(offset).toString('utf8');
  if (!prepared.length) return visible;
  // The raw window can start mid-code-point. The display boundary still
  // starts on a complete line, so discard orphaned UTF-8 bytes in context.
  let start = 0;
  while (partial && start < offset && (bytes[start] & 0xc0) === 0x80) start++;
  const context = stripVTControlCharacters(bytes.subarray(start, offset).toString('utf8'));
  const text = context + stripVTControlCharacters(visible);
  const leadingEnd = partial ? longestLeadingSuffix(text.replace(CONTROLS, ''), prepared) : 0;
  if (canExpand && leadingEnd > context.replace(CONTROLS, '').length) return undefined;
  return redactLog(text, prepared, mask, context.length, leadingEnd);
}

// Metadata can contain user-controlled branch names. Keep it literal in Markdown.
function markdownText(value) {
  return String(value || '未知')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replace(/[\\`*_\[\]()~]/g, '\\$&').replace(/[\r\n]/g, ' ');
}

export async function logTail(path, secrets, read = readLogWindow) {
  if (!path) return sanitizeText(FALLBACK_REASON, secrets);
  try {
    // Redact before truncating so a secret straddling the cutoff cannot leak.
    // Literal CR and multiline secrets require LF display boundaries.
    const raw = read === readLogWindow
      ? await readLogWindow(path, 'utf8', open, !secrets.some((value) => /[\r\n]/.test(value)), secrets)
      : await read(path, 'utf8');
    const log = read === readLogWindow
      ? (secrets.length ? raw : cleanLogText(raw))
      : sanitizeText(raw, secrets);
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
    return tail || sanitizeText(FALLBACK_REASON, secrets);
  } catch (error) {
    return sanitizeText(error instanceof DiagnosticError ? error.message : FALLBACK_REASON, secrets);
  }
}

export function buildNotification(env, checkStep, reason, secrets = []) {
  return notificationCard(env, checkStep, sanitizeText(reason, secrets), secrets);
}

function notificationCard(env, checkStep, reason, secrets) {
  const prepared = prepareSecrets(secrets);
  const mask = redactionMarker(secrets);
  const clean = (text) => redactLog(stripVTControlCharacters(text), prepared, mask);
  const ticks = (reason.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
  const fence = '`'.repeat(Math.max(3, ticks + 1));
  const runUrl = redact(`${env.GITHUB_SERVER_URL || 'https://github.com'}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`, secrets);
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
  ].map(([label, value]) => `**${clean(label)}：** ${markdownText(clean(String(value || '未知')))}`).join('\n');

  return {
    schema: '2.0',
    header: { title: { tag: 'plain_text', content: clean('CI 检查失败') }, template: 'red' },
    body: {
      direction: 'vertical',
      elements: [
        { tag: 'markdown', content: details },
        { tag: 'markdown', content: `**${clean('失败原因（日志末尾）')}**\n\n${fence}\n${reason}\n${fence}` },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: clean('查看 CI 运行') },
          type: 'danger',
          behaviors: [{ type: 'open_url', default_url: runUrl }],
        },
      ],
    },
  };
}

export async function run({ env = process.env, post = fetch, read = readLogWindow, readEnv = readEnvFile, log = console.log } = {}) {
  const input = (name) => {
    const key = 'INPUT_' + name.toUpperCase();
    return env[key.replaceAll('-', '_')] ?? env[key] ?? '';
  };
  const webhook = input('webhook').trim();
  const redactValues = input('redact-values');
  let secrets = secretValues(webhook, redactValues);
  const maskValues = secrets.filter((value) => value.trim().length >= 4);
  for (const value of maskValues) log(`::add-mask::${commandData(value)}`);
  const warning = (message) => log(`::warning::${commandData(redact(message, secrets))}`);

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
    const reason = configWarning ? sanitizeText(FALLBACK_REASON, secrets) : await logTail(logPath, secrets, read);
    const card = notificationCard(env, checkStep, reason, secrets);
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
    if (!response.ok) throw new DiagnosticError(`飞书请求失败：HTTP ${response.status}。`);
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
