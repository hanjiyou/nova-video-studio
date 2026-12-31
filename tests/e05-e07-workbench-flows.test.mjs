import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { buildIsolatedFrontend } from './lib/frontend-build.mjs';
import { launchSourceElectron } from './lib/electron-launcher.mjs';
import { startMockSuppliers } from './lib/mock-suppliers.mjs';
import { createIsolatedRunRoot, REPO_ROOT, safeRemoveTempDir } from './lib/paths.mjs';
import { writeSyntheticPng } from './lib/synthetic-media.mjs';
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

let sharedFrontend = null;
function ensureStaticDir() {
  if (!sharedFrontend) sharedFrontend = buildIsolatedFrontend({ reuseExternalOnly: true });
  return sharedFrontend.staticDir;
}

test.after(() => {
  if (sharedFrontend && !sharedFrontend.reused && process.env.NOVA_E2E_KEEP_BUILD !== 'true') {
    sharedFrontend.cleanup();
  }
});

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

async function configureBothProviders(page, { openKey, toapisKey, videoModel = 'MiniMax-H3' }) {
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

test('E05: single generation POST, upload -> poll -> cross-origin zero-key CDN download, library video readyState/error check, SQLite single output and cold-restart persistence', async t => {
  const layout = createIsolatedRunRoot('nova-pw-e05-');
  const dbPath = path.join(layout.dataDir, 'nova-tasks.sqlite');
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
  await configureBothProviders(session.page, { openKey, toapisKey });

  const png = writeSyntheticPng(layout.mediaDir, 'e05-first-frame.png', { width: 1280, height: 720, rgb: [120, 180, 90] });
  const promptText = 'E05 完整生成与跨域下载验证';

  await navigatePage(session.page, '视频生成');
  await session.page.getByRole('tab', { name: '单首帧' }).click();
  await session.page.locator('input[type="file"]').setInputFiles([png.filePath]);
  await session.page.getByText('1 / 1').waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.getByLabel('剧情描述').fill(promptText);
  await waitForDraftSaved(session.page);

  await session.page.getByRole('button', { name: '生成视频' }).click();

  // Wait for exact task row in SQLite to reach completed with 1 verified output
  const doneRow = await waitForTaskByPrompt(dbPath, promptText, r => r.status === 'completed' && r.outputCount === 1);
  assert.equal(doneRow.outputCount, 1);

  // Raw & authenticated request counts + zero-key cross-origin CDN assertions
  assert.equal(suppliers.toapis.rawUploadPostCount, 1);
  assert.equal(suppliers.toapis.uploads.length, 1);
  assert.equal(suppliers.toapis.uploads[0].sha256, png.sha256);
  assert.equal(suppliers.toapis.rawSubmitPostCount, 1);
  assert.equal(suppliers.toapis.submits.length, 1);
  assert.equal(suppliers.toapis.submits[0].resolution, '768p');
  assert.equal(suppliers.toapis.submits[0].aspect_ratio, undefined);
  assert.deepEqual(suppliers.toapis.submits[0].image_with_roles.map(x => x.role), ['first_frame']);
  assert.ok(suppliers.cdn.calls.length >= 2, 'Expected redirect hop + final CDN video download');
  assert.ok(suppliers.cdn.calls.every(c => c.hasAuthHeader === false), 'Cross-origin CDN must NEVER receive Authorization header');

  // Verify saved work appears in Library, video metadata loads with readyState >= 1 and error === null
  await navigatePage(session.page, '作品库');
  await session.page.getByText(promptText).waitFor({ state: 'visible', timeout: 15_000 });
  const videoEl = session.page.locator('video').first();
  await videoEl.waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.waitForFunction(
    () => {
      const v = document.querySelector('video');
      return Boolean(v && v.readyState >= 1 && v.error === null);
    },
    null,
    { timeout: 15_000 },
  );
  await session.page.getByRole('button', { name: '任务详情' }).first().click();
  await session.page.getByText('已结算（settled）').waitFor({ state: 'visible', timeout: 10_000 });
  await session.page.getByRole('button', { name: '关闭对话框' }).click();

  // Cold restart: work remains retrievable in Library with single output and ZERO extra generation POSTs
  await session.close();
  session = null;
  session = await launchSourceElectron({ layout, staticDir: ensureStaticDir(), suppliers });
  await waitForWorkbenchLoaded(session.page);
  await session.page.getByRole('navigation', { name: '主要导航' }).waitFor({ state: 'visible', timeout: 20_000 });
  await navigatePage(session.page, '作品库');
  await session.page.getByText(promptText).waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(queryTaskByPrompt(dbPath, promptText)?.outputCount, 1);
  assert.equal(suppliers.toapis.rawSubmitPostCount, 1, 'Cold restart must never trigger a second generation POST');
  assert.deepEqual(session.pageErrors, []);
});

test('E06: upload failure & mid-upload cancel => 0 raw submits; lost submit ack => visible billing/reconcile status + 0 polls before manual reconcile + 1 raw submit across cold restart', async t => {
  const layout = createIsolatedRunRoot('nova-pw-e06-');
  const dbPath = path.join(layout.dataDir, 'nova-tasks.sqlite');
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
  await configureBothProviders(session.page, { openKey, toapisKey });
  const png = writeSyntheticPng(layout.mediaDir, 'e06-frame.png', { width: 512, height: 512, rgb: [180, 90, 60] });

  // Part A: Upload failure => exact task reaches failed / not_dispatched with 1 raw upload and 0 raw generation POSTs
  suppliers.toapis.failNextUpload = true;
  await navigatePage(session.page, '视频生成');
  await session.page.getByRole('tab', { name: '单首帧' }).click();
  await session.page.locator('input[type="file"]').setInputFiles([png.filePath]);
  await session.page.getByText('1 / 1').waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.getByLabel('剧情描述').fill('E06 上传失败零派发');
  await waitForDraftSaved(session.page);
  await session.page.getByRole('button', { name: '生成视频' }).click();

  const failedUploadTask = await waitForTaskByPrompt(dbPath, 'E06 上传失败零派发', r => r.status === 'failed');
  assert.equal(failedUploadTask.remote_outcome, 'not_dispatched');
  assert.equal(suppliers.toapis.rawUploadPostCount, 1);
  assert.equal(suppliers.toapis.rawSubmitPostCount, 0, 'Upload failure must result in 0 raw generation POSTs');

  // Part B: Hold upload #2 -> assert upload actually arrived -> cancel -> exact task reaches local_cancelled / not_dispatched with 0 raw submits
  const hold = suppliers.holdToapisUploads();
  await session.page.getByLabel('剧情描述').fill('E06 上传中取消零派发');
  await waitForDraftSaved(session.page);
  await session.page.getByRole('button', { name: '生成视频' }).click();

  const waitUploadDeadline = Date.now() + 15_000;
  while (suppliers.toapis.rawUploadPostCount < 2 && Date.now() < waitUploadDeadline) {
    await session.page.waitForTimeout(50);
  }
  assert.equal(suppliers.toapis.rawUploadPostCount, 2, 'Expected held upload #2 to arrive before cancel');
  await session.page.getByRole('button', { name: '取消本地等待' }).first().click();
  hold.release();

  const cancelledUploadTask = await waitForTaskByPrompt(dbPath, 'E06 上传中取消零派发', r => r.status === 'local_cancelled');
  assert.equal(cancelledUploadTask.remote_outcome, 'not_dispatched');
  assert.equal(suppliers.toapis.rawSubmitPostCount, 0, 'Cancelling mid-upload must result in 0 raw generation POSTs');

  // Part C: Lost submit ack (502 after server created task) => submission_unknown, visible billing/reconcile status, 1 raw POST, 0 raw GET polls before explicit reconcile
  suppliers.toapis.dropNextSubmitAfterCreate = true;
  const promptC = 'E06 回执丢失业务ID核对';
  await session.page.getByRole('tab', { name: '文生视频' }).click();
  await session.page.getByLabel('剧情描述').fill(promptC);
  await waitForDraftSaved(session.page);
  await session.page.getByRole('button', { name: '生成视频' }).click();

  const unknownRow = await waitForTaskByPrompt(dbPath, promptC, r => r.status === 'submission_unknown');
  assert.equal(unknownRow.upstream_task_id, null);
  assert.ok(unknownRow.client_business_id, 'submission_unknown task must preserve client_business_id');
  assert.equal(suppliers.toapis.rawSubmitPostCount, 1);
  assert.equal(suppliers.toapis.rawPollGetCount, 0, 'Must perform 0 GET polls before explicit manual reconcile');

  // Task card MUST prioritize submission_unknown guidance over parsing phase
  const recentCard = session.page.locator('.wb-recent-list .wb-card, .wb-recent-list article, .wb-recent-list > div').filter({ hasText: promptC }).first();
  await recentCard.getByText('提交结果待核对（可能已计费，请手动核对）').waitFor({ state: 'visible', timeout: 15_000 });
  await recentCard.getByRole('button', { name: '任务详情' }).click();
  const reconcileBtn = session.page.getByRole('button', { name: '按原业务 ID 查询核对' });
  await reconcileBtn.waitFor({ state: 'visible', timeout: 15_000 });
  await reconcileBtn.click();

  const reconciledRow = await waitForTaskByPrompt(dbPath, promptC, r => r.status === 'completed' && r.outputCount === 1);
  assert.equal(reconciledRow.outputCount, 1);
  assert.equal(suppliers.toapis.rawSubmitPostCount, 1, 'Explicit business-ID reconcile must NEVER re-POST generation');
  assert.ok(suppliers.toapis.polls.some(p => p.viaBusinessId === true), 'Expected GET poll using client_business_id');

  // Cold restart: still exactly 1 raw generation POST and reconciled work persisted in Library
  await session.close();
  session = null;
  session = await launchSourceElectron({ layout, staticDir: ensureStaticDir(), suppliers });
  await waitForWorkbenchLoaded(session.page);
  await session.page.getByRole('navigation', { name: '主要导航' }).waitFor({ state: 'visible', timeout: 20_000 });
  await navigatePage(session.page, '作品库');
  await session.page.getByText(promptC).waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(queryTaskByPrompt(dbPath, promptC)?.outputCount, 1);
  assert.equal(suppliers.toapis.rawSubmitPostCount, 1, 'Cold restart after reconcile must not duplicate generation POST');
  assert.deepEqual(session.pageErrors, []);
});

test('E06-R1: cold restart before reconcile -> business-ID reconcile returns completed -> explicit continue starts 180s download budget (300s gen / 180s dl), both success and first-download-fail retry succeed with 1 raw POST & 1 work', async t => {
  const layout = createIsolatedRunRoot('nova-pw-e06-r1-');
  const dbPath = path.join(layout.dataDir, 'nova-tasks.sqlite');
  const openKey = `e2e-open-key-${randomUUID().slice(0, 8)}`;
  const toapisKey = `e2e-toapis-key-${randomUUID().slice(0, 8)}`;
  const suppliers = await startMockSuppliers({ openKey, toapisKey });
  let session = null;
  t.after(async () => {
    await session?.close();
    await suppliers.close();
    safeRemoveTempDir(layout.root);
  });

  const readLatestDownloadAttempt = taskId => {
    const db = new Database(dbPath, { readonly: true });
    try {
      return db.prepare('SELECT started_at, deadline_at, timeout_seconds, outcome FROM task_download_attempts WHERE task_id=? ORDER BY rowid DESC LIMIT 1').get(taskId);
    } finally {
      db.close();
    }
  };

  session = await launchSourceElectron({ layout, staticDir: ensureStaticDir(), suppliers });
  await configureBothProviders(session.page, { openKey, toapisKey });
  await navigatePage(session.page, '视频生成');
  await session.page.getByRole('tab', { name: '文生视频' }).click();

  // Case 1: Lost submit ack (502) -> cold restart FIRST -> business-ID reconcile immediately completed -> explicit continue -> completes with 180s budget
  suppliers.toapis.dropNextSubmitAfterCreate = true;
  const prompt1 = 'E06-R1 重启核对直返完成并继续成功';
  await session.page.getByLabel('剧情描述').fill(prompt1);
  await waitForDraftSaved(session.page);
  await session.page.getByRole('button', { name: '生成视频' }).click();

  const row1Unknown = await waitForTaskByPrompt(dbPath, prompt1, r => r.status === 'submission_unknown');
  assert.equal(suppliers.toapis.rawSubmitPostCount, 1);
  assert.equal(suppliers.toapis.rawPollGetCount, 0);
  {
    const db = new Database(dbPath, { readonly: true });
    try {
      const taskRow = db.prepare('SELECT execution_timeout_seconds FROM tasks WHERE id=?').get(row1Unknown.id);
      assert.equal(taskRow.execution_timeout_seconds, 300, 'Expected default 300s video generation timeout');
    } finally { db.close(); }
  }

  // Cold restart BEFORE reconcile!
  await session.close();
  session = null;
  session = await launchSourceElectron({ layout, staticDir: ensureStaticDir(), suppliers });
  await waitForWorkbenchLoaded(session.page);
  await session.page.getByRole('navigation', { name: '主要导航' }).waitFor({ state: 'visible', timeout: 20_000 });
  await navigatePage(session.page, '视频生成');
  await session.page.waitForTimeout(250);
  assert.equal(suppliers.toapis.rawSubmitPostCount, 1, 'Cold restart must never re-POST generation');
  assert.equal(suppliers.toapis.rawPollGetCount, 0, 'Cold restart must not auto-GET before explicit reconcile');

  const card1 = session.page.locator('.wb-recent-list .wb-card, .wb-recent-list article, .wb-recent-list > div').filter({ hasText: prompt1 }).first();
  await card1.getByRole('button', { name: '任务详情' }).click();
  await session.page.getByRole('button', { name: '按原业务 ID 查询核对' }).click();

  const row1Reconciled = await waitForTaskByPrompt(dbPath, prompt1, r => r.status === 'remote_completed');
  assert.equal(row1Reconciled.requires_continue, 1, 'Restart explicit-continue semantics must remain active after reconcile');
  assert.equal(suppliers.cdn.calls.length, 0, 'Must not download before clicking continue');
  const att1BeforeContinue = readLatestDownloadAttempt(row1Reconciled.id);
  assert.equal(att1BeforeContinue.started_at, null);
  assert.equal(att1BeforeContinue.deadline_at, null);
  assert.equal(att1BeforeContinue.timeout_seconds, 180);

  // Click "继续本地任务" in real hidden Electron UI (inside TaskDetails dialog)
  const contBtn1 = session.page.getByRole('dialog').getByRole('button', { name: '继续本地任务' }).first();
  await contBtn1.waitFor({ state: 'visible', timeout: 15_000 });
  await contBtn1.click();

  const row1Done = await waitForTaskByPrompt(dbPath, prompt1, r => r.status === 'completed' && r.outputCount === 1);
  assert.equal(row1Done.outputCount, 1);
  assert.equal(suppliers.toapis.rawSubmitPostCount, 1);
  const att1After = readLatestDownloadAttempt(row1Done.id);
  assert.ok(att1After.started_at && att1After.deadline_at);
  assert.equal(Date.parse(att1After.deadline_at) - Date.parse(att1After.started_at), 180_000);
  const closeDialog1 = session.page.getByRole('dialog').getByRole('button', { name: '关闭' }).first();
  if (await closeDialog1.isVisible().catch(() => false)) await closeDialog1.click();

  // Case 2: Lost submit ack (502) -> cold restart FIRST -> reconcile immediately completed -> first download fails (404) -> explicit retry-download completes!
  suppliers.toapis.dropNextSubmitAfterCreate = true;
  const prompt2 = 'E06-R1 重启核对首下失败后显式重试';
  await session.page.getByLabel('剧情描述').fill(prompt2);
  await waitForDraftSaved(session.page);
  await session.page.getByRole('button', { name: '生成视频' }).click();

  await waitForTaskByPrompt(dbPath, prompt2, r => r.status === 'submission_unknown');
  assert.equal(suppliers.toapis.rawSubmitPostCount, 2);

  // Cold restart BEFORE reconcile!
  await session.close();
  session = null;
  session = await launchSourceElectron({ layout, staticDir: ensureStaticDir(), suppliers });
  await waitForWorkbenchLoaded(session.page);
  await session.page.getByRole('navigation', { name: '主要导航' }).waitFor({ state: 'visible', timeout: 20_000 });
  await navigatePage(session.page, '视频生成');

  suppliers.cdn.failMode = 'http404';
  const card2 = session.page.locator('.wb-recent-list .wb-card, .wb-recent-list article, .wb-recent-list > div').filter({ hasText: prompt2 }).first();
  await card2.getByRole('button', { name: '任务详情' }).click();
  await session.page.getByRole('dialog').getByRole('button', { name: '按原业务 ID 查询核对' }).click();
  await waitForTaskByPrompt(dbPath, prompt2, r => r.status === 'remote_completed' && r.requires_continue === 1);

  const contBtn2 = session.page.getByRole('dialog').getByRole('button', { name: '继续本地任务' }).first();
  await contBtn2.waitFor({ state: 'visible', timeout: 15_000 });
  await contBtn2.click();
  const row2Failed = await waitForTaskByPrompt(dbPath, prompt2, r => r.status === 'download_failed');
  assert.equal(row2Failed.outputCount, 0);

  // Restore CDN and explicitly click "重新下载" inside the open TaskDetails dialog
  suppliers.cdn.failMode = null;
  const retryBtn2 = session.page.getByRole('dialog').getByRole('button', { name: '重新下载' }).first();
  await retryBtn2.waitFor({ state: 'visible', timeout: 15_000 });
  await retryBtn2.click();

  const row2Done = await waitForTaskByPrompt(dbPath, prompt2, r => r.status === 'completed' && r.outputCount === 1);
  assert.equal(row2Done.outputCount, 1);
  assert.equal(suppliers.toapis.rawSubmitPostCount, 2, 'Exactly 1 raw generation POST per task across restarts, continues, and download retries');

  // Verify both works registered once each in Library
  const closeDialog2 = session.page.getByRole('button', { name: '关闭' }).first();
  if (await closeDialog2.isVisible().catch(() => false)) await closeDialog2.click();
  await navigatePage(session.page, '作品库');
  await session.page.getByText(prompt1).waitFor({ state: 'visible', timeout: 15_000 });
  await session.page.getByText(prompt2).waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(await session.page.getByText(prompt1).count(), 1);
  assert.equal(await session.page.getByText(prompt2).count(), 1);
  assert.deepEqual(session.pageErrors, []);
});

test('E07: download failure recovery after switching default video provider refreshes via original ToAPIs task & key with single work registration', async t => {
  const layout = createIsolatedRunRoot('nova-pw-e07-');
  const dbPath = path.join(layout.dataDir, 'nova-tasks.sqlite');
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
  await configureBothProviders(session.page, { openKey, toapisKey });

  // Return expired signed URL + 404 initially so the ToAPIs task lands cleanly in download_failed with 0 outputs
  suppliers.toapis.expireFirstDownloadUrl = 'always';
  suppliers.cdn.failMode = 'http404';
  const promptText = 'E07 切默认后原任务下载恢复';
  await navigatePage(session.page, '视频生成');
  await session.page.getByRole('tab', { name: '文生视频' }).click();
  await session.page.getByLabel('剧情描述').fill(promptText);
  await waitForDraftSaved(session.page);
  await session.page.getByRole('button', { name: '生成视频' }).click();

  const failedDlRow = await waitForTaskByPrompt(dbPath, promptText, r => r.status === 'download_failed');
  assert.equal(failedDlRow.outputCount, 0);
  assert.equal(suppliers.toapis.rawSubmitPostCount, 1);

  // Switch default Video connection from ToAPIs to OpenSosen BEFORE retrying download!
  await savePurposeDefaultsInSettings(session.page, {
    videoConnectionName: 'OpenSosen 出图',
    videoModel: 'grok-imagine-video-1.5-6s',
  });

  // Now allow refresh poll to return a fresh redirect URL, while CDN returns 410 on the stale ?expired=1 link
  // so retry-download MUST refresh via original ToAPIs GET poll using the original ToAPIs key!
  const pollsBeforeRetry = suppliers.toapis.rawPollGetCount;
  suppliers.toapis.expireFirstDownloadUrl = false;
  suppliers.cdn.failMode = 'expired410';

  await navigatePage(session.page, '视频生成');
  const retryBtn = session.page.getByRole('button', { name: '重新下载' }).first();
  await retryBtn.waitFor({ state: 'visible', timeout: 15_000 });
  await retryBtn.click();

  const completedRow = await waitForTaskByPrompt(dbPath, promptText, r => r.status === 'completed' && r.outputCount === 1);
  assert.equal(completedRow.outputCount, 1);

  // Prove refresh used original ToAPIs task & original ToAPIs key, ZERO OpenSosen video calls, ZERO CDN auth headers!
  assert.ok(suppliers.toapis.rawPollGetCount > pollsBeforeRetry, 'Retry-download must refresh expired URL via original ToAPIs GET poll');
  assert.equal(suppliers.toapis.rawSubmitPostCount, 1, 'Download retry must never send a second ToAPIs generation POST');
  assert.equal(suppliers.open.videoSubmitCount, 0, 'Switching default provider must never submit to OpenSosen');
  assert.equal(suppliers.open.calls.filter(c => c.pathname.startsWith('/v1/videos')).length, 0, 'OpenSosen must receive 0 video requests');
  assert.equal(suppliers.toapis.calls.filter(c => c.hadWrongKey).length, 0, 'Old task must never send OpenSosen key to ToAPIs');
  assert.equal(suppliers.open.calls.filter(c => c.hadWrongKey).length, 0, 'No wrong key sent to OpenSosen');
  assert.ok(suppliers.cdn.calls.every(c => c.hasAuthHeader === false), 'CDN download must never receive any API key');

  // Verify work is registered exactly once in Library and SQLite
  await navigatePage(session.page, '作品库');
  await session.page.getByText(promptText).waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(await session.page.getByText(promptText).count(), 1);
  assert.equal(queryTaskByPrompt(dbPath, promptText)?.outputCount, 1);
  assert.deepEqual(session.pageErrors, []);
});
