import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { REPORTS_DIR } from './paths.mjs';

const FORBIDDEN_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._-]{6,}/gi,
  /https?:\/\/(?!127\.0\.0\.1)[^\s"'`]+/gi,
  /data:image\/[a-z]+;base64,[A-Za-z0-9+/=]{20,}/gi,
  /[A-Z]:\\+Users\\+[^\\\s"']+/gi,
  /synthetic-(?:toapis|opensosen)-key[^\s"'`]*/gi,
  /e2e-(?:open|toapis)-key-[A-Za-z0-9_-]+/gi,
];

const SNAPSHOT_LEAK_PATTERN = /"input_snapshot_json"\s*:\s*"(?:\\.|[^"\\])*"/gi;

export function sanitizeStreamText(text) {
  let clean = String(text ?? '');
  clean = clean.replace(SNAPSHOT_LEAK_PATTERN, '"input_snapshot_json":"[redacted]"');
  for (const pattern of FORBIDDEN_PATTERNS) {
    clean = clean.replace(pattern, '[redacted]');
  }
  return clean;
}

export function createSanitizingLineStream(onLine) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let flushed = false;
  function emitLines(finalFlush) {
    let idx = buffer.indexOf('\n');
    while (idx !== -1) {
      const completeLine = buffer.slice(0, idx + 1);
      buffer = buffer.slice(idx + 1);
      onLine(sanitizeStreamText(completeLine));
      idx = buffer.indexOf('\n');
    }
    if (finalFlush && buffer.length > 0) {
      const tail = buffer;
      buffer = '';
      onLine(sanitizeStreamText(tail));
    }
  }
  return {
    push(chunk) {
      if (flushed) return;
      buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      emitLines(false);
    },
    flush() {
      if (flushed) return;
      flushed = true;
      buffer += decoder.end();
      emitLines(true);
    },
  };
}

export function sanitizeNote(text) {
  return sanitizeStreamText(text).slice(0, 400);
}

export function assertReportClean(reportObject) {
  const serialized = JSON.stringify(reportObject);
  for (const pattern of FORBIDDEN_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(serialized)) {
      throw new Error(`Report contains forbidden unredacted pattern: ${pattern}`);
    }
  }
  SNAPSHOT_LEAK_PATTERN.lastIndex = 0;
  if (SNAPSHOT_LEAK_PATTERN.test(serialized)) {
    throw new Error('Report contains unredacted input_snapshot_json');
  }
}

export function evaluateSuiteExitCode(summary) {
  const executed = summary.counts.passed + summary.counts.failed;
  if (summary.counts.failed > 0) return 1;
  if (summary.counts.blocked > 0 && executed === 0) return 2;
  if (executed === 0) return 1;
  return 0;
}

export function writeReports({ mode, runId, startedAt, finishedAt, environment, cases, reportDir = REPORTS_DIR }) {
  fs.mkdirSync(reportDir, { recursive: true });
  const counts = {
    total: cases.length,
    passed: cases.filter(c => c.status === 'passed').length,
    failed: cases.filter(c => c.status === 'failed').length,
    skipped: cases.filter(c => c.status === 'skipped').length,
    blocked: cases.filter(c => c.status === 'blocked').length,
  };
  const safeCases = cases.map(item => ({
    id: String(item.id || ''),
    name: sanitizeNote(item.name || ''),
    status: ['passed', 'failed', 'skipped', 'blocked'].includes(item.status) ? item.status : 'failed',
    durationMs: Number.isFinite(item.durationMs) ? Math.round(item.durationMs) : 0,
    ...(item.errorCategory ? { errorCategory: sanitizeNote(item.errorCategory) } : {}),
    ...(item.note ? { note: sanitizeNote(item.note) } : {}),
  }));
  const sourceAppVersion = environment.sourceAppVersion ?? environment.appVersion ?? null;
  const targetPackageVersion = environment.targetPackageVersion ?? null;
  const targetPackageChannel = environment.targetPackageChannel ?? null;
  const targetPackageIdentity = environment.targetPackageIdentity ?? null;
  const packagedPrecheck = environment.packagedPrecheck ?? null;

  const payload = {
    schemaVersion: 1,
    runId,
    mode,
    startedAt,
    finishedAt,
    durationMs: Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)),
    environment: {
      nodeVersion: environment.nodeVersion || process.version,
      electronVersion: environment.electronVersion || null,
      platform: process.platform,
      arch: process.arch,
      sourceAppVersion,
      targetPackageVersion,
      targetPackageChannel,
      ...(targetPackageIdentity ? { targetPackageIdentity } : {}),
      ...(packagedPrecheck ? { packagedPrecheck } : {}),
      frontendDigest: environment.frontendDigest || null,
    },
    counts,
    cases: safeCases,
  };

  assertReportClean(payload);

  const jsonPath = path.join(reportDir, `${mode}-results.json`);
  const mdPath = path.join(reportDir, `${mode}-summary.md`);
  fs.writeFileSync(jsonPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');

  const lines = [
    `# Nova Playwright 桌面自动化测试摘要（${mode}）`,
    '',
    `- 运行编号：\`${runId}\``,
    `- 开始时间：${startedAt}`,
    `- 结束时间：${finishedAt}`,
    `- 总耗时：${payload.durationMs} ms`,
    `- 环境：Node ${payload.environment.nodeVersion} / Electron ${payload.environment.electronVersion || 'unknown'} / ${payload.environment.platform}-${payload.environment.arch}`,
    `- 源码版本（根 package.json）：${sourceAppVersion || 'unknown'}${payload.environment.frontendDigest ? `（隔离前端摘要 ${payload.environment.frontendDigest}）` : ''}`,
    ...(targetPackageVersion || targetPackageChannel
      ? [`- 目标打包版本：${targetPackageVersion || 'unknown'}（渠道：${targetPackageChannel || 'unknown'}）`]
      : []),
    `- 统计：总计 ${counts.total}，通过 ${counts.passed}，失败 ${counts.failed}，跳过 ${counts.skipped}，阻塞 ${counts.blocked}`,
    '',
    '| 用例 | 状态 | 耗时 (ms) | 说明 |',
    '| --- | --- | ---: | --- |',
    ...safeCases.map(c => `| ${c.name} | ${c.status} | ${c.durationMs} | ${c.note || c.errorCategory || '-'} |`),
    '',
  ];
  fs.writeFileSync(mdPath, lines.join('\n'), 'utf8');
  return { payload, jsonPath, mdPath, exitCode: evaluateSuiteExitCode(payload) };
}
