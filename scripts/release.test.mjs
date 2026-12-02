import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepare, publish, releaseVersion } from './release.mjs';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const version = manifest.version;
const major = version.split('.')[0];
const newer = version.replace(/\d+$/, (patch) => String(BigInt(patch) + 1n));
const tag = 'v' + version;
const releaseRef = 'refs/tags/' + tag;
const majorRef = 'refs/tags/v' + major;
const mainRef = 'refs/heads/main';

function expectGit(commands) {
  const remaining = [...commands];
  return {
    git(...args) {
      const expected = remaining.shift();
      assert(expected, `Unexpected Git command: ${args.join(' ')}`);
      assert.deepEqual(args, expected[0]);
      return expected[1] ?? '';
    },
    verify() {
      assert.deepEqual(remaining, []);
    },
  };
}

const publishPreflight = [
  [['rev-parse', 'HEAD'], 'base'],
  [['write-tree'], 'tree'],
  [['diff', '--name-only']],
];

function queryRefs(...refs) {
  return [['ls-remote', '--refs', 'origin', mainRef, releaseRef, majorRef], refs.join('\n')];
}

function inspectPublishedRelease(tree = 'tree', parent = 'base') {
  const commands = [
    [['fetch', '--no-tags', 'origin', releaseRef]],
    [['rev-parse', 'FETCH_HEAD^{tree}'], tree],
  ];
  if (tree !== 'tree') return commands;
  commands.push([['rev-parse', 'FETCH_HEAD^'], parent]);
  if (parent === 'base') commands.push([['rev-parse', 'FETCH_HEAD^{commit}'], 'published']);
  return commands;
}

test('validates a single pnpm JSON array before deciding whether to release', () => {
  assert.equal(releaseVersion(() => ' \n[] \n'), undefined);
  const plan = [{ name: manifest.name, currentVersion: version, newVersion: newer }];
  assert.equal(releaseVersion(() => JSON.stringify(plan)), newer);
  for (const invalid of ['{}', 'null', JSON.stringify(plan[0])]) {
    assert.throws(() => releaseVersion(() => invalid), /JSON array/);
  }
  for (const invalid of ['[]\n[]', '[]\nreporter message']) {
    assert.throws(() => releaseVersion(() => invalid), /single JSON release plan/);
  }
  assert.throws(() => releaseVersion(() => JSON.stringify([null])), /root package only/);
});

test('prepare writes only the base when there is no changeset', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'release-plan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, 'output');
  const patch = join(dir, 'release.patch');
  const expected = expectGit([
    [['status', '--porcelain']],
    [['rev-parse', 'HEAD'], 'base'],
  ]);
  prepare(patch, {
    git: expected.git,
    output,
    execute(file, args) {
      assert.equal(file, 'pnpm');
      assert.deepEqual(args, ['--ignore-scripts', 'version', '-r', '--dry-run', '--json']);
      return '[]';
    },
  });
  expected.verify();
  assert.equal(readFileSync(output, 'utf8'), 'base=base\n');
  assert.throws(() => readFileSync(patch), { code: 'ENOENT' });
});

test('prepare writes the expected tree and patch bytes for a pending release', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'release-patch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, 'output');
  const patch = join(dir, 'release.patch');
  const expected = expectGit([
    [['status', '--porcelain']],
    [['rev-parse', 'HEAD'], 'base'],
    [['add', '--all']],
    [['write-tree'], 'tree'],
  ]);
  prepare(patch, {
    git: expected.git,
    output,
    execute(file, args, options) {
      if (file === 'pnpm') {
        if (args.includes('--dry-run')) {
          return JSON.stringify([{ name: manifest.name, currentVersion: version, newVersion: version }]);
        }
        assert.deepEqual(args, ['--ignore-scripts', 'version', '-r']);
        return;
      }
      assert.equal(file, 'git');
      assert.deepEqual(args, ['diff', '--cached', '--binary', '--full-index', 'HEAD']);
      writeFileSync(options.stdio[1], 'patch bytes');
    },
  });
  expected.verify();
  assert.equal(readFileSync(output, 'utf8'), `base=base\nversion=${version}\ntree=tree\n`);
  assert.equal(readFileSync(patch, 'utf8'), 'patch bytes');
});

test('publishes main and both tags atomically with a lease on the floating tag', () => {
  const expected = expectGit([
    ...publishPreflight,
    queryRefs(`base\t${mainRef}`, `old\t${majorRef}`),
    [['config', 'user.name', 'github-actions[bot]']],
    [['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com']],
    [['commit', '-m', 'chore: release ' + tag]],
    [['tag', '-a', tag, '-m', 'Release ' + tag]],
    [['rev-parse', 'HEAD'], 'published'],
    [['push', '--atomic', '--force-with-lease=' + majorRef + ':old', 'origin',
      'published:' + mainRef, releaseRef, 'published:' + majorRef]],
  ]);
  const messages = [];
  publish('base', version, 'tree', { git: expected.git, log: (message) => messages.push(message) });
  expected.verify();
  assert.deepEqual(messages, [`Published ${tag} from published`]);
});

test('a moved main aborts before any release mutations', () => {
  const expected = expectGit([...publishPreflight, queryRefs(`ahead\t${mainRef}`)]);
  assert.throws(() => publish('base', version, 'tree', { git: expected.git }), /main moved/);
  expected.verify();
});

test('an immutable tag with a different tree or parent is never accepted', () => {
  for (const [tree, parent, reason] of [['other', 'base', /another tree/], ['tree', 'other', /another release/]]) {
    const expected = expectGit([
      ...publishPreflight, queryRefs(`annotated\t${releaseRef}`), ...inspectPublishedRelease(tree, parent),
    ]);
    assert.throws(() => publish('base', version, 'tree', { git: expected.git }), reason);
    expected.verify();
  }
});

test('a rerun accepts the same floating target or a separately tagged newer release', () => {
  const newerRef = 'refs/tags/v' + newer;
  for (const target of ['published', 'newer-commit']) {
    const commands = [
      ...publishPreflight,
      queryRefs(`annotated\t${releaseRef}`, `${target}\t${majorRef}`),
      ...inspectPublishedRelease(),
    ];
    if (target !== 'published') {
      commands.push([['ls-remote', '--tags', 'origin', majorRef + '.*'],
        `newer-annotation\t${newerRef}\nnewer-commit\t${newerRef}^{}`]);
    }
    const expected = expectGit(commands);
    const messages = [];
    publish('base', version, 'tree', { git: expected.git, log: (message) => messages.push(message) });
    expected.verify();
    assert.deepEqual(messages, [tag + ' was already published.']);
  }
});

test('a rerun reports a missing or inconsistent floating tag without writing it', () => {
  for (const target of ['', 'unrelated']) {
    const refs = [`annotated\t${releaseRef}`];
    if (target) refs.push(`${target}\t${majorRef}`);
    const commands = [...publishPreflight, queryRefs(...refs), ...inspectPublishedRelease()];
    if (target) commands.push([['ls-remote', '--tags', 'origin', majorRef + '.*'], `published\t${releaseRef}`]);
    const expected = expectGit(commands);
    assert.throws(() => publish('base', version, 'tree', { git: expected.git }), /floating tag before retrying/);
    expected.verify();
  }
});
