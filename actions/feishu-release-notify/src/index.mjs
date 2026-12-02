import assert from 'node:assert/strict';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { resolve } from 'node:path';

const packageName = /^(?!node_modules$|favicon\.ico$)(?:@[\w.~!()*'-]+\/(?!\.)|(?![._-]))[\w.~!()*'-]+$/i;
const packageVersion = /^\d+\.\d+\.\d+(?:-[a-z\d.-]+)?(?:\+[a-z\d.-]+)?$/i;
const MANIFEST_MAX_BYTES = 1024 * 1024;
const CARD_MAX_BYTES = 16 * 1024;
const MAX_PACKAGE_ROWS = 20;

function buildReleaseMessage(plan) {
  assert(Array.isArray(plan?.packages) && plan.packages.length > 0, '发布清单不能为空');
  // Reserve space for the summary even when the next package does not fit.
  const summary = { tag: 'markdown', content: `以及另外 ${plan.packages.length} 个包` };
  const elements = [summary];
  const message = {
    msg_type: 'interactive',
    card: {
      schema: '2.0',
      header: {
        template: 'blue',
        title: { tag: 'plain_text', content: 'NPM 包发布成功' },
      },
      body: {
        direction: 'vertical',
        padding: '12px',
        vertical_spacing: '8px',
        elements,
      },
    },
  };
  let displayed = 0;
  for (const [index, entry] of plan.packages.entries()) {
    const { name, version } = entry ?? {};
    assert(typeof name === 'string' && packageName.test(name) && typeof version === 'string' && packageVersion.test(version),
      `发布清单第 ${index + 1} 项包含无效的包名或版本`);
    // Validate the entire manifest, including packages omitted from the card.
    if (index !== displayed || displayed >= MAX_PACKAGE_ROWS) continue;
    const namePath = name.replaceAll('(', '%28').replaceAll(')', '%29');
    const label = name.replace(/[_*]/g, '\\$&');
    const url = `https://www.npmjs.com/package/${namePath}/v/${version}`;
    const row = { tag: 'markdown', content: `[${label}](${url})  <text_tag color="blue">v${version}</text_tag>` };
    elements.splice(displayed, 0, row);
    if (Buffer.byteLength(JSON.stringify(message)) > CARD_MAX_BYTES) {
      elements.splice(displayed, 1);
    } else {
      displayed++;
    }
  }
  const omitted = plan.packages.length - displayed;
  if (omitted) summary.content = `以及另外 ${omitted} 个包`;
  else elements.pop();
  return { message, omitted };
}

export function releaseMessage(plan) {
  return buildReleaseMessage(plan).message;
}

export async function notifyRelease(
  plan,
  { webhook, fetcher = fetch, warn = console.warn } = {},
) {
  const target = webhook?.trim();
  assert(target, '请通过 webhook 传入仓库的 FEISHU_WEBHOOK secret');
  const url = URL.parse(target);
  assert(url?.protocol === 'https:' && !url.username && !url.password, '飞书通知需要有效且不包含用户凭据的 HTTPS webhook');
  const { message, omitted } = buildReleaseMessage(plan);
  if (omitted) warn(`飞书发布卡片已省略 ${omitted} 个包的明细。`);
  const body = JSON.stringify(message);
  let response;
  try {
    response = await fetcher(target, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    // 网络异常可能包含 webhook 地址，避免将其写入日志。
    throw new Error('飞书通知请求失败或超时');
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    assert.fail(`飞书通知 HTTP ${response.status}`);
  }
  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error('飞书通知返回了无效 JSON');
  }
  assert(result?.code === 0, '飞书通知未成功，请检查机器人配置');
}

function readManifest(path) {
  assert(path?.trim(), '请通过 manifest-path 指定发布清单');
  let file;
  try {
    const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
    file = openSync(resolve(workspace, path), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch {
    throw new Error('无法读取 manifest-path 指定的发布清单');
  }
  let contents;
  try {
    const stat = fstatSync(file);
    assert(stat.isFile() && stat.size <= MANIFEST_MAX_BYTES, '发布清单必须是大小不超过 1 MiB 的普通文件');
    const bytes = Buffer.alloc(stat.size + 1);
    let total = 0;
    while (total < bytes.length) {
      const count = readSync(file, bytes, total, bytes.length - total, total);
      if (count === 0) break;
      total += count;
    }
    assert(total === stat.size, '发布清单在读取时发生大小变化');
    contents = bytes.toString('utf8', 0, total);
  } catch (error) {
    if (error instanceof assert.AssertionError) throw error;
    throw new Error('无法读取 manifest-path 指定的发布清单');
  } finally {
    closeSync(file);
  }
  try {
    return JSON.parse(contents);
  } catch {
    throw new Error('发布清单不是有效的 JSON');
  }
}

if (import.meta.main) {
  try {
    await notifyRelease(readManifest(process.env['INPUT_MANIFEST-PATH']), { webhook: process.env.INPUT_WEBHOOK });
    console.log('飞书发布通知发送成功');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
