// CI-only preload: assert the action's request without using the network.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

globalThis.fetch = async (url, init) => {
  assert.match(process.versions.node, /^24\./);
  assert.equal(url, 'https://release.invalid/hook');
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  const payload = JSON.parse(init.body);
  assert.equal(payload.msg_type, 'interactive');
  assert.equal(payload.card.header.title.content, 'NPM 包发布成功');
  assert.deepEqual(payload.card.body.elements, [{
    tag: 'markdown',
    content: '[@example/smoke](https://www.npmjs.com/package/@example/smoke/v/1.0.0)  <text_tag color="blue">v1.0.0</text_tag>',
  }]);
  writeFileSync(join(process.env.RUNNER_TEMP, 'feishu-release-smoke.sent'), '');
  return Response.json({ code: 0 });
};
