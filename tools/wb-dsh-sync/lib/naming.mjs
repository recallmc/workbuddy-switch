// 导入工作区的命名规则（与 DSH 端自建工作区/会话区分）。
//
// WorkBuddy 侧栏的工作区名来自 spaces.name，**不是目录 basename**：
// spaces 目录名常是日期串（如 `spaces/2026_12_05_16-39-35` 的空间名是 `recallmc.com`），
// 直接用 basename 会让导入的工作区在 DSH 里显示成日期。
export const WB_WORKSPACE_SUFFIX = '[workbuddy]';

/** 导入工作区的标题：`原工作区名[workbuddy]`。 */
export function workspaceTitle(name) {
  return `${name}${WB_WORKSPACE_SUFFIX}`;
}

/** 是否是本工具导入的工作区标题。 */
export function isImportedWorkspaceTitle(title) {
  return typeof title === 'string' && title.endsWith(WB_WORKSPACE_SUFFIX);
}
