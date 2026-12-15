import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { buildLinkStatus, analyzeDshDelta, wbUserTurnKeys, dshUserTurnKeys, commonPrefixCount } from '../lib/assoc.mjs';
import { parseSessionBytes, settledTurnsPrefix, isTurnSettled } from '../lib/wb-source.mjs';
import { convertTurns, withEndSeed } from '../lib/convert.mjs';
import { encodeDshLog, sha256, projectKey } from '../lib/dsh-store.mjs';
import { loadLinks, saveLinks } from '../lib/links.mjs';
import { extractDshTurns } from '../lib/reverse.mjs';
import { reverseSyncEntry } from '../lib/link-reverse.mjs';

const WB_ID = '11111111-1111-4111-8111-111111111111';
const DSH_ID = `session-${WB_ID}`;
const CWD = 'D:\\WS';

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-dsh-assoc-'));
  const wbHome = path.join(root, 'wb');
  const dshHome = path.join(root, 'dsh');
  const stateDir = path.join(root, 'state');
  const projectDir = path.join(wbHome, 'projects', 'proj');
  fs.mkdirSync(projectDir, { recursive: true });
  const wbPath = path.join(projectDir, `${WB_ID}.jsonl`);

  const wbLines = [
    { id: 'u1', timestamp: 1000, type: 'message', role: 'user', content: [{ type: 'input_text', text: '第一问' }] },
    { id: 'a1', timestamp: 1100, type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '第一答' }] },
    { id: 'u2', timestamp: 2000, type: 'message', role: 'user', content: [{ type: 'input_text', text: '第二问' }] },
    { id: 'a2', timestamp: 2100, type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '第二答' }] },
  ];
  const wbBuf = Buffer.from(`${wbLines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
  fs.writeFileSync(wbPath, wbBuf);
  const parsed = parseSessionBytes(wbBuf);
  assert.equal(parsed.turns.length, 2);

  const db = new DatabaseSync(path.join(wbHome, 'workbuddy.db'));
  db.exec(`create table sessions (
    id text primary key, cwd text not null, user_id text not null, title text, custom_title text,
    status text not null default 'Pending', created_at integer not null, updated_at integer not null,
    last_activity_at integer, deleted_at integer
  )`);
  db.prepare('insert into sessions (id,cwd,user_id,title,custom_title,status,created_at,updated_at,last_activity_at,deleted_at) values (?,?,?,?,?,?,?,?,?,?)')
    .run(WB_ID, CWD, 'user-1', '示例会话', null, 'Pending', 1000, 2100, 2100, null);
  db.close();

  const conv = convertTurns({ turns: parsed.turns });
  const events = withEndSeed(conv.events, conv.nextSeq, conv.lastTime);
  const pk = projectKey(CWD);
  const dshDir = path.join(dshHome, 'sessions', pk, DSH_ID);
  fs.mkdirSync(dshDir, { recursive: true });
  const dshPath = path.join(dshDir, 'session.v4.jsonl.zstd');
  const header = { type: 'session', version: 4, id: DSH_ID, createdAt: events[0].time || 1000, cwd: CWD, isSeeded: false, delegationDepth: 0, agentPreset: 'unrestricted' };
  fs.writeFileSync(dshPath, encodeDshLog(header, events));

  const links = loadLinks(stateDir);
  links.sessions[WB_ID] = {
    dshSessionId: DSH_ID,
    cwd: CWD,
    projectKey: pk,
    title: '示例会话',
    turns: parsed.turns.length,
    lastSeq: events[events.length - 1].seq,
    lastTime: events[events.length - 1].time,
    events: events.length,
    wbOffset: wbBuf.length,
    wbDigest: sha256(wbBuf),
    wbUpdatedAt: null,
    importedAt: '2026-12-15T00:00:00.000Z',
    syncedAt: '2026-12-15T00:00:00.000Z',
  };
  saveLinks(stateDir, links);

  if (t && typeof t.after === 'function') {
    t.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });
  }
  return { root, env: { wbHome, dshHome, stateDir }, wbPath, dshPath, header, events, parsed, pk };
}

function appendWbLines(wbPath, lines) {
  fs.appendFileSync(wbPath, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
}

function appendWbTurn(wbPath, text = '新的提问') {
  appendWbLines(wbPath, [
    { id: `u-${Date.now()}`, timestamp: 5000, type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
    { id: `a-${Date.now()}`, timestamp: 5100, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '新的回答' }] },
  ]);
}

/** 追加一个 WorkBuddy 仍在生成的轮次（已发出工具调用但结果未回来）。 */
function appendWbInProgressTurn(wbPath, text = '生成中的提问') {
  appendWbLines(wbPath, [
    { id: `u-gen-${Date.now()}`, timestamp: 6000, type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
    { id: `r-gen-${Date.now()}`, timestamp: 6100, type: 'reasoning', content: [{ type: 'reasoning_text', text: '思考中' }] },
    { id: `c-gen-${Date.now()}`, timestamp: 6200, type: 'function_call', callId: 'call-pending', name: 'Bash', arguments: '{"command":"echo hi"}' },
  ]);
}

function appendDshTurn(fixture, text = 'DSH 新问题', reply = 'DSH 新回答') {
  const last = fixture.events[fixture.events.length - 1];
  const baseSeq = last.seq + 1;
  const t0 = (last.time || 2100) + 100;
  const extra = [
    { type: 'turn/start', seq: baseSeq, time: t0, data: { turn: 3 } },
    { type: 'step/start', seq: baseSeq + 1, time: t0 + 1, data: { turn: 3, step: 1 } },
    { type: 'user/message', seq: baseSeq + 2, time: t0 + 2, data: { id: 'dsh-u', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } } },
    { type: 'assistant/message', seq: baseSeq + 3, time: t0 + 3, data: { turn: 3, step: 1, message: { id: 'dsh-a', role: 'assistant', content: [{ type: 'text', text: reply }], source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' } }, stream: [] } },
    { type: 'step/end', seq: baseSeq + 4, time: t0 + 4, data: { turn: 3, step: 1 } },
    { type: 'turn/end', seq: baseSeq + 5, time: t0 + 5, data: { turn: 3, reason: { kind: 'completed' } } },
  ];
  fs.writeFileSync(fixture.dshPath, encodeDshLog(fixture.header, [...fixture.events, ...extra]));
}

test('analyzeDshDelta 只统计对话层新增，元事件不算', () => {
  const events = [
    { type: 'turn/start', seq: 0, time: 1 },
    { type: 'user/message', seq: 1, time: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'q' }] } },
    { type: 'turn/end', seq: 2, time: 3 },
  ];
  const all = analyzeDshDelta(events, -1);
  assert.equal(all.newTurns, 1);
  assert.equal(all.hasConversationChange, true);
  const metaOnly = analyzeDshDelta([{ type: 'session/end-seed', seq: 2, time: 3, data: {} }], 1);
  assert.equal(metaOnly.newTurns, 0);
  assert.equal(metaOnly.hasConversationChange, false);
  const orphan = analyzeDshDelta([{ type: 'assistant/message', seq: 5, time: 6, data: { message: { content: [] } } }], 3);
  assert.equal(orphan.newTurns, 0);
  assert.equal(orphan.orphanEvents, 1);
});

test('正向导入后两边用户轮次语义键一致（建立关联的比对基础）', (t) => {
  const fixture = makeFixture(t);
  const wbKeys = wbUserTurnKeys(fixture.parsed.turns);
  const dshTurns = extractDshTurns(fixture.events, -1);
  const dshKeys = dshUserTurnKeys(dshTurns);
  assert.equal(commonPrefixCount(wbKeys, dshKeys), fixture.parsed.turns.length);
});

test('buildLinkStatus：一致 → WorkBuddy 新增 → DSH 新增 → 分歧', (t) => {
  // 1) 初始一致
  const latest = makeFixture(t);
  let status = buildLinkStatus(latest.env, { skipRunning: true, skipActive: true });
  assert.equal(status.totals.linked, 1);
  assert.equal(status.totals.latest, 1);
  assert.equal(status.links[0].status, 'latest');
  assert.equal(status.links[0].direction, 'none');

  // 2) WorkBuddy 新增一轮
  const wbAhead = makeFixture(t);
  appendWbTurn(wbAhead.wbPath);
  status = buildLinkStatus(wbAhead.env, { skipRunning: true, skipActive: true });
  assert.equal(status.totals.wbAhead, 1);
  assert.equal(status.links[0].status, 'workbuddy-ahead');
  assert.equal(status.links[0].wb.newTurns, 1);
  assert.equal(status.links[0].direction, 'to-dsh');
  assert.match(status.links[0].statusText, /WorkBuddy 新增 1 轮/);

  // 3) DSH 新增一轮
  const dshAhead = makeFixture(t);
  appendDshTurn(dshAhead);
  status = buildLinkStatus(dshAhead.env, { skipRunning: true, skipActive: true });
  assert.equal(status.totals.dshAhead, 1);
  assert.equal(status.links[0].status, 'dsh-ahead');
  assert.equal(status.links[0].dsh.newTurns, 1);
  assert.equal(status.links[0].direction, 'to-wb');

  // 4) 两边都新增 → 分歧，不自动同步
  const diverge = makeFixture(t);
  appendWbTurn(diverge.wbPath);
  appendDshTurn(diverge);
  status = buildLinkStatus(diverge.env, { skipRunning: true, skipActive: true });
  assert.equal(status.totals.diverge, 1);
  assert.equal(status.links[0].status, 'diverge');
  assert.equal(status.links[0].direction, 'conflict');
  assert.equal(status.links[0].canSync, false);
});

test('buildLinkStatus：基线被重写判分歧，文件缺失判 missing，缺基线判 unknown', (t) => {
  const fixture = makeFixture(t);
  // 改写 WorkBuddy 前缀
  const buf = fs.readFileSync(fixture.wbPath, 'utf8');
  fs.writeFileSync(fixture.wbPath, buf.replace('第一问', '被改写'));
  let status = buildLinkStatus(fixture.env, { skipRunning: true, skipActive: true });
  assert.equal(status.links[0].status, 'diverge');
  assert.match(status.links[0].statusText, /重写|变化/);

  // DSH 文件缺失
  const missing = makeFixture(t);
  fs.rmSync(missing.dshPath);
  status = buildLinkStatus(missing.env, { skipRunning: true, skipActive: true });
  assert.equal(status.links[0].status, 'missing');
  assert.equal(status.totals.missing, 1);

  // 缺少基线字段
  const noBase = makeFixture(t);
  const links = loadLinks(noBase.env.stateDir);
  delete links.sessions[WB_ID].wbDigest;
  saveLinks(noBase.env.stateDir, links);
  status = buildLinkStatus(noBase.env, { skipRunning: true, skipActive: true });
  assert.equal(status.links[0].status, 'unknown');
  assert.match(status.links[0].statusText, /缺少同步基线/);
});

test('反向同步：DSH 新增轮次写回 WorkBuddy 并推进基线，状态回到一致', (t) => {
  const fixture = makeFixture(t);
  appendDshTurn(fixture, 'DSH 里的新问题', 'DSH 里的新回答');
  let status = buildLinkStatus(fixture.env, { skipRunning: true, skipActive: true });
  assert.equal(status.links[0].status, 'dsh-ahead');

  const links = loadLinks(fixture.env.stateDir);
  const beforeSize = fs.statSync(fixture.wbPath).size;
  const backupRoot = path.join(fixture.env.stateDir, 'backups', 'test-run');
  const result = reverseSyncEntry(fixture.env, links, { wbId: WB_ID, dshId: DSH_ID, title: '示例会话' }, {
    runId: 'test-run', backupRoot, now: '2026-12-15T10:00:00.000Z', dbBackupDone: false,
  });
  assert.equal(result.ok, true);
  assert.equal(result.action, 'to-workbuddy');
  assert.equal(result.turns, 1);
  assert.ok(result.records > 0);
  assert.ok(fs.statSync(fixture.wbPath).size > beforeSize);
  assert.ok(fs.existsSync(path.join(backupRoot, 'reverse', `${WB_ID}.jsonl`)));

  // WorkBuddy 会话末尾出现新轮次
  const parsedAfter = parseSessionBytes(fs.readFileSync(fixture.wbPath));
  assert.equal(parsedAfter.turns.length, 3);
  const lastTurn = parsedAfter.turns[2];
  assert.equal(lastTurn.user.content[0].text, 'DSH 里的新问题');
  const reply = lastTurn.items.filter((i) => i.kind === 'assistant').map((i) => i.raw.content[0].text);
  assert.deepEqual(reply, ['DSH 里的新回答']);

  // 基线推进后状态回到一致
  status = buildLinkStatus(fixture.env, { skipRunning: true, skipActive: true });
  assert.equal(status.links[0].status, 'latest');
  assert.equal(status.links[0].wb.newTurns, 0);
  assert.equal(status.links[0].dsh.newTurns, 0);

  // 再次反向同步：无新增，应拒绝
  const linksAfter = loadLinks(fixture.env.stateDir);
  assert.throws(
    () => reverseSyncEntry(fixture.env, linksAfter, { wbId: WB_ID, dshId: DSH_ID, title: '示例会话' }, {
      runId: 'test-run2', backupRoot: path.join(fixture.env.stateDir, 'backups', 'test-run2'), now: '2026-12-15T10:05:00.000Z', dbBackupDone: false,
    }),
    /没有可反向同步的新增轮次/,
  );
});

test('会话 status=working（正在生成）：最后一轮暂不同步，落定后立即可同步', (t) => {
  const fixture = makeFixture(t);
  const db = new DatabaseSync(path.join(fixture.env.wbHome, 'workbuddy.db'));
  db.prepare("update sessions set status='working' where id=?").run(WB_ID);
  db.close();
  appendWbTurn(fixture.wbPath);
  // working 状态下最后一轮可能正写到一半（如中间 assistant 消息已落盘、后续 tool call 未写），视为进行中
  let status = buildLinkStatus(fixture.env, { skipRunning: true });
  assert.equal(status.links[0].status, 'workbuddy-ahead');
  assert.equal(status.links[0].direction, 'none');
  assert.equal(status.links[0].canSync, false);
  assert.equal(status.links[0].wb.newTurns, 0);
  assert.equal(status.links[0].wb.pendingTurns, 1);
  assert.match(status.links[0].statusText, /正在生成/);
  assert.equal(status.totals.syncable, 0);

  // 生成结束（status 不再是 working）后同一轮即可同步
  const db2 = new DatabaseSync(path.join(fixture.env.wbHome, 'workbuddy.db'));
  db2.prepare("update sessions set status='active' where id=?").run(WB_ID);
  db2.close();
  status = buildLinkStatus(fixture.env, { skipRunning: true });
  assert.equal(status.links[0].status, 'workbuddy-ahead');
  assert.equal(status.links[0].direction, 'to-dsh');
  assert.equal(status.links[0].canSync, true);
  assert.equal(status.links[0].wb.newTurns, 1);
  assert.equal(status.totals.syncable, 1);
});

test('活跃会话仍有未完成尾轮时：已完成轮次照常可同步，尾轮留到下次', (t) => {
  const fixture = makeFixture(t);
  appendWbTurn(fixture.wbPath, '已完成的提问');
  appendWbInProgressTurn(fixture.wbPath, '正在生成的提问');
  const status = buildLinkStatus(fixture.env, { skipRunning: true, skipActive: true });
  assert.equal(status.links[0].status, 'workbuddy-ahead');
  assert.equal(status.links[0].direction, 'to-dsh');
  assert.equal(status.links[0].canSync, true);
  assert.equal(status.links[0].wb.newTurns, 1);
  assert.equal(status.links[0].wb.pendingTurns, 1);
  assert.equal(status.totals.syncable, 1);
  assert.match(status.links[0].statusText, /另有 1 轮正在生成/);
});

test('settledTurnsPrefix：只取已落定前缀，边界停在未完成轮次起点', (t) => {
  const fixture = makeFixture(t);
  const baseLen = fs.statSync(fixture.wbPath).size;
  appendWbTurn(fixture.wbPath, '完整提问');
  const boundary1 = fs.statSync(fixture.wbPath).size;
  appendWbInProgressTurn(fixture.wbPath, '未完成提问');
  const buf = fs.readFileSync(fixture.wbPath);
  const delta = buf.subarray(baseLen);
  const parsed = parseSessionBytes(delta);
  assert.equal(parsed.turns.length, 2);
  const prefix = settledTurnsPrefix(parsed);
  assert.equal(prefix.turns.length, 1);
  assert.equal(prefix.pendingTurns, 1);
  assert.equal(prefix.endOffset, boundary1 - baseLen);
  assert.equal(isTurnSettled(parsed.turns[0]), true);
  assert.equal(isTurnSettled(parsed.turns[1]), false);

  // excludeLastTurn：DB 报告正在生成时，即使最后一轮结构完整也先不同步
  const excl = settledTurnsPrefix(parsed, { excludeLastTurn: true });
  assert.equal(excl.turns.length, 1);
  assert.equal(excl.pendingTurns, 1);

  // 压缩摘要（<cb_summary>）单条用户消息视为落定，不会卡住后续轮次
  const summaryBuf = Buffer.from(`${JSON.stringify({
    id: 'sum1', timestamp: 7000, type: 'message', role: 'user',
    providerData: { isCompactInternal: true },
    content: [{ type: 'input_text', text: '<cb_summary>\nSummary...' }],
  })}\n${JSON.stringify({ id: 'u-after', timestamp: 8000, type: 'message', role: 'user', content: [{ type: 'input_text', text: '摘要后提问' }] })}\n`, 'utf8');
  const sp = parseSessionBytes(summaryBuf);
  const spPrefix = settledTurnsPrefix(sp);
  assert.equal(spPrefix.turns.length, 1);
  assert.equal(spPrefix.pendingTurns, 1);
  assert.equal(isTurnSettled(sp.turns[0]), true);
  assert.equal(isTurnSettled(sp.turns[1]), false);
});

test('反向同步：WorkBuddy 同时有新增（分歧）时拒绝写入', (t) => {
  const fixture = makeFixture(t);
  appendDshTurn(fixture);
  appendWbTurn(fixture.wbPath);
  // 即使强行调用，也必须先因子后检查拒绝
  const links = loadLinks(fixture.env.stateDir);
  assert.throws(
    () => reverseSyncEntry(fixture.env, links, { wbId: WB_ID, dshId: DSH_ID, title: '示例会话' }, {
      runId: 'test-run', backupRoot: path.join(fixture.env.stateDir, 'backups', 'test-run'), now: '2026-12-15T10:00:00.000Z', dbBackupDone: false,
    }),
    // 走到 extractDshTurns 后由 wbDelta 校验拒绝
    /WorkBuddy 侧也有新增内容|基线|两边/,
  );
});
