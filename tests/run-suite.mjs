import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildIsolatedFrontend } from './lib/frontend-build.mjs';
import { assertIsolatedTempDirectory, ELECTRON_EXE_PATH, REPO_ROOT, REPORTS_DIR, TESTS_DIR } from './lib/paths.mjs';
import { validatePackagedExePath } from './lib/electron-launcher.mjs';
import { createSanitizingLineStream, writeReports } from './lib/reporter.mjs';

const mode = process.argv[2] || 'electron';
const extraArgs = process.argv.slice(3);

const SUITES = {
  self: ['./self-check.test.mjs'],
  electron: ['./self-check.test.mjs', './e01-e04-workbench-ui.test.mjs', './e05-e07-workbench-flows.test.mjs'],
  packaged: ['./e08-packaged.test.mjs'],
  all: ['./self-check.test.mjs', './e01-e04-workbench-ui.test.mjs', './e05-e07-workbench-flows.test.mjs', './e08-packaged.test.mjs'],
};

if (!Object.hasOwn(SUITES, mode)) {
  console.error('Usage: node run-suite.mjs <self|electron|packaged|all> [test-file-or-node-test-args...]');
  process.exitCode = 1;
} else {
  await run();
}

function readVersions() {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  let electronVersion = null;
  try {
    electronVersion = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'node_modules', 'electron', 'package.json'), 'utf8')).version;
  } catch { /* ignore */ }
  return { sourceAppVersion: rootPkg.version, electronVersion };
}

function parseTapCases(stdout) {
  const cases = [];
  const diagnostics = [];
  const lines = stdout.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('# E08_PACKAGED_SUMMARY ')) {
      diagnostics.push(line.slice('# '.length));
      continue;
    }
    const match = /^(ok|not ok)\s+(\d+)\s+-\s+(.*)$/.exec(line);
    if (!match) continue;
    const ok = match[1] === 'ok';
    const num = match[2];
    const rawName = match[3];
    const skipped = /#\s*SKIP\b/i.test(rawName);
    const name = rawName.replace(/\s+#\s*(?:SKIP|TODO).*$/i, '').trim();
    let durationMs = 0;
    let errorCategory = '';
    let note = '';
    if (lines[i + 1]?.trim() === '---') {
      for (let j = i + 2; j < lines.length && lines[j].trim() !== '...'; j++) {
        const dur = /duration_ms:\s*([\d.]+)/.exec(lines[j]);
        if (dur) durationMs = Number(dur[1]);
        const code = /code:\s*'?([^']+)'?/.exec(lines[j]);
        if (code && !ok) errorCategory = code[1];
        const errLine = /error:\s*'?([^']+)'?/.exec(lines[j]);
        if (errLine && !ok && !note) note = errLine[1];
      }
    }
    cases.push({
      id: `T${num}`,
      name,
      status: skipped ? 'skipped' : ok ? 'passed' : 'failed',
      durationMs,
      ...(errorCategory ? { errorCategory } : {}),
      ...(note ? { note } : {}),
    });
  }
  if (diagnostics.length && cases.length) {
    const last = cases.at(-1);
    last.note = [last.note, ...diagnostics].filter(Boolean).join(' | ');
  }
  return cases;
}

