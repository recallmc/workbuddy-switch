# wb-dsh-sync：把 WorkBuddy 的工作区与会话导入 DSH（DeepSeek Harness）

对标 wb-switch 的「会话关联 / 同步」，但目标端是 DSH（`DSH_HOME`，默认 `~/.dsh-home`，本机 `D:\dsh-home`）。

- **v2 语义**：首次为种子导入（`create`），之后重复运行为**增量追加**（`append`：WorkBuddy 后续新增的轮次追加到同一 DSH 会话；标题变化也会追加 `session/title`）。
- 只依赖 Node ≥ 22 内置模块（`node:zlib` 的 zstd、`node:sqlite`、`node:crypto`），无需安装依赖。
- 若本机装有 DSH，会自动用 **DSH 自己的 `validateSessionLog`**（`ELECTRON_RUN_AS_NODE=1` 加载 `app.asar` 内 `@deepseek-ai/dsh-session-store`）做写前校验与 `verify`。

## 命名与显示（重要）

| 侧 | 规则 |
|---|---|
| 工作区标题 | `原工作区名[workbuddy]`。**原工作区名取 WorkBuddy `spaces.name`**（会话经 `space_id` 归属空间），同一 cwd 有多个空间时取会话数最多者，无空间时回退目录名。**不能用目录 basename**——spaces 目录名常是日期串（`spaces/2026_12_05_16-39-35` 的空间名是 `recallmc.com`，`spaces/2026_11_29_12-16-31` 是 `求职`）。后缀用于与 DSH 端自建工作区区分（DSH 已有 `D:\DS_Workspace\软筑` 时，导入的是 `软筑[workbuddy]`）。 |
| 会话标题 | 写进日志的 `session/title` 事件，**并同步写入投影缓存** `storages/session_projcache/sessions/<id>.json` 的 `title` 行。 |

**为什么必须写投影缓存**：DSH 侧栏（Session list）只从投影缓存读 `title` 投影，**不读会话日志**（`@deepseek-ai/dsh-session-projection-cache` README：「Session list 与 `list_session` 工具只选 `title`」「缓存侧不做冷重折叠」）。只写日志的导入会话在侧栏会显示「未命名」，直到用户点开它、DSH 折叠日志后把检查点写回缓存——这正是「点开才更新为正确名称」的原因。

缓存记录格式（per-record JSON 域，unit version 7，`compatibleVersions [3,4,5,6]`）：

```json
{"version":7,"record":{"identity":{"formatVersion":4,"createdAt":1796202287933,"cwd":"D:\\WB_WorkSpace\\软筑","isSeeded":false,"inheritedEventCount":0},"rows":{"title":{"ver":1,"seq":41,"val":"RFID软件"}}}}\n
```

- `identity` 必须与 header 严格一致（`formatVersion` / `createdAt` / `cwd` / `isSeeded`；未种子化会话 `inheritedEventCount` 必须是 0），否则 DSH 视为另一生命周期、不予采用。
- 只写 `title` 行（`ver` = title 投影的 `stateVersion` = 1，`seq` = 写入时的会话水位）；其余投影缺失时 DSH 打开会话会冷折叠补齐。
- 已存在且 identity 匹配的记录只替换 `title` 行、保留其它行；identity 不匹配或结构不可用的记录**不覆盖**，挪成 `<id>.json.bak.<YYYYMMDDHHmm>` 后新建。

## 用法

