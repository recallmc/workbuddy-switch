// 在 DSH 自带 Electron（ELECTRON_RUN_AS_NODE=1）里跑：直接 import DSH app.asar 内的校验器，
// 对导出的会话事件做与 DSH 完全同一套 validateSessionLog 校验。
// 入参全部走环境变量，产出逐行 `@@R@@ {json}` 到 stdout（避免 Electron 噪音）。
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const jobsFile = process.env.WB_JOBS;
const modulesDir = process.env.WB_DSH_MODULES;

async function main() {
  const jobs = JSON.parse(fs.readFileSync(jobsFile, 'utf8'));
  const storeUrl = pathToFileURL(`${modulesDir}/@deepseek-ai/dsh-session-store/lib/index.js`).href;
  const titleUrl = pathToFileURL(`${modulesDir}/@deepseek-ai/dsh-session-title/lib/index.js`).href;
  const store = await import(storeUrl);
  const title = await import(titleUrl);

  const emit = (obj) => process.stdout.write(`@@R@@ ${JSON.stringify(obj)}\n`);

  if (jobs.type === 'title') {
    // 批量标题规范化（用官方实现，保证与 DSH 一致）
    for (const job of jobs.items) {
      try {
        emit({ id: job.id, ok: true, value: title.normalizeSessionTitle(job.text, job.maxTitleBytes ?? 80) });
      } catch (error) {
        emit({ id: job.id, ok: false, error: String(error?.message ?? error) });
      }
    }
    return;
  }

  for (const job of jobs.items) {
    try {
      store.validateSessionLog(job.header, job.events);
      emit({ id: job.id, ok: true });
    } catch (error) {
      emit({ id: job.id, ok: false, error: String(error?.message ?? error) });
    }
  }
}

main().catch((error) => {
  process.stderr.write(`worker-validate fatal: ${error?.stack ?? error}\n`);
  process.exit(2);
});
