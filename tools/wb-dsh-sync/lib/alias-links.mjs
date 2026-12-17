// 跨账号同对话副本（别名）在 links.json 中的归并规则。
//
// 背景（2026-12-17 排查）：同一对话的两个 WorkBuddy 副本都会随对话继续增长，
// 规范副本（轮次最多者）可能发生翻转。旧实现直接遍历 plan.aliasesOf 把每个副本写成
// aliasOf=规范副本，有两个问题：
//   1. 若旧规范副本本就是正式条目（带同步基线），会被降级成 alias —— 基线直接丢失；
//   2. 规范副本此前已是旧规范副本的别名（links[canon].aliasOf = 旧规范），新写入时
//      因「已有 aliasOf 就跳过」不会清除，最终两条互指 aliasOf、组内没有正式条目。
//
// 这里的规则：
//   - 组内若已有正式条目（无 aliasOf 且带 dshSessionId）：优先把它保留为正式条目；
//     只有规范副本本身能承接基线（同一 DSH 会话、且能按已同步轮数在新副本文件上重算
//     wbOffset/wbDigest）时才迁移为规范副本，旧正式条目降为它的别名。
//   - 组内没有正式条目时：以规范副本为目标，但要求它的条目存在且不是指向组外的别名。
//   - 归一化后，组内除正式条目外全部指向同一目标，且目标自身不带 aliasOf/alias。

/** 沿 aliasOf 链解析出最终的正式条目 key；成环、悬空或指向非正式条目返回 null。 */
export function resolveFormalKey(sessions, key) {
  const seen = new Set();
  let cur = key;
  for (let depth = 0; depth < 16; depth += 1) {
    const entry = sessions[cur];
    if (!entry) return null;
    if (!entry.aliasOf) return entry.dshSessionId ? cur : null;
    if (seen.has(cur)) return null;
    seen.add(cur);
    cur = entry.aliasOf;
  }
  return null;
}

/**
 * 归并一个副本组，原地修改 sessions。
 * @param {object} sessions links.sessions
 * @param {string} canonWb 计划选出的规范副本 wbId
 * @param {string[]} aliases 计划选出的其余副本 wbId
 * @param {{ titleOf?: (wbId: string) => string|undefined, rebaseBaseline?: (oldEntry: object, oldFormalWb: string, canonWb: string) => object|null }} [opts]
 * @returns {{ target: string|null, aliasCount: number, migratedFrom: string|null }}
 */
export function reconcileAliasGroup(sessions, canonWb, aliases, opts = {}) {
  const members = [canonWb, ...(aliases || [])].filter(Boolean);
  const formalMembers = members.filter((id) => {
    const e = sessions[id];
    return e && !e.aliasOf && e.dshSessionId;
  });

  let target = canonWb;
  let migratedFrom = null;
  const canonEntry = sessions[canonWb];

  if (!formalMembers.includes(canonWb) && formalMembers.length > 0) {
    const oldFormal = formalMembers[0];
    const oldEntry = sessions[oldFormal];
    // 只有规范副本能承接同一 DSH 会话的基线时才迁移；否则保留旧正式条目，避免丢基线。
    const canMigrate = canonEntry && canonEntry.dshSessionId === oldEntry.dshSessionId;
    const rebased = canMigrate && opts.rebaseBaseline
      ? opts.rebaseBaseline(oldEntry, oldFormal, canonWb)
      : null;
    if (rebased) {
      const next = { ...oldEntry, ...rebased };
      delete next.aliasOf;
      delete next.alias;
      const title = opts.titleOf?.(canonWb);
      if (title) next.title = title;
      sessions[canonWb] = next;
      migratedFrom = oldFormal;
      target = canonWb;
    } else {
      target = oldFormal;
    }
  } else if (formalMembers.length === 0) {
    // 组内没有正式条目：若规范副本能沿 aliasOf 解析到组外/其它正式条目，沿用该正式条目；
    // 否则把规范副本提升为正式条目（清掉成环或悬空的别名标记，后续由 link 补基线）。
    const resolved = resolveFormalKey(sessions, canonWb);
    if (resolved && resolved !== canonWb) target = resolved;
  }

  const targetEntry = sessions[target];
  if (!targetEntry) return { target: null, aliasCount: 0, migratedFrom };
  // 目标必须是正式条目（清掉它此前作为别名残留的标记）
  if (targetEntry.aliasOf || targetEntry.alias) {
    delete targetEntry.aliasOf;
    delete targetEntry.alias;
  }

  let aliasCount = 0;
  for (const id of members) {
    if (id === target) continue;
    const cur = sessions[id];
    if (cur && cur.aliasOf === target && cur.alias === true && cur.dshSessionId === targetEntry.dshSessionId) continue;
    const title = (cur && !cur.aliasOf && cur.title) || opts.titleOf?.(id) || targetEntry.title;
    sessions[id] = {
      aliasOf: target,
      dshSessionId: targetEntry.dshSessionId,
      cwd: targetEntry.cwd,
      projectKey: targetEntry.projectKey,
      title,
      alias: true,
    };
    aliasCount += 1;
  }
  return { target, aliasCount, migratedFrom };
}