```bash
# 只读计划（先看要做什么）
node tools/wb-dsh-sync/cli.mjs plan

# 只读计划（JSON）
node tools/wb-dsh-sync/cli.mjs plan --json

# 真正写入（要求 DSH 完全退出）
node tools/wb-dsh-sync/cli.mjs sync --apply

# 只同步指定会话（id 或前缀，试点/补漏用）
node tools/wb-dsh-sync/cli.mjs sync --apply --only=49e1782b,2b4257f7

# 离线校验 DSH 存储（不变量 + 官方 validateSessionLog + 附件引用 + 投影缓存标题 + provider/上下文预算）
node tools/wb-dsh-sync/cli.mjs verify
node tools/wb-dsh-sync/cli.mjs verify --all

# 修复已导入会话：provider 合法化 + 超大活跃上下文追加 DSH 原生压缩检查点（先预演，加 --apply 才写入并备份）
node tools/wb-dsh-sync/cli.mjs repair
node tools/wb-dsh-sync/cli.mjs repair --apply

# 按备份回滚某次 sync
node tools/wb-dsh-sync/cli.mjs rollback --run=20261215-154903

# 移除本工具导入的全部会话/工作区/投影缓存（移入备份目录，可恢复），用于重新导入
node tools/wb-dsh-sync/cli.mjs purge

# 现状概览
node tools/wb-dsh-sync/cli.mjs inspect

# 会话关联（DSH ↔ WorkBuddy）：一致性状态 / 建立关联 / 一键双向同步
node tools/wb-dsh-sync/cli.mjs link-status
node tools/wb-dsh-sync/cli.mjs link --apply            # 为对应会话补齐/修复关联基线
node tools/wb-dsh-sync/cli.mjs link-sync --apply       # 一键同步：WB 有新内容→DSH；DSH 有新内容→反向同步回 WB
node tools/wb-dsh-sync/cli.mjs link-sync --apply --only=<wbId前缀> --direction=to-wb
```

选项：`--wb-home=<dir>`（默认 `~/.workbuddy`）、`--dsh-home=<dir>`（默认 `$DSH_HOME` 或 `~/.dsh-home`）、
`--state-dir=<dir>`（默认 `~/.wb-switch/dsh_import`）、`--active-window=<分钟>`（默认 10）、
`--no-title-sync`、`--no-dedupe`、`--json`、`--all`、`--direction=<auto|to-dsh|to-wb>`、
`--context-trigger=<tokens>`（默认 520000）、`--context-retain=<tokens>`（默认 350000）。

## 上下文适配：provider 与压缩检查点

- **assistant 消息的 source.provider/model 必须是 DSH 已注册路由**。旧版本写成伪 provider `workbuddy-import`，DSH 执行
  `/compact` 或自动压缩时会报 `no adapter registered for provider "workbuddy-import"`（它按最后一条 assistant 的
  answered route 选摘要模型）。现在导入会读取 `DSH_HOME/profiles/desktop/cordis.patch.yml` 的 `agent-default-model`
  （缺省 `deepseek-account` / `deepseek-flash`；可用 `WB_DSH_IMPORT_PROVIDER` / `WB_DSH_IMPORT_MODEL` 覆盖）。
- **超大上下文自动压缩**：WorkBuddy 原始日志包含全部历史，单会话可达数百万 token，超过 DSH 的 1,048,576 上下文上限，
  且单次压缩请求本身也会超限。`sync` 与 `repair` 在活跃 surface 估算超过 520k token 时，会按 DSH 原生压缩事务追加：
  `compaction/start → compaction/summary → user/message(surfaceOp replace, source.kind=compact-checkpoint) → compaction/end`，
  保留最近轮次（预算约 350k token），把更早的 surface 替换为摘要（优先复用 WorkBuddy 的 `<cb_summary>`，并附各轮要点）。
  **完整原始事件仍保留在会话日志中**，只改变 DSH 的活跃上下文投影；之后的增量同步会继续在末尾追加。
- **不写死 agent preset**：导入会话的 header 不再写 `agentPreset: "unrestricted"`（那是第三方插件
  `dsh-purge-community` 注册的预设，缺该插件/插件被禁用/换一台 DSH 时会报 `Unknown agent preset: unrestricted`
  导致会话无法恢复）。省略该字段时 DSH 按部署当前默认预设运行，并在首次运行时自动补记 `agent-preset/selected`，
  导入的会话因此可跨环境直接使用。
- **已有导入会话**用 `repair --apply` 一次性修复（只读取 `links.json` 的正式条目；DSH 必须退出；写前备份到
  `backups/<runId>/repair-manifest.json`，会话与投影缓存原文件也在同一备份目录，可手工还原）。
- `verify` 会拒绝仍含 `workbuddy-import` provider 或活跃估算超过 900k token 的导入会话，提示运行 `repair`。
- 阈值可用 `--context-trigger` / `--context-retain` 或环境变量 `WB_DSH_CONTEXT_TRIGGER_TOKENS` / `WB_DSH_CONTEXT_RETAIN_TOKENS` 调整。

