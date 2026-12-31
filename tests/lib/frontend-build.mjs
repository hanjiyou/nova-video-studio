import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isPathInside, REPO_ROOT, sanitizeBuildEnv, TESTS_DIR } from './paths.mjs';

const BUILD_PARENT = path.join(TESTS_DIR, '.tmp-build');
const MANIFEST_NAME = '.nova-static-manifest.json';

const EXCLUDED_FRONTEND_ENTRIES = new Set([
  'node_modules',
  '.next',
  'out',
  'coverage',
  'tsconfig.tsbuildinfo',
  'data',
  'temp',
]);

function isExcludedSecretOrRuntimeFile(name) {
  if (/^\.env(?:\.|$)/i.test(name)) return true;
  if (/\.sqlite(?:-(?:wal|shm))?$/i.test(name)) return true;
  if (name === 'sw.js' || name.startsWith('workbox-')) return true;
  return false;
}

function copyFiltered(src, dest, { rootFrontend = false } = {}) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      if (rootFrontend && EXCLUDED_FRONTEND_ENTRIES.has(entry)) continue;
      if (isExcludedSecretOrRuntimeFile(entry)) continue;
      copyFiltered(path.join(src, entry), path.join(dest, entry), { rootFrontend: false });
    }
    return;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function removeIsolatedBuildRoot(buildRoot, junctionPath) {
  const resolved = path.resolve(buildRoot);
  if (!isPathInside(BUILD_PARENT, resolved)) {
    throw new Error(`Refusing to remove non-isolated build dir: ${resolved}`);
  }
  if (junctionPath) {
    try {
      const stat = fs.lstatSync(junctionPath);
      if (stat.isSymbolicLink()) fs.unlinkSync(junctionPath);
    } catch { /* already gone */ }
  }
  fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
}

export function computeFrontendSourceDigest() {
  const hash = createHash('sha256');
  const roots = [
    path.join(REPO_ROOT, 'package.json'),
    path.join(REPO_ROOT, 'frontend', 'package.json'),
    path.join(REPO_ROOT, 'frontend', 'next.config.ts'),
    path.join(REPO_ROOT, 'frontend', 'tsconfig.json'),
    path.join(REPO_ROOT, 'frontend', 'postcss.config.mjs'),
    path.join(REPO_ROOT, 'frontend', 'src'),
    path.join(REPO_ROOT, 'backend', 'connections'),
    path.join(REPO_ROOT, 'backend', 'storage'),
    path.join(REPO_ROOT, 'backend', 'tasks'),
  ];
  const walk = target => {
    if (!fs.existsSync(target)) return;
    const stat = fs.statSync(target);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(target).sort()) {
        if (name === '__tests__' || name === 'node_modules') continue;
        if (isExcludedSecretOrRuntimeFile(name)) continue;
        walk(path.join(target, name));
      }
      return;
    }
    hash.update(path.relative(REPO_ROOT, target));
    hash.update('\0');
    hash.update(fs.readFileSync(target));
    hash.update('\0');
  };
  for (const item of roots) walk(item);
  return hash.digest('hex').slice(0, 16);
}

function collectStaticManifest(outDir, sourceDigest) {
  const files = [];
  const walk = current => {
    for (const entry of fs.readdirSync(current).sort()) {
      if (entry === MANIFEST_NAME) continue;
      const full = path.join(current, entry);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        walk(full);
      } else {
        const rel = path.relative(outDir, full).replace(/\\/g, '/');
        const sha256 = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        files.push({ rel, bytes: stat.size, sha256 });
      }
    }
  };
  walk(outDir);
  return {
    schemaVersion: 1,
    sourceDigest,
    builtAt: new Date().toISOString(),
    fileCount: files.length,
    files,
  };
}

