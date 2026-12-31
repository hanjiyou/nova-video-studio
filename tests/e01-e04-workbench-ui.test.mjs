import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { buildIsolatedFrontend } from './lib/frontend-build.mjs';
import { launchSourceElectron, readHostEvents } from './lib/electron-launcher.mjs';
import { startMockSuppliers } from './lib/mock-suppliers.mjs';
import { createIsolatedRunRoot, REPO_ROOT, safeRemoveTempDir } from './lib/paths.mjs';
import { createSyntheticPngSet, writeSyntheticPng } from './lib/synthetic-media.mjs';
import {
  addConnectionInSettings,
  navigatePage,
  savePurposeDefaultsInSettings,
  skipOnboardingIfPresent,
  waitForDraftSaved,
  waitForWorkbenchLoaded,
} from './lib/workbench-helpers.mjs';

const require = createRequire(import.meta.url);
const Database = require(path.join(REPO_ROOT, 'node_modules', 'better-sqlite3'));
const { migrateDatabase, MIGRATIONS } = require(path.join(REPO_ROOT, 'backend', 'storage', 'migrations.js'));
const { createWorkbenchStore } = require(path.join(REPO_ROOT, 'backend', 'storage', 'store.js'));
const { OPENSOSEN_URL } = require(path.join(REPO_ROOT, 'backend', 'connections', 'capabilities.js'));

let sharedFrontend = null;
function ensureStaticDir() {
  if (!sharedFrontend) sharedFrontend = buildIsolatedFrontend({ reuseExternalOnly: true });
  return sharedFrontend.staticDir;
}
function withTimeout(promise, ms, label) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms: ${label}`)), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function queryTaskByPrompt(dbPath, promptText) {
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db.prepare('SELECT id, status, execution_phase, remote_outcome, local_outcome, requires_continue, upstream_task_id, client_business_id, task_error_json, input_snapshot_json FROM tasks ORDER BY created_at DESC, rowid DESC').all();
    for (const row of rows) {
      let snap = null;
      try { snap = JSON.parse(row.input_snapshot_json || 'null'); } catch { /* ignore */ }
      if (snap?.prompt === promptText) {
        let errorCode = null;
        try { errorCode = JSON.parse(row.task_error_json || 'null')?.code || null; } catch { /* ignore */ }
        const outCount = db.prepare("SELECT count(*) AS n FROM task_assets WHERE task_id=? AND role='output'").get(row.id)?.n || 0;
        return {
          id: row.id,
          status: row.status,
          execution_phase: row.execution_phase,
          remote_outcome: row.remote_outcome,
          local_outcome: row.local_outcome,
          requires_continue: row.requires_continue,
          upstream_task_id: row.upstream_task_id,
          client_business_id: row.client_business_id,
          error_code: errorCode,
          outputCount: outCount,
        };
      }
    }
    return null;
  } finally {
    db.close();
  }
}

function summarizeTaskSafe(row) {
  if (!row) return { found: false };
  return {
    found: true,
    status: row.status,
    phase: row.execution_phase || null,
    remoteOutcome: row.remote_outcome || null,
    localOutcome: row.local_outcome || null,
    requiresContinue: Boolean(row.requires_continue),
    errorCode: row.error_code || null,
    outputCount: row.outputCount,
    hasUpstreamId: Boolean(row.upstream_task_id),
    hasBusinessId: Boolean(row.client_business_id),
  };
}

async function waitForTaskByPrompt(dbPath, promptText, predicate, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = queryTaskByPrompt(dbPath, promptText);
    if (last && predicate(last)) return last;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for task condition; summary=${JSON.stringify(summarizeTaskSafe(last))}`);
}

test.after(() => {
  if (sharedFrontend && !sharedFrontend.reused && process.env.NOVA_E2E_KEEP_BUILD !== 'true') {
    sharedFrontend.cleanup();
  }
});

async function setupOpenAndToapis(page, { openKey, toapisKey, videoModel = 'MiniMax-H3' }) {
  await skipOnboardingIfPresent(page);
  await addConnectionInSettings(page, {
    provider: 'opensosen',
    displayName: 'OpenSosen 出图',
    apiKey: openKey,
    testAndVerify: true,
  });
  await addConnectionInSettings(page, {
    provider: 'toapis',
    displayName: 'ToAPIs 视频',
    apiKey: toapisKey,
    testAndVerify: true,
  });
  await savePurposeDefaultsInSettings(page, {
    imageConnectionName: 'OpenSosen 出图',
    imageModel: 'gpt-image-2.5-flare',
    videoConnectionName: 'ToAPIs 视频',
    videoModel,
  });
}

test('E01: isolated launch, onboarding completion, core page navigation, protected backend and cold restart', async t => {
  const layout = createIsolatedRunRoot('nova-pw-e01-');
  const openKey = `e2e-open-key-${randomUUID().slice(0, 8)}`;
  const toapisKey = `e2e-toapis-key-${randomUUID().slice(0, 8)}`;
  const suppliers = await startMockSuppliers({ openKey, toapisKey });
  let session = null;
  t.after(async () => {
    await session?.close();
    await suppliers.close();
    safeRemoveTempDir(layout.root);
  });

  session = await launchSourceElectron({ layout, staticDir: ensureStaticDir(), suppliers });
  await waitForWorkbenchLoaded(session.page);

  // Onboarding wizard appears on fresh isolated profile; complete via skip -> enters workbench
  await session.page.getByText('欢迎使用').waitFor({ state: 'visible', timeout: 15_000 });
  await skipOnboardingIfPresent(session.page);

  // Protected SQLite created inside isolated NOVA_DATA_DIR only
  assert.ok(fs.existsSync(path.join(layout.dataDir, 'nova-tasks.sqlite')));

  // Navigate across Image / Video / Library / Settings
  await navigatePage(session.page, '视频生成');
  await session.page.getByRole('heading', { name: '视频生成', level: 1 }).waitFor({ state: 'visible', timeout: 10_000 });
  await navigatePage(session.page, '作品库');
  await session.page.getByRole('heading', { name: '作品库', level: 1 }).waitFor({ state: 'visible', timeout: 10_000 });
  await navigatePage(session.page, '设置');
  await session.page.getByRole('heading', { name: '设置', level: 1 }).waitFor({ state: 'visible', timeout: 10_000 });
  await navigatePage(session.page, '图片生成');
  await session.page.getByRole('heading', { name: '图片生成', level: 1 }).waitFor({ state: 'visible', timeout: 10_000 });

  // Verify preload/backend session works (renderer can reach protected local backend; no uncaught errors)
  const runtimeInfo = await session.page.evaluate(() => window.novaDesktop?.getRuntimeInfo?.());
  assert.equal(runtimeInfo?.storageMode, 'override');
  assert.deepEqual(session.pageErrors, []);

  // Verify test-wrapped Chromium session policy blocks external and unregistered-port renderer subresource fetches
  const rendererBlocked = await session.page.evaluate(async () => {
    const attempt = async url => {
      try {
        await fetch(url);
        return false;
      } catch {
        return true;
      }
    };
    return {
      externalBlocked: await attempt('https://example.invalid/leak'),
      unregisteredLoopbackBlocked: await attempt('http://127.0.0.1:9/leak'),
    };
  });
  assert.equal(rendererBlocked.externalBlocked, true, 'Renderer external fetch must be blocked');
  assert.equal(rendererBlocked.unregisteredLoopbackBlocked, true, 'Renderer unregistered loopback fetch must be blocked');
  const blockedRendererEvents = readHostEvents(layout.controlLogFile).filter(e => e.type === 'renderer_request_blocked');
  assert.ok(blockedRendererEvents.length >= 2, 'Expected renderer_request_blocked audit events for blocked renderer requests');

  // Verify default silent hidden-window mode (unless NOVA_E2E_SHOW_WINDOW=true)
  if (String(process.env.NOVA_E2E_SHOW_WINDOW || 'false').toLowerCase() !== 'true') {
    const bwHandle = await session.app.browserWindow(session.page);
    const windowState = await bwHandle.evaluate(w => ({
      isVisible: w.isVisible(),
      isFocused: w.isFocused(),
      bounds: w.getBounds(),
    }));
    assert.equal(windowState.isVisible, false, `Expected silent hidden window (isVisible=false), got: ${JSON.stringify(windowState)}`);
    assert.equal(windowState.isFocused, false, `Expected silent hidden window (isFocused=false), got: ${JSON.stringify(windowState)}`);
    const silentEvents = readHostEvents(layout.controlLogFile).filter(e => e.type === 'window_created_silent');
    assert.ok(silentEvents.length >= 1 && silentEvents.every(e => e.show === false && e.skipTaskbar === true && e.focusable === false && e.isVisible === false));
  }

  // Cold restart reusing the same isolated directory: skips onboarding directly into workbench
  await session.close();
  session = null;
  session = await launchSourceElectron({ layout, staticDir: ensureStaticDir(), suppliers });
  await waitForWorkbenchLoaded(session.page);
  await session.page.getByRole('navigation', { name: '主要导航' }).waitFor({ state: 'visible', timeout: 20_000 });
  assert.deepEqual(session.pageErrors, []);
  assert.equal(readHostEvents(layout.controlLogFile).filter(e => e.type === 'external_network_blocked').length, 0);
});

test('E02: independent OpenSosen image + ToAPIs video defaults persist across cold restart, /models?type=video, no provider selector, and draft source isolation', async t => {
  const layout = createIsolatedRunRoot('nova-pw-e02-');
  const openKey = `e2e-open-key-${randomUUID().slice(0, 8)}`;
  const toapisKey = `e2e-toapis-key-${randomUUID().slice(0, 8)}`;
  const suppliers = await startMockSuppliers({ openKey, toapisKey });
  let session = null;
  t.after(async () => {
    await session?.close();
    await suppliers.close();
    safeRemoveTempDir(layout.root);
  });

  session = await launchSourceElectron({ layout, staticDir: ensureStaticDir(), suppliers });
  await skipOnboardingIfPresent(session.page);

  // First configure OpenSosen and save an OpenSosen video draft (to test cross-provider draft isolation)
  await addConnectionInSettings(pageOrThrow(session), {
    provider: 'opensosen',
    displayName: 'OpenSosen 出图',
    apiKey: openKey,
    testAndVerify: true,
  });
  await navigatePage(session.page, '视频生成');
  await session.page.getByLabel('剧情描述').fill('旧 OpenSosen 视频草稿内容');
  await waitForDraftSaved(session.page);

  // Now add ToAPIs and save dual purpose defaults: OpenSosen image + ToAPIs video (MiniMax-H3)
  await addConnectionInSettings(session.page, {
    provider: 'toapis',
    displayName: 'ToAPIs 视频',
    apiKey: toapisKey,
    testAndVerify: true,
  });
  await savePurposeDefaultsInSettings(session.page, {
    imageConnectionName: 'OpenSosen 出图',
    imageModel: 'gpt-image-2.5-flare',
    videoConnectionName: 'ToAPIs 视频',
    videoModel: 'MiniMax-H3',
  });

  // Verify ToAPIs model catalog fetched via MCP list_models (or HTTP fallback ?type=video)
  const toapisMcpVideoCalls = suppliers.toapis.mcpCalls.filter(c => c.tool === 'list_models' && c.args?.type === 'video');
  const toapisHttpVideoCalls = suppliers.toapis.calls.filter(c => c.pathname === '/v1/models' && c.search === '?type=video');
  assert.ok(toapisMcpVideoCalls.length >= 1 || toapisHttpVideoCalls.length >= 1, 'Expected at least one ToAPIs MCP list_models or HTTP /v1/models?type=video request');

  // Cold restart and verify both defaults persist independently
  await session.close();
  session = null;
  session = await launchSourceElectron({ layout, staticDir: ensureStaticDir(), suppliers });
  await waitForWorkbenchLoaded(session.page);
  await session.page.getByRole('navigation', { name: '主要导航' }).waitFor({ state: 'visible', timeout: 20_000 });

  // Image generation page uses OpenSosen without any provider selector
  await navigatePage(session.page, '图片生成');
  await session.page.getByLabel('生成模型').waitFor({ state: 'visible', timeout: 10_000 });
  assert.equal(await session.page.getByLabel('生成模型').inputValue(), 'gpt-image-2.5-flare');
  assert.equal(await session.page.getByLabel('服务预设').count(), 0, 'Generation page must not show provider selector');
  assert.equal(await session.page.getByLabel('默认图片连接').count(), 0);

  // Video generation page uses ToAPIs, no provider selector, and blocks old OpenSosen draft from silent submission
  await navigatePage(session.page, '视频生成');
  await session.page.getByText(/草稿来源与当前服务不一致/).waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(await session.page.getByLabel('服务预设').count(), 0);
  const submitBtn = session.page.getByRole('button', { name: '生成视频' });
  assert.equal(await submitBtn.isDisabled(), true, 'Cross-provider old draft must block submit until explicit migration');
  assert.equal(suppliers.toapis.submits.length, 0);
  assert.equal(suppliers.open.videoSubmitCount, 0);
  assert.deepEqual(session.pageErrors, []);
});

