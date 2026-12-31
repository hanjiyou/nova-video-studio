import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TESTS_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const REPO_ROOT = path.resolve(TESTS_DIR, '..');
export const REPORTS_DIR = path.join(TESTS_DIR, 'reports');
export const SOURCE_ENTRY_PATH = path.join(TESTS_DIR, 'lib', 'electron-source-entry.cjs');
export const ELECTRON_EXE_PATH = path.join(
  REPO_ROOT,
  'node_modules',
  'electron',
  'dist',
  process.platform === 'win32' ? 'electron.exe' : 'electron',
);

const ENV_ALLOWLIST = new Set([
  'SYSTEMROOT',
  'COMSPEC',
  'WINDIR',
  'PATH',
  'PATHEXT',
  'OS',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER',
  'PROCESSOR_LEVEL',
  'PROCESSOR_REVISION',
  'SYSTEMDRIVE',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'PROGRAMDATA',
  'USERNAME',
  'USERDOMAIN',
  'COMPUTERNAME',
  'LOGONSERVER',
]);

export function isPathInside(parent, child) {
  const resolvedParent = path.resolve(parent);
  const resolvedChild = path.resolve(child);
  const rel = path.relative(resolvedParent, resolvedChild);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

export function assertIsolatedTempDirectory(targetDir, label = 'tempDir') {
  if (typeof targetDir !== 'string' || !targetDir.trim()) {
    throw new Error(`${label} must be a non-empty path`);
  }
  const resolved = path.resolve(targetDir);
  const tempRoot = path.resolve(os.tmpdir());
  if (!isPathInside(tempRoot, resolved)) {
    throw new Error(`${label} must be strictly inside os.tmpdir() (${tempRoot}), got: ${resolved}`);
  }
  const forbidden = [
    REPO_ROOT,
    process.env.APPDATA,
    process.env.LOCALAPPDATA,
    process.env.USERPROFILE,
    process.env.HOME,
  ].filter(Boolean);
  for (const base of forbidden) {
    const resolvedBase = path.resolve(base);
    if (resolved.toLowerCase() === resolvedBase.toLowerCase()) {
      throw new Error(`${label} must never equal protected path: ${resolvedBase}`);
    }
    if (isPathInside(resolved, resolvedBase)) {
      throw new Error(`${label} must never contain protected path: ${resolvedBase}`);
    }
  }
  if (isPathInside(REPO_ROOT, resolved)) {
    throw new Error(`${label} must never be inside repository root: ${REPO_ROOT}`);
  }
  return resolved;
}

export function createIsolatedRunRoot(prefix = 'nova-pw-') {
  const safePrefix = prefix.replace(/[^a-z0-9_-]/gi, '');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${safePrefix}${randomUUID().slice(0, 8)}-`));
  assertIsolatedTempDirectory(root, 'runRoot');
  const layout = {
    root,
    dataDir: path.join(root, 'data'),
    userDataDir: path.join(root, 'chromium-profile'),
    appDataDir: path.join(root, 'appdata'),
    localAppDataDir: path.join(root, 'localappdata'),
    homeDir: path.join(root, 'home'),
    tempDir: path.join(root, 'tmp'),
    mediaDir: path.join(root, 'media'),
    dialogQueueFile: path.join(root, 'dialog-queue.json'),
    controlLogFile: path.join(root, 'host-events.jsonl'),
  };
  for (const dir of [
    layout.dataDir,
    layout.userDataDir,
    layout.appDataDir,
    layout.localAppDataDir,
    layout.homeDir,
    layout.tempDir,
    layout.mediaDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return layout;
}

export function safeRemoveTempDir(targetDir, { junctions = [] } = {}) {
  const resolved = assertIsolatedTempDirectory(targetDir, 'cleanupTarget');
  for (const junctionPath of junctions) {
    const resolvedJunction = path.resolve(junctionPath);
    if (!isPathInside(resolved, resolvedJunction)) continue;
    try {
      const stat = fs.lstatSync(resolvedJunction);
      if (stat.isSymbolicLink()) {
        fs.unlinkSync(resolvedJunction);
      }
    } catch {
      // Already removed or never created.
    }
  }
  fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
}

function pickAllowlistedEnv(baseEnv = process.env) {
  const clean = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && ENV_ALLOWLIST.has(key.toUpperCase())) {
      clean[key] = value;
    }
  }
  return clean;
}

export function sanitizeIsolatedEnv(baseEnv = process.env, { dataDir, appDataDir, localAppDataDir, homeDir, tempDir, extra = {} } = {}) {
  assertIsolatedTempDirectory(dataDir, 'NOVA_DATA_DIR');
  assertIsolatedTempDirectory(appDataDir, 'APPDATA');
  assertIsolatedTempDirectory(localAppDataDir, 'LOCALAPPDATA');
  const resolvedHome = homeDir ? assertIsolatedTempDirectory(homeDir, 'USERPROFILE') : appDataDir;
  const resolvedTemp = tempDir ? assertIsolatedTempDirectory(tempDir, 'TEMP') : path.dirname(dataDir);

  return {
    ...pickAllowlistedEnv(baseEnv),
    NODE_ENV: 'production',
    NOVA_DATA_DIR: dataDir,
    APPDATA: appDataDir,
    LOCALAPPDATA: localAppDataDir,
    USERPROFILE: resolvedHome,
    HOME: resolvedHome,
    TEMP: resolvedTemp,
    TMP: resolvedTemp,
    NOVA_NETWORK_MODE: 'direct',
    ...extra,
  };
}

export function sanitizeBuildEnv(baseEnv = process.env, { tempDir } = {}) {
  const resolvedTemp = tempDir ? path.resolve(tempDir) : os.tmpdir();
  return {
    ...pickAllowlistedEnv(baseEnv),
    NODE_ENV: 'production',
    NEXT_TELEMETRY_DISABLED: '1',
    TEMP: resolvedTemp,
    TMP: resolvedTemp,
  };
}