async function run() {
  const startedAt = new Date().toISOString();
  const runId = `${mode}-${randomUUID().slice(0, 8)}`;
  const versions = readVersions();

  const reportDir = process.env.NOVA_E2E_REPORT_DIR
    ? assertIsolatedTempDirectory(process.env.NOVA_E2E_REPORT_DIR, 'NOVA_E2E_REPORT_DIR')
    : REPORTS_DIR;
  let packagedTargetEnv = {};
  if (mode === 'packaged' && !extraArgs.length) {
    const check = validatePackagedExePath(process.env.NOVA_E2E_EXE || '', {
      expectedChannel: process.env.NOVA_E2E_EXPECTED_CHANNEL || '',
      expectedVersion: process.env.NOVA_E2E_EXPECTED_VERSION || '',
      expectedCommit: process.env.NOVA_E2E_EXPECTED_COMMIT || '',
      requireH3Build: String(process.env.NOVA_E2E_REQUIRE_H3_PACKAGED || 'false').toLowerCase() === 'true',
      allowLaunch: String(process.env.NOVA_E2E_PACKAGED_ALLOW_LAUNCH || 'false').toLowerCase() === 'true',
    });
    packagedTargetEnv = {
      targetPackageVersion: check.asarInfo?.version || null,
      targetPackageChannel: check.identity?.channel || check.asarInfo?.updateProfile || null,
      targetPackageIdentity: check.identity || (check.asarInfo ? {
        packageName: check.asarInfo.packageName,
        productName: check.asarInfo.productName,
        channel: check.asarInfo.updateProfile,
      } : null),
      packagedPrecheck: {
        valid: check.valid,
        reason: check.reason || null,
        asarClean: check.asarInfo ? (!check.asarInfo.hasTestsDir && !check.asarInfo.hasPlaywright) : null,
        hasToapisRules: check.asarInfo ? Boolean(check.asarInfo.hasToapisRules) : null,
        buildScope: check.buildScope || null,
        currentBuildProven: check.buildScope === 'current_h3_commit_proven',
      },
    };
    if (!check.valid) {
      const finishedAt = new Date().toISOString();
      const { mdPath, jsonPath, exitCode } = writeReports({
        mode,
        runId,
        startedAt,
        finishedAt,
        environment: { ...versions, ...packagedTargetEnv, nodeVersion: process.version },
        cases: [{
          id: 'E08',
          name: 'E08 packaged EXE verification',
          status: 'blocked',
          durationMs: 0,
          errorCategory: check.reason,
          note: check.detail,
        }],
        reportDir,
      });
      console.error(`[nova-playwright] BLOCKED (${check.reason}): ${check.detail}`);
      console.error(`[nova-playwright] Report written: ${mdPath} & ${jsonPath}`);
      process.exitCode = exitCode;
      return;
    }
  }

  let frontendBuild = null;
  try {
    const needsElectronSource = mode === 'electron' || mode === 'all';
    const env = { ...process.env };
    if (needsElectronSource) {
      if (!fs.existsSync(ELECTRON_EXE_PATH)) {
        throw new Error(`Missing Electron executable at ${ELECTRON_EXE_PATH}`);
      }
      console.log('[nova-playwright] Preparing isolated frontend build (workspace frontend/out untouched)...');
      frontendBuild = buildIsolatedFrontend({ reuseExternalOnly: true });
      console.log(`[nova-playwright] Isolated frontend ready (digest=${frontendBuild.digest}, reused=${frontendBuild.reused})`);
      env.NOVA_E2E_STATIC_DIR = frontendBuild.staticDir;
    }

    const testTargets = extraArgs.length > 0 ? extraArgs : SUITES[mode];
    const nodeArgs = ['--test', '--test-concurrency=1', '--test-reporter=tap', ...testTargets];
    let stdout = '';
    const exitStatus = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, nodeArgs, {
        cwd: TESTS_DIR,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const stdoutStream = createSanitizingLineStream(line => {
        stdout += line;
        process.stdout.write(line);
      });
      const stderrStream = createSanitizingLineStream(line => {
        process.stderr.write(line);
      });
      child.stdout.on('data', chunk => stdoutStream.push(chunk));
      child.stdout.on('end', () => stdoutStream.flush());
      child.stderr.on('data', chunk => stderrStream.push(chunk));
      child.stderr.on('end', () => stderrStream.flush());
      child.on('error', reject);
      child.on('close', code => {
        stdoutStream.flush();
        stderrStream.flush();
        resolve(code ?? 1);
      });
    });

    const cases = parseTapCases(stdout);
    const finishedAt = new Date().toISOString();
    const { payload, mdPath, jsonPath, exitCode } = writeReports({
      mode,
      runId,
      startedAt,
      finishedAt,
      environment: {
        ...versions,
        ...packagedTargetEnv,
        nodeVersion: process.version,
        frontendDigest: frontendBuild?.digest || null,
      },
      cases,
      reportDir,
    });

    console.log(`\n[nova-playwright] Summary (${mode}): total=${payload.counts.total}, passed=${payload.counts.passed}, failed=${payload.counts.failed}, skipped=${payload.counts.skipped}, blocked=${payload.counts.blocked}`);
    console.log(`[nova-playwright] Reports: ${mdPath} | ${jsonPath}`);
    process.exitCode = exitStatus !== 0 ? (exitStatus || 1) : exitCode;
  } finally {
    if (frontendBuild && !frontendBuild.reused && process.env.NOVA_E2E_KEEP_BUILD !== 'true') {
      frontendBuild.cleanup();
    }
  }
}
