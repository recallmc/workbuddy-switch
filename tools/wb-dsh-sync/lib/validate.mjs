// 调用 DSH 自带校验器（Electron as Node + app.asar 模块）。找不到 DSH 时返回 null，由调用方降级。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const CANDIDATE_EXES = [
  process.env.WB_DSH_EXE,
  'D:\\Program Files (x86)\\DeepSeekHarness\\DeepSeek Harness.exe',
  'D:\\Program Files\\DeepSeekHarness\\DeepSeek Harness.exe',
  path.join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeekHarness', 'DeepSeek Harness.exe'),
  path.join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'),
].filter(Boolean);

export function findDshExe() {
  for (const candidate of CANDIDATE_EXES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function dshModulesDir(exe) {
  return path.join(path.dirname(exe), 'resources', 'app.asar', 'dsh', 'node_modules');
}

function runWorker(exe, jobs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-dsh-val-'));
  const jobsFile = path.join(dir, 'jobs.json');
  fs.writeFileSync(jobsFile, JSON.stringify(jobs));
  try {
    const worker = path.join(HERE, 'worker-validate.mjs');
    const result = spawnSync(exe, [worker, jobsFile], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        WB_JOBS: jobsFile,
        WB_DSH_MODULES: dshModulesDir(exe),
      },
      encoding: 'utf8',
      timeout: 120000,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    });
    if (result.status !== 0) {
      throw new Error(`dsh validator exit=${result.status}: ${(result.stderr || '').slice(0, 600)}`);
    }
    const out = new Map();
    for (const line of String(result.stdout).split('\n')) {
      if (!line.startsWith('@@R@@ ')) continue;
      const item = JSON.parse(line.slice(6));
      out.set(item.id, item);
    }
    return out;
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/** 批量校验会话日志。jobs: [{id, header, events}]，返回 Map<id, {id, ok, error?}>。 */
export function validateSessionLogs(exe, jobs) {
  return runWorker(exe, { type: 'validate', items: jobs });
}

/** 批量规范化标题（用 DSH 官方 normalizeSessionTitle）。items: [{id, text, maxTitleBytes?}] */
export function normalizeTitles(exe, items) {
  return runWorker(exe, { type: 'title', items });
}
