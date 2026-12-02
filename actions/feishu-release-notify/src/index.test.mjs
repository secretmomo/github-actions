import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { notifyRelease, releaseMessage } from './index.mjs';

const plan = {
  schemaVersion: 1,
  packages: [
    { name: '@secret-momo/utils', version: '1.9.1', file: 'utils.tgz' },
    { name: '@secret-momo/notion', version: '3.0.2' },
  ],
};
const webhook = 'https://example.com/private-webhook';

test('按发布清单汇总多包版本和 npm 链接', async () => {
  const message = releaseMessage(plan);
  assert.equal(message.msg_type, 'interactive');
  assert.equal(message.card.schema, '2.0');
  assert.equal(message.card.header.template, 'blue');
  assert.equal(message.card.header.title.content, 'NPM 包发布成功');
  assert.equal(Object.hasOwn(message.card.header, 'subtitle'), false);
  assert.deepEqual(message.card.body.elements, [
    {
      tag: 'markdown',
      content:
        '[@secret-momo/utils](https://www.npmjs.com/package/@secret-momo/utils/v/1.9.1)  <text_tag color="blue">v1.9.1</text_tag>',
    },
    {
      tag: 'markdown',
      content:
        '[@secret-momo/notion](https://www.npmjs.com/package/@secret-momo/notion/v/3.0.2)  <text_tag color="blue">v3.0.2</text_tag>',
    },
  ]);
  await notifyRelease(plan, {
    webhook,
    fetcher: async (url, options) => {
      assert.equal(url, webhook);
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers['Content-Type'], 'application/json');
      assert.deepEqual(JSON.parse(options.body), message);
      assert(options.signal instanceof AbortSignal);
      return Response.json({ code: 0 });
    },
  });
});

test('单包发布复用卡片版式并保留包名中的下划线', () => {
  const message = releaseMessage({ packages: [{ name: '@secret-momo/a_b_c', version: '1.0.0' }] });
  assert.deepEqual(message.card.body.elements, [
    {
      tag: 'markdown',
      content:
        '[@secret-momo/a\\_b\\_c](https://www.npmjs.com/package/@secret-momo/a_b_c/v/1.0.0)  <text_tag color="blue">v1.0.0</text_tag>',
    },
  ]);
});

test('缺少 webhook 或无效清单时不会发送请求', async () => {
  const fetcher = () => assert.fail('不应发送请求');
  await assert.rejects(notifyRelease(plan, { webhook: '', fetcher }), /FEISHU_WEBHOOK/);
  await assert.rejects(notifyRelease({ packages: [] }, { webhook, fetcher }), /清单不能为空/);
  await assert.rejects(notifyRelease(plan, { webhook: 'http://example.com/hook', fetcher }), /HTTPS/);
  await assert.rejects(notifyRelease(plan, { webhook: 'https://user:password@example.com/hook', fetcher }), /不能|不包含用户凭据/);
  assert.throws(() => releaseMessage(null), /清单不能为空/);
  assert.throws(() => releaseMessage({ packages: [null] }), /无效的包名或版本/);
  assert.throws(() => releaseMessage({ packages: [{}] }), /无效的包名或版本/);
  assert.throws(() => releaseMessage({ packages: [{ name: 'pkg](https://example.com)', version: '1.0.0' }] }), /无效的包名或版本/);
});

test('预发布版本和旧包名可以生成对应链接', () => {
  const message = releaseMessage({ packages: [{ name: 'old(package)*', version: '1.0.0-beta.1' }] });
  assert.equal(message.card.body.elements[0].content,
    '[old(package)\\*](https://www.npmjs.com/package/old%28package%29*/v/1.0.0-beta.1)  <text_tag color="blue">v1.0.0-beta.1</text_tag>');
});

test('拒绝无效的 npm 包名并指出清单条目', () => {
  for (const name of ['.hidden', '_private', '-unscoped', '@scope/.hidden', 'NODE_MODULES']) {
    assert.throws(() => releaseMessage({ packages: [plan.packages[0], { name, version: '1.0.0' }] }),
      /第 2 项包含无效的包名或版本/);
  }
  assert.match(releaseMessage({ packages: [{ name: '@scope/_legacy', version: '1.0.0' }] }).card.body.elements[0].content,
    /https:\/\/www.npmjs.com\/package\/@scope\/_legacy/);
});

