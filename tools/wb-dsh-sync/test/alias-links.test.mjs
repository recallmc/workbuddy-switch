import test from 'node:test';
import assert from 'node:assert/strict';

import { reconcileAliasGroup, resolveFormalKey } from '../lib/alias-links.mjs';

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const C = 'cccccccc-0000-4000-8000-000000000003';
const DSH = 'session-' + A;

function formalEntry(extra = {}) {
  return {
    dshSessionId: DSH, cwd: 'D:\\WS', projectKey: 'pk', title: '会话', turns: 5,
    lastSeq: 100, lastTime: 1, events: 101, wbOffset: 1234, wbDigest: 'digest-a',
    importedAt: 't0', syncedAt: 't0', ...extra,
  };
}

test('规范副本翻转：迁移正式条目基线并把旧正式条目降为别名', () => {
  const sessions = {
    [A]: formalEntry(),
    [B]: { aliasOf: A, dshSessionId: DSH, cwd: 'D:\\WS', projectKey: 'pk', title: '会话', alias: true },
    [C]: { aliasOf: A, dshSessionId: DSH, cwd: 'D:\\WS', projectKey: 'pk', title: '会话', alias: true },
  };
  const res = reconcileAliasGroup(sessions, B, [A, C], {
    titleOf: (id) => (id === B ? '会话（新）' : '会话'),
    rebaseBaseline: (oldEntry, oldFormalWb) => {
      assert.equal(oldFormalWb, A);
      return { wbOffset: 5678, wbDigest: 'digest-b' };
    },
  });
  assert.equal(res.target, B);
  assert.equal(res.migratedFrom, A);
  assert.equal(sessions[B].aliasOf, undefined);
  assert.equal(sessions[B].alias, undefined);
  assert.equal(sessions[B].turns, 5);
  assert.equal(sessions[B].wbOffset, 5678);
  assert.equal(sessions[B].wbDigest, 'digest-b');
  assert.equal(sessions[B].title, '会话（新）');
  assert.equal(sessions[A].aliasOf, B);
  assert.equal(sessions[C].aliasOf, B);
  assert.equal(resolveFormalKey(sessions, A), B);
  assert.equal(resolveFormalKey(sessions, C), B);
  assert.equal(res.aliasCount, 2);
});

test('无法重算基线时保留旧正式条目，不丢基线', () => {
  const sessions = { [A]: formalEntry(), [B]: { aliasOf: A, dshSessionId: DSH, cwd: 'D:\\WS' } };
  const res = reconcileAliasGroup(sessions, B, [A], { rebaseBaseline: () => null });
  assert.equal(res.target, A);
  assert.equal(res.migratedFrom, null);
  assert.equal(sessions[A].aliasOf, undefined);
  assert.equal(sessions[A].wbDigest, 'digest-a');
  assert.equal(sessions[B].aliasOf, A);
});

test('绝不把正式条目降级为别名（组内已有正式条目且非规范副本）', () => {
  const sessions = { [A]: formalEntry(), [B]: { aliasOf: A, dshSessionId: DSH, cwd: 'D:\\WS' } };
  const res = reconcileAliasGroup(sessions, B, [A], {});
  assert.equal(res.target, A);
  assert.equal(sessions[A].aliasOf, undefined);
  assert.equal(sessions[A].wbOffset, 1234);
  assert.equal(sessions[B].aliasOf, A);
});

test('修复互指别名：以规范副本为正式条目并清除环', () => {
  const sessions = {
    [A]: { aliasOf: B, dshSessionId: DSH, cwd: 'D:\\WS', title: '会话', alias: true },
    [B]: { aliasOf: A, dshSessionId: DSH, cwd: 'D:\\WS', title: '会话', alias: true },
  };
  // 两者都没有基线：把规范副本 A 提升为正式条目（清掉环），B 指向 A
  const res0 = reconcileAliasGroup(sessions, A, [B], {});
  assert.equal(res0.target, A);
  assert.equal(sessions[A].aliasOf, undefined);
  assert.equal(sessions[A].alias, undefined);
  assert.equal(sessions[B].aliasOf, A);
  assert.equal(resolveFormalKey(sessions, B), A);
});

test('resolveFormalKey 识别环与悬空', () => {
  assert.equal(resolveFormalKey({ [A]: { aliasOf: B }, [B]: { aliasOf: A } }, A), null);
  assert.equal(resolveFormalKey({ [A]: { aliasOf: 'missing' } }, A), null);
  assert.equal(resolveFormalKey({ [A]: { aliasOf: B }, [B]: formalEntry() }, A), B);
  assert.equal(resolveFormalKey({ [A]: { dshSessionId: DSH } }, A), A);
});