## 会话关联（DSH ↔ WorkBuddy 双向同步）

导入建立的 `links.json` 条目同时是**关联记录**与**同步基线**：`wbOffset/wbDigest` 是 WorkBuddy 已同步前缀，
`lastSeq/lastTime` 是 DSH 已同步事件水位。`link-status` 只读双方增量并按「关联会话」同款语义判定：

| 状态 | 含义 | 可同步方向 |
|---|---|---|
| `latest` | 两边一致 | — |
| `workbuddy-ahead` | WorkBuddy 新增轮次（前缀未变） | `to-dsh` |
| `dsh-ahead` | DSH 新增用户提问（`seq > lastSeq`） | `to-wb`（反向同步） |
| `diverge` | 双方都有新增，或任一侧基线被重写/回退 | 不自动同步（保护双方数据） |
| `missing` | 任一侧会话文件不存在 | — |
| `unknown` | 缺基线 / 日志不可读 / 无法归属的 DSH 变更 | — |

- **一键同步**：`link-sync --apply` 仅同步单侧有新增的会话；正向复用既有增量导入（写前 DSH 官方校验），
  反向把 DSH 新增轮次转回 WorkBuddy JSONL（`user`/`assistant` 消息、reasoning、`function_call`/`function_call_result`、
  用户图片复制回 `~/.workbuddy/blobs` 并写 `image_blob_ref`）再追加到对应会话文件，更新会话 `updated_at`
  并推进基线。分歧/缺失/未知一律跳过并在结果里报告。
- **运行门禁**：写入要求 DSH 完全退出；存在反向同步目标时还要求 WorkBuddy 完全退出（两者写入前都会校验）。
- **活跃会话**：关联同步只写入「已落定」的轮次；WorkBuddy 仍在生成的末尾轮次会保留到下次同步（基线停在它的起点），不会把半截内容写进 DSH。普通批量导入计划仍会跳过活跃会话。
- **备份**：每次 `link-sync` 在 `~/.wb-switch/dsh_import/backups/<runId>/` 保留 `links.json`、
  `reverse/<wbId>.jsonl`、`workbuddy.db*` 与 `link-sync-manifest.json`，可手工恢复；正向部分仍可由 `rollback` 回滚。
- **建立关联**：`link --apply` 为 `session-<wbId>` 的 DSH 会话按「用户提问公共前缀」补齐/修复基线
  （旧导入缺基线的条目也能恢复）；两边没有相同用户提问的配对会被跳过并说明原因。

## 映射约定

| WorkBuddy | DSH |
|---|---|
| 会话 id `<uuid>` | `session-<uuid>`（确定性 → 幂等，重复执行不产生新会话） |
| 会话 `cwd`（canonical = `realpath`） | `workspace.path`（canonical 同串）；空项目目录键 = DSH `projectKey(cwd)` |
| `spaces.name`（按 cwd 取会话数最多者） | `workspace.title` = `原工作区名[workbuddy]` |
| `projects/<dir>/<sid>.jsonl` | `sessions/<projectKey>/<sessionId>/session.v4.jsonl.zstd` |
| `sessions.custom_title > title > ai-title` | `session/title`（官方 `normalizeSessionTitle`，≤80 UTF-8 字节）+ 投影缓存 `title` 行 |
| `message(user)` | `turn/start → step/start → user/message`（首轮先写空 `system/message`） |
| `reasoning` / `message(assistant)` | `assistant/message`（`reasoning` / `text` 块） |
| `function_call` + `function_call_result` | `assistant/message` 的 `tool-call` 块 + `tool/call` + `tool/result`（`sourceEventSeqs` 指向调用） |
| `image_blob_ref` / `input_image` | `image` 块（`attachmentId: sha256:<blob_id>`）；blob 复制到 `attachments/v1/objects/<2hex>/<sha256>` |
| 轮结束 | `step/end → turn/end {kind:'completed'}`（无回答的轮 `kind:'error'` + `WB_TURN_NO_REPLY`） |
| — | 每个会话日志末尾追加 `session/end-seed {}`（种子导入收尾） |