test('大清单按条数和字节预算展示并报告省略数量', async () => {
  const packages = Array.from({ length: 300 }, (_, i) => ({ name: `@scope/package-${i}`, version: '1.0.0' }));
  const warnings = [];
  await notifyRelease({ packages }, {
    webhook: ' ' + webhook + '\n',
    warn: (message) => warnings.push(message),
    fetcher: async (url, { body }) => {
      assert.equal(url, webhook);
      assert(Buffer.byteLength(body) <= 16 * 1024);
      const { card: { body: { elements } } } = JSON.parse(body);
      assert.equal(elements.length, 21);
      assert.match(elements[19].content, /package-19/);
      assert.equal(elements[20].content, '以及另外 280 个包');
      return Response.json({ code: 0 });
    },
  });
  assert.match(warnings[0], /省略 280 个包/);
  const longVersion = '1.0.0-' + 'a'.repeat(900);
  const message = releaseMessage({ packages: packages.slice(0, 20).map((entry) => ({ ...entry, version: longVersion })) });
  assert(Buffer.byteLength(JSON.stringify(message)) <= 16 * 1024);
  assert(message.card.body.elements.length < 21);
  assert.equal(message.card.body.elements.at(-1).content, `以及另外 ${21 - message.card.body.elements.length} 个包`);
  assert.throws(() => releaseMessage({ packages: [...packages, null] }), /第 301 项/);
});

test('通知入口对超限普通文件和 FIFO 快速失败', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'feishu-release-manifest-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entries = ['oversized manifest.json'];
  writeFileSync(join(dir, entries[0]), Buffer.alloc(1024 * 1024 + 1));
  if (process.platform !== 'win32') {
    entries.push('manifest.fifo');
    const fifo = spawnSync('mkfifo', [join(dir, entries[1])], { encoding: 'utf8', timeout: 5000 });
    assert.equal(fifo.status, 0, fifo.stderr);
  }
  for (const entry of entries) {
    const child = spawnSync(process.execPath, [resolve(import.meta.dirname, 'index.mjs')], {
      env: { ...process.env, GITHUB_WORKSPACE: dir, 'INPUT_MANIFEST-PATH': entry, INPUT_WEBHOOK: webhook },
      encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(child.status, 1, child.error?.message || child.stderr);
    assert.match(child.stderr, /不超过 1 MiB 的普通文件/);
    assert(!child.stderr.includes(entry));
    assert(!child.stderr.includes(webhook));
  }
});

test('HTTP 成功仍须确认飞书业务 code，异常不泄露 webhook', async () => {
  for (const response of [
    new Response(null, { status: 503 }),
    Response.json({ code: 19024, msg: webhook }),
    Response.json(null),
    new Response('invalid'),
  ]) {
    await assert.rejects(
      notifyRelease(plan, { webhook, fetcher: async () => response }),
      (error) => {
        assert(!error.message.includes(webhook));
        return /飞书通知/.test(error.message);
      },
    );
  }
  await assert.rejects(
    notifyRelease(plan, {
      webhook,
      fetcher: async () => {
        throw new Error(webhook);
      },
    }),
    (error) => {
      assert(!error.message.includes(webhook));
      assert.equal(error.cause, undefined);
      return /请求失败或超时/.test(error.message);
    },
  );
});

test('HTTP 错误会取消响应体，且清理失败仍报告原状态', async () => {
  for (const failCleanup of [false, true]) {
    let cancelled = false;
    const response = new Response(
      new ReadableStream({
        cancel() {
          cancelled = true;
          if (failCleanup) throw new Error('cleanup failed');
        },
      }),
      { status: 503 },
    );
    await assert.rejects(
      notifyRelease(plan, { webhook, fetcher: async () => response }),
      /飞书通知 HTTP 503/,
    );
    assert.equal(cancelled, true);
  }
});
