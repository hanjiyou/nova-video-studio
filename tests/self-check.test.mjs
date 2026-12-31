import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  assertIsolatedTempDirectory,
  createIsolatedRunRoot,
  ELECTRON_EXE_PATH,
  REPO_ROOT,
  safeRemoveTempDir,
  sanitizeBuildEnv,
  sanitizeIsolatedEnv,
  TESTS_DIR,
} from './lib/paths.mjs';
import { evaluatePackagedIdentity, validatePackagedExePath } from './lib/electron-launcher.mjs';
import { verifyStaticBuildDir } from './lib/frontend-build.mjs';
import { createSyntheticPngBuffer, sha256Hex } from './lib/synthetic-media.mjs';
import { assertReportClean, createSanitizingLineStream, evaluateSuiteExitCode, sanitizeNote, sanitizeStreamText, writeReports } from './lib/reporter.mjs';

const require = createRequire(import.meta.url);
const { createNetworkGuard } = require('./lib/network-guard.cjs');

test('self-check: isolation guard rejects repo root, user profile, APPDATA and empty paths', () => {
  assert.throws(() => assertIsolatedTempDirectory(''), /non-empty/);
  assert.throws(() => assertIsolatedTempDirectory(REPO_ROOT), /os\.tmpdir/);
  assert.throws(() => assertIsolatedTempDirectory(path.join(REPO_ROOT, 'tests', 'tmp')), /os\.tmpdir/);
  if (process.env.APPDATA) {
    assert.throws(() => assertIsolatedTempDirectory(process.env.APPDATA), /os\.tmpdir|protected/);
  }
  if (process.env.USERPROFILE) {
    assert.throws(() => assertIsolatedTempDirectory(process.env.USERPROFILE), /os\.tmpdir|protected/);
  }
});

test('self-check: strict env allowlist drops arbitrary secrets, proxy, portable, token and DB vars', () => {
  const layout = createIsolatedRunRoot('nova-pw-env-');
  try {
    const dirtyEnv = {
      PATH: process.env.PATH,
      SYSTEMROOT: process.env.SYSTEMROOT,
      PORTABLE_EXECUTABLE_DIR: 'C:\\RealPortable',
      ELECTRON_RUN_AS_NODE: '1',
      NOVA_TASK_DB: 'C:\\RealUser\\tasks.sqlite',
      NOVA_RELEASE_TOKEN: 'ghp_secret_token_value',
      SYNTHETIC_API_KEY: 'should-not-leak',
      NOVA_API_BASE_URL: 'https://real.provider.invalid/v1',
      OPENAI_API_KEY: 'sk-never-inherit',
      HTTP_PROXY: 'http://proxy.invalid:8080',
      HTTPS_PROXY: 'http://proxy.invalid:8080',
      NOVA_CDP_ENABLED: 'true',
      NOVA_AGENT_ENABLED: 'true',
    };
    const clean = sanitizeIsolatedEnv(dirtyEnv, layout);
    assert.equal(clean.NOVA_DATA_DIR, layout.dataDir);
    assert.equal(clean.APPDATA, layout.appDataDir);
    assert.equal(clean.LOCALAPPDATA, layout.localAppDataDir);
    assert.equal(clean.USERPROFILE, layout.homeDir);
    assert.equal(clean.HOME, layout.homeDir);
    assert.equal(clean.TEMP, layout.tempDir);
    assert.equal(clean.TMP, layout.tempDir);
    for (const forbidden of [
      'PORTABLE_EXECUTABLE_DIR',
      'ELECTRON_RUN_AS_NODE',
      'NOVA_TASK_DB',
      'NOVA_RELEASE_TOKEN',
      'SYNTHETIC_API_KEY',
      'NOVA_API_BASE_URL',
      'OPENAI_API_KEY',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'NOVA_CDP_ENABLED',
      'NOVA_AGENT_ENABLED',
    ]) {
      assert.equal(clean[forbidden], undefined, `Env var ${forbidden} must be stripped by allowlist`);
    }
    const buildEnv = sanitizeBuildEnv(dirtyEnv, { tempDir: layout.tempDir });
    assert.equal(buildEnv.SYNTHETIC_API_KEY, undefined);
    assert.equal(buildEnv.NOVA_API_BASE_URL, undefined);
    assert.equal(buildEnv.OPENAI_API_KEY, undefined);
  } finally {
    safeRemoveTempDir(layout.root);
  }
});

