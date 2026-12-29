import test from 'node:test';
import assert from 'node:assert/strict';
import { validateWorkspaceState } from '../lib/dsh-store.mjs';

const baseV3 = () => ({
  unit: { name: 'workspace', version: 3 },
  global: { initialized: true, workspaceIds: ['w1', 'w2'], archivedSessionIds: [], pinnedSessionIds: [] },
  tables: {
    workspaces: {
      w1: { title: 'a', defaultEnvironmentId: 'e1', sessionIds: ['s1', 's2'], createdAt: 'x', updatedAt: 'x' },
      w2: { title: 'b', defaultEnvironmentId: 'e2', sessionIds: ['s3'], createdAt: 'x', updatedAt: 'x' },
    },
    environments: {
      e1: { resources: [{ kind: 'dir', path: 'D:\\a' }], createdAt: 'x', updatedAt: 'x' },
      e2: { resources: [{ kind: 'dir', path: 'D:\\b' }], createdAt: 'x', updatedAt: 'x' },
    },
  },
});

test('v3 workspace: environment dir path is accepted and validated', () => {
  const s = baseV3();
  assert.deepEqual(validateWorkspaceState(s, 'Z:\\nonexistent-dsh-home').errors, []);
  // 重复目录
  const dup = baseV3();
  dup.tables.environments.e2.resources[0].path = 'D:\\a';
  assert.ok(validateWorkspaceState(dup, 'Z:\\x').errors.some((e) => e.includes('duplicate workspace path')));
  // environment 缺失
  const miss = baseV3();
  delete miss.tables.environments.e2;
  assert.ok(validateWorkspaceState(miss, 'Z:\\x').errors.some((e) => e.includes('defaultEnvironmentId')));
  // environment 没有 dir 资源
  const nodir = baseV3();
  nodir.tables.environments.e2.resources = [];
  assert.ok(validateWorkspaceState(nodir, 'Z:\\x').errors.some((e) => e.includes('no dir resource')));
});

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
