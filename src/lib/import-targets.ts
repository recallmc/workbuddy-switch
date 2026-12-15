/**
 * 导入目标注册表。
 *
 * 「DSH 导入」页面按这里的条目渲染导入目标入口；后续增加其它导入操作（例如新的
 * 外部工具导入、其它会话格式导入）时，在数组里追加一项，并在页面里按 `id` 挂载对应面板
 * 即可，不需要改动导航与页面骨架。
 */
export interface ImportTarget {
  /** 稳定标识（与页面面板、后端命令前缀对应，如 `dsh` → `dsh_import_*`）。 */
  id: string;
  /** 菜单/标签里的短名称。 */
  label: string;
  /** 目标全称（卡片、说明文案用）。 */
  title: string;
  /** 一句话说明导入的是「什么 → 什么」。 */
  description: string;
}

export const IMPORT_TARGETS: ImportTarget[] = [
  {
    id: "dsh",
    label: "DSH",
    title: "DSH（DeepSeek Harness）",
    description: "把 WorkBuddy 的工作区与会话增量导入 DSH 本地数据目录。",
  },
];