test('self-check: network guard blocks protocol-relative //outside.invalid, unregistered loopback ports, external hosts and hostile redirects', async () => {
  const blocked = [];
  const guard = createNetworkGuard({
    opensosenOrigin: 'http://127.0.0.1:41001',
    toapisOrigin: 'http://127.0.0.1:41002',
    toapisCdnOrigin: 'http://127.0.0.1:41003',
    getBackendPort: () => '41000',
    onBlocked: evt => blocked.push(evt),
  });

  // Valid mapped URLs resolve strictly to registered 127.0.0.1 ports
  assert.equal(guard.resolveMappedUrl('https://api.toapis.cn/v1/models?type=video').mappedUrl, 'http://127.0.0.1:41002/v1/models?type=video');
  assert.equal(guard.resolveMappedUrl('http://127.0.0.1:41000/api/nova/config').mappedUrl, 'http://127.0.0.1:41000/api/nova/config');

  // Protocol-relative //outside.invalid path on a mapped origin MUST stay pinned to 127.0.0.1:41002 (never resolve to outside.invalid!)
  const slashSlash = guard.resolveMappedUrl('https://api.toapis.cn//outside.invalid/leak?x=1');
  assert.equal(new URL(slashSlash.mappedUrl).origin, 'http://127.0.0.1:41002');
  assert.equal(new URL(slashSlash.mappedUrl).hostname, '127.0.0.1');

  // Unregistered loopback ports, localhost, and external hosts MUST be blocked
  assert.throws(() => guard.resolveMappedUrl('http://127.0.0.1:9999/secret'), { code: 'E2E_UNREGISTERED_LOOPBACK_PORT' });
  assert.throws(() => guard.resolveMappedUrl('http://localhost:41000/api'), { code: 'E2E_EXTERNAL_NETWORK_BLOCKED' });
  assert.throws(() => guard.resolveMappedUrl('https://outside.invalid/leak'), { code: 'E2E_EXTERNAL_NETWORK_BLOCKED' });
  assert.throws(() => guard.resolveMappedUrl('https://api.github.com/repos/x/y'), { code: 'E2E_EXTERNAL_NETWORK_BLOCKED' });

  // Hostile redirect from a mapped origin to an external host MUST be blocked before following
  const fakeFetch = async () => new Response(null, { status: 302, headers: { location: 'https://evil.invalid/steal' } });
  await assert.rejects(
    () => guard.guardedFetch(fakeFetch, 'https://cdn.toapis.invalid/redirect/v1.mp4', { headers: { Authorization: 'Bearer nope' } }),
    { code: 'E2E_EXTERNAL_NETWORK_BLOCKED' },
  );

  // Valid cross-origin redirect strips Authorization header
  const seenHeaders = [];
  let hop = 0;
  const crossOriginFetch = async (url, init) => {
    seenHeaders.push({ url, auth: new Headers(init.headers).get('authorization') });
    if (hop++ === 0) {
      return new Response(null, { status: 302, headers: { location: 'https://cdn.toapis.invalid/video/final.mp4' } });
    }
    return new Response('ok', { status: 200 });
  };
  const okRes = await guard.guardedFetch(crossOriginFetch, 'https://api.toapis.cn/v1/redirect', { headers: { Authorization: 'Bearer secret-key' } });
  assert.equal(okRes.status, 200);
  assert.equal(seenHeaders[0].auth, 'Bearer secret-key');
  assert.equal(seenHeaders[1].auth, null);
  assert.ok(blocked.length >= 4);
});

