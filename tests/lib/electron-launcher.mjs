import fs from 'node:fs';
import path from 'node:path';
import { _electron } from 'playwright-core';
import {
  assertIsolatedTempDirectory,
  ELECTRON_EXE_PATH,
  REPO_ROOT,
  sanitizeIsolatedEnv,
  SOURCE_ENTRY_PATH,
} from './paths.mjs';

const FULL_COMMIT_HEX = /^[0-9a-f]{40}$/;

const LOCAL_PREVIEW_IDENTITY = Object.freeze({
  channel: 'local-preview',
  packageName: 'nova-studio-editor-preview',
  appId: 'com.novaimage.studio.editor-preview',
  productName: 'Nova Studio Editor Preview',
});

function loadDeliveryIdentities() {
  const cfgPath = path.join(REPO_ROOT, 'config', 'windows-update.json');
  const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  return raw.identities || {};
}

export function readHostEvents(controlLogFile) {
  if (!controlLogFile || !fs.existsSync(controlLogFile)) return [];
  const lines = fs.readFileSync(controlLogFile, 'utf8').split(/\r?\n/).filter(Boolean);
  const events = [];
  for (const line of lines) {
    try { events.push(JSON.parse(line)); } catch { /* ignore partial line */ }
  }
  return events;
}

export function queueOpenDialogPaths(dialogQueueFile, filePathsList) {
  const existing = fs.existsSync(dialogQueueFile)
    ? JSON.parse(fs.readFileSync(dialogQueueFile, 'utf8'))
    : [];
  existing.push(filePathsList);
  fs.writeFileSync(dialogQueueFile, JSON.stringify(existing, null, 2));
}

