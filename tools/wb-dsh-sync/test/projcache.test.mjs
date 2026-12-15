import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  PROJCACHE_VERSION, TITLE_ROW_VERSION,
  projcacheFile, identityOfHeader, identityMatches, isCheckpointRow, isCheckpointRows,
  writeTitleCheckpoint, checkTitleCheckpoint, readRecord,
} from '../lib/projcache.mjs';

const header = (over = {}) => ({
  type: 'session', version: 4, id: 'session-11111111-2222-3333-4444-555555555555',
  createdAt: 1796202287933, cwd: 'D:\\WB_WorkSpace\\软筑', isSeeded: false, ...over,
});

const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'projcache-test-'));

test('identity mirrors the official lifecycle + inherited cut', () => {
  assert.deepEqual(identityOfHeader(header()), {
    formatVersion: 4, createdAt: 1796202287933, cwd: 'D:\\WB_WorkSpace\\软筑', isSeeded: false, inheritedEventCount: 0,
  });
  // header 没有 cwd 时不写 cwd 字段（官方 lifecycleIdentityOf 的行为）
  assert.equal('cwd' in identityOfHeader(header({ cwd: undefined })), false);
});

test('identityMatches requires formatVersion, createdAt, cwd and isSeeded to be equal', () => {
  const stored = identityOfHeader(header());
  assert.equal(identityMatches(stored, header()), true);
  assert.equal(identityMatches(stored, header({ createdAt: 1 })), false);
  assert.equal(identityMatches(stored, header({ cwd: 'D:\\other' })), false);
  assert.equal(identityMatches(stored, header({ isSeeded: true })), false);
  assert.equal(identityMatches(stored, header({ version: 5 })), false);
  assert.equal(identityMatches({ ...stored, formatVersion: undefined }, header()), false);
});

test('checkpoint row shape follows the official guard', () => {
  assert.equal(isCheckpointRow({ ver: 1, seq: 0, val: 'x' }), true);
  assert.equal(isCheckpointRow({ ver: 0, seq: -1, val: null }), true);
  assert.equal(isCheckpointRow({ ver: -1, seq: 0, val: 'x' }), false);
  assert.equal(isCheckpointRow({ ver: 1, seq: -2, val: 'x' }), false);
  assert.equal(isCheckpointRow({ ver: 1, seq: -0, val: 'x' }), false);
  assert.equal(isCheckpointRow({ ver: 1, seq: 1.5, val: 'x' }), false);
  assert.equal(isCheckpointRow({ ver: 1, seq: 0 }), false);
  assert.equal(isCheckpointRows({ title: { ver: 1, seq: 0, val: 'x' } }), true);
  assert.equal(isCheckpointRows({ title: { ver: 1, seq: 0 } }), false);
  assert.equal(isCheckpointRows([]), false);
});

test('write creates a minimal record that check accepts', () => {
  const home = tmpHome();
  const h = header();
  const r = writeTitleCheckpoint(home, { header: h, lastSeq: 41, title: 'RFID软件' });
  assert.equal(r.action, 'created');
  const raw = fs.readFileSync(projcacheFile(home, h.id), 'utf8');
  assert.ok(raw.endsWith('\n'), 'per-record 文档以换行结尾');
  const doc = JSON.parse(raw);
  assert.equal(doc.version, PROJCACHE_VERSION);
  assert.deepEqual(doc.record.identity, identityOfHeader(h));
  assert.deepEqual(doc.record.rows.title, { ver: TITLE_ROW_VERSION, seq: 41, val: 'RFID软件' });
  const check = checkTitleCheckpoint(home, h, 'RFID软件');
  assert.deepEqual(check, { ok: true, title: 'RFID软件' });
});

test('write updates only the title row and keeps other rows', () => {
  const home = tmpHome();
  const h = header();
  writeTitleCheckpoint(home, { header: h, lastSeq: 10, title: '旧标题' });
  // 模拟 DSH 自己补写的其它投影行
  const file = projcacheFile(home, h.id);
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  doc.record.rows.sessionListMetadata = { ver: 1, seq: 10, val: { blank: false, lastPromptAt: 1 } };
  fs.writeFileSync(file, `${JSON.stringify(doc)}\n`);

  const r = writeTitleCheckpoint(home, { header: h, lastSeq: 20, title: '新标题' });
  assert.equal(r.action, 'updated');
  const after = readRecord(home, h.id);
  assert.equal(after.ok, true);
  assert.deepEqual(after.record.rows.title, { ver: TITLE_ROW_VERSION, seq: 20, val: '新标题' });
  assert.deepEqual(after.record.rows.sessionListMetadata, { ver: 1, seq: 10, val: { blank: false, lastPromptAt: 1 } });
});

test('a record from another lifecycle is moved aside, never overwritten in place', () => {
  const home = tmpHome();
  const h = header();
  writeTitleCheckpoint(home, { header: h, lastSeq: 10, title: '旧' });
  const other = header({ createdAt: 999 });
  const r = writeTitleCheckpoint(home, { header: other, lastSeq: 3, title: '新' });
  assert.equal(r.action, 'replaced');
  assert.ok(r.backup && r.backup.endsWith('.json.bak.' + r.backup.split('.bak.')[1]));
  assert.ok(!r.backup.endsWith('.json'), '挪走的备份不再以 .json 结尾，DSH 读取时会忽略');
  assert.equal(checkTitleCheckpoint(home, other, '新').ok, true);
});

test('unreadable or foreign records are moved aside too', () => {
  const home = tmpHome();
  const h = header();
  const file = projcacheFile(home, h.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{ not json');
  const r = writeTitleCheckpoint(home, { header: h, lastSeq: 1, title: 'T' });
  assert.equal(r.action, 'replaced');
  assert.equal(checkTitleCheckpoint(home, h, 'T').ok, true);

  // 版本戳不被接受的记录同样视为 foreign
  const h2 = header({ id: 'session-99999999-2222-3333-4444-555555555555' });
  const file2 = projcacheFile(home, h2.id);
  fs.writeFileSync(file2, `${JSON.stringify({ version: 99, record: { identity: identityOfHeader(h2), rows: {} } })}\n`);
  assert.equal(readRecord(home, h2.id).reason, 'version-99');
  assert.equal(writeTitleCheckpoint(home, { header: h2, lastSeq: 1, title: 'T2' }).action, 'replaced');
});

test('check reports the concrete failure', () => {
  const home = tmpHome();
  const h = header();
  assert.deepEqual(checkTitleCheckpoint(home, h, 'X'), { ok: false, reason: 'missing' });
  writeTitleCheckpoint(home, { header: h, lastSeq: 1, title: 'A' });
  assert.deepEqual(checkTitleCheckpoint(home, h, 'B'), { ok: false, reason: 'title-mismatch', actual: 'A' });
  assert.equal(checkTitleCheckpoint(home, h, 'A').ok, true);
  assert.equal(checkTitleCheckpoint(home, header({ createdAt: 5 }), 'A').reason, 'identity-mismatch');
});