test('self-check: verifyStaticBuildDir rejects dummy index.html, unlisted files, duplicates, and traversal', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-pw-dummy-static-'));
  try {
    const digest = 'expected12345678';
    const jsDir = path.join(tmp, '_next', 'static');
    fs.mkdirSync(jsDir, { recursive: true });
    const js1 = Buffer.from('console.log(1);');
    const js2 = Buffer.from('console.log(2);');
    const idx = Buffer.from('<html>dummy</html>');
    fs.writeFileSync(path.join(tmp, 'index.html'), idx);
    fs.writeFileSync(path.join(jsDir, 'a.js'), js1);
    fs.writeFileSync(path.join(jsDir, 'b.js'), js2);

    assert.throws(() => verifyStaticBuildDir(tmp, digest), /missing \.nova-static-manifest\.json/);

    // 1. Digest mismatch
    fs.writeFileSync(path.join(tmp, '.nova-static-manifest.json'), JSON.stringify({
      schemaVersion: 1,
      sourceDigest: '0000000000000000',
      fileCount: 1,
      files: [{ rel: 'index.html', bytes: idx.length, sha256: sha256Hex(idx) }],
    }));
    assert.throws(() => verifyStaticBuildDir(tmp, digest), /digest mismatch/);

    // 2. Unlisted dummy index.html (only JS files in manifest) MUST be rejected!
    fs.writeFileSync(path.join(tmp, '.nova-static-manifest.json'), JSON.stringify({
      schemaVersion: 1,
      sourceDigest: digest,
      fileCount: 2,
      files: [
        { rel: '_next/static/a.js', bytes: js1.length, sha256: sha256Hex(js1) },
        { rel: '_next/static/b.js', bytes: js2.length, sha256: sha256Hex(js2) },
      ],
    }));
    assert.throws(() => verifyStaticBuildDir(tmp, digest), /index\.html|file set/i);

    // 3. Duplicate entries in manifest MUST be rejected!
    fs.writeFileSync(path.join(tmp, '.nova-static-manifest.json'), JSON.stringify({
      schemaVersion: 1,
      sourceDigest: digest,
      fileCount: 3,
      files: [
        { rel: 'index.html', bytes: idx.length, sha256: sha256Hex(idx) },
        { rel: '_next/static/a.js', bytes: js1.length, sha256: sha256Hex(js1) },
        { rel: '_next/static/a.js', bytes: js1.length, sha256: sha256Hex(js1) },
      ],
    }));
    assert.throws(() => verifyStaticBuildDir(tmp, digest), /duplicate/i);

    // 4. Path traversal MUST be rejected!
    fs.writeFileSync(path.join(tmp, '.nova-static-manifest.json'), JSON.stringify({
      schemaVersion: 1,
      sourceDigest: digest,
      fileCount: 3,
      files: [
        { rel: 'index.html', bytes: idx.length, sha256: sha256Hex(idx) },
        { rel: '_next/static/a.js', bytes: js1.length, sha256: sha256Hex(js1) },
        { rel: '../escape.js', bytes: 1, sha256: sha256Hex(Buffer.from('x')) },
      ],
    }));
    assert.throws(() => verifyStaticBuildDir(tmp, digest), /traversal|invalid|outside/i);

    // 5. Extra unlisted file on disk MUST be rejected!
    fs.writeFileSync(path.join(tmp, 'extra-injected.js'), 'evil();');
    fs.writeFileSync(path.join(tmp, '.nova-static-manifest.json'), JSON.stringify({
      schemaVersion: 1,
      sourceDigest: digest,
      fileCount: 3,
      files: [
        { rel: 'index.html', bytes: idx.length, sha256: sha256Hex(idx) },
        { rel: '_next/static/a.js', bytes: js1.length, sha256: sha256Hex(js1) },
        { rel: '_next/static/b.js', bytes: js2.length, sha256: sha256Hex(js2) },
      ],
    }));
    assert.throws(() => verifyStaticBuildDir(tmp, digest), /unlisted|file set/i);

    // 6. Exact complete file set passes!
    fs.unlinkSync(path.join(tmp, 'extra-injected.js'));
    const okManifest = verifyStaticBuildDir(tmp, digest);
    assert.equal(okManifest.fileCount, 3);
  } finally {
    safeRemoveTempDir(tmp);
  }
});

test('self-check: safe junction cleanup deletes temp dir without touching junction target', () => {
  const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-pw-target-'));
  const sentinel = path.join(targetDir, 'keep-me.txt');
  fs.writeFileSync(sentinel, 'intact');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-pw-junc-'));
  const linkPath = path.join(tempRoot, 'linked-node_modules');
  try {
    fs.symlinkSync(targetDir, linkPath, 'junction');
    safeRemoveTempDir(tempRoot, { junctions: [linkPath] });
    assert.equal(fs.existsSync(tempRoot), false);
    assert.equal(fs.existsSync(sentinel), true);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'intact');
  } finally {
    safeRemoveTempDir(targetDir);
  }
});

