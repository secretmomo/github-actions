import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, closeSync, openSync, readFileSync } from 'node:fs';

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
}

function readManifest() {
  return JSON.parse(readFileSync('package.json', 'utf8'));
}

function releaseVersion() {
  const plan = JSON.parse(execFileSync('pnpm', ['--ignore-scripts', 'version', '-r', '--dry-run', '--json'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
  }));
  if (!plan.length) return undefined;

  const manifest = readManifest();
  const [release] = plan;
  assert(plan.length === 1 && release.name === manifest.name,
    'Changesets must target the root package only.');
  assert.equal(release.currentVersion, manifest.version);
  assert.match(release.newVersion, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/,
    'Automatic releases require a stable SemVer version.');
  return release.newVersion;
}

function prepare(patchPath) {
  assert.equal(git('status', '--porcelain'), '', 'Release preparation requires a clean checkout.');
  const base = git('rev-parse', 'HEAD');
  const version = releaseVersion();
  appendFileSync(process.env.GITHUB_OUTPUT, 'base=' + base + '\n');
  if (!version) return;

  execFileSync('pnpm', ['--ignore-scripts', 'version', '-r'], { stdio: 'inherit' });
  assert.equal(readManifest().version, version);
  git('add', '--all');
  const tree = git('write-tree');
  const patch = openSync(patchPath, 'w');
  try {
    execFileSync('git', ['diff', '--cached', '--binary', '--full-index', 'HEAD'], {
      stdio: ['ignore', patch, 'inherit'],
    });
  } finally {
    closeSync(patch);
  }
  appendFileSync(process.env.GITHUB_OUTPUT, 'version=' + version + '\ntree=' + tree + '\n');
}

function publish(base, version, tree) {
  assert.equal(git('rev-parse', 'HEAD'), base, 'Unexpected release base.');
  assert.equal(git('write-tree'), tree, 'The release contents have changed since CI.');
  assert.equal(git('diff', '--name-only'), '', 'Unstaged changes are present.');
  assert.equal(readManifest().version, version);
  assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);

  const mainRef = 'refs/heads/main';
  const tag = 'v' + version;
  const releaseRef = 'refs/tags/' + tag;
  const majorRef = 'refs/tags/v' + version.split('.')[0];
  const remoteRefs = new Map(
    git('ls-remote', '--refs', 'origin', mainRef, releaseRef, majorRef)
      .split('\n').filter(Boolean).map((line) => {
        const [hash, ref] = line.split('\t');
        return [ref, hash];
      }),
  );

  if (remoteRefs.has(releaseRef)) {
    // A successful push may have lost its response. Verify the immutable tag
    // before treating a rerun as successful.
    git('fetch', '--no-tags', 'origin', releaseRef);
    assert.equal(git('rev-parse', 'FETCH_HEAD^{tree}'), tree, tag + ' already points to another tree.');
    assert.equal(git('rev-parse', 'FETCH_HEAD^'), base, tag + ' already points to another release.');
    console.log(tag + ' was already published.');
    return;
  }

  assert.equal(remoteRefs.get(mainRef), base, 'main moved during release preparation. Run again from main.');
  git('config', 'user.name', 'github-actions[bot]');
  git('config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com');
  git('commit', '-m', 'chore: release ' + tag);
  git('tag', '-a', tag, '-m', 'Release ' + tag);
  const commit = git('rev-parse', 'HEAD');
  // Only the floating tag may move, and only from the value observed above.
  git('push', '--atomic', '--force-with-lease=' + majorRef + ':' + (remoteRefs.get(majorRef) ?? ''),
    'origin', commit + ':' + mainRef, releaseRef, commit + ':' + majorRef);
  console.log('Published ' + tag + ' from ' + commit);
}

const [command, ...args] = process.argv.slice(2);
switch (command) {
  case 'check':
    execFileSync('pnpm', ['change', 'check'], { stdio: 'inherit' });
    releaseVersion();
    break;
  case 'prepare':
    prepare(...args);
    break;
  case 'publish':
    publish(...args);
    break;
  default:
    throw new Error('Expected check, prepare, or publish.');
}