export function verifyStaticBuildDir(staticDir, expectedDigest = computeFrontendSourceDigest()) {
  const resolved = path.resolve(staticDir);
  const indexPath = path.join(resolved, 'index.html');
  const manifestPath = path.join(resolved, MANIFEST_NAME);
  if (!fs.existsSync(indexPath)) {
    throw new Error(`Invalid static build dir (missing index.html): ${resolved}`);
  }
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Invalid static build dir (missing ${MANIFEST_NAME}; refusing unverified static dir): ${resolved}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.schemaVersion !== 1 || manifest.sourceDigest !== expectedDigest) {
    throw new Error(`Static build digest mismatch (expected ${expectedDigest}, got ${manifest.sourceDigest})`);
  }
  if (!Array.isArray(manifest.files) || manifest.files.length < 2) {
    throw new Error('Static build manifest has too few files');
  }
  if (manifest.fileCount !== manifest.files.length) {
    throw new Error(`Static build manifest fileCount mismatch (${manifest.fileCount} !== ${manifest.files.length})`);
  }

  const listed = new Set();
  for (const item of manifest.files) {
    const rel = item?.rel;
    if (
      typeof rel !== 'string' ||
      !rel ||
      rel === MANIFEST_NAME ||
      rel.includes('\\') ||
      rel.startsWith('/') ||
      rel.includes(':') ||
      rel.split('/').some(seg => seg === '' || seg === '.' || seg === '..')
    ) {
      throw new Error(`Invalid or traversal path in static build manifest: ${String(rel)}`);
    }
    if (listed.has(rel)) {
      throw new Error(`Duplicate entry in static build manifest: ${rel}`);
    }
    listed.add(rel);
    const target = path.resolve(resolved, rel);
    if (!isPathInside(resolved, target)) {
      throw new Error(`Static build manifest entry escapes root directory: ${rel}`);
    }
    if (!fs.existsSync(target)) {
      throw new Error(`Static build file missing: ${rel}`);
    }
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Static build entry must be an ordinary file: ${rel}`);
    }
    if (typeof item.bytes !== 'number' || stat.size !== item.bytes) {
      throw new Error(`Static build file size mismatch: ${rel}`);
    }
    const actualSha = createHash('sha256').update(fs.readFileSync(target)).digest('hex');
    if (actualSha !== item.sha256) {
      throw new Error(`Static build file checksum mismatch: ${rel}`);
    }
  }

  if (!listed.has('index.html')) {
    throw new Error('Static build manifest must include index.html');
  }
  const hasNextChunk = [...listed].some(rel => rel.startsWith('_next/static/') && rel.endsWith('.js'));
  if (!hasNextChunk) {
    throw new Error('Static build manifest missing _next/static/*.js bundle');
  }

  // Verify the on-disk file set matches the manifest exactly (no unlisted files or dummy overrides).
  const onDisk = new Set();
  const walkDisk = dir => {
    for (const entry of fs.readdirSync(dir)) {
      if (dir === resolved && entry === MANIFEST_NAME) continue;
      const full = path.join(dir, entry);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        throw new Error(`Symlink not permitted inside static build dir: ${entry}`);
      }
      if (stat.isDirectory()) {
        walkDisk(full);
      } else {
        const rel = path.relative(resolved, full).replace(/\\/g, '/');
        onDisk.add(rel);
      }
    }
  };
  walkDisk(resolved);
  for (const rel of onDisk) {
    if (!listed.has(rel)) {
      throw new Error(`Static build file set mismatch (unlisted file on disk: ${rel})`);
    }
  }
  if (onDisk.size !== listed.size) {
    throw new Error(`Static build file set size mismatch (disk=${onDisk.size}, manifest=${listed.size})`);
  }
  return manifest;
}

export function buildIsolatedFrontend({ reuseExternalOnly = true } = {}) {
  const digest = computeFrontendSourceDigest();
  if (reuseExternalOnly && process.env.NOVA_E2E_STATIC_DIR) {
    const resolved = path.resolve(process.env.NOVA_E2E_STATIC_DIR);
    verifyStaticBuildDir(resolved, digest);
    return {
      staticDir: resolved,
      buildRoot: null,
      digest,
      reused: true,
      cleanup() {},
    };
  }

  // Unique per-run isolated directory inside tests/.tmp-build/ (same drive as frontend/node_modules,
  // zero contention between parallel runs, gitignored, and always removed in cleanup).
  const runSuffix = `${process.pid}-${randomUUID().slice(0, 8)}`;
  const buildRoot = path.join(BUILD_PARENT, `nova-pw-frontend-${digest}-${runSuffix}`);
  const isolatedFrontend = path.join(buildRoot, 'frontend');
  const isolatedOut = path.join(isolatedFrontend, 'out');
  const isolatedNodeModules = path.join(isolatedFrontend, 'node_modules');
  const buildTempDir = path.join(buildRoot, 'tmp');

  fs.mkdirSync(buildTempDir, { recursive: true });

  // Copy root package.json (needed by next.config.ts for appVersion) and shared backend modules imported by frontend.
  fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(buildRoot, 'package.json'));
  for (const sub of ['connections', 'storage', 'tasks']) {
    copyFiltered(path.join(REPO_ROOT, 'backend', sub), path.join(buildRoot, 'backend', sub));
  }

  // Copy frontend sources without touching existing repo frontend/out or frontend/.next or any .env* files.
  copyFiltered(path.join(REPO_ROOT, 'frontend'), isolatedFrontend, { rootFrontend: true });

  // Same-drive read-only junction to frontend/node_modules so shared dependencies are never duplicated or mutated.
  const repoFrontendNodeModules = path.join(REPO_ROOT, 'frontend', 'node_modules');
  if (!fs.existsSync(repoFrontendNodeModules)) {
    removeIsolatedBuildRoot(buildRoot, null);
    throw new Error(`Missing frontend/node_modules at ${repoFrontendNodeModules}`);
  }
  fs.symlinkSync(repoFrontendNodeModules, isolatedNodeModules, 'junction');

  const nextBin = path.join(isolatedNodeModules, 'next', 'dist', 'bin', 'next');
  const result = spawnSync(process.execPath, [nextBin, 'build', '--webpack'], {
    cwd: isolatedFrontend,
    env: sanitizeBuildEnv(process.env, { tempDir: buildTempDir }),
    encoding: 'utf8',
    timeout: 240_000,
    windowsHide: true,
  });

  if (result.status !== 0 || !fs.existsSync(path.join(isolatedOut, 'index.html'))) {
    const detail = (result.stderr || result.stdout || '').slice(-2000);
    removeIsolatedBuildRoot(buildRoot, isolatedNodeModules);
    throw new Error(`Isolated frontend build failed (exit=${result.status}): ${detail}`);
  }

  const manifest = collectStaticManifest(isolatedOut, digest);
  fs.writeFileSync(path.join(isolatedOut, MANIFEST_NAME), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  verifyStaticBuildDir(isolatedOut, digest);

  return {
    staticDir: isolatedOut,
    buildRoot,
    digest,
    reused: false,
    cleanup() {
      removeIsolatedBuildRoot(buildRoot, isolatedNodeModules);
    },
  };
}