test('self-check: packaged EXE validator rejects missing path, dev electron.exe, installers, and blocks uncontained launch by default', () => {
  assert.equal(validatePackagedExePath('').valid, false);
  assert.equal(validatePackagedExePath('').reason, 'MISSING_EXE_ENV');
  assert.equal(validatePackagedExePath(path.join(os.tmpdir(), 'does-not-exist-nova.exe')).reason, 'EXE_NOT_FOUND');
  if (fs.existsSync(ELECTRON_EXE_PATH)) {
    assert.equal(validatePackagedExePath(ELECTRON_EXE_PATH).reason, 'DEV_ELECTRON_REJECTED');
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-pw-pkgcheck-'));
  try {
    const fakeInstaller = path.join(tmp, 'Nova-Studio-3.6.14-x64.exe');
    fs.writeFileSync(fakeInstaller, 'fake');
    assert.equal(validatePackagedExePath(fakeInstaller).reason, 'INSTALLER_EXE_REJECTED');
    const fakeAppNoAsar = path.join(tmp, 'Nova Studio.exe');
    fs.writeFileSync(fakeAppNoAsar, 'fake');
    assert.equal(validatePackagedExePath(fakeAppNoAsar).reason, 'MISSING_APP_ASAR');
  } finally {
    safeRemoveTempDir(tmp);
  }
});

test('self-check: electron-builder whitelist excludes tests directory and playwright-core', () => {
  const builderYml = fs.readFileSync(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf8');
  assert.equal(/^\s*-\s*tests\b/m.test(builderYml), false, 'electron-builder.yml must not include tests/');
  const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(rootPkg.dependencies?.['playwright-core'], undefined);
  assert.equal(rootPkg.dependencies?.['pngjs'], undefined);
  const gitignore = fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8');
  assert.match(gitignore, /^node_modules\/$/m);
  assert.match(gitignore, /^tests\/reports\/$/m);
  assert.match(gitignore, /^tests\/\.tmp-build\/$/m);
});

test('self-check: synthetic PNG generator produces valid distinct PNG buffers via pngjs', () => {
  const a = createSyntheticPngBuffer({ width: 512, height: 512, rgb: [10, 20, 30], seedByte: 1 });
  const b = createSyntheticPngBuffer({ width: 1280, height: 720, rgb: [40, 50, 60], seedByte: 2 });
  assert.deepEqual(a.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  assert.equal(a.readUInt32BE(16), 512);
  assert.equal(a.readUInt32BE(20), 512);
  assert.equal(b.readUInt32BE(16), 1280);
  assert.equal(b.readUInt32BE(20), 720);
  assert.notEqual(sha256Hex(a), sha256Hex(b));
});

function writeSyntheticMinimalAsar(asarPath, pkgObj, { includeH3Rules = true } = {}) {
  const pkgBytes = Buffer.from(JSON.stringify(pkgObj), 'utf8');
  const headerObj = {
    files: {
      'package.json': { size: pkgBytes.length, offset: '0' },
      ...(includeH3Rules ? {
        backend: { files: { connections: { files: { 'toapis-h3-rules.json': { size: 2, offset: String(pkgBytes.length) } } } } },
      } : {}),
    },
  };
  const headerJson = Buffer.from(JSON.stringify(headerObj), 'utf8');
  const paddedLen = Math.ceil(headerJson.length / 4) * 4;
  const headerPadded = Buffer.concat([headerJson, Buffer.alloc(paddedLen - headerJson.length)]);
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(paddedLen + 8, 4);
  prefix.writeUInt32LE(paddedLen + 4, 8);
  prefix.writeUInt32LE(headerJson.length, 12);
  fs.mkdirSync(path.dirname(asarPath), { recursive: true });
  fs.writeFileSync(asarPath, Buffer.concat([prefix, headerPadded, pkgBytes, Buffer.from('{}')]));
}

test('self-check: E08 offline channel/identity & strict 40-hex commit proof across validator, run-suite entry, and packaged report', () => {
  const COMMIT_A = 'a'.repeat(40);
  const COMMIT_B = 'b'.repeat(40);

  // 1. Valid local-preview metadata (from scripts/build-openchatcut-preview.cjs) is recognized as local-preview, blocked by containment gate by default
  const previewMeta = {
    packageName: 'nova-studio-editor-preview',
    productName: 'Nova Studio Editor Preview',
    version: '3.6.14-local.1',
    hasTestsDir: false,
    hasPlaywright: false,
    hasToapisRules: false,
    novaLocalPreview: { schemaVersion: 1, engineCommit: COMMIT_A, publication: 'never' },
    novaUpdate: null,
    novaBuild: null,
  };
  const previewDefault = evaluatePackagedIdentity(previewMeta, { exeName: 'Nova Studio Editor Preview.exe', allowLaunch: false });
  assert.equal(previewDefault.valid, false);
  assert.equal(previewDefault.reason, 'PACKAGED_CONTAINMENT_UNPROVEN');
  assert.equal(previewDefault.identity.channel, 'local-preview');
  assert.equal(previewDefault.buildScope, 'old_package_smoke_only');
  assert.equal(evaluatePackagedIdentity(previewMeta, { exeName: 'Nova Studio Editor Preview.exe', requireH3Build: true, allowLaunch: false }).reason, 'H3_BUILD_MISMATCH');

  // 2. Forged nova-image with wrong profile/appId/productName MUST be rejected even when allowLaunch=true!
  const forgedNova = {
    packageName: 'nova-image',
    productName: 'Evil Cloned App',
    version: '3.6.15',
    hasTestsDir: false,
    hasPlaywright: false,
    hasToapisRules: true,
    novaUpdate: { profile: 'release', appId: 'com.evil.fake', productName: 'Evil Cloned App' },
    novaBuild: { commit: COMMIT_A, clean: true },
  };
  assert.equal(evaluatePackagedIdentity(forgedNova, { exeName: 'Evil Cloned App.exe', allowLaunch: true }).reason, 'IDENTITY_MISMATCH');

  // 3. Valid github-test metadata without clean commit or without expectedCommit MUST NOT be proven current
  const ghTestMeta = {
    packageName: 'nova-image',
    productName: 'Nova Studio GitHub Test',
    version: '3.6.15',
    hasTestsDir: false,
    hasPlaywright: false,
    hasToapisRules: true,
    novaUpdate: { profile: 'github-test', appId: 'com.novaimage.studio.github-test', productName: 'Nova Studio GitHub Test' },
    novaBuild: null,
  };
  assert.equal(evaluatePackagedIdentity(ghTestMeta, { exeName: 'Nova Studio GitHub Test.exe', allowLaunch: false }).reason, 'PACKAGED_CONTAINMENT_UNPROVEN');
  assert.equal(evaluatePackagedIdentity(ghTestMeta, { exeName: 'Nova Studio GitHub Test.exe', requireH3Build: true, allowLaunch: false }).reason, 'BUILD_EVIDENCE_MISSING');
  assert.equal(evaluatePackagedIdentity(ghTestMeta, { exeName: 'Nova Studio GitHub Test.exe', expectedVersion: '3.6.16', allowLaunch: false }).reason, 'VERSION_MISMATCH');
  assert.equal(evaluatePackagedIdentity(ghTestMeta, { exeName: 'Nova Studio GitHub Test.exe', expectedChannel: 'release', allowLaunch: false }).reason, 'CHANNEL_MISMATCH');

  // 4. Strict 40-hex commit proof: short/invalid commit, missing expectedCommit, dirty tree, or mismatched 40-hex commit MUST NOT be current_h3_commit_proven!
  const releaseClean = {
    packageName: 'nova-image',
    productName: 'Nova Image Studio',
    version: '3.6.15',
    hasTestsDir: false,
    hasPlaywright: false,
    hasToapisRules: true,
    novaUpdate: { profile: 'release', appId: 'com.novaimage.studio', productName: 'Nova Image Studio' },
    novaBuild: { commit: COMMIT_A, clean: true },
  };
  // Missing expectedCommit even with clean 40-hex commit in package -> NOT proven current; strict mode blocks!
  const noExpected = evaluatePackagedIdentity(releaseClean, { exeName: 'Nova Image Studio.exe', requireH3Build: true, allowLaunch: true });
  assert.equal(noExpected.valid, false);
  assert.equal(noExpected.reason, 'BUILD_EVIDENCE_MISSING');
  assert.equal(noExpected.buildScope, 'h3_rules_without_current_commit_proof');

  // Single-char or 7-char package commit -> rejected even if expectedCommit omitted or provided!
  const shortPkgCommit = { ...releaseClean, novaBuild: { commit: 'x', clean: true } };
  assert.equal(evaluatePackagedIdentity(shortPkgCommit, { exeName: 'Nova Image Studio.exe', requireH3Build: true, allowLaunch: true }).reason, 'BUILD_EVIDENCE_MISSING');
  assert.equal(evaluatePackagedIdentity(shortPkgCommit, { exeName: 'Nova Image Studio.exe', expectedCommit: COMMIT_A, requireH3Build: true, allowLaunch: true }).reason, 'BUILD_COMMIT_MISMATCH');

  // Malformed expectedCommit (not 40 lowercase hex) -> BUILD_COMMIT_INVALID
  assert.equal(evaluatePackagedIdentity(releaseClean, { exeName: 'Nova Image Studio.exe', expectedCommit: 'c8f52f6', requireH3Build: true, allowLaunch: true }).reason, 'BUILD_COMMIT_INVALID');
  assert.equal(evaluatePackagedIdentity(releaseClean, { exeName: 'Nova Image Studio.exe', expectedCommit: 'A'.repeat(40), requireH3Build: true, allowLaunch: true }).reason, 'BUILD_COMMIT_INVALID');

  // Mismatched 40-hex commit -> BUILD_COMMIT_MISMATCH
  assert.equal(evaluatePackagedIdentity(releaseClean, { exeName: 'Nova Image Studio.exe', expectedCommit: COMMIT_B, requireH3Build: true, allowLaunch: true }).reason, 'BUILD_COMMIT_MISMATCH');

  // Dirty worktree (clean: false) -> rejected!
  const dirtyPkg = { ...releaseClean, novaBuild: { commit: COMMIT_A, clean: false } };
  assert.equal(evaluatePackagedIdentity(dirtyPkg, { exeName: 'Nova Image Studio.exe', expectedCommit: COMMIT_A, requireH3Build: true, allowLaunch: true }).reason, 'BUILD_COMMIT_MISMATCH');
  assert.equal(evaluatePackagedIdentity(dirtyPkg, { exeName: 'Nova Image Studio.exe', requireH3Build: true, allowLaunch: true }).reason, 'BUILD_EVIDENCE_MISSING');

  // Missing H3 rules even with matching clean 40-hex commit -> H3_BUILD_MISMATCH / old_package_smoke_only
  const noRules = { ...releaseClean, hasToapisRules: false };
  const noRulesRes = evaluatePackagedIdentity(noRules, { exeName: 'Nova Image Studio.exe', expectedCommit: COMMIT_A, requireH3Build: true, allowLaunch: true });
  assert.equal(noRulesRes.reason, 'H3_BUILD_MISMATCH');
  assert.equal(noRulesRes.buildScope, 'old_package_smoke_only');

  // Exact matching clean 40-hex commit + H3 rules -> current_h3_commit_proven, STILL blocked by default containment gate!
  const exactDefault = evaluatePackagedIdentity(releaseClean, { exeName: 'Nova Image Studio.exe', expectedVersion: '3.6.15', expectedCommit: COMMIT_A, requireH3Build: true, allowLaunch: false });
  assert.equal(exactDefault.valid, false);
  assert.equal(exactDefault.reason, 'PACKAGED_CONTAINMENT_UNPROVEN');
  assert.equal(exactDefault.identity.channel, 'release');
  assert.equal(exactDefault.buildScope, 'current_h3_commit_proven');

  // 5. End-to-end run-suite.mjs packaged precheck + report consistency on synthetic temp app.asar (ZERO real EXE launched!)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-pw-e08-synth-'));
  try {
    const fakeExe = path.join(tmp, 'win-unpacked', 'Nova Image Studio.exe');
    const fakeAsar = path.join(tmp, 'win-unpacked', 'resources', 'app.asar');
    const repDir = path.join(tmp, 'reports');
    fs.mkdirSync(path.dirname(fakeExe), { recursive: true });
    fs.writeFileSync(fakeExe, 'MZ00');
    writeSyntheticMinimalAsar(fakeAsar, {
      name: 'nova-image',
      productName: 'Nova Image Studio',
      version: '3.6.15',
      novaUpdate: { profile: 'release', appId: 'com.novaimage.studio', productName: 'Nova Image Studio' },
      novaBuild: { commit: COMMIT_A, clean: true },
    }, { includeH3Rules: true });

    // Case A: requireH3Build=true without NOVA_E2E_EXPECTED_COMMIT -> blocked with BUILD_EVIDENCE_MISSING & currentBuildProven=false
    const resMissing = spawnSync(process.execPath, [path.join(TESTS_DIR, 'run-suite.mjs'), 'packaged'], {
      cwd: TESTS_DIR,
      env: { ...process.env, NOVA_E2E_EXE: fakeExe, NOVA_E2E_REQUIRE_H3_PACKAGED: 'true', NOVA_E2E_EXPECTED_COMMIT: '', NOVA_E2E_PACKAGED_ALLOW_LAUNCH: 'false', NOVA_E2E_REPORT_DIR: repDir },
      encoding: 'utf8',
    });
    assert.equal(resMissing.status, 2);
    const repMissing = JSON.parse(fs.readFileSync(path.join(repDir, 'packaged-results.json'), 'utf8'));
    assert.equal(repMissing.environment.targetPackageVersion, '3.6.15');
    assert.equal(repMissing.environment.packagedPrecheck.reason, 'BUILD_EVIDENCE_MISSING');
    assert.equal(repMissing.environment.packagedPrecheck.currentBuildProven, false);
    assert.equal(repMissing.cases[0].status, 'blocked');

    // Case B: exact 40-hex NOVA_E2E_EXPECTED_COMMIT -> currentBuildProven=true, STILL blocked pre-launch with PACKAGED_CONTAINMENT_UNPROVEN!
    const resExact = spawnSync(process.execPath, [path.join(TESTS_DIR, 'run-suite.mjs'), 'packaged'], {
      cwd: TESTS_DIR,
      env: { ...process.env, NOVA_E2E_EXE: fakeExe, NOVA_E2E_REQUIRE_H3_PACKAGED: 'true', NOVA_E2E_EXPECTED_COMMIT: COMMIT_A, NOVA_E2E_PACKAGED_ALLOW_LAUNCH: 'false', NOVA_E2E_REPORT_DIR: repDir },
      encoding: 'utf8',
    });
    assert.equal(resExact.status, 2);
    const repExact = JSON.parse(fs.readFileSync(path.join(repDir, 'packaged-results.json'), 'utf8'));
    assert.equal(repExact.environment.packagedPrecheck.reason, 'PACKAGED_CONTAINMENT_UNPROVEN');
    assert.equal(repExact.environment.packagedPrecheck.buildScope, 'current_h3_commit_proven');
    assert.equal(repExact.environment.packagedPrecheck.currentBuildProven, true);
    assert.equal(repExact.counts.blocked, 1);
    assert.equal(repExact.counts.passed, 0);
  } finally {
    safeRemoveTempDir(tmp);
  }
});

test('self-check: streaming UTF-8 line sanitizer prevents cross-chunk Bearer/snapshot leaks, handles CRLF, missing EOF newline, split Chinese, and preserves TAP', () => {
  const sampleLines = [
    'TAP version 13\r\n',
    'ok 1 - 中文测试：跨块无损且脱敏 Bearer secretToken_CrossChunk_9876543210\r\n',
    'not ok 2 - leak check {"input_snapshot_json":"{\\"prompt\\":\\"绝密中文提示词_NEVER_LEAK\\"}","token":"Bearer anotherSecret_123456"}\n',
    '# trailing-no-newline Bearer tailSecret_77777777 {"input_snapshot_json":"{\\"prompt\\":\\"末尾无换行秘密\\"}"}',
  ].join('');
  const rawBytes = Buffer.from(sampleLines, 'utf8');

  // Test multiple chunk sizes including 1-byte (splits EVERY multi-byte UTF-8 Chinese char & secret token!) and 5-byte / 13-byte
  for (const chunkSize of [1, 2, 5, 13, 37]) {
    let out = '';
    const stream = createSanitizingLineStream(line => { out += line; });
    for (let i = 0; i < rawBytes.length; i += chunkSize) {
      stream.push(rawBytes.subarray(i, i + chunkSize));
    }
    stream.flush();

    // Zero secret or snapshot leakage across ANY chunk boundary!
    assert.equal(out.includes('secretToken_CrossChunk_9876543210'), false, `chunkSize=${chunkSize} leaked Bearer #1`);
    assert.equal(out.includes('anotherSecret_123456'), false, `chunkSize=${chunkSize} leaked Bearer #2`);
    assert.equal(out.includes('tailSecret_77777777'), false, `chunkSize=${chunkSize} leaked trailing Bearer`);
    assert.equal(out.includes('绝密中文提示词_NEVER_LEAK'), false, `chunkSize=${chunkSize} leaked snapshot #1`);
    assert.equal(out.includes('末尾无换行秘密'), false, `chunkSize=${chunkSize} leaked trailing snapshot`);

    // Multi-byte Chinese preserved intact (no U+FFFD replacement chars!), CRLF preserved, TAP lines intact!
    assert.equal(out.includes('\uFFFD'), false, `chunkSize=${chunkSize} corrupted UTF-8 bytes`);
    assert.ok(out.includes('ok 1 - 中文测试：跨块无损且脱敏 [redacted]\r\n'), `chunkSize=${chunkSize} broke Chinese/CRLF TAP line`);
    assert.ok(out.includes('not ok 2 - leak check {"input_snapshot_json":"[redacted]","token":"[redacted]"}\n'), `chunkSize=${chunkSize} broke line #2`);
    assert.ok(out.endsWith('# trailing-no-newline [redacted] {"input_snapshot_json":"[redacted]"}'), `chunkSize=${chunkSize} broke trailing EOF line`);
  }
});

test('self-check: reporter redacts secrets/URLs/paths/snapshots, separates source vs target versions, and refuses zero executed tests', () => {
  assert.throws(() => assertReportClean({ msg: 'Bearer secret123456' }), /forbidden/);
  assert.throws(() => assertReportClean({ msg: 'https://api.toapis.cn/v1/secret' }), /forbidden/);
  assert.throws(() => assertReportClean({ msg: 'C:\\Users\\Alice\\secrets.db' }), /forbidden/);
  assert.equal(sanitizeNote('Bearer superSecret999 https://api.toapis.cn/v1/x').includes('superSecret999'), false);

  const rawFailStream = 'error: Timed out last={"input_snapshot_json":"{\\"prompt\\":\\"secret prompt\\"}","key":"e2e-toapis-key-abcd1234","url":"https://api.toapis.cn/v1/x","path":"C:\\\\Users\\\\Bob\\\\db"}';
  const cleanedStream = sanitizeStreamText(rawFailStream);
  assert.equal(cleanedStream.includes('secret prompt'), false);
  assert.equal(cleanedStream.includes('e2e-toapis-key-abcd1234'), false);
  assert.equal(cleanedStream.includes('api.toapis.cn'), false);
  assert.equal(cleanedStream.includes('Bob'), false);

  assert.equal(evaluateSuiteExitCode({ counts: { total: 1, passed: 0, failed: 0, skipped: 1, blocked: 0 } }), 1);
  assert.equal(evaluateSuiteExitCode({ counts: { total: 1, passed: 0, failed: 0, skipped: 0, blocked: 1 } }), 2);
  assert.equal(evaluateSuiteExitCode({ counts: { total: 2, passed: 1, failed: 1, skipped: 0, blocked: 0 } }), 1);
  assert.equal(evaluateSuiteExitCode({ counts: { total: 2, passed: 2, failed: 0, skipped: 0, blocked: 0 } }), 0);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-pw-rep-'));
  try {
    const out = writeReports({
      mode: 'packaged',
      runId: 'test-run',
      startedAt: '2026-12-29T12:00:00.000Z',
      finishedAt: '2026-12-29T12:00:01.000Z',
      environment: {
        nodeVersion: process.version,
        sourceAppVersion: '3.4.0',
        targetPackageVersion: '3.6.14-local.1',
        targetPackageChannel: 'local-preview',
      },
      cases: [{ id: 'E08', name: 'sample', status: 'blocked', durationMs: 0, errorCategory: 'PACKAGED_CONTAINMENT_UNPROVEN', note: 'Bearer leakedToken123' }],
      reportDir: tmpDir,
    });
    assert.equal(out.exitCode, 2);
    const json = JSON.parse(fs.readFileSync(out.jsonPath, 'utf8'));
    assert.equal(json.environment.sourceAppVersion, '3.4.0');
    assert.equal(json.environment.targetPackageVersion, '3.6.14-local.1');
    assert.equal(json.environment.targetPackageChannel, 'local-preview');
    assert.equal(fs.readFileSync(out.jsonPath, 'utf8').includes('leakedToken123'), false);
  } finally {
    safeRemoveTempDir(tmpDir);
  }
});