test('E02-R1: saving dual defaults with Video = MiniMax-H3-Lite immediately applies Lite to untouched blank video page and new blank drafts across cold restart', async t => {
  const layout = createIsolatedRunRoot('nova-pw-e02r1-');
  const openKey = `e2e-open-key-${randomUUID().slice(0, 8)}`;
  const toapisKey = `e2e-toapis-key-${randomUUID().slice(0, 8)}`;
  const suppliers = await startMockSuppliers({ openKey, toapisKey });
  let session = null;
  t.after(async () => {
    await session?.close();
    await suppliers.close();
    safeRemoveTempDir(layout.root);
  });

  session = await launchSourceElectron({ layout, staticDir: ensureStaticDir(), suppliers });
  await skipOnboardingIfPresent(session.page);

  await addConnectionInSettings(session.page, {
    provider: 'opensosen',
    displayName: 'OpenSosen 出图',
    apiKey: openKey,
    testAndVerify: true,
  });
  // Visit untouched blank Video page while OpenSosen is active (never manually editing the draft)
  await navigatePage(session.page, '视频生成');
  await session.page.getByRole('heading', { name: '视频生成', level: 1 }).waitFor({ state: 'visible', timeout: 10_000 });

  await addConnectionInSettings(session.page, {
    provider: 'toapis',
    displayName: 'ToAPIs 视频',
    apiKey: toapisKey,
    testAndVerify: true,
  });
  await savePurposeDefaultsInSettings(session.page, {
    imageConnectionName: 'OpenSosen 出图',
    imageModel: 'gpt-image-2.5-flare',
    videoConnectionName: 'ToAPIs 视频',
    videoModel: 'MiniMax-H3-Lite',
  });

  // Immediately navigate to untouched blank Video page WITHOUT manually changing model selector
  await navigatePage(session.page, '视频生成');
  const modelSelect = session.page.getByLabel('生成模型');
  await modelSelect.waitFor({ state: 'visible', timeout: 15_000 });
  const initialVideoModel = await modelSelect.inputValue();
  assert.equal(
    initialVideoModel,
    'MiniMax-H3-Lite',
    `Untouched blank video.text draft should immediately adopt default MiniMax-H3-Lite without manual correction, got: "${initialVideoModel}"`,
  );

  // Switch to another untouched blank video mode (首尾帧) -> should also adopt MiniMax-H3-Lite
  await session.page.getByRole('tab', { name: '首尾帧' }).click();
  await session.page.waitForTimeout(300);
  const flfModel = await modelSelect.inputValue();
  assert.equal(
    flfModel,
    'MiniMax-H3-Lite',
    `New untouched blank video.first_last_frame draft should immediately adopt default MiniMax-H3-Lite, got: "${flfModel}"`,
  );

  // Cold restart and verify blank video page still opens with MiniMax-H3-Lite
  await session.close();
  session = null;
  session = await launchSourceElectron({ layout, staticDir: ensureStaticDir(), suppliers });
  await waitForWorkbenchLoaded(session.page);
  await session.page.getByRole('navigation', { name: '主要导航' }).waitFor({ state: 'visible', timeout: 20_000 });
  await navigatePage(session.page, '视频生成');
  const afterRestartModel = await session.page.getByLabel('生成模型').inputValue();
  assert.equal(
    afterRestartModel,
    'MiniMax-H3-Lite',
    `Blank video page after cold restart must persist MiniMax-H3-Lite default, got: "${afterRestartModel}"`,
  );
  assert.deepEqual(session.pageErrors, []);
});

test('E02-R2: isolated v14 legacy image-ref drafts (default & custom group) with null source_connection_id cannot auto-bind or upload/submit before explicit migration, and succeed after explicit confirmation', async t => {
  const layout = createIsolatedRunRoot('nova-pw-e02r2-');
  const openKey = `e2e-open-key-${randomUUID().slice(0, 8)}`;
  const toapisKey = `e2e-toapis-key-${randomUUID().slice(0, 8)}`;
  const suppliers = await startMockSuppliers({ openKey, toapisKey });
  let session = null;
  t.after(async () => {
    await session?.close();
    await suppliers.close();
    safeRemoveTempDir(layout.root);
  });

  // 1. Seed an isolated schema v14 database with an OpenSosen connection + BOTH a default-group draft AND a custom-group draft containing synthetic PNGs
  const dbPath = path.join(layout.dataDir, 'nova-tasks.sqlite');
  const storageDir = path.join(layout.dataDir, 'storage');
  const v14Db = new Database(dbPath);
  await migrateDatabase({ db: v14Db, dbPath, migrations: MIGRATIONS.slice(0, 14) });
  const nowIso = new Date().toISOString();
  const legacyConnId = randomUUID();
  const legacyVerId = randomUUID();
  v14Db.transaction(() => {
    v14Db.prepare('INSERT INTO connections(id,display_name,current_version_id,created_at,updated_at) VALUES(?,?,?,?,?)')
      .run(legacyConnId, 'v14 旧 OpenSosen', legacyVerId, nowIso, nowIso);
    v14Db.prepare('INSERT INTO connection_versions(id,connection_id,base_url,provider,credential_ref,created_at) VALUES(?,?,?,?,?,?)')
      .run(legacyVerId, legacyConnId, OPENSOSEN_URL, 'opensosen', null, nowIso);
    v14Db.prepare('INSERT INTO connection_preferences VALUES(?,?,?,?)')
      .run(legacyVerId, 'openai', 'gpt-image-2.5-flare', 'grok-imagine-video-1.5-6s');
    v14Db.prepare('INSERT INTO connection_defaults VALUES(1,?)').run(legacyConnId);
    v14Db.prepare("INSERT OR IGNORE INTO connection_routes VALUES(?,'cn',1)").run(legacyConnId);
    v14Db.prepare('INSERT OR REPLACE INTO app_settings(key,value_json,revision,updated_at) VALUES(?,?,?,?)')
      .run('onboarding', JSON.stringify({ dismissed: true, step: 'completed' }), 1, nowIso);
  })();
  const v14Store = createWorkbenchStore({ db: v14Db, rootDirectory: storageDir });
  const pngDefault = writeSyntheticPng(layout.mediaDir, 'v14-default-ref.png', { width: 512, height: 512, rgb: [90, 140, 200] });
  const pngCustom = writeSyntheticPng(layout.mediaDir, 'v14-custom-ref.png', { width: 512, height: 512, rgb: [190, 110, 70] });
  const importedDefault = v14Store.importBuffer(pngDefault.bytes, { mimeType: 'image/png', displayName: 'v14-default-ref.png' });
  const importedCustom = v14Store.importBuffer(pngCustom.bytes, { mimeType: 'image/png', displayName: 'v14-custom-ref.png' });
  v14Store.putDraft('video.single_reference', {
    prompt: 'v14 默认组单图旧草稿',
    model: 'grok-imagine-video-1.5-6s',
    parameters: { seconds: 6 },
    inputAssets: [{ assetId: importedDefault.assetId, position: 0, role: 'reference' }],
    expectedRevision: 0,
  });
  const customGroup = v14Store.createGroup({ name: 'v14旧剧本组' });
  v14Store.putDraft('video.single_reference', {
    prompt: 'v14 自建剧本组单图旧草稿',
    model: 'grok-imagine-video-1.5-6s',
    parameters: { seconds: 6 },
    inputAssets: [{ assetId: importedCustom.assetId, position: 0, role: 'reference' }],
    expectedRevision: 0,
  }, customGroup.groupId);
  v14Db.close();

  const readDraftSources = () => {
    const db = new Database(dbPath, { readonly: true });
    try {
      const defRow = db.prepare("SELECT source_connection_id, model, revision FROM drafts WHERE mode='video.single_reference'").get();
      const grpRow = db.prepare("SELECT source_connection_id, model, revision FROM group_drafts WHERE group_id=? AND mode='video.single_reference'").get(customGroup.groupId);
      return { defRow, grpRow };
    } finally {
      db.close();
    }
  };

  // 2. Launch real Electron (upgrades v14 -> v15; both drafts have NULL source_connection_id)
  session = await launchSourceElectron({ layout, staticDir: ensureStaticDir(), suppliers });
  await waitForWorkbenchLoaded(session.page);
  await session.page.getByRole('navigation', { name: '主要导航' }).waitFor({ state: 'visible', timeout: 20_000 });
  {
    const { defRow, grpRow } = readDraftSources();
    assert.equal(defRow.source_connection_id, null);
    assert.equal(grpRow.source_connection_id, null);
  }

  // 3. Add ToAPIs and make ToAPIs MiniMax-H3 the default video provider
  await addConnectionInSettings(session.page, {
    provider: 'toapis',
    displayName: 'ToAPIs 视频',
    apiKey: toapisKey,
    testAndVerify: true,
  });
  await savePurposeDefaultsInSettings(session.page, {
    imageConnectionName: '',
    videoConnectionName: 'ToAPIs 视频',
    videoModel: 'MiniMax-H3',
  });

  // 4. Default group: selecting MiniMax-H3 MUST NOT auto-bind source_connection_id or unlock submit
  await navigatePage(session.page, '视频生成');
  await session.page.getByRole('tab', { name: '单首帧' }).click();
  await session.page.getByLabel('剧情描述').waitFor({ state: 'visible', timeout: 10_000 });
  assert.match(await session.page.getByLabel('剧情描述').inputValue(), /v14 默认组单图旧草稿/);
  await session.page.getByText(/草稿来源与当前服务不一致/).waitFor({ state: 'visible', timeout: 10_000 });
  await session.page.getByLabel('生成模型').selectOption('MiniMax-H3');
  await waitForDraftSaved(session.page);
  assert.equal(readDraftSources().defRow.source_connection_id, null, 'Editing/selecting model on v14 default draft must keep source_connection_id NULL');
  assert.equal(await session.page.getByRole('button', { name: '生成视频' }).isDisabled(), true);

  // 5. Custom script group: selecting MiniMax-H3 MUST ALSO keep source_connection_id NULL and stay blocked
  const groupSelect = session.page.getByLabel('所属剧本');
  await groupSelect.selectOption(customGroup.groupId);
  await session.page.waitForFunction(() => document.querySelector('textarea')?.value.includes('v14 自建剧本组单图旧草稿'), null, { timeout: 10_000 });
  await session.page.getByText(/草稿来源与当前服务不一致/).waitFor({ state: 'visible', timeout: 10_000 });
  await session.page.getByLabel('生成模型').selectOption('MiniMax-H3');
  await waitForDraftSaved(session.page);
  assert.equal(readDraftSources().grpRow.source_connection_id, null, 'Editing/selecting model on v14 custom-group draft must keep source_connection_id NULL');
  assert.equal(await session.page.getByRole('button', { name: '生成视频' }).isDisabled(), true);
  assert.equal(suppliers.toapis.rawUploadPostCount, 0);
  assert.equal(suppliers.toapis.rawSubmitPostCount, 0);

  // 6. Cold restart: independently verify BOTH unconfirmed drafts still have NULL source, remain blocked, and 0 raw upload/submit
  await session.close();
  session = null;
  session = await launchSourceElectron({ layout, staticDir: ensureStaticDir(), suppliers });
  await waitForWorkbenchLoaded(session.page);
  await session.page.getByRole('navigation', { name: '主要导航' }).waitFor({ state: 'visible', timeout: 20_000 });
  await navigatePage(session.page, '视频生成');
  await session.page.getByRole('tab', { name: '单首帧' }).click();
  await session.page.getByLabel('剧情描述').waitFor({ state: 'visible', timeout: 10_000 });
  {
    const { defRow, grpRow } = readDraftSources();
    assert.equal(defRow.source_connection_id, null);
    assert.equal(grpRow.source_connection_id, null);
  }
  await session.page.getByText(/草稿来源与当前服务不一致/).waitFor({ state: 'visible', timeout: 10_000 });
  assert.equal(await session.page.getByRole('button', { name: '生成视频' }).isDisabled(), true);
  assert.equal(suppliers.toapis.rawUploadPostCount, 0);
  assert.equal(suppliers.toapis.rawSubmitPostCount, 0);

  // 7. Positive confirmation: switch back to default group, click "确认迁移到当前服务", verify binding & real submission!
  await session.page.getByLabel('所属剧本').selectOption('00000000-0000-4000-8000-000000000002');
  await session.page.waitForFunction(() => document.querySelector('textarea')?.value.includes('v14 默认组单图旧草稿'), null, { timeout: 10_000 });
  await session.page.getByRole('button', { name: '确认迁移到当前服务' }).first().click();
  await waitForDraftSaved(session.page);
  {
    const deadline = Date.now() + 8_000;
    while (!readDraftSources().defRow.source_connection_id && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 150));
    }
  }
  assert.ok(readDraftSources().defRow.source_connection_id, 'Explicit migration confirmation must bind source_connection_id');
  await session.page.getByRole('button', { name: '生成视频' }).click();
  const migratedTask = await waitForTaskByPrompt(dbPath, 'v14 默认组单图旧草稿', r => r.status === 'completed' && r.outputCount === 1);
  assert.equal(migratedTask.outputCount, 1);
  assert.equal(suppliers.toapis.rawUploadPostCount, 1);
  assert.equal(suppliers.toapis.rawSubmitPostCount, 1);
  assert.deepEqual(session.pageErrors, []);
});