- **头**：`{type:'session', version:4, id, createdAt:首事件时间, cwd, isSeeded:false, delegationDepth:0, agentPreset:'unrestricted'}`
  （`isSeeded:false` + 末尾 `session/end-seed {}` 与 DSH 官方导入插件一致）。
- **zstd**：多帧拼接，首帧仅 header 行，其后每批（64 行）一帧，每帧 `ZSTD_c_checksumFlag=1`（与 DSH 写入端同参）。
- **活跃会话**：`status='working'` 或 10 分钟内修改过的会话先跳过（`active-working` / `active-recent`），空闲后下一轮 sync 自动导入。

## 跨账号同对话副本（去重 / 别名）

WorkBuddy 切换账号的「会话同步」会把同一对话复制到两个账号下（`sessionId` 不同、内容除易变字段外相同）。
`plan/sync` 默认按「同 cwd + 去除易变字段后的内容摘要」识别副本：只导入一份（更新时间最新者），
其余在 `links.json` 记为 `{aliasOf: <规范 wbId>, alias:true}`，不再单独建 DSH 会话（`dup-of-…` 跳过）。
需要原样全部导入时加 `--no-dedupe`。

## 增量（v2）规则

`links.json` 每个会话记录 `turns / lastSeq / lastTime / wbOffset / wbDigest / title`：

- 源前缀校验：`sha256(wb 文件[0..wbOffset))` 必须等于 `wbDigest`，否则 `source-rewritten`（跳过，不瞎写）。
- 目标端校验：DSH 日志最后事件必须仍是导入时写的 `session/end-seed` 且 `seq == lastSeq`；若 DSH 里已经有新事件 → `dsh-modified`（跳过，保留 DSH 端）。
- 增量切片必须从轮首开始（`orphanItems>0` → `source-mid-turn`）；源文件末尾未写完的行忽略（下轮再处理）。
- 通过后在文件尾部**追加新帧**（事件 seq 续接、time 非降、turn 续号，末尾再写一个 `session/end-seed`），写前把原文件复制到备份。

## 安全保证

1. **DSH 必须退出**：`sync --apply` / `rollback` / `purge` 先查 `tasklist`，检测到 `DeepSeek Harness.exe` 直接拒绝（DSH 运行时会用内存状态覆盖 `workspace.json` 与投影缓存）。
2. **写前备份**：`<state-dir>/backups/<runId>/` 下保存 `workspace.json`、`links.json`、每个将被追加的会话原文件，以及 `backup-manifest.json`（含创建目录/追加目标/新附件/投影缓存写入清单，随时可回滚）。
3. **只新增/追加**：不覆盖已存在的会话目录（`id-exists-unlinked`/`dsh-file-missing` 等冲突一律跳过并报告）；投影缓存只替换 identity 匹配的 `title` 行。
4. **写前校验**：`workspace.json` 四条不变量（`workspaceIds` 一一对应且无重复、path 唯一、`sessionIds` 全局唯一、引用文件存在）；每个会话事件经 DSH 官方 `validateSessionLog` 通过才写。
5. **原子写**：`workspace.json`/`links.json`/投影缓存/新会话文件均走 tmp + rename。
6. **可回滚**：`rollback --run=<id>` 恢复 workspace.json/links.json、恢复追加文件、把新建会话目录移入 `removed/`（不物理删除）。
7. **可清除**：`purge` 把导入的会话目录、投影缓存移入 `backups/<runId>/removed/`，从 `workspace.json` 摘掉这些会话并删除只剩导入会话的工作区，清空 `links.json`，只清理「本次导致变空」的 project 目录（既有空目录不动）；清单见 `purge-manifest.json`，按 `from` 路径移回即可恢复。

## 已知边界

- `cwd` 目录已不存在的 WB 会话（如旧的 `C:\Users\Recall\WorkBuddy\毕设`）跳过：DSH 工作区要求目录真实存在（`cwd-missing`）。
- 文件末尾正在写的半行不导入；活跃/最近改动的会话延迟到下一轮。
- DSH 侧已有新对话事件（在 DSH 里续聊过）后，本工具不再向该会话追加（`dsh-modified`）。
- 标题归一化/校验优先用官方实现（`worker-validate.mjs`），找不到 DSH 时退回本地等价实现。
