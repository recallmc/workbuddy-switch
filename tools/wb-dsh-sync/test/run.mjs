// 运行本目录全部 *.test.mjs（跨平台：不依赖 shell 通配符展开）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.test.mjs')).sort();
for (const file of files) await import(pathToFileURL(path.join(dir, file)).href);