test('E03: H3 3 models, 4 modes, 4-15s bounds, Lite no 2K/adaptive preservation, single/first-last follow input, dual-ref vs first-last semantics, and ¥2.50 pricing', async t => {
  const layout = createIsolatedRunRoot('nova-pw-e03-');
  const openKey = `e2e-open-key-${randomUUID().slice(0, 8)}`;
  const toapisKey = `e2e-toapis-key-${randomUUID().slice(0, 8)}`;
  const suppliers = await startMockSuppliers({ openKey, toapisKey });
  let session = null;
  t.after(async () => {
    await session?.close();
    await suppliers.close();
    safeRemoveTempDir(layout.root);
  });

  session = await launchSourceElectron({ layout, staticDir: ensureStaticDir(), suppliers });
  await setupOpenAndToapis(session.page, { openKey, toapisKey, videoModel: 'MiniMax-H3' });

  await navigatePage(session.page, '视频生成');
  const tabs = session.page.getByRole('tablist', { name: '视频模式' }).getByRole('tab');
  assert.deepEqual(await tabs.allTextContents(), ['文生视频', '单首帧', '首尾帧', '图片参考']);

  // Text-to-video: duration 4-15 bounds, 2K -> Lite preservation & block, prompt preserved across model switch
  const promptText = 'E03 保留输入测试台词';
  await session.page.getByLabel('剧情描述').fill(promptText);
  await session.page.getByLabel('生成模型').selectOption('MiniMax-H3');
  await session.page.getByLabel('输出分辨率').selectOption('2K');
  await session.page.getByLabel('画幅比例').selectOption('16:9');

  // Duration out of bounds (3s and 16s) disables submit
  const durInput = session.page.locator('input[type="number"]').first();
  await durInput.fill('3');
  await waitForDraftSaved(session.page);
  assert.equal(await session.page.getByRole('button', { name: '生成视频' }).isDisabled(), true);
  await durInput.fill('16');
  await waitForDraftSaved(session.page);
  assert.equal(await session.page.getByRole('button', { name: '生成视频' }).isDisabled(), true);
  await durInput.fill('10');
  await waitForDraftSaved(session.page);

  // Switch Standard (2K) -> Lite: preserves 2K and blocks submit with explicit warning; keeps prompt
  await session.page.getByLabel('生成模型').selectOption('MiniMax-H3-Lite');
  await waitForDraftSaved(session.page);
  assert.equal(await session.page.getByLabel('剧情描述').inputValue(), promptText);
  assert.equal(await session.page.getByLabel('输出分辨率').inputValue(), '2K');
  await session.page.getByText(/当前型号不支持 2K 分辨率/).waitFor({ state: 'visible', timeout: 10_000 });
  assert.equal(await session.page.getByRole('button', { name: '生成视频' }).isDisabled(), true);

  // Switch to Highspeed & verify 768P works
  await session.page.getByLabel('生成模型').selectOption('MiniMax-H3-Highspeed');
  await session.page.getByLabel('输出分辨率').selectOption('768P');
  await waitForDraftSaved(session.page);
  assert.equal(await session.page.getByLabel('剧情描述').inputValue(), promptText);

  // Single-frame & First-Last-frame follow input (NO aspectRatio select)
  await session.page.getByRole('tab', { name: '单首帧' }).click();
  await session.page.getByText(/画幅跟随输入图片/).waitFor({ state: 'visible', timeout: 10_000 });
  assert.equal(await session.page.getByLabel('画幅比例').count(), 0);

  await session.page.getByRole('tab', { name: '首尾帧' }).click();
  await session.page.getByText(/首尾帧图片（两槽）/).waitFor({ state: 'visible', timeout: 10_000 });
  assert.equal(await session.page.getByLabel('画幅比例').count(), 0);

  // Multi-reference: 2 refs on Standard 768P 10s = ¥2.50, distinct from first/last frame, adaptive -> Lite blocked
  const pngs = createSyntheticPngSet(layout.mediaDir, 2, { prefix: 'e03' });
  await session.page.getByRole('tab', { name: '图片参考' }).click();
  await session.page.getByText(/双图参考不会被推断为首尾帧/).waitFor({ state: 'visible', timeout: 10_000 });
  await session.page.locator('input[type="file"]').setInputFiles(pngs.map(p => p.filePath));
  await session.page.getByText('2 / 9').waitFor({ state: 'visible', timeout: 15_000 });

  await session.page.getByLabel('生成模型').selectOption('MiniMax-H3');
  await session.page.getByLabel('输出分辨率').selectOption('768P');
  await session.page.locator('input[type="number"]').first().fill('10');
  await session.page.getByLabel('画幅比例').selectOption('adaptive');
  await waitForDraftSaved(session.page);

  await session.page.locator('.wb-generation-price').getByText('¥2.50').waitFor({ state: 'visible', timeout: 10_000 });

  // Switch Standard (adaptive) -> Lite in multi_reference: preserves adaptive and blocks with warning
  await session.page.getByLabel('生成模型').selectOption('MiniMax-H3-Lite');
  await waitForDraftSaved(session.page);
  assert.equal(await session.page.getByLabel('画幅比例').inputValue(), 'adaptive');
  await session.page.getByText(/不支持自适应/).first().waitFor({ state: 'visible', timeout: 10_000 });
  assert.equal(await session.page.getByRole('button', { name: '生成视频' }).isDisabled(), true);
  assert.deepEqual(session.pageErrors, []);
});

test('E04: import synthetic PNGs, reorder, 9-ref cap (reject 10th) vs OpenSosen 7-ref cap, 7-ref ¥2.70 / ¥1.43 pricing, and exact upload bytes & role order verification', async t => {
  const layout = createIsolatedRunRoot('nova-pw-e04-');
  const openKey = `e2e-open-key-${randomUUID().slice(0, 8)}`;
  const toapisKey = `e2e-toapis-key-${randomUUID().slice(0, 8)}`;
  const suppliers = await startMockSuppliers({ openKey, toapisKey });
  let session = null;
  t.after(async () => {
    await session?.close();
    await suppliers.close();
    safeRemoveTempDir(layout.root);
  });

  session = await launchSourceElectron({ layout, staticDir: ensureStaticDir(), suppliers });
  await setupOpenAndToapis(session.page, { openKey, toapisKey, videoModel: 'MiniMax-H3' });

  const tenPngs = createSyntheticPngSet(layout.mediaDir, 10, { prefix: 'e04' });

  await navigatePage(session.page, '视频生成');
  await session.page.getByRole('tab', { name: '图片参考' }).click();
  await session.page.getByLabel('生成模型').selectOption('MiniMax-H3');
  await session.page.getByLabel('输出分辨率').selectOption('768P');
  await session.page.getByLabel('画幅比例').selectOption('16:9');
  await session.page.locator('input[type="number"]').first().fill('10');

  // Batch import 10 PNGs at once -> rejected (exceeds 9-ref limit, 0 imported!)
  await session.page.locator('input[type="file"]').setInputFiles(tenPngs.map(p => p.filePath));
  await session.page.locator('[role="alert"]').filter({ hasText: /最多|9/ }).waitFor({ state: 'visible', timeout: 10_000 });
  await session.page.getByText('0 / 9').waitFor({ state: 'visible', timeout: 10_000 });

  // Import 7 PNGs -> check exact ¥2.70 (Standard) and ¥1.43 (Lite)
  await session.page.locator('input[type="file"]').setInputFiles(tenPngs.slice(0, 7).map(p => p.filePath));
  await session.page.getByText('7 / 9').waitFor({ state: 'visible', timeout: 20_000 });
  await waitForDraftSaved(session.page);
  await session.page.locator('.wb-generation-price').getByText('¥2.70').waitFor({ state: 'visible', timeout: 10_000 });

  await session.page.getByLabel('生成模型').selectOption('MiniMax-H3-Lite');
  await waitForDraftSaved(session.page);
  await session.page.locator('.wb-generation-price').getByText('¥1.43').waitFor({ state: 'visible', timeout: 10_000 });

  // Add 2 more -> reaches 9 / 9
  await session.page.getByLabel('生成模型').selectOption('MiniMax-H3');
  await session.page.locator('input[type="file"]').setInputFiles(tenPngs.slice(7, 9).map(p => p.filePath));
  await session.page.getByText('9 / 9').waitFor({ state: 'visible', timeout: 20_000 });
  // Upload button hidden at 9/9; try importing 10th via hidden file input -> rejected!
  await session.page.locator('input[type="file"]').setInputFiles([tenPngs[9].filePath]);
  await session.page.locator('[role="alert"]').filter({ hasText: /最多|9/ }).waitFor({ state: 'visible', timeout: 10_000 });
  await session.page.getByText('9 / 9').waitFor({ state: 'visible', timeout: 10_000 });

  // Reorder ref #2 ahead of ref #1 (swaps [0, 1] -> [1, 0])
  await session.page.getByRole('button', { name: '参考图 2 前移' }).click();
  await session.page.getByLabel('剧情描述').fill('E04 九图顺序上传核验');
  await waitForDraftSaved(session.page);

  // Submit 9-ref video and verify exact SHA-256 byte order and reference_image roles on mock ToAPIs!
  const dbPath = path.join(layout.dataDir, 'nova-tasks.sqlite');
  await session.page.getByRole('button', { name: '生成视频' }).click();
  const multi9Task = await waitForTaskByPrompt(dbPath, 'E04 九图顺序上传核验', r => r.status === 'completed' && r.outputCount === 1);
  assert.equal(multi9Task.outputCount, 1);
  assert.equal(suppliers.toapis.rawSubmitPostCount, 1);
  assert.equal(suppliers.toapis.rawUploadPostCount, 9);
  assert.equal(suppliers.toapis.submits.length, 1);
  assert.equal(suppliers.toapis.uploads.length, 9);
  const expectedShaOrder = [tenPngs[1].sha256, tenPngs[0].sha256, ...tenPngs.slice(2, 9).map(p => p.sha256)];
  assert.deepEqual(suppliers.toapis.uploads.map(u => u.sha256), expectedShaOrder, 'Uploaded PNG bytes must match exact UI order');
  assert.equal(suppliers.toapis.submits[0].image_with_roles.length, 9);
  assert.ok(suppliers.toapis.submits[0].image_with_roles.every(item => item.role === 'reference_image'));
  assert.deepEqual(
    suppliers.toapis.submits[0].image_with_roles.map(item => item.url),
    suppliers.toapis.uploads.map(u => u.url),
  );

  // Also verify first/last frame swap sends swapped first_frame / last_frame roles!
  await session.page.getByRole('tab', { name: '首尾帧' }).click();
  await session.page.locator('input[type="file"]').setInputFiles([tenPngs[0].filePath, tenPngs[1].filePath]);
  await session.page.getByText('2 / 2').waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.getByRole('button', { name: '互换首尾帧' }).click();
  await session.page.getByLabel('剧情描述').fill('E04 首尾帧互换核验');
  await waitForDraftSaved(session.page);
  await session.page.getByRole('button', { name: '生成视频' }).click();

  const flfTask = await waitForTaskByPrompt(dbPath, 'E04 首尾帧互换核验', r => r.status === 'completed' && r.outputCount === 1);
  assert.equal(flfTask.outputCount, 1);
  assert.equal(suppliers.toapis.rawSubmitPostCount, 2);
  assert.equal(suppliers.toapis.rawUploadPostCount, 11);
  assert.equal(suppliers.toapis.submits.length, 2);
  const flfUploads = suppliers.toapis.uploads.slice(9, 11);
  assert.deepEqual(flfUploads.map(u => u.sha256), [tenPngs[1].sha256, tenPngs[0].sha256], 'Swapped first/last frame bytes must match');
  assert.deepEqual(suppliers.toapis.submits[1].image_with_roles.map(x => x.role), ['first_frame', 'last_frame']);
  assert.equal(suppliers.toapis.submits[1].aspect_ratio, undefined);

  // Switch default Video connection back to OpenSosen and verify OpenSosen multi-ref cap stays 7 (rejects 8th)!
  await savePurposeDefaultsInSettings(session.page, {
    videoConnectionName: 'OpenSosen 出图',
    videoModel: 'grok-imagine-video-1.5-6s',
  });
  await navigatePage(session.page, '视频生成');
  await session.page.getByRole('tab', { name: '多图参考' }).click();
  await session.page.getByText('0 / 7').waitFor({ state: 'visible', timeout: 10_000 });
  await session.page.locator('input[type="file"]').setInputFiles(tenPngs.slice(0, 8).map(p => p.filePath));
  await session.page.locator('[role="alert"]').filter({ hasText: /最多|7/ }).waitFor({ state: 'visible', timeout: 10_000 });
  await session.page.getByText('0 / 7').waitFor({ state: 'visible', timeout: 10_000 });
  // Import 2 -> append +1 (to 3) -> reject +5 (preserving 3) -> append +4 (to 7)!
  await session.page.locator('input[type="file"]').setInputFiles(tenPngs.slice(0, 2).map(p => p.filePath));
  await session.page.getByText('2 / 7').waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.locator('input[type="file"]').setInputFiles([tenPngs[2].filePath]);
  await session.page.getByText('3 / 7').waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.locator('input[type="file"]').setInputFiles(tenPngs.slice(3, 8).map(p => p.filePath));
  await session.page.locator('[role="alert"]').filter({ hasText: /最多|7/ }).waitFor({ state: 'visible', timeout: 10_000 });
  await session.page.getByText('3 / 7').waitFor({ state: 'visible', timeout: 10_000 });
  await session.page.locator('input[type="file"]').setInputFiles(tenPngs.slice(3, 7).map(p => p.filePath));
  await session.page.getByText('7 / 7').waitFor({ state: 'visible', timeout: 15_000 });
  assert.deepEqual(session.pageErrors, []);
});