export function inspectPackagedAsar(asarPath) {
  // Read ASAR header JSON safely without executing or modifying app.asar.
  const fd = fs.openSync(asarPath, 'r');
  try {
    const prefix = Buffer.alloc(16);
    fs.readSync(fd, prefix, 0, 16, 0);
    const jsonSize = prefix.readUInt32LE(12);
    if (!Number.isInteger(jsonSize) || jsonSize <= 0 || jsonSize > 64 * 1024 * 1024) {
      throw new Error('Invalid ASAR header size');
    }
    const headerBuf = Buffer.alloc(jsonSize);
    fs.readSync(fd, headerBuf, 0, jsonSize, 16);
    const header = JSON.parse(headerBuf.toString('utf8'));
    const topFiles = Object.keys(header.files || {});
    const nodeModules = Object.keys(header.files?.node_modules?.files || {});
    const hasTestsDir = topFiles.includes('tests');
    const hasPlaywright = nodeModules.includes('playwright-core') || nodeModules.includes('playwright');
    let pkg = null;
    const pkgEntry = header.files?.['package.json'];
    if (pkgEntry && typeof pkgEntry.size === 'number' && pkgEntry.offset !== undefined) {
      const dataStart = 8 + prefix.readUInt32LE(4);
      const pkgBuf = Buffer.alloc(pkgEntry.size);
      fs.readSync(fd, pkgBuf, 0, pkgEntry.size, dataStart + Number(pkgEntry.offset));
      pkg = JSON.parse(pkgBuf.toString('utf8'));
    }
    const hasToapisRules = Boolean(header.files?.backend?.files?.connections?.files?.['toapis-h3-rules.json']);
    return {
      topFiles,
      hasTestsDir,
      hasPlaywright,
      hasToapisRules,
      packageName: pkg?.name || null,
      version: pkg?.version || null,
      productName: pkg?.productName || null,
      updateProfile: pkg?.novaUpdate?.profile || (pkg?.novaLocalPreview ? 'local-preview' : null),
      novaUpdate: pkg?.novaUpdate || null,
      novaLocalPreview: pkg?.novaLocalPreview || null,
      novaBuild: pkg?.novaBuild || null,
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function evaluatePackagedIdentity(
  asarInfo,
  { exeName = '', expectedChannel = '', expectedVersion = '', expectedCommit = '', requireH3Build = false, allowLaunch = false } = {},
) {
  const identities = loadDeliveryIdentities();
  const normalizedExe = String(exeName || '').trim().toLowerCase();
  let identity = null;

  if (asarInfo?.packageName === LOCAL_PREVIEW_IDENTITY.packageName) {
    const previewMeta = asarInfo.novaLocalPreview;
    const validPreviewMeta = Boolean(
      previewMeta &&
      typeof previewMeta === 'object' &&
      previewMeta.schemaVersion === 1 &&
      previewMeta.publication === 'never',
    );
    const productMatches = asarInfo.productName === LOCAL_PREVIEW_IDENTITY.productName;
    const exeMatches = !normalizedExe || normalizedExe === `${LOCAL_PREVIEW_IDENTITY.productName}.exe`.toLowerCase();
    if (!validPreviewMeta || !productMatches || !exeMatches) {
      return {
        valid: false,
        reason: 'IDENTITY_MISMATCH',
        detail: '本地预览包元数据（novaLocalPreview / productName / EXE 名称）与交付配置不符。',
        asarInfo,
      };
    }
    identity = { ...LOCAL_PREVIEW_IDENTITY, buildCommit: asarInfo.novaBuild?.commit || null };
  } else if (asarInfo?.packageName === 'nova-image') {
    const upd = asarInfo.novaUpdate;
    const profile = upd?.profile;
    const expected = profile && Object.hasOwn(identities, profile) ? identities[profile] : null;
    if (!expected) {
      return {
        valid: false,
        reason: 'IDENTITY_MISMATCH',
        detail: `nova-image 缺少或包含非法更新渠道配置（profile=${String(profile || 'none')}）。`,
        asarInfo,
      };
    }
    const appIdOk = upd.appId === expected.appId;
    const updProductOk = upd.productName === expected.productName;
    const pkgProductOk = profile === 'github-test'
      ? asarInfo.productName === expected.productName
      : (!asarInfo.productName || asarInfo.productName === expected.productName);
    const exeOk = !normalizedExe || normalizedExe === `${expected.productName}.exe`.toLowerCase();
    if (!appIdOk || !updProductOk || !pkgProductOk || !exeOk) {
      return {
        valid: false,
        reason: 'IDENTITY_MISMATCH',
        detail: `目标包身份与 ${profile} 交付配置不符（appId/productName/EXE 名称不匹配）。`,
        asarInfo,
      };
    }
    identity = {
      channel: profile,
      packageName: 'nova-image',
      appId: expected.appId,
      productName: expected.productName,
      buildCommit: asarInfo.novaBuild?.commit || null,
    };
  } else {
    return {
      valid: false,
      reason: 'IDENTITY_MISMATCH',
      detail: `未知应用包身份：${asarInfo?.packageName || 'unknown'}。`,
      asarInfo,
    };
  }

  if (expectedChannel && identity.channel !== expectedChannel) {
    return {
      valid: false,
      reason: 'CHANNEL_MISMATCH',
      detail: `目标包渠道 ${identity.channel} 与期望渠道 ${expectedChannel} 不符。`,
      identity,
      asarInfo,
    };
  }
  if (asarInfo.hasTestsDir || asarInfo.hasPlaywright) {
    return {
      valid: false,
      reason: 'TESTS_BUNDLED_IN_ASAR',
      detail: 'app.asar 不得包含 tests/ 或 playwright-core。',
      identity,
      asarInfo,
    };
  }
  if (expectedVersion && asarInfo.version !== expectedVersion) {
    return {
      valid: false,
      reason: 'VERSION_MISMATCH',
      detail: `目标包版本 ${asarInfo.version} 与期望版本 ${expectedVersion} 不符。`,
      identity,
      asarInfo,
    };
  }

  const pkgCommit = typeof asarInfo.novaBuild?.commit === 'string' ? asarInfo.novaBuild.commit : '';
  const pkgHasValidCleanCommit = Boolean(
    asarInfo.novaBuild &&
    typeof asarInfo.novaBuild === 'object' &&
    asarInfo.novaBuild.clean === true &&
    FULL_COMMIT_HEX.test(pkgCommit),
  );
  const expectedCommitTrimmed = typeof expectedCommit === 'string' ? expectedCommit.trim() : '';
  const hasExpectedCommit = expectedCommitTrimmed.length > 0;
  const expectedCommitValid = FULL_COMMIT_HEX.test(expectedCommitTrimmed);
  const commitsMatch = pkgHasValidCleanCommit && hasExpectedCommit && expectedCommitValid && pkgCommit === expectedCommitTrimmed;

  const buildScope = !asarInfo.hasToapisRules
    ? 'old_package_smoke_only'
    : commitsMatch
      ? 'current_h3_commit_proven'
      : 'h3_rules_without_current_commit_proof';

  if (hasExpectedCommit && !expectedCommitValid) {
    return {
      valid: false,
      reason: 'BUILD_COMMIT_INVALID',
      detail: `期望提交格式非法，须为完整 40 位小写十六进制 Git 提交哈希（收到长度 ${expectedCommitTrimmed.length}）。`,
      identity,
      asarInfo,
      buildScope,
    };
  }
  if (hasExpectedCommit && !commitsMatch) {
    return {
      valid: false,
      reason: 'BUILD_COMMIT_MISMATCH',
      detail: `目标包缺少干净的完整 40 位提交或与期望提交不符（clean=${Boolean(asarInfo.novaBuild?.clean)}, commit=${pkgCommit || 'none'}）。`,
      identity,
      asarInfo,
      buildScope,
    };
  }
  if (requireH3Build && !asarInfo.hasToapisRules) {
    return {
      valid: false,
      reason: 'H3_BUILD_MISMATCH',
      detail: `目标包（渠道 ${identity.channel}，版本 ${asarInfo.version}）缺少 ToAPIs H3 规则，仅属旧包，不能计作当前源码 H3 打包通过。`,
      identity,
      asarInfo,
      buildScope,
    };
  }
  if (requireH3Build && !commitsMatch) {
    return {
      valid: false,
      reason: 'BUILD_EVIDENCE_MISSING',
      detail: `目标包（渠道 ${identity.channel}，版本 ${asarInfo.version}）缺少完整 40 位干净构建提交或未提供独立期望提交（NOVA_E2E_EXPECTED_COMMIT），不可认定匹配当前源码。`,
      identity,
      asarInfo,
      buildScope,
    };
  }
  if (!allowLaunch) {
    return {
      valid: false,
      reason: 'PACKAGED_CONTAINMENT_UNPROVEN',
      detail: `打包版无法加载源码入口实现主进程回环封锁与无弹窗隐藏，默认在启动前阻塞（静态核验 channel=${identity.channel}, version=${asarInfo.version}, asarClean=true, hasToapisRules=${asarInfo.hasToapisRules}, buildScope=${buildScope}）。仅在显式隔离环境设置 NOVA_E2E_PACKAGED_ALLOW_LAUNCH=true 时才允许启动。`,
      identity,
      asarInfo,
      buildScope,
    };
  }
  return { valid: true, identity, asarInfo, buildScope };
}

export function validatePackagedExePath(
  exePath,
  { expectedChannel = '', expectedVersion = '', expectedCommit = '', requireH3Build = false, allowLaunch = false } = {},
) {
  if (typeof exePath !== 'string' || !exePath.trim()) {
    return { valid: false, reason: 'MISSING_EXE_ENV', detail: '未设置 NOVA_E2E_EXE 环境变量。' };
  }
  const resolved = path.resolve(exePath);
  if (!fs.existsSync(resolved)) {
    return { valid: false, reason: 'EXE_NOT_FOUND', detail: `指定的免安装 EXE 不存在：${path.basename(resolved)}` };
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile() || !resolved.toLowerCase().endsWith('.exe')) {
    return { valid: false, reason: 'NOT_AN_EXE', detail: '指定路径不是 .exe 文件。' };
  }
  const base = path.basename(resolved).toLowerCase();
  if (base === 'electron.exe') {
    return { valid: false, reason: 'DEV_ELECTRON_REJECTED', detail: '禁止将开发版 electron.exe 当作打包产物验证。' };
  }
  if (base.includes('uninstall') || base.includes('setup') || base.includes('elevate') || /-x64\.exe$/i.test(base) || /-win-x64\.exe$/i.test(base)) {
    return { valid: false, reason: 'INSTALLER_EXE_REJECTED', detail: '禁止在 E08 运行 NSIS 安装器或卸载器，请指向 win-unpacked 下的免安装主程序 EXE。' };
  }
  const resourcesDir = path.join(path.dirname(resolved), 'resources');
  const asarPath = path.join(resourcesDir, 'app.asar');
  if (!fs.existsSync(asarPath)) {
    return { valid: false, reason: 'MISSING_APP_ASAR', detail: '目标目录缺少 resources/app.asar，不是有效的免安装 Electron 产物。' };
  }
  let asarInfo;
  try {
    asarInfo = inspectPackagedAsar(asarPath);
  } catch {
    return { valid: false, reason: 'INVALID_APP_ASAR', detail: '无法解析 resources/app.asar 元数据。' };
  }
  const evaluated = evaluatePackagedIdentity(asarInfo, {
    exeName: path.basename(resolved),
    expectedChannel,
    expectedVersion,
    expectedCommit,
    requireH3Build,
    allowLaunch,
  });
  if (!evaluated.valid) {
    return evaluated;
  }
  return {
    valid: true,
    executablePath: resolved,
    appDir: path.dirname(resolved),
    resourcesDir,
    asarPath,
    asarInfo,
    identity: evaluated.identity,
    buildScope: evaluated.buildScope,
  };
}

export async function launchSourceElectron({ layout, staticDir, suppliers, pollIntervalMs = 60, timeoutMs = 45_000 }) {
  assertIsolatedTempDirectory(layout.root, 'layout.root');
  assertIsolatedTempDirectory(layout.dataDir, 'layout.dataDir');
  assertIsolatedTempDirectory(layout.userDataDir, 'layout.userDataDir');
  if (!fs.existsSync(ELECTRON_EXE_PATH)) {
    throw new Error(`Missing Electron executable at ${ELECTRON_EXE_PATH}`);
  }
  const env = sanitizeIsolatedEnv(process.env, {
    dataDir: layout.dataDir,
    appDataDir: layout.appDataDir,
    localAppDataDir: layout.localAppDataDir,
    homeDir: layout.homeDir,
    tempDir: layout.tempDir,
    extra: {
      NOVA_BACKEND_PORT: '0',
      NOVA_E2E_STATIC_DIR: staticDir,
      NOVA_E2E_OPENSOSEN_ORIGIN: suppliers.origins.opensosenOrigin,
      NOVA_E2E_TOAPIS_ORIGIN: suppliers.origins.toapisOrigin,
      NOVA_E2E_TOAPIS_CDN_ORIGIN: suppliers.origins.toapisCdnOrigin,
      NOVA_E2E_POLL_INTERVAL_MS: String(pollIntervalMs),
      NOVA_E2E_DIALOG_QUEUE_FILE: layout.dialogQueueFile,
      NOVA_E2E_CONTROL_LOG_FILE: layout.controlLogFile,
      NOVA_E2E_SHOW_WINDOW: String(process.env.NOVA_E2E_SHOW_WINDOW || 'false').toLowerCase() === 'true' ? 'true' : 'false',
    },
  });

  // Always use isolated temp root as cwd so backend/server.js never reads repository .env.
  const electronApp = await _electron.launch({
    executablePath: ELECTRON_EXE_PATH,
    cwd: layout.root,
    env,
    timeout: timeoutMs,
    args: [SOURCE_ENTRY_PATH, `--user-data-dir=${layout.userDataDir}`],
  });

  return attachWindowMonitor(electronApp, { timeoutMs });
}

export async function launchPackagedElectron({ executablePath, layout, timeoutMs = 45_000 }) {
  assertIsolatedTempDirectory(layout.root, 'layout.root');
  assertIsolatedTempDirectory(layout.dataDir, 'layout.dataDir');
  assertIsolatedTempDirectory(layout.userDataDir, 'layout.userDataDir');
  const env = sanitizeIsolatedEnv(process.env, {
    dataDir: layout.dataDir,
    appDataDir: layout.appDataDir,
    localAppDataDir: layout.localAppDataDir,
    homeDir: layout.homeDir,
    tempDir: layout.tempDir,
    extra: {
      NOVA_BACKEND_PORT: '0',
    },
  });

  const electronApp = await _electron.launch({
    executablePath,
    cwd: layout.root,
    env,
    timeout: timeoutMs,
    args: [`--user-data-dir=${layout.userDataDir}`],
  });

  return attachWindowMonitor(electronApp, { timeoutMs });
}

async function attachWindowMonitor(electronApp, { timeoutMs }) {
  const pageErrors = [];
  const consoleErrors = [];
  const window = await electronApp.firstWindow({ timeout: timeoutMs });
  window.on('pageerror', error => {
    pageErrors.push(String(error?.name || 'Error') + ': ' + String(error?.message || '').slice(0, 160));
  });
  window.on('console', msg => {
    if (msg.type() === 'error') {
      const text = msg.text().slice(0, 160);
      if (!/favicon|ERR_CONNECTION_REFUSED/i.test(text)) {
        consoleErrors.push(text);
      }
    }
  });
  await window.waitForLoadState('domcontentloaded', { timeout: timeoutMs });

  let closed = false;
  return {
    app: electronApp,
    page: window,
    pageErrors,
    consoleErrors,
    async close() {
      if (closed) return;
      closed = true;
      try {
        await Promise.race([
          electronApp.close(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('close timeout')), 8000)),
        ]);
      } catch {
        try { electronApp.process()?.kill('SIGKILL'); } catch { /* already dead */ }
      }
    },
  };
}
