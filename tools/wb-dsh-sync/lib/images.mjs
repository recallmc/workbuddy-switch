// WorkBuddy blob（内容寻址 sha256）→ DSH 附件对象：校验哈希/大小后迁移；返回 DSH 附件引用所需元数据。
import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from './dsh-store.mjs';

function pngDims(buf) {
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  return null;
}
function gifDims(buf) {
  if (buf.length >= 10 && buf.subarray(0, 3).toString('latin1') === 'GIF') return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  return null;
}
function jpegDims(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let off = 2;
  while (off + 9 < buf.length) {
    if (buf[off] !== 0xff) { off += 1; continue; }
    const marker = buf[off + 1];
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd9)) { off += 2; continue; }
    const len = buf.readUInt16BE(off + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) };
    }
    off += 2 + len;
  }
  return null;
}

export function imageDims(buf) {
  return pngDims(buf) || jpegDims(buf) || gifDims(buf) || null;
}

function defaultBlobPath(wbHome, ref) {
  const hash = ref.blob_id;
  const ext = (ref.mime || 'image/png').split('/')[1] || 'png';
  return path.join(wbHome, 'blobs', hash.slice(0, 2), `${hash}.${ext === 'jpeg' ? 'jpg' : ext}`);
}

/**
 * 构造图片解析器（带缓存）：ref 来自 WB jsonl 的 image_blob_ref（含 blob_id/mime/size/blob_path）。
 * 校验文件存在、大小一致、内容 sha256 == blob_id；返回 {ok, sha256, mediaType, bytes, blobPath, width?, height?}。
 */
export function makeImageResolver(wbHome) {
  const cache = new Map();
  return (ref) => {
    const hash = typeof ref?.blob_id === 'string' ? ref.blob_id : '';
    if (!/^[0-9a-f]{64}$/.test(hash)) return { ok: false, reason: 'invalid blob_id' };
    if (cache.has(hash)) return cache.get(hash);
    const candidates = [];
    if (typeof ref.blob_path === 'string' && ref.blob_path) candidates.push(ref.blob_path);
    candidates.push(defaultBlobPath(wbHome, ref));
    let result = { ok: false, reason: 'blob file missing' };
    for (const file of candidates) {
      if (!fs.existsSync(file)) continue;
      try {
        const buf = fs.readFileSync(file);
        const actual = sha256(buf);
        if (actual !== hash) { result = { ok: false, reason: `sha256 mismatch (file ${actual.slice(0, 8)}…)` }; continue; }
        if (ref.size && buf.length !== ref.size) { result = { ok: false, reason: `size mismatch (${buf.length} != ${ref.size})` }; continue; }
        const dims = imageDims(buf) || {};
        result = { ok: true, sha256: hash, mediaType: ref.mime || 'image/png', bytes: buf.length, blobPath: file, ...dims };
        break;
      } catch (error) {
        result = { ok: false, reason: `read failed: ${error.message}` };
      }
    }
    cache.set(hash, result);
    return result;
  };
}
