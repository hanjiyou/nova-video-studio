import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  launchPackagedElectron,
  validatePackagedExePath,
} from './lib/electron-launcher.mjs';
import { createIsolatedRunRoot, safeRemoveTempDir } from './lib/paths.mjs';
import { navigatePage, skipOnboardingIfPresent, waitForWorkbenchLoaded } from './lib/workbench-helpers.mjs';

const configuredExe = process.env.NOVA_E2E_EXE || '';
const expectedChannel = process.env.NOVA_E2E_EXPECTED_CHANNEL || '';
const expectedVersion = process.env.NOVA_E2E_EXPECTED_VERSION || '';
const expectedCommit = process.env.NOVA_E2E_EXPECTED_COMMIT || '';
const requireCurrentH3 = String(process.env.NOVA_E2E_REQUIRE_H3_PACKAGED || 'false').toLowerCase() === 'true';
const allowLaunch = String(process.env.NOVA_E2E_PACKAGED_ALLOW_LAUNCH || 'false').toLowerCase() === 'true';

test('E08: packaged unpacked EXE identity, app.asar cleanliness, pre-launch containment gate, isolation proof and cold restart', async t => {
  const check = validatePackagedExePath(configuredExe, {
    expectedChannel,
    expectedVersion,
    expectedCommit,
    requireH3Build: requireCurrentH3,
    allowLaunch,
  });
  if (check.asarInfo) {
    t.diagnostic(`E08_PACKAGED_SUMMARY ${JSON.stringify({
      blocked: !check.valid,
      reason: check.reason || null,
      targetPackageVersion: check.asarInfo.version,
      channel: check.identity?.channel || check.asarInfo.updateProfile || null,
      appId: check.identity?.appId || null,
      productName: check.identity?.productName || check.asarInfo.productName,
      packageName: check.asarInfo.packageName,
      buildCommit: check.asarInfo.novaBuild?.commit || null,
      buildScope: check.buildScope || null,
      currentBuildProven: check.buildScope === 'current_h3_commit_proven',
      asarClean: !check.asarInfo.hasTestsDir && !check.asarInfo.hasPlaywright,
      hasToapisRules: check.asarInfo.hasToapisRules,
    })}`);
  }
  assert.ok(
    check.valid,
    `E08_BLOCKED(${check.reason}): ${check.detail}`,
  );

  const asarInfo = check.asarInfo;
  const unpackedDirEntries = fs.readdirSync(check.appDir);
  assert.equal(unpackedDirEntries.includes('tests'), false, 'Unpacked app dir must NOT contain tests/');

  const layout = createIsolatedRunRoot('nova-pw-e08-');
  let session = null;
  t.after(async () => {
    await session?.close();
    safeRemoveTempDir(layout.root);
  });

  // Launch #1: verify isolated NOVA_DATA_DIR & profile BEFORE interacting with ANY UI control!
  session = await launchPackagedElectron({ executablePath: check.executablePath, layout });
  await waitForWorkbenchLoaded(session.page);

  const dbPath = path.join(layout.dataDir, 'nova-tasks.sqlite');
  assert.ok(fs.existsSync(dbPath), 'Packaged app must create nova-tasks.sqlite inside isolated NOVA_DATA_DIR before any UI action');
  const runtimeInfo = await session.page.evaluate(() => window.novaDesktop?.getRuntimeInfo?.());
  assert.equal(runtimeInfo?.storageMode, 'override', 'Packaged app must run in override storageMode');
  assert.equal(runtimeInfo?.version, asarInfo.version, 'Runtime version must match app.asar package.json');

  // Now perform offline UI navigation smoke
  await skipOnboardingIfPresent(session.page);
  await navigatePage(session.page, '视频生成');
  await navigatePage(session.page, '作品库');
  await navigatePage(session.page, '设置');
  await session.page.getByRole('heading', { name: '设置', level: 1 }).waitFor({ state: 'visible', timeout: 15_000 });

  const hasPurposeDefaultsUi = await session.page.getByLabel('默认视频连接').isVisible().catch(() => false);
  const currentBuildProven = check.buildScope === 'current_h3_commit_proven' && hasPurposeDefaultsUi;
  assert.deepEqual(session.pageErrors, [], `Packaged launch #1 had uncaught page errors: ${session.pageErrors.join('; ')}`);

  // Cold restart #2 reusing the same isolated temp profile
  await session.close();
  session = null;
  session = await launchPackagedElectron({ executablePath: check.executablePath, layout });
  await waitForWorkbenchLoaded(session.page);
  await session.page.getByRole('navigation', { name: '主要导航' }).waitFor({ state: 'visible', timeout: 20_000 });
  assert.deepEqual(session.pageErrors, [], `Packaged cold restart had uncaught page errors: ${session.pageErrors.join('; ')}`);

  const summary = {
    targetPackageVersion: asarInfo.version,
    channel: check.identity.channel,
    appId: check.identity.appId,
    productName: check.identity.productName,
    buildCommit: asarInfo.novaBuild?.commit || null,
    buildScope: check.buildScope,
    asarClean: !asarInfo.hasTestsDir && !asarInfo.hasPlaywright,
    hasToapisRules: asarInfo.hasToapisRules,
    hasPurposeDefaultsUi,
    currentBuildProven,
    uncovered: currentBuildProven
      ? ['live_supplier_network', 'installer_upgrade']
      : ['current_source_build_commit_proof_missing', 'live_supplier_network', 'installer_upgrade'],
  };
  t.diagnostic(`E08_PACKAGED_SUMMARY ${JSON.stringify(summary)}`);

  if (requireCurrentH3) {
    assert.ok(
      currentBuildProven,
      `Packaged build channel=${check.identity.channel} version=${asarInfo.version} does NOT have proven current-source H3 commit & UI evidence.`,
    );
  }
});
