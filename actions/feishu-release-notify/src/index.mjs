import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const packageName = /^(?:@[\w.~!()*'-]+\/)?[\w.~!()*'-]+$/;
const packageVersion = /^\d+\.\d+\.\d+(?:-[a-z\d.-]+)?(?:\+[a-z\d.-]+)?$/i;

export function releaseMessage(plan) {
  assert(Array.isArray(plan?.packages) && plan.packages.length > 0, '发布清单不能为空');
  return {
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
        elements: plan.packages.map((entry) => {
          const { name, version } = entry ?? {};
          assert(typeof name === 'string' && packageName.test(name) && !/(?:^|\/)\.{1,2}$/.test(name)
            && typeof version === 'string' && packageVersion.test(version), '无效的包名或版本');
          const namePath = name.replaceAll('(', '%28').replaceAll(')', '%29');
          const label = name.replace(/[_*]/g, '\\$&');
          const url = `https://www.npmjs.com/package/${namePath}/v/${version}`;
          return {
            tag: 'markdown',
            content: `[${label}](${url})  <text_tag color="blue">v${version}</text_tag>`,
          };
        }),
      },
    },
  };
}

export async function notifyRelease(
  plan,
  { webhook, fetcher = fetch } = {},
) {
  assert(webhook?.trim(), '请通过 webhook 传入仓库的 FEISHU_WEBHOOK secret');
  assert(URL.parse(webhook)?.protocol === 'https:', '飞书通知需要有效的 HTTPS webhook');
  const body = JSON.stringify(releaseMessage(plan));
  let response;
  try {
    response = await fetcher(webhook.trim(), {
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
  let contents;
  try {
    const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
    contents = readFileSync(resolve(workspace, path), 'utf8');
  } catch {
    throw new Error('无法读取 manifest-path 指定的发布清单');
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
