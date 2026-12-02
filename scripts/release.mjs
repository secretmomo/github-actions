import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, closeSync, openSync, readFileSync } from 'node:fs';

const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function defaultGit(...args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
}

function readManifest() {
  return JSON.parse(readFileSync('package.json', 'utf8'));
}

export function releaseVersion(execute = execFileSync) {
  const output = execute('pnpm', ['--ignore-scripts', 'version', '-r', '--dry-run', '--json'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
  });
  let plan;
  try {
    plan = JSON.parse(output.trim());
  } catch {
    throw new Error('Expected a single JSON release plan from pnpm.');
  }
  assert(Array.isArray(plan), 'Expected pnpm release plan to be a JSON array.');
  if (plan.length === 0) return undefined;

  const manifest = readManifest();
  const [release] = plan;
  assert(plan.length === 1 && release?.name === manifest.name,
    'Changesets must target the root package only.');
  assert.equal(release.currentVersion, manifest.version);
  assert.match(release.newVersion, stableVersion,
    'Automatic releases require a stable SemVer version.');
  return release.newVersion;
}

export function prepare(patchPath, { git = defaultGit, execute = execFileSync, output = process.env.GITHUB_OUTPUT } = {}) {
  assert.equal(git('status', '--porcelain'), '', 'Release preparation requires a clean checkout.');
  const base = git('rev-parse', 'HEAD');
  const version = releaseVersion(execute);
  appendFileSync(output, 'base=' + base + '\n');
  if (!version) return;

  execute('pnpm', ['--ignore-scripts', 'version', '-r'], { stdio: 'inherit' });
  assert.equal(readManifest().version, version);
  git('add', '--all');
  const tree = git('write-tree');
  const patch = openSync(patchPath, 'w');
  try {
    execute('git', ['diff', '--cached', '--binary', '--full-index', 'HEAD'], {
      stdio: ['ignore', patch, 'inherit'],
    });
  } finally {
    closeSync(patch);
  }
  appendFileSync(output, 'version=' + version + '\ntree=' + tree + '\n');
}

function parseRefs(output) {
  return new Map(output.split('\n').filter(Boolean).map((line) => {
    const [hash, ref] = line.split('\t');
    return [ref, hash];
  }));
}

function isNewerMajorTagTarget(git, majorRef, version, target) {
  if (!target) return false;
  const refs = parseRefs(git('ls-remote', '--tags', 'origin', majorRef + '.*'));
  const current = version.split('.').map(BigInt);
  for (const [ref, hash] of refs) {
    const parsed = stableVersion.exec(ref.slice('refs/tags/v'.length));
    if (!parsed || !ref.startsWith(majorRef + '.') || (refs.get(ref + '^{}') ?? hash) !== target) continue;
    const [, , minor, patch] = parsed;
    if (BigInt(minor) > current[1] || (BigInt(minor) === current[1] && BigInt(patch) > current[2])) return true;
  }
  return false;
}

export function publish(base, version, tree, { git = defaultGit, log = console.log } = {}) {
  assert.equal(git('rev-parse', 'HEAD'), base, 'Unexpected release base.');
  assert.equal(git('write-tree'), tree, 'The release contents have changed since CI.');
  assert.equal(git('diff', '--name-only'), '', 'Unstaged changes are present.');
  assert.equal(readManifest().version, version);
  assert.match(version, stableVersion);

  const mainRef = 'refs/heads/main';
  const tag = 'v' + version;
  const releaseRef = 'refs/tags/' + tag;
  const majorRef = 'refs/tags/v' + version.split('.')[0];
  const remoteRefs = parseRefs(git('ls-remote', '--refs', 'origin', mainRef, releaseRef, majorRef));

  if (remoteRefs.has(releaseRef)) {
    // A successful push may have lost its response. Verify the immutable tag
    // before treating a rerun as successful.
    git('fetch', '--no-tags', 'origin', releaseRef);
    assert.equal(git('rev-parse', 'FETCH_HEAD^{tree}'), tree, tag + ' already points to another tree.');
    assert.equal(git('rev-parse', 'FETCH_HEAD^'), base, tag + ' already points to another release.');
    const commit = git('rev-parse', 'FETCH_HEAD^{commit}');
    const majorTarget = remoteRefs.get(majorRef);
    assert(majorTarget === commit || isNewerMajorTagTarget(git, majorRef, version, majorTarget),
      `${tag} was already published, but ${majorRef} is missing or points elsewhere. Check the floating tag before retrying.`);
    log(tag + ' was already published.');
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
  log('Published ' + tag + ' from ' + commit);
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case 'check':
      execFileSync('pnpm', ['change', 'check'], { stdio: 'inherit' });
      releaseVersion();
      break;
    case 'prepare':
      prepare(args[0]);
      break;
    case 'publish':
      publish(...args.slice(0, 3));
      break;
    default:
      throw new Error('Expected check, prepare, or publish.');
  }
}