test('E02-R3: Settings UX single ToAPIs Lite-only empty-display one-click save, active-default protection, dual-provider hidden-model enable, and cold restart', { timeout: 180_000 }, async t => {
  const layout = createIsolatedRunRoot('nova-pw-e02r3-');
  const openKey = `e2e-open-key-${randomUUID().slice(0, 8)}`;
  const toapisKey = `e2e-toapis-key-${randomUUID().slice(0, 8)}`;
  const suppliers = await startMockSuppliers({
    openKey,
    toapisKey,
    openModels: [
      { id: 'gpt-image-2.5-flare', supported_endpoint_types: ['image-generation'] },
      { id: 'gpt-image-2.5-sunburst', supported_endpoint_types: ['image-generation'] },
      { id: 'grok-imagine-video-1.5-6s', supported_endpoint_types: ['video-generation'] },
    ],
    toapisModels: [
      { id: 'MiniMax-H3-Lite', supported_endpoint_types: ['openai-video'] },
    ],
  });
  const screenshotDir = process.env.NOVA_E2E_SCREENSHOT_DIR ? path.resolve(process.env.NOVA_E2E_SCREENSHOT_DIR) : null;
  if (screenshotDir) fs.mkdirSync(screenshotDir, { recursive: true });
  let session = null;
  t.after(async () => {
    await session?.close();
    await suppliers.close();
    safeRemoveTempDir(layout.root);
  });

  session = await launchSourceElectron({ layout, staticDir: ensureStaticDir(), suppliers });
  await skipOnboardingIfPresent(session.page);

  // 1. Add and verify ONLY ToAPIs (mock returns ONLY MiniMax-H3-Lite; H3 & Highspeed absent)
  await addConnectionInSettings(session.page, {
    provider: 'toapis',
    displayName: 'ToAPIs 仅Lite',
    apiKey: toapisKey,
    testAndVerify: true,
  });

  // Simulate user/setup having explicitly saved an empty display list (revision >= 1, videoModels = [], defaultVideoModel = null)
  const liteCheckBefore = session.page.getByRole('checkbox', { name: '在生成页显示 MiniMax-H3-Lite' });
  await liteCheckBefore.waitFor({ state: 'visible', timeout: 15_000 });
  if (await liteCheckBefore.isChecked()) {
    await liteCheckBefore.click();
  }
  for (const absentName of ['MiniMax-H3', 'MiniMax-H3-Highspeed']) {
    const removeBtn = session.page.getByRole('button', { name: `移除旧选择 ${absentName}`, exact: true });
    if (await removeBtn.isVisible().catch(() => false)) {
      await removeBtn.click();
    }
  }
  await session.page.getByRole('button', { name: '保存显示设置' }).click();
  await session.page.locator('[role="status"]').filter({ hasText: /显示设置已保存/ }).first().waitFor({ state: 'visible', timeout: 15_000 });

  // Cold restart so Settings opens cleanly with: 1 verified ToAPIs (Lite-only), displaySettings={revision:>=1, videoModels:[]}, purposeDefaults.explicit=false
  await session.close();
  session = null;
  session = await launchSourceElectron({ layout, staticDir: ensureStaticDir(), suppliers });
  await waitForWorkbenchLoaded(session.page);
  await session.page.getByRole('navigation', { name: '主要导航' }).waitFor({ state: 'visible', timeout: 20_000 });
  await navigatePage(session.page, '设置');
  await session.page.getByRole('heading', { name: '设置', level: 1 }).waitFor({ state: 'visible', timeout: 15_000 });

  // Verify compact layout & accurate status: no duplicate h2 设置, no empty 图片模型 panel for ToAPIs, no 刷新列表 / 设为默认
  assert.equal(await session.page.getByRole('heading', { name: '设置', level: 2 }).count(), 0, 'Must not render duplicate h2 设置 heading');
  assert.equal(await session.page.getByRole('region', { name: '图片模型' }).count(), 0, 'ToAPIs must not render empty 图片模型 panel');
  assert.equal(await session.page.getByRole('button', { name: '刷新列表' }).count(), 0, 'Must not render duplicate 刷新列表 button');
  assert.equal(await session.page.getByRole('button', { name: /设为默认/ }).count(), 0, 'Model management must not render second 设为默认 buttons');
  await session.page.locator('.wb-sidebar-bottom').getByText('已连接 1 个 · 未设默认').waitFor({ state: 'visible', timeout: 10_000 });

  // Verify single verified ToAPIs + Lite-only is auto-preselected for Video (Image stays empty) with pending confirmation & hidden-enable notice
  const vidConnSelect = session.page.getByLabel('默认视频连接');
  const vidModelSelect = session.page.getByLabel('默认视频型号');
  const imgConnSelect = session.page.getByLabel('默认图片连接');
  await session.page.waitForFunction(
    () => {
      const sel = document.querySelector('select[aria-label="默认视频型号"]');
      return sel && sel.value === 'MiniMax-H3-Lite';
    },
    null,
    { timeout: 15_000 },
  );
  assert.equal(await imgConnSelect.inputValue(), '', 'ToAPIs must not be preselected for Image');
  assert.notEqual(await vidConnSelect.inputValue(), '', 'Single verified ToAPIs should be preselected for Video');
  assert.equal(await vidModelSelect.inputValue(), 'MiniMax-H3-Lite');
  await session.page.getByText('已预选·待保存').waitFor({ state: 'visible', timeout: 10_000 });
  await session.page.getByText(/保存后同步显示「MiniMax-H3-Lite」/).waitFor({ state: 'visible', timeout: 10_000 });

  function withTimeout(promise, ms, label) {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms: ${label}`)), ms);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  async function captureSettingsBatch(shots) {
    if (!screenshotDir || !shots.length) return;
    const cdp = await withTimeout(session.page.context().newCDPSession(session.page), 10_000, 'newCDPSession');
    try {
      for (const { fileName, width, height } of shots) {
        await withTimeout(
          cdp.send('Emulation.setDeviceMetricsOverride', {
            width,
            height,
            deviceScaleFactor: 1,
            mobile: false,
          }),
          10_000,
          `setDeviceMetricsOverride ${fileName}`,
        );
        await withTimeout(
          session.page.evaluate(() => {
            void document.body.offsetHeight;
            return new Promise(resolve => setTimeout(resolve, 150));
          }),
          5_000,
          `layout settle ${fileName}`,
        );
        let data = null;
        try {
          ({ data } = await withTimeout(
            cdp.send('Page.captureScreenshot', {
              format: 'png',
              captureBeyondViewport: true,
              fromSurface: true,
            }),
            15_000,
            `captureScreenshot ${fileName}`,
          ));
        } catch {
          // Bounded fallback: viewport capture if full-page hidden surface stalls on narrow size.
          ({ data } = await withTimeout(
            cdp.send('Page.captureScreenshot', {
              format: 'png',
              captureBeyondViewport: false,
              fromSurface: true,
            }),
            15_000,
            `captureScreenshot viewport fallback ${fileName}`,
          ));
        }
        fs.writeFileSync(path.join(screenshotDir, fileName), Buffer.from(data, 'base64'));
      }
    } finally {
      await withTimeout(cdp.send('Emulation.clearDeviceMetricsOverride'), 5_000, 'clearDeviceMetricsOverride').catch(() => {});
      await withTimeout(cdp.detach(), 5_000, 'cdp.detach').catch(() => {});
    }
  }

  if (screenshotDir) {
    await captureSettingsBatch([
      { fileName: 'settings-single-lite-1440x900.png', width: 1440, height: 900 },
      { fileName: 'settings-single-lite-960x760.png', width: 960, height: 760 },
    ]);
  }

  // Cancel restores saved baseline and does NOT bounce back to preselected model
  await session.page.getByRole('button', { name: '取消修改' }).click();
  assert.equal(await vidModelSelect.inputValue(), '');

  // Explicitly clear and re-select ToAPIs -> auto-preselects MiniMax-H3-Lite -> one-click save atomically enables ONLY MiniMax-H3-Lite!
  await vidConnSelect.selectOption('');
  assert.equal(await vidConnSelect.inputValue(), '');
  const toapisOpt = await vidConnSelect.locator('option').evaluateAll(opts => {
    const found = opts.find(o => o.textContent?.includes('ToAPIs 仅Lite'));
    return found ? found.value : null;
  });
  assert.ok(toapisOpt, 'ToAPIs option must be present in video connection selector');
  await vidConnSelect.selectOption(toapisOpt);
  assert.equal(await vidModelSelect.inputValue(), 'MiniMax-H3-Lite');
  await session.page.getByRole('button', { name: '保存默认设置' }).click();
  await session.page.locator('[role="status"]').filter({ hasText: /默认设置已保存.*MiniMax-H3-Lite/ }).first().waitFor({ state: 'visible', timeout: 15_000 });

  // Active default MiniMax-H3-Lite is now checked & disabled (protected) in Model Management
  const liteCheckAfter = session.page.getByRole('checkbox', { name: '在生成页显示 MiniMax-H3-Lite' });
  await session.page.waitForFunction(
    () => {
      const cb = document.querySelector('input[aria-label="在生成页显示 MiniMax-H3-Lite"]');
      return cb && cb.checked === true && cb.disabled === true;
    },
    null,
    { timeout: 15_000 },
  );
  assert.equal(await liteCheckAfter.isChecked(), true);
  assert.equal(await liteCheckAfter.isDisabled(), true);

  // Video generation page immediately uses MiniMax-H3-Lite
  await navigatePage(session.page, '视频生成');
  await session.page.getByLabel('生成模型').waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(await session.page.getByLabel('生成模型').inputValue(), 'MiniMax-H3-Lite');

  // 2. Dual-provider: add OpenSosen, hide gpt-image-2.5-sunburst & grok-imagine-video-1.5-6s, then explicitly pick hidden sunburst from top Default Image!
  await addConnectionInSettings(session.page, {
    provider: 'opensosen',
    displayName: 'OpenSosen 出图',
    apiKey: openKey,
    testAndVerify: true,
  });
  // Uncheck sunburst and grok video, save displayOnly configuration (only flare shown)
  const sunburstCheck = session.page.getByRole('checkbox', { name: '在生成页显示 gpt-image-2.5-sunburst' });
  const grokCheck = session.page.getByRole('checkbox', { name: '在生成页显示 grok-imagine-video-1.5-6s' });
  await sunburstCheck.waitFor({ state: 'visible', timeout: 15_000 });
  if (await sunburstCheck.isChecked()) await sunburstCheck.click();
  if (await grokCheck.isChecked()) await grokCheck.click();
  await session.page.getByRole('button', { name: '保存显示设置' }).click();
  await session.page.locator('[role="status"]').filter({ hasText: /显示设置已保存/ }).first().waitFor({ state: 'visible', timeout: 15_000 });

  // From top Default Providers, select OpenSosen + hidden gpt-image-2.5-sunburst and save in one click!
  await savePurposeDefaultsInSettings(session.page, {
    imageConnectionName: 'OpenSosen 出图',
    imageModel: 'gpt-image-2.5-sunburst',
  });
  // Verify ONLY sunburst was enabled (grok stays hidden/unchecked!) and sunburst is protected as active default
  await session.page.waitForFunction(
    () => {
      const sun = document.querySelector('input[aria-label="在生成页显示 gpt-image-2.5-sunburst"]');
      const grok = document.querySelector('input[aria-label="在生成页显示 grok-imagine-video-1.5-6s"]');
      return sun && sun.checked === true && sun.disabled === true && grok && grok.checked === false;
    },
    null,
    { timeout: 15_000 },
  );
  await session.page.locator('.wb-sidebar-bottom').getByText('图：OpenSosen 出图').waitFor({ state: 'visible', timeout: 10_000 });
  await session.page.locator('.wb-sidebar-bottom').getByText('视：ToAPIs 仅Lite').waitFor({ state: 'visible', timeout: 10_000 });

  if (screenshotDir) {
    await captureSettingsBatch([
      { fileName: 'settings-dual-provider-1440x900.png', width: 1440, height: 900 },
      { fileName: 'settings-dual-provider-960x760.png', width: 960, height: 760 },
    ]);
  }

  // Cold restart and verify both Image=sunburst and Video=MiniMax-H3-Lite persist cleanly!
  await session.close();
  session = null;
  session = await launchSourceElectron({ layout, staticDir: ensureStaticDir(), suppliers });
  await waitForWorkbenchLoaded(session.page);
  await session.page.getByRole('navigation', { name: '主要导航' }).waitFor({ state: 'visible', timeout: 20_000 });
  await navigatePage(session.page, '图片生成');
  await session.page.getByLabel('生成模型').waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(await session.page.getByLabel('生成模型').inputValue(), 'gpt-image-2.5-sunburst');
  await navigatePage(session.page, '视频生成');
  await session.page.getByLabel('生成模型').waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(await session.page.getByLabel('生成模型').inputValue(), 'MiniMax-H3-Lite');
  assert.deepEqual(session.pageErrors, []);
});

test('E02-R4: Settings review regressions — delisted explicit default never auto-replaced, cold-start 401 health sync & backend gate, cancel+refresh no preset resurrection, and unsaved display switch guard', { timeout: 180_000 }, async t => {
  const layout = createIsolatedRunRoot('nova-pw-e02r4-');
  const openKey = `e2e-open-key-${randomUUID().slice(0, 8)}`;
  const toapisKey = `e2e-toapis-key-${randomUUID().slice(0, 8)}`;
  const suppliers = await startMockSuppliers({
    openKey,
    toapisKey,
    toapisModels: [{ id: 'MiniMax-H3-Lite', supported_endpoint_types: ['openai-video'] }],
  });
  const dbPath = path.join(layout.dataDir, 'nova-tasks.sqlite');
  let session = null;
  t.after(async () => {
    await session?.close();
    await suppliers.close();
    safeRemoveTempDir(layout.root);
  });

  function readPurposeAndDisplay() {
    const db = new Database(dbPath, { readonly: true });
    try {
      const purpose = db.prepare('SELECT revision, image_connection_id, image_model, video_connection_id, video_model FROM connection_purpose_defaults WHERE singleton=1').get() || null;
      const displayRows = db.prepare("SELECT key, revision, value_json FROM app_settings WHERE key LIKE '%:display'").all().map(r => ({
        key: r.key,
        revision: r.revision,
        value: JSON.parse(r.value_json),
      }));
      return { purpose, displayRows };
    } finally {
      db.close();
    }
  }

  session = await launchSourceElectron({ layout, staticDir: ensureStaticDir(), suppliers });
  await skipOnboardingIfPresent(session.page);

  // Setup: add ToAPIs (Lite-only), save empty display list (revision=1, videoModels=[], defaultVideoModel=null)
  await addConnectionInSettings(session.page, {
    provider: 'toapis',
    displayName: 'ToAPIs 复验',
    apiKey: toapisKey,
    testAndVerify: true,
  });
  const liteCheck = session.page.getByRole('checkbox', { name: '在生成页显示 MiniMax-H3-Lite' });
  await liteCheck.waitFor({ state: 'visible', timeout: 15_000 });
  if (await liteCheck.isChecked()) await liteCheck.click();
  for (const absentName of ['MiniMax-H3', 'MiniMax-H3-Highspeed']) {
    const rmBtn = session.page.getByRole('button', { name: `移除旧选择 ${absentName}`, exact: true });
    if (await rmBtn.isVisible().catch(() => false)) await rmBtn.click();
  }
  await session.page.getByRole('button', { name: '保存显示设置' }).click();
  await session.page.locator('[role="status"]').filter({ hasText: /显示设置已保存/ }).first().waitFor({ state: 'visible', timeout: 15_000 });

  // 1. P1-2: Cold restart while ToAPIs /v1/models returns 401 -> UI syncs auth_rejected, Save disabled, backend rejects IPC with CONNECTION_NOT_VERIFIED, SQLite untouched!
  suppliers.toapis.modelsHttpStatus = 401;
  await session.close();
  session = null;
  session = await launchSourceElectron({ layout, staticDir: ensureStaticDir(), suppliers });
  await waitForWorkbenchLoaded(session.page);
  await session.page.getByRole('navigation', { name: '主要导航' }).waitFor({ state: 'visible', timeout: 20_000 });
  await navigatePage(session.page, '设置');
  await session.page.getByRole('heading', { name: '设置', level: 1 }).waitFor({ state: 'visible', timeout: 15_000 });

  await session.page.getByText(/凭据验证失败（已拒绝）/).waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(await session.page.getByRole('button', { name: '保存默认设置' }).isDisabled(), true);
  assert.equal(await session.page.locator('section[aria-label="已保存连接列表"]').getByText('已验证').count(), 0);
  // Direct IPC attempt while 401 MUST be blocked inside backend transaction
  const toapisMeta = await session.page.evaluate(async () => {
    const res = await fetch('/api/nova/connections/current');
    const ws = await res.json();
    const conn = ws.connections[0];
    const saveRes = await window.novaDesktop.savePurposeDefaults({
      expectedRevision: ws.purposeDefaults.revision,
      imageConnectionId: null,
      imageModel: null,
      videoConnectionId: conn.connectionId,
      videoModel: 'MiniMax-H3-Lite',
      expectedVideoVersionId: conn.connectionVersionId,
      enableHiddenVideoModel: true,
      expectedVideoDisplayRevision: 1,
    });
    return { conn, saveRes };
  });
  assert.equal(toapisMeta.saveRes.ok, false);
  assert.equal(toapisMeta.saveRes.code, 'CONNECTION_NOT_VERIFIED');
  const after401Db = readPurposeAndDisplay();
  assert.equal(after401Db.purpose, null, 'Rejected 401 save must not create purpose defaults row');
  assert.equal(after401Db.displayRows[0].revision, 1, 'Rejected 401 save must not bump display revision');
  assert.deepEqual(after401Db.displayRows[0].value.videoModels, []);

  // 2. P2-A: Restore 200 (now listing MiniMax-H3 + MiniMax-H3-Lite), cancel then manual refresh MUST NOT resurrect MiniMax-H3 preset!
  suppliers.toapis.modelsHttpStatus = 200;
  suppliers.toapis.models = [{ id: 'MiniMax-H3-Lite', supported_endpoint_types: ['openai-video'] }];
  await session.page.getByRole('button', { name: '刷新模型', exact: true }).click();
  await session.page.waitForFunction(
    () => document.querySelector('select[aria-label="默认视频型号"]')?.value === 'MiniMax-H3-Lite',
    null,
    { timeout: 15_000 },
  );
  await session.page.getByRole('button', { name: '取消修改' }).click();
  assert.equal(await session.page.getByLabel('默认视频型号').inputValue(), '');

  suppliers.toapis.models = [
    { id: 'MiniMax-H3', supported_endpoint_types: ['openai-video'] },
    { id: 'MiniMax-H3-Lite', supported_endpoint_types: ['openai-video'] },
  ];
  await session.page.getByRole('button', { name: '刷新模型', exact: true }).click();
  await session.page.locator('[role="status"]').filter({ hasText: /模型列表已更新/ }).first().waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(await session.page.getByLabel('默认视频型号').inputValue(), '', 'Manual refresh after cancel must NOT resurrect MiniMax-H3');
  assert.equal(await session.page.getByText('生效中·默认视频').count(), 0);
  await session.page.locator('.wb-sidebar-bottom').getByText('已连接 1 个 · 未设默认').waitFor({ state: 'visible', timeout: 10_000 });

  // 3. P1-1: Save explicit Video=MiniMax-H3-Lite, then upstream delists Lite (only MiniMax-H3 remains) -> MUST keep MiniMax-H3-Lite & block cross-purpose save!
  await savePurposeDefaultsInSettings(session.page, {
    videoConnectionName: 'ToAPIs 复验',
    videoModel: 'MiniMax-H3-Lite',
  });
  const savedLiteDb = readPurposeAndDisplay();
  assert.equal(savedLiteDb.purpose?.revision, 1);
  assert.equal(savedLiteDb.purpose?.video_model, 'MiniMax-H3-Lite');

  suppliers.toapis.models = [{ id: 'MiniMax-H3', supported_endpoint_types: ['openai-video'] }];
  await session.page.getByRole('button', { name: '刷新模型', exact: true }).click();
  await session.page.locator('[role="status"]').filter({ hasText: /模型列表已更新/ }).first().waitFor({ state: 'visible', timeout: 15_000 });

  // Explicit saved MiniMax-H3-Lite is preserved (NOT replaced by MiniMax-H3), marked unavailable, and non-removable until default is changed
  assert.equal(await session.page.getByLabel('默认视频型号').inputValue(), 'MiniMax-H3-Lite');
  await session.page.getByText('默认视频·不可用').waitFor({ state: 'visible', timeout: 10_000 });
  assert.equal(await session.page.getByRole('button', { name: '移除旧选择 MiniMax-H3-Lite', exact: true }).count(), 0);
  await session.page.getByText('请先在上方更换或清空默认').waitFor({ state: 'visible', timeout: 10_000 });

  // Add OpenSosen and attempt to select Image=OpenSosen+flare without fixing Video -> Save MUST be blocked & SQLite untouched!
  await addConnectionInSettings(session.page, {
    provider: 'opensosen',
    displayName: 'OpenSosen 复验',
    apiKey: openKey,
    testAndVerify: true,
  });
  const imgConnSelect = session.page.getByLabel('默认图片连接');
  const openOpt = await imgConnSelect.locator('option').evaluateAll(opts => opts.find(o => o.textContent?.includes('OpenSosen 复验'))?.value || null);
  assert.ok(openOpt);
  await imgConnSelect.selectOption(openOpt);
  assert.equal(await session.page.getByLabel('默认视频型号').inputValue(), 'MiniMax-H3-Lite');
  assert.equal(await session.page.getByRole('button', { name: '保存默认设置' }).isDisabled(), true);
  await session.page.getByText(/无法保存：视频默认「MiniMax-H3-Lite」当前不可用/).waitFor({ state: 'visible', timeout: 10_000 });

  const afterDelistDb = readPurposeAndDisplay();
  assert.equal(afterDelistDb.purpose?.revision, 1, 'Blocked cross-purpose edit must leave SQLite purpose revision unchanged');
  assert.equal(afterDelistDb.purpose?.video_model, 'MiniMax-H3-Lite', 'Blocked cross-purpose edit must keep original video model');

  // 4. P2-B: Unsaved display checkbox edit prompts before switching managed connection
  const flareCheck = session.page.getByRole('checkbox', { name: '在生成页显示 gpt-image-2.5-flare' });
  await flareCheck.waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(await flareCheck.isChecked(), true);
  await flareCheck.click();
  assert.equal(await flareCheck.isChecked(), false);

  await session.page.locator('section[aria-label="已保存连接列表"] .wb-connection-row').filter({ hasText: 'ToAPIs 复验' }).getByRole('button', { name: '管理与编辑' }).click();
  await session.page.getByRole('alertdialog', { name: '未保存的模型显示更改' }).waitFor({ state: 'visible', timeout: 10_000 });
  await session.page.getByRole('button', { name: '留在当前' }).click();
  assert.equal(await flareCheck.isChecked(), false, 'Staying on current connection must preserve unsaved checkbox change');

  await session.page.locator('section[aria-label="已保存连接列表"] .wb-connection-row').filter({ hasText: 'ToAPIs 复验' }).getByRole('button', { name: '管理与编辑' }).click();
  await session.page.getByRole('button', { name: '放弃修改并切换' }).click();
  await session.page.getByText('管理：ToAPIs 复验').waitFor({ state: 'visible', timeout: 10_000 });
  assert.deepEqual(session.pageErrors, []);
});

test('E02-R5: provider preset change losing original purpose never silently clears saved default (direct, cold-restart+cancel, restore, explicit clear, replacement, dual-purpose same connection, and 401 P3 badge/notice)', { timeout: 240_000 }, async t => {
  const layout = createIsolatedRunRoot('nova-pw-e02r5-');
  const openKey = `e2e-open-key-${randomUUID().slice(0, 8)}`;
  const toapisKey = `e2e-toapis-key-${randomUUID().slice(0, 8)}`;
  const suppliers = await startMockSuppliers({ openKey, toapisKey });
  const dbPath = path.join(layout.dataDir, 'nova-tasks.sqlite');
  let session = null;
  t.after(async () => {
    await session?.close();
    await suppliers.close();
    safeRemoveTempDir(layout.root);
  });

  function readDbState() {
    const db = new Database(dbPath, { readonly: true });
    try {
      const purpose = db.prepare('SELECT revision, image_connection_id, image_model, video_connection_id, video_model FROM connection_purpose_defaults WHERE singleton=1').get() || null;
      const displayRevs = db.prepare("SELECT key, revision FROM app_settings WHERE key LIKE '%:display' ORDER BY key").all();
      return { purpose, displayRevs };
    } finally {
      db.close();
    }
  }

  async function editConnectionPreset(page, displayName, nextProvider, nextKey) {
    const row = page.locator('section[aria-label="已保存连接列表"] .wb-connection-row').filter({ hasText: displayName }).first();
    await row.getByRole('button', { name: '管理与编辑' }).click();
    const details = page.locator('details.wb-connection-editor');
    if (!(await details.evaluate(el => el.open))) {
      await details.locator('summary').click();
    }
    await details.getByLabel('服务预设').selectOption(nextProvider);
    await details.locator('input[placeholder*="API Key"]').fill(nextKey);
    await details.getByRole('button', { name: '测试连接 / 刷新模型' }).click();
    await row.filter({ hasText: '已验证' }).waitFor({ state: 'visible', timeout: 20_000 });
  }

  session = await launchSourceElectron({ layout, staticDir: ensureStaticDir(), suppliers });
  await skipOnboardingIfPresent(session.page);

  // 1. Setup A (OpenSosen -> image flare) and B (ToAPIs -> video Lite), save defaults (rev=1)
  await addConnectionInSettings(session.page, {
    provider: 'opensosen',
    displayName: '连接A',
    apiKey: openKey,
    testAndVerify: true,
  });
  await addConnectionInSettings(session.page, {
    provider: 'toapis',
    displayName: '连接B',
    apiKey: toapisKey,
    testAndVerify: true,
  });
  await savePurposeDefaultsInSettings(session.page, {
    imageConnectionName: '连接A',
    imageModel: 'gpt-image-2.5-flare',
    videoConnectionName: '连接B',
    videoModel: 'MiniMax-H3-Lite',
  });
  const baseDb = readDbState();
  assert.equal(baseDb.purpose?.revision, 1);
  assert.equal(baseDb.purpose?.image_model, 'gpt-image-2.5-flare');
  assert.equal(baseDb.purpose?.video_model, 'MiniMax-H3-Lite');

  // 2. Edit A's preset from OpenSosen to video-only ToAPIs (verified with new key)
  await editConnectionPreset(session.page, '连接A', 'toapis', toapisKey);

  // Direct check: A is retained as unavailable image option (NOT empty), editing ONLY B to MiniMax-H3 is BLOCKED!
  const imgConnSel = session.page.getByLabel('默认图片连接');
  const imgModelSel = session.page.getByLabel('默认图片型号');
  const vidModelSel = session.page.getByLabel('默认视频型号');
  assert.equal(await imgConnSel.inputValue(), baseDb.purpose.image_connection_id);
  assert.equal(await imgModelSel.inputValue(), 'gpt-image-2.5-flare');
  await session.page.getByText('原连接不支持', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });

  await vidModelSel.selectOption('MiniMax-H3');
  assert.equal(await session.page.getByRole('button', { name: '保存默认设置' }).isDisabled(), true);
  await session.page.getByText(/无法保存：.*不支持图片/).waitFor({ state: 'visible', timeout: 10_000 });
  const afterDirectDb = readDbState();
  assert.equal(afterDirectDb.purpose?.revision, 1);
  assert.equal(afterDirectDb.purpose?.image_model, 'gpt-image-2.5-flare');
  assert.equal(afterDirectDb.purpose?.video_model, 'MiniMax-H3-Lite');

  // 3. Cold restart + click 取消修改 + edit ONLY B to MiniMax-H3 -> STILL blocked, SQLite untouched!
  await session.close();
  session = null;
  session = await launchSourceElectron({ layout, staticDir: ensureStaticDir(), suppliers });
  await waitForWorkbenchLoaded(session.page);
  await session.page.getByRole('navigation', { name: '主要导航' }).waitFor({ state: 'visible', timeout: 20_000 });
  await navigatePage(session.page, '设置');
  await session.page.getByRole('heading', { name: '设置', level: 1 }).waitFor({ state: 'visible', timeout: 15_000 });

  assert.equal(await session.page.getByLabel('默认图片连接').inputValue(), baseDb.purpose.image_connection_id);
  assert.equal(await session.page.getByLabel('默认图片型号').inputValue(), 'gpt-image-2.5-flare');
  await session.page.getByLabel('默认视频型号').selectOption('MiniMax-H3');
  await session.page.getByRole('button', { name: '取消修改' }).click();
  assert.equal(await session.page.getByLabel('默认图片连接').inputValue(), baseDb.purpose.image_connection_id);
  assert.equal(await session.page.getByLabel('默认图片型号').inputValue(), 'gpt-image-2.5-flare');
  await session.page.getByLabel('默认视频型号').selectOption('MiniMax-H3');
  assert.equal(await session.page.getByRole('button', { name: '保存默认设置' }).isDisabled(), true);
  assert.equal(readDbState().purpose?.revision, 1);

  // 4. Restore A back to OpenSosen + verify -> Image valid again, saving B=MiniMax-H3 succeeds preserving flare!
  await editConnectionPreset(session.page, '连接A', 'opensosen', openKey);
  await session.page.waitForFunction(
    () => {
      const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === '保存默认设置');
      return btn && !btn.disabled;
    },
    null,
    { timeout: 15_000 },
  );
  await session.page.getByRole('button', { name: '保存默认设置' }).click();
  await session.page.locator('[role="status"]').filter({ hasText: /默认设置已保存/ }).first().waitFor({ state: 'visible', timeout: 15_000 });
  const afterRestoreDb = readDbState();
  assert.equal(afterRestoreDb.purpose?.revision, 2);
  assert.equal(afterRestoreDb.purpose?.image_model, 'gpt-image-2.5-flare');
  assert.equal(afterRestoreDb.purpose?.video_model, 'MiniMax-H3');

  // 5. P3: Trigger 401 on B -> stale 默认设置已保存 notice disappears, bottom ModelDisplaySettings shows 已配置·需验证 & keeps checkbox disabled!
  await session.page.locator('section[aria-label="已保存连接列表"] .wb-connection-row').filter({ hasText: '连接B' }).getByRole('button', { name: '管理与编辑' }).click();
  suppliers.toapis.modelsHttpStatus = 401;
  await session.page.getByRole('button', { name: '刷新模型', exact: true }).click();
  await session.page.waitForFunction(
    () => !document.body.innerText.includes('默认设置已保存。') && document.body.innerText.includes('已配置·需验证'),
    null,
    { timeout: 15_000 },
  );
  assert.equal(await session.page.locator('.wb-model-settings').getByText('默认使用中').count(), 0);
  assert.equal(await session.page.locator('.wb-model-settings').getByText('已配置·需验证').count(), 1);
  assert.equal(await session.page.locator('.wb-model-settings').getByText('可使用').count(), 0);
  const h3Cb = session.page.getByRole('checkbox', { name: '在生成页显示 MiniMax-H3', exact: true });
  assert.equal(await h3Cb.isChecked(), true);
  assert.equal(await h3Cb.isDisabled(), true);
  suppliers.toapis.modelsHttpStatus = 200;
  await session.page.getByRole('button', { name: '刷新模型', exact: true }).click();
  await session.page.locator('.wb-model-settings').getByText('默认使用中').waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(await session.page.getByText('默认设置已保存。').count(), 0, 'Recovering from 401 must NOT resurrect prior save notice');

  // 6. Switch A to ToAPIs again -> add OpenSosen C -> replace Image with C (rev=3), then switch C to ToAPIs & explicitly clear Image (rev=4)!
  await editConnectionPreset(session.page, '连接A', 'toapis', toapisKey);
  await addConnectionInSettings(session.page, {
    provider: 'opensosen',
    displayName: '连接C',
    apiKey: openKey,
    testAndVerify: true,
  });
  await savePurposeDefaultsInSettings(session.page, {
    imageConnectionName: '连接C',
    imageModel: 'gpt-image-2.5-flare',
    videoConnectionName: '连接B',
    videoModel: 'MiniMax-H3-Lite',
  });
  assert.equal(readDbState().purpose?.revision, 3);
  assert.equal(readDbState().purpose?.image_model, 'gpt-image-2.5-flare');

  await editConnectionPreset(session.page, '连接C', 'toapis', toapisKey);
  await savePurposeDefaultsInSettings(session.page, {
    imageConnectionName: '',
    videoConnectionName: '连接B',
    videoModel: 'MiniMax-H3',
  });
  const afterClearDb = readDbState();
  assert.equal(afterClearDb.purpose?.revision, 4);
  assert.equal(afterClearDb.purpose?.image_connection_id, null);
  assert.equal(afterClearDb.purpose?.image_model, null);
  assert.equal(afterClearDb.purpose?.video_model, 'MiniMax-H3');

  // 7. Same connection serving BOTH image + video switched to ToAPIs -> BOTH blocked until resolved!
  await addConnectionInSettings(session.page, {
    provider: 'opensosen',
    displayName: '双用连接D',
    apiKey: openKey,
    testAndVerify: true,
  });
  await savePurposeDefaultsInSettings(session.page, {
    imageConnectionName: '双用连接D',
    imageModel: 'gpt-image-2.5-flare',
    videoConnectionName: '双用连接D',
    videoModel: 'grok-imagine-video-1.5-6s',
  });
  const dualDb = readDbState();
  assert.equal(dualDb.purpose?.revision, 5);
  await editConnectionPreset(session.page, '双用连接D', 'toapis', toapisKey);
  assert.equal(await session.page.getByLabel('默认图片连接').inputValue(), dualDb.purpose.image_connection_id);
  assert.equal(await session.page.getByLabel('默认图片型号').inputValue(), 'gpt-image-2.5-flare');
  assert.equal(await session.page.getByLabel('默认视频型号').inputValue(), 'grok-imagine-video-1.5-6s');
  assert.equal(await session.page.getByRole('button', { name: '保存默认设置' }).isDisabled(), true);
  assert.equal(readDbState().purpose?.revision, 5);
  assert.equal(suppliers.open.imageSubmitCount, 0);
  assert.equal(suppliers.open.videoSubmitCount, 0);
  assert.equal(suppliers.toapis.rawSubmitPostCount, 0);
  assert.deepEqual(session.pageErrors, []);
});

test('E02-R6: ToAPIs key-scoped MCP dynamic catalog (Lite-only, multi-page SSE non-H3 + image discovery, docs modal, key switch isolation, MCP->HTTP fallback, 9.1432 credits ~¥0.32 estimate, screenshots)', { timeout: 240_000 }, async t => {
  const layout = createIsolatedRunRoot('nova-pw-e02r6-');
  const openKey = `e2e-open-key-${randomUUID().slice(0, 8)}`;
  const keyA = `e2e-toapis-keyA-${randomUUID().slice(0, 8)}`;
  const keyB = `e2e-toapis-keyB-${randomUUID().slice(0, 8)}`;
  const screenshotDir = process.env.NOVA_E2E_SCREENSHOT_DIR ? path.resolve(process.env.NOVA_E2E_SCREENSHOT_DIR) : null;
  if (screenshotDir) fs.mkdirSync(screenshotDir, { recursive: true });

  const suppliers = await startMockSuppliers({
    openKey,
    toapisKey: keyA,
    toapisModels: [{ id: 'MiniMax-H3-Lite', supported_endpoint_types: ['openai-video'] }],
  });
  suppliers.toapis.mcp.useSse = true;
  suppliers.toapis.mcp.pageSize = 2;
  suppliers.toapis.mcp.keyProfiles = new Map([
    [keyA, {
      videoModels: [{ id: 'MiniMax-H3-Lite' }],
      imageModels: [],
      balance: {
        credits_per_usd: 200,
        account: { remain_credits: 1200, used_credits: 80, remain_balance: 6, used_balance: 0.4 },
        key: { remain_credits: 0, used_credits: 0, unlimited: true },
      },
      usage: { count: 3, cost_usd: 0.09, credits: 18, models: [{ model: 'MiniMax-H3-Lite', count: 3, credits: 18, cost_usd: 0.09 }] },
    }],
    [keyB, {
      videoModels: [
        { id: 'MiniMax-H3' },
        { id: 'MiniMax-H3-Lite' },
        { id: 'kling-v2-master' },
        { id: 'veo-3-pro' },
      ],
      imageModels: [
        { id: 'flux-2-pro', prices: [{ charge_type: 'per_image', unit: 'image', price_basis: 'output_images', group: 'default', unit_price: '0.05' }] },
      ],
      balance: {
        credits_per_usd: 200,
        account: { remain_credits: 500, used_credits: 100, remain_balance: 2.5, used_balance: 0.5 },
        key: { remain_credits: 0, used_credits: 50, unlimited: false },
      },
      usage: { count: 1, cost_usd: 0.05, credits: 10, models: [{ model: 'MiniMax-H3-Lite', count: 1, credits: 10, cost_usd: 0.05 }] },
    }],
  ]);

  let session = null;
  t.after(async () => {
    await session?.close();
    await suppliers.close();
    safeRemoveTempDir(layout.root);
  });

  async function captureSettingsBatch(shots) {
    if (!screenshotDir) return;
    const cdp = await withTimeout(session.page.context().newCDPSession(session.page), 10_000, 'newCDPSession');
    try {
      for (const { fileName, width, height } of shots) {
        await withTimeout(
          cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }),
          10_000,
          `setDeviceMetricsOverride ${fileName}`,
        );
        await withTimeout(
          session.page.evaluate(() => {
            window.scrollTo(0, 0);
            void document.body.offsetHeight;
            return new Promise(resolve => setTimeout(resolve, 150));
          }),
          5_000,
          `layout settle ${fileName}`,
        );
        let data = null;
        try {
          ({ data } = await withTimeout(
            cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, fromSurface: true }),
            15_000,
            `captureScreenshot ${fileName}`,
          ));
        } catch {
          ({ data } = await withTimeout(
            cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, fromSurface: true }),
            15_000,
            `captureScreenshot viewport fallback ${fileName}`,
          ));
        }
        fs.writeFileSync(path.join(screenshotDir, fileName), Buffer.from(data, 'base64'));
      }
    } finally {
      await withTimeout(cdp.send('Emulation.clearDeviceMetricsOverride'), 5_000, 'clearDeviceMetricsOverride').catch(() => {});
      await withTimeout(cdp.detach(), 5_000, 'cdp.detach').catch(() => {});
    }
  }

  session = await launchSourceElectron({ layout, staticDir: ensureStaticDir(), suppliers });
  await skipOnboardingIfPresent(session.page);

  // 1. Add ToAPIs with Lite-only Key A -> MCP SSE returns ONLY MiniMax-H3-Lite!
  await addConnectionInSettings(session.page, {
    provider: 'toapis',
    displayName: 'ToAPIs 动态目录',
    apiKey: keyA,
    testAndVerify: true,
  });

  // Verify ONLY Lite is shown (NO MiniMax-H3, NO MiniMax-H3-Highspeed, NO empty Image section!)
  await session.page.locator('.wb-model-settings').getByText('可用 1 个 / 共 1 个').waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.locator('.wb-model-settings').getByText('MCP 动态目录').waitFor({ state: 'visible', timeout: 10_000 });
  assert.equal(await session.page.locator('.wb-model-settings').getByRole('checkbox', { name: '在生成页显示 MiniMax-H3', exact: true }).count(), 0);
  assert.equal(await session.page.locator('.wb-model-settings').getByRole('checkbox', { name: '在生成页显示 MiniMax-H3-Highspeed', exact: true }).count(), 0);
  assert.equal(await session.page.locator('section[aria-label="图片模型"]').count(), 0);

  // Verify Account & Key credits + Today's usage + price tag
  await session.page.locator('.wb-toapis-account-bar').getByText('1200 积分').waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.locator('.wb-toapis-account-bar').getByText('不限').waitFor({ state: 'visible', timeout: 10_000 });
  await session.page.locator('.wb-toapis-account-bar').getByText('18 积分 · 3 次').waitFor({ state: 'visible', timeout: 10_000 });
  await session.page.locator('.wb-model-settings').getByText(/480P 2\.2858 积分\/秒/).waitFor({ state: 'visible', timeout: 10_000 });

  // Single-Lite preselection -> 1-click Save works directly!
  await session.page.waitForFunction(
    () => document.querySelector('select[aria-label="默认视频型号"]')?.value === 'MiniMax-H3-Lite',
    null,
    { timeout: 15_000 },
  );
  await session.page.getByRole('button', { name: '保存默认设置' }).click();
  await session.page.locator('[role="status"]').filter({ hasText: /默认设置已保存/ }).first().waitFor({ state: 'visible', timeout: 15_000 });

  await captureSettingsBatch([
    { fileName: 'settings-toapis-mcp-lite-1440x900.png', width: 1440, height: 900 },
    { fileName: 'settings-toapis-mcp-lite-960x760.png', width: 960, height: 760 },
  ]);

  // 2. Navigate to Video generation page -> verify available credits & exact 9.1432 积分 · 约 ¥0.32 for 480P 4s 2-image!
  await navigatePage(session.page, '视频生成');
  await session.page.getByLabel('生成模型').waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(await session.page.getByLabel('生成模型').inputValue(), 'MiniMax-H3-Lite');
  await session.page.getByRole('tab', { name: '图片参考' }).click();
  await session.page.getByLabel('输出分辨率').selectOption('480P');
  await session.page.getByLabel('视频时长（秒）').fill('4');
  // Import 2 synthetic PNG references
  const refA = writeSyntheticPng(layout.root, 'ref-a.png', { width: 512, height: 512, rgb: [80, 120, 200] });
  const refB = writeSyntheticPng(layout.root, 'ref-b.png', { width: 512, height: 512, rgb: [200, 100, 80] });
  await session.page.locator('input[type="file"]').setInputFiles([refA.filePath, refB.filePath]);
  await session.page.getByText('2 / 9').waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.getByText('9.1432 积分 · 约 ¥0.32').waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.getByText('可用积分：Key 不限（账户 1200）').waitFor({ state: 'visible', timeout: 10_000 });

  // 3. Switch to Key B (multi-page pagination pageSize=2, discovers non-H3 video + image models, Key 0 credits!)
  await navigatePage(session.page, '设置');
  await session.page.getByRole('heading', { name: '设置', level: 1 }).waitFor({ state: 'visible', timeout: 15_000 });
  const details = session.page.locator('details.wb-connection-editor');
  if (!(await details.evaluate(el => el.open))) {
    await details.locator('summary').click();
  }
  await details.locator('input[placeholder*="API Key"]').fill(keyB);
  await details.getByRole('button', { name: '测试连接 / 刷新模型' }).click();

  // Key B returned 4 video models across 2 pages (2 adapted H3 + 2 unadapted non-H3) and 1 image model!
  await session.page.locator('section[aria-label="视频模型"]').getByText('可用 2 个 / 共 4 个').waitFor({ state: 'visible', timeout: 20_000 });
  await session.page.locator('section[aria-label="图片模型"]').getByText('发现 1 个（暂未适配生成）').waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.locator('.wb-toapis-account-bar').getByText('500 积分', { exact: true }).waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.locator('.wb-toapis-account-bar').getByText('0 积分', { exact: true }).waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(await session.page.getByRole('checkbox', { name: '在生成页显示 kling-v2-master' }).isDisabled(), true);
  assert.equal(await session.page.getByRole('checkbox', { name: '在生成页显示 flux-2-pro' }).isDisabled(), true);
  // Pagination genuinely occurred (at least one list_models call had after cursor)
  assert.ok(suppliers.toapis.mcpCalls.some(c => c.tool === 'list_models' && c.args?.after === 'idx:2'), 'Expected paginated MCP list_models call with cursor');

  // Unadapted models MUST NOT appear as selectable options in PurposeDefaultSettings
  const vidOptValues = await session.page.getByLabel('默认视频型号').locator('option').evaluateAll(opts => opts.map(o => o.value));
  assert.ok(!vidOptValues.includes('kling-v2-master'));
  assert.ok(!vidOptValues.includes('veo-3-pro'));

  // Collapse key editor details after updating Key B so narrow scrolled capture focuses cleanly on account + models
  if (await details.evaluate(el => el.open)) {
    await details.locator('summary').click();
  }

  await captureSettingsBatch([
    { fileName: 'settings-toapis-mcp-expanded-1440x900.png', width: 1440, height: 900 },
    { fileName: 'settings-toapis-mcp-expanded-960x760.png', width: 960, height: 760 },
  ]);

  // Verify narrow 960x760 scrolled layout of account bar + video/image model rows (zero horizontal overflow)
  const narrowMetrics = await (async () => {
    const cdp = await withTimeout(session.page.context().newCDPSession(session.page), 10_000, 'newCDPSession narrow');
    try {
      await withTimeout(
        cdp.send('Emulation.setDeviceMetricsOverride', { width: 960, height: 760, deviceScaleFactor: 1, mobile: false }),
        10_000,
        'setDeviceMetricsOverride narrow scrolled',
      );
      const metrics = await session.page.evaluate(() => {
        const accountBar = document.querySelector('.wb-toapis-account-bar');
        accountBar?.scrollIntoView({ block: 'start' });
        void document.body.offsetHeight;
        const rows = [...document.querySelectorAll('.wb-model-row')].map(el => {
          const r = el.getBoundingClientRect();
          return { width: Math.round(r.width), right: Math.round(r.right), height: Math.round(r.height) };
        });
        const imgCard = document.querySelector('section[aria-label="图片模型"]');
        return {
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          scrollY: Math.round(window.scrollY),
          accountWidth: accountBar ? Math.round(accountBar.getBoundingClientRect().width) : 0,
          imageCardTop: imgCard ? Math.round(imgCard.getBoundingClientRect().top) : -1,
          rowCount: rows.length,
          maxRowRight: rows.reduce((m, r) => Math.max(m, r.right), 0),
          minRowHeight: rows.reduce((m, r) => Math.min(m, r.height), Infinity),
        };
      });
      if (screenshotDir) {
        try {
          const { data } = await withTimeout(
            cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, fromSurface: true }),
            12_000,
            'captureScreenshot settings-toapis-mcp-expanded-960x760-scrolled.png',
          );
          fs.writeFileSync(path.join(screenshotDir, 'settings-toapis-mcp-expanded-960x760-scrolled.png'), Buffer.from(data, 'base64'));
          metrics.scrolledScreenshotCaptured = true;
        } catch {
          // Hidden Chromium compositor may stall on scrolled viewport repaint; DOM geometry assertions below still enforce layout.
          metrics.scrolledScreenshotCaptured = false;
        }
      }
      return metrics;
    } finally {
      await withTimeout(cdp.send('Emulation.clearDeviceMetricsOverride'), 5_000, 'clear narrow').catch(() => {});
      await withTimeout(cdp.detach(), 5_000, 'detach narrow').catch(() => {});
    }
  })();
  assert.ok(narrowMetrics.scrollWidth <= narrowMetrics.clientWidth, `Narrow 960x760 must not overflow horizontally: ${JSON.stringify(narrowMetrics)}`);
  assert.ok(narrowMetrics.scrollY > 0, `Narrow 960x760 must scroll to account/model section: ${JSON.stringify(narrowMetrics)}`);
  assert.ok(narrowMetrics.accountWidth > 0 && narrowMetrics.accountWidth <= 960, `Account bar width must fit inside 960px: ${JSON.stringify(narrowMetrics)}`);
  assert.ok(narrowMetrics.rowCount >= 5, `Expected 4 video + 1 image rows in narrow view, got ${narrowMetrics.rowCount}`);
  assert.ok(narrowMetrics.maxRowRight <= 960, `Model rows must fit inside 960px viewport: ${JSON.stringify(narrowMetrics)}`);
  assert.ok(narrowMetrics.minRowHeight >= 32, `Model rows must render non-collapsed height: ${JSON.stringify(narrowMetrics)}`);

  // 4. On-demand parameter docs modal opens safely
  await session.page.getByRole('button', { name: '查看 kling-v2-master 参数文档' }).click();
  const docsDialog = session.page.getByRole('dialog', { name: 'kling-v2-master 参数文档' });
  await docsDialog.waitFor({ state: 'visible', timeout: 15_000 });
  await docsDialog.getByText(/动态发现条目/).waitFor({ state: 'visible', timeout: 10_000 });
  await docsDialog.getByRole('button', { name: '关闭参数文档' }).click();
  await docsDialog.waitFor({ state: 'hidden', timeout: 10_000 });

  // 5. Auxiliary account query failure (503) leaves verified catalog & defaults intact!
  suppliers.toapis.mcp.accountHttpStatus = 503;
  await session.page.getByRole('button', { name: '刷新余额与消费' }).click();
  await session.page.locator('.wb-toapis-account-bar').getByText('余额/消费暂不可用').waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.locator('section[aria-label="视频模型"]').getByText('可用 2 个 / 共 4 个').waitFor({ state: 'visible', timeout: 10_000 });
  assert.equal(await session.page.getByLabel('默认视频型号').inputValue(), 'MiniMax-H3-Lite');
  suppliers.toapis.mcp.accountHttpStatus = 200;

  // 6. MCP unavailable (502) degrades safely to HTTP /v1/models, preserving full video + image categories (including id-only models!)
  suppliers.toapis.mcp.httpStatus = 502;
  await session.page.getByRole('button', { name: '刷新模型', exact: true }).click();
  await session.page.locator('.wb-model-settings').getByText('HTTP 回退目录').waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.locator('section[aria-label="视频模型"]').getByText('可用 2 个 / 共 4 个').waitFor({ state: 'visible', timeout: 10_000 });
  await session.page.locator('section[aria-label="图片模型"]').getByText('发现 1 个（暂未适配生成）').waitFor({ state: 'visible', timeout: 10_000 });
  await session.page.locator('section[aria-label="视频模型"]').getByText('kling-v2-master', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
  await session.page.locator('section[aria-label="图片模型"]').getByText('flux-2-pro', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });

  // 7. Full service failure (MCP 502 + HTTP 503): Settings marks 旧目录（需验证）+ 可用 0 个, Video page disables Generate button!
  suppliers.toapis.modelsHttpStatus = 503;
  await session.page.getByRole('button', { name: '刷新模型', exact: true }).click();
  await session.page.locator('.wb-model-settings').getByText('旧目录（需验证）').waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.locator('section[aria-label="视频模型"]').getByText('可用 0 个 / 共 4 个（旧目录只读）').waitFor({ state: 'visible', timeout: 10_000 });
  await navigatePage(session.page, '视频生成');
  await session.page.getByText('暂不可用（需重新验证）').waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(await session.page.getByRole('button', { name: '生成视频' }).isDisabled(), true);

  assert.equal(suppliers.toapis.rawSubmitPostCount, 0);
  assert.equal(suppliers.toapis.rawUploadPostCount, 0);
  assert.deepEqual(session.pageErrors, []);
});

test('E02-R7: ToAPIs same-version balance omitting credits_per_usd clears old 200 rate, invalid structured price blocks estimate, and local midnight rollover clears yesterday usage', async t => {
  const layout = createIsolatedRunRoot('e02-r7-r10');
  const key = 'syn-toapis-e02-r7-key';
  const suppliers = await startMockSuppliers({
    openKey: 'syn-open-e02-r7-key',
    toapisKey: key,
    toapisModels: ['MiniMax-H3-Lite'],
  });
  suppliers.toapis.mcp.imageModels = [];
  suppliers.toapis.mcp.balance = {
    credits_per_usd: 200,
    account: { remain_credits: 1200, used_credits: 80, remain_balance: 6, used_balance: 0.4 },
    key: { remain_credits: 400, used_credits: 10, unlimited: false },
  };
  suppliers.toapis.mcp.usage = {
    count: 3,
    cost_usd: 0.09,
    credits: 18,
    models: [{ model: 'MiniMax-H3-Lite', count: 3, credits: 18, cost_usd: 0.09 }],
  };

  let session = null;
  t.after(async () => {
    await session?.close();
    await suppliers.close();
    safeRemoveTempDir(layout.root);
  });

  session = await launchSourceElectron({
    layout,
    staticDir: ensureStaticDir(),
    suppliers,
  });
  await skipOnboardingIfPresent(session.page);

  // 1. Add ToAPIs, save Lite default, verify initial 200 rate (2.2858 积分/秒 & 9.1432 积分) and today's usage (18 积分 · 3 次)
  await addConnectionInSettings(session.page, {
    provider: 'toapis',
    displayName: 'ToAPIs R10',
    apiKey: key,
    testAndVerify: true,
  });
  await session.page.locator('.wb-toapis-account-bar').getByText('1200 积分').waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.locator('.wb-toapis-account-bar').getByText('18 积分 · 3 次').waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.locator('section[aria-label="视频模型"]').getByText(/2\.2858 积分\/秒/).waitFor({ state: 'visible', timeout: 15_000 });
  await savePurposeDefaultsInSettings(session.page, { videoModel: 'MiniMax-H3-Lite' });

  await navigatePage(session.page, '视频生成');
  await session.page.getByLabel('生成模型').waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.getByLabel('输出分辨率').selectOption('480P');
  await session.page.getByLabel('视频时长（秒）').fill('4');
  await session.page.getByText(/9\.1432 积分/).waitFor({ state: 'visible', timeout: 15_000 });

  // 2. Refresh balance on SAME connection version where credits_per_usd is omitted -> must clear old 200 rate on both Settings & Video page!
  suppliers.toapis.mcp.balance = {
    account: { remain_credits: 700, used_credits: 100, remain_balance: 3.5, used_balance: 0.5 },
    key: { remain_credits: 125, used_credits: 25, unlimited: false },
  };
  await navigatePage(session.page, '设置');
  await session.page.getByRole('button', { name: '刷新余额与消费' }).click();
  await session.page.locator('.wb-toapis-account-bar').getByText('700 积分').waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.locator('.wb-toapis-account-bar').getByText('125 积分').waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.locator('section[aria-label="视频模型"]').getByText(/0\.011429 USD\/秒/).waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(await session.page.locator('section[aria-label="视频模型"]').getByText(/2\.2858 积分\/秒/).count(), 0);

  await navigatePage(session.page, '视频生成');
  await session.page.getByText(/可用积分：Key 125 · 账户 700/).waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.getByText('暂无法估算').waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.getByText(/尚未获取到账户积分汇率/).waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(await session.page.getByText(/9\.1432/).count(), 0);

  // 3. Invalid structured price (free_input_image_count: {}) even when rate 200 returns -> must show 暂无法估算
  suppliers.toapis.mcp.balance = {
    credits_per_usd: 200,
    account: { remain_credits: 700, used_credits: 100, remain_balance: 3.5, used_balance: 0.5 },
    key: { remain_credits: 125, used_credits: 25, unlimited: false },
  };
  suppliers.toapis.mcp.pricesByModel['MiniMax-H3-Lite'] = [
    { charge_type: 'per_second', unit: 'second', price_basis: 'output_seconds', unit_price: '0.011429', conditions: { resolution: '480P' }, free_input_image_count: {}, input_image_unit_price: '0.009286' },
  ];
  await navigatePage(session.page, '设置');
  await session.page.getByRole('button', { name: '刷新余额与消费' }).click();
  await session.page.getByRole('button', { name: '刷新模型', exact: true }).click();
  await session.page.locator('section[aria-label="视频模型"]').getByText('按条件计费（暂不估算）').waitFor({ state: 'visible', timeout: 15_000 });
  await navigatePage(session.page, '视频生成');
  await session.page.getByText('暂无法估算').waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(await session.page.getByText(/9\.1432/).count(), 0);

  // 4. Local midnight rollover on open Settings page: simulate clock crossing into next local day without reload -> today usage immediately becomes 未知 (not yesterday's 18 积分 · 3 次)!
  await navigatePage(session.page, '设置');
  await session.page.locator('.wb-toapis-account-bar').getByText('18 积分 · 3 次').waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.evaluate(() => {
    const RealDate = window.Date;
    const tomorrow = new RealDate(Date.now() + 24 * 60 * 60 * 1000);
    class NextDayDate extends RealDate {
      constructor(...args) {
        if (args.length === 0) super(tomorrow.getTime());
        else super(...args);
      }
      static now() { return tomorrow.getTime(); }
    }
    window.Date = NextDayDate;
    window.dispatchEvent(new Event('focus'));
  });
  await session.page.locator('.wb-toapis-account-bar').getByText('未知').waitFor({ state: 'visible', timeout: 10_000 });
  assert.equal(await session.page.locator('.wb-toapis-account-bar').getByText('18 积分 · 3 次').count(), 0);

  assert.equal(suppliers.toapis.rawSubmitPostCount, 0);
  assert.equal(suppliers.toapis.rawUploadPostCount, 0);
  assert.deepEqual(session.pageErrors, []);
});

test('E02-R8: ToAPIs 7/7 multi-protocol catalog (MCP & HTTP fallback), default save, Video page params & real loopback submit for MAGI-2 and Muse Video 2', async t => {
  const layout = createIsolatedRunRoot('e02-r8-multi-proto');
  const key = 'syn-toapis-e02-r8-key';
  const sevenPlusUnknown = [
    { id: 'MiniMax-H3', supported_endpoint_types: ['openai-video'] },
    { id: 'MiniMax-H3-Lite', supported_endpoint_types: ['openai-video'] },
    { id: 'MiniMax-H3-Highspeed', supported_endpoint_types: ['openai-video'] },
    { id: 'MiniMax-H3-Max', supported_endpoint_types: ['openai-video'] },
    { id: 'magi-2', supported_endpoint_types: ['openai-video'] },
    { id: 'magi-2.5', supported_endpoint_types: ['openai-video'] },
    { id: 'muse-video-2', supported_endpoint_types: ['openai-video'] },
    { id: 'kling-v2-master', supported_endpoint_types: ['openai-video'] },
  ];
  const suppliers = await startMockSuppliers({
    openKey: 'syn-open-e02-r8-key',
    toapisKey: key,
    toapisModels: sevenPlusUnknown,
  });
  suppliers.toapis.mcp.imageModels = [];

  let session = null;
  t.after(async () => {
    await session?.close();
    await suppliers.close();
    safeRemoveTempDir(layout.root);
  });

  session = await launchSourceElectron({
    layout,
    staticDir: ensureStaticDir(),
    suppliers,
  });
  await skipOnboardingIfPresent(session.page);

  // 1. Add ToAPIs via MCP -> Settings shows 可用 7 个 / 共 8 个 (kling-v2-master remains 暂未适配 & disabled)
  await addConnectionInSettings(session.page, {
    provider: 'toapis',
    displayName: 'ToAPIs 七型号',
    apiKey: key,
    testAndVerify: true,
  });
  await session.page.locator('.wb-model-settings').getByText('MCP 动态目录').waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.locator('section[aria-label="视频模型"]').getByText('可用 7 个 / 共 8 个').waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(await session.page.getByRole('checkbox', { name: '在生成页显示 kling-v2-master', exact: true }).isDisabled(), true);
  assert.equal(await session.page.getByRole('checkbox', { name: '在生成页显示 MiniMax-H3-Max', exact: true }).isEnabled(), true);
  assert.equal(await session.page.getByRole('checkbox', { name: '在生成页显示 magi-2', exact: true }).isEnabled(), true);
  assert.equal(await session.page.getByRole('checkbox', { name: '在生成页显示 magi-2.5', exact: true }).isEnabled(), true);
  assert.equal(await session.page.getByRole('checkbox', { name: '在生成页显示 muse-video-2', exact: true }).isEnabled(), true);

  // 2. Save default to magi-2, enter Video page -> multi_reference 16s 9:16 dual-ref -> real loopback submit!
  await savePurposeDefaultsInSettings(session.page, { videoModel: 'magi-2' });
  await navigatePage(session.page, '视频生成');
  await session.page.getByLabel('生成模型').waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(await session.page.getByLabel('生成模型').inputValue(), 'magi-2');
  await session.page.getByRole('tab', { name: '图片参考' }).click();
  await session.page.getByLabel('视频时长（秒）').fill('16');
  await session.page.getByLabel('画幅比例').selectOption('9:16');
  await session.page.getByLabel('剧情描述').fill('MAGI-2 16秒 9:16 双图参考实机验证');
  const ref1 = writeSyntheticPng(layout.root, 'e02r8-ref1.png', { width: 512, height: 512, rgb: [70, 140, 210] });
  const ref2 = writeSyntheticPng(layout.root, 'e02r8-ref2.png', { width: 512, height: 512, rgb: [210, 90, 70] });
  await session.page.locator('input[type="file"]').setInputFiles([ref1.filePath, ref2.filePath]);
  await session.page.getByText('2 / 10').waitFor({ state: 'visible', timeout: 15_000 });
  await waitForDraftSaved(session.page);
  const dbPath = path.join(layout.dataDir, 'nova-tasks.sqlite');
  await session.page.getByRole('button', { name: '生成视频' }).click();
  const magiTask = await waitForTaskByPrompt(dbPath, 'MAGI-2 16秒 9:16 双图参考实机验证', r => r.status === 'completed' && r.outputCount === 1);
  assert.equal(magiTask.outputCount, 1);

  assert.equal(suppliers.toapis.rawSubmitPostCount, 1);
  const magiSubmit = suppliers.toapis.submits[0].rawBody;
  assert.equal(magiSubmit.model, 'magi-2');
  assert.equal(magiSubmit.video_generation_mode, 'reference_to_video');
  assert.equal(magiSubmit.duration, 16);
  assert.equal(magiSubmit.resolution, '1080p');
  assert.equal(magiSubmit.aspect_ratio, '9:16');
  assert.equal(Array.isArray(magiSubmit.image_urls) && magiSubmit.image_urls.length === 2, true);
  assert.equal(Object.hasOwn(magiSubmit, 'image_with_roles'), false);
  assert.equal(Object.hasOwn(magiSubmit, 'video_mode'), false);

  // 3. Switch to HTTP fallback (MCP 502) -> still shows 7/8 ready -> set default to muse-video-2 -> submit 16s 9:16 dual-ref!
  suppliers.toapis.mcp.httpStatus = 502;
  await navigatePage(session.page, '设置');
  await session.page.getByRole('button', { name: '刷新模型', exact: true }).click();
  await session.page.locator('.wb-model-settings').getByText('HTTP 回退目录').waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.locator('section[aria-label="视频模型"]').getByText('可用 7 个 / 共 8 个').waitFor({ state: 'visible', timeout: 15_000 });
  await savePurposeDefaultsInSettings(session.page, { videoModel: 'muse-video-2' });

  await navigatePage(session.page, '视频生成');
  await session.page.getByLabel('生成模型').waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.getByLabel('生成模型').selectOption('muse-video-2');
  // Switching from magi-2 (1080p) to muse-video-2 (720p only) preserves 1080p and prompts explicit adjust!
  await session.page.getByRole('button', { name: '调整为 720p' }).click();
  await session.page.getByText('2 / 20').waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(await session.page.getByLabel('随机种子（选填）').count(), 0);
  await session.page.getByText('暂无法估算').waitFor({ state: 'visible', timeout: 10_000 });
  await session.page.getByLabel('剧情描述').fill('Muse Video 2 16秒 9:16 双图参考实机验证');
  await waitForDraftSaved(session.page);
  await session.page.getByRole('button', { name: '生成视频' }).click();
  const museTask = await waitForTaskByPrompt(dbPath, 'Muse Video 2 16秒 9:16 双图参考实机验证', r => r.status === 'completed' && r.outputCount === 1);
  assert.equal(museTask.outputCount, 1);

  assert.equal(suppliers.toapis.rawSubmitPostCount, 2);
  const museSubmit = suppliers.toapis.submits[1].rawBody;
  assert.equal(museSubmit.model, 'muse-video-2');
  assert.equal(museSubmit.duration, 16);
  assert.equal(museSubmit.resolution, '720p');
  assert.equal(museSubmit.aspect_ratio, '9:16');
  assert.equal(Array.isArray(museSubmit.image_urls) && museSubmit.image_urls.length === 2, true);
  assert.equal(Object.hasOwn(museSubmit, 'video_mode'), false);
  assert.equal(Object.hasOwn(museSubmit, 'video_generation_mode'), false);
  assert.equal(Object.hasOwn(museSubmit, 'image_with_roles'), false);
  assert.equal(Object.hasOwn(museSubmit, 'seed'), false);
  assert.deepEqual(session.pageErrors, []);
});

function pageOrThrow(session) {
  assert.ok(session?.page, 'Electron page must be open');
  return session.page;
}
