import test from 'node:test';
import assert from 'node:assert/strict';
import { validateWorkspaceState } from '../lib/dsh-store.mjs';

const base = () => ({
  unit: { name: 'workspace', version: 2 },
  global: { initialized: true, workspaceIds: ['w1', 'w2'], archivedSessionIds: [], pinnedSessionIds: [] },
  tables: {
    workspaces: {
      w1: { path: 'D:\\a', title: 'a', sessionIds: ['s1', 's2'], createdAt: 'x', updatedAt: 'x' },
      w2: { path: 'D:\\b', title: 'b', sessionIds: ['s3'], createdAt: 'x', updatedAt: 'x' },
    },
  },
});

// validateWorkspaceState 会做会话文件存在性告警，这里只关心 errors
test('valid state has no errors', () => {
  const { errors } = validateWorkspaceState(base(), 'Z:\\nonexistent-dsh-home');
  assert.deepEqual(errors, []);
});

test('duplicate sessionIds across or within workspaces are errors', () => {
  const s = base();
  s.tables.workspaces.w2.sessionIds.push('s1');
  assert.ok(validateWorkspaceState(s, 'Z:\\x').errors.some((e) => e.includes('s1')));
  const s2 = base();
  s2.tables.workspaces.w1.sessionIds.push('s1');
  assert.ok(validateWorkspaceState(s2, 'Z:\\x').errors.some((e) => e.includes('accounted by both')));
});

test('duplicate paths and workspaceIds drift are errors', () => {
  const s = base();
  s.tables.workspaces.w2.path = 'D:\\a';
  assert.ok(validateWorkspaceState(s, 'Z:\\x').errors.some((e) => e.includes('duplicate workspace path')));
  const s2 = base();
  s2.global.workspaceIds.push('w1');
  assert.ok(validateWorkspaceState(s2, 'Z:\\x').errors.some((e) => e.includes('duplicate workspaceId')));
  const s3 = base();
  s3.global.workspaceIds = ['w1'];
  assert.ok(validateWorkspaceState(s3, 'Z:\\x').errors.some((e) => e.includes('not listed in workspaceIds')));
});
