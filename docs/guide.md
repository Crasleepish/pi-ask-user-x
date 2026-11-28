# 使用与维护指南

## 安装和迁移

目标是 Linux / WSL2、Pi 1.5.0、Node.js ≥22.19。SQLite 由 Node 自带；不需要安装 SQLite 命令行、Python 依赖或服务器。开发用 Bun 1.3.14，终端集成测试用 Python 3 标准库。

1. 查明原版 `pi-ask-user` 是通过包、项目设置或用户扩展目录加载的。按原来的渠道停用它（对 `pi install` 安装的包，在相同作用域使用 `pi remove <原来源>`）。如果另有手工安装，移出扩展扫描路径。不要删除历史会话或 UI 设置。
2. 在本地项目运行 `bun install --frozen-lockfile`，用 `pi install /绝对路径/pi-ask-user-x` 引用目录；也可用 `-e /绝对路径/pi-ask-user-x/extension.ts` 验证单次启动。`pi install -l` 写入项目设置而不是用户全局设置。重启或按 Pi 的正常方式重新加载。
3. `/ask-user status` 检查启用后的模式、覆盖范围和待定数量。确认没有同时加载原版后再继续。某些 Pi 版本的注册表按名称去重，插件无法总是检测重复注册。
4. 需要卸载时，`pi remove /原来的绝对路径`（局部安装使用相同 `-l`）。卸载不会删除策略、配置或 SQLite 数据。

原来的 `ask-user.json` 及 `PI_ASK_USER_DISPLAY_MODE`、`PI_ASK_USER_SINGLE_SELECT_LAYOUT`、`PI_ASK_USER_ALLOW_COMMENT`、`PI_ASK_USER_CONTEXT_EXPANDED`、`PI_ASK_USER_OVERLAY_TOGGLE_KEY`、`PI_ASK_USER_COMMENT_TOGGLE_KEY`、`PI_ASK_USER_EMIT_FULL_EVENTS` 继续有效。UI 外观优先级为单次工具参数、环境变量、原版 UI 文件、内置默认值。旧会话工具结果仍可打开。行为变化：

- 第一次 `ask_user` 返回审查结果，不显示询问。即使不改问题，也必须用 `reviewId` 和 `necessityReason` 提交第二次。已有适用待定事项或决定不重复审查。
- 旧 `timeout` 字段可继续传入，但不会覆盖用户模式或超时。`manual` 没有自动提交；`timeout_auto` 用用户设定的整次期限。
- `ask:answered`、`ask:cancelled` 只报告真实人工操作。默认不再广播完整问题；已有 `emitFullEvents` 或环境变量显式启用时仍可获得原版完整载荷。`herdr:blocked` 只包围实际用户交互。
- 没有 UI 或无法自动决定会返回 `deferred` 和 `pendingId`，不是由 Agent 在回复中自行声称“已保存”。

## 配置

新配置文件：`$PI_CODING_AGENT_DIR/ask-user-settings.json`（默认 `~/.pi/agent/ask-user-settings.json`），以及 `<项目根>/.pi/ask-user-settings.json`。优先级：当前会话覆盖 > 项目 > 全局 > 默认。会话覆盖只在当前宿主会话实例生效，从 `/reload`、重启或启动其他会话后重新使用默认层。模式、超时由用户命令设置，Agent 工具不能更改。文件写入通过锁、临时文件和原子替换完成；配置无效会报告，并退回到不会自动选择的 `manual`。如果进程在配置写入时被强制退出，有可能留下 `.lock` 文件；确认无人写入后才移除该锁。

| 参数 | 默认值 | 含义 |
|---|---:|---|
| `mode` | `timeout_auto` | `manual`、`timeout_auto`、`auto` |
| `timeoutMs` | `120000` | 整次询问期限，100–86400000 毫秒 |
| `policyReview.reviewValiditySeconds` | `300` | 审查凭据有效期 |
| `policyReview.maxReviewRetries` | `2` | 同一决策和策略修订的额外审查次数 |
| `autoSelection.pauseTimeoutOnTextInput` | `true` | 在终端开始填写自定义文本或备注时停止自动提交倒计时 |
| `ui.showStatus` | `true` | 状态栏 |
| `ui.showCountdown` | `true` | 终端展示倒计时 |

模板见 [`config/ask-user-settings.example.json`](../config/ask-user-settings.example.json)。核心权限检查、待定持久化、审计和一次性审查不可用配置关闭。

项目身份由规范化路径生成：优先 Git worktree 内最近的显式 `.pi/ask-user-settings.json` 或 `.pi/ask-user-policy.md` 所在根目录；其次当前 Git worktree 根；非 Git 环境回退到祖先中的最近 `.pi/settings.json`，再回退到当前目录。符号链接指向同一路径时共享身份；不同 worktree 不共享项目授权或事项。移动路径会产生新项目身份。同项目可协作更新待定事项，只有目标逻辑会话收到自动交付并能确认落实。

### 交互环境

- **终端**：支持原版 Overlay、Inline、选项布局和快捷键。`Ctrl+T` 可停止超时改为等人工。隐藏窗口或改变尺寸不会延长原始期限。开始填文本后停止的是整次倒计时，不会恢复并覆盖用户输入。
- **RPC**：Pi 1.5.0 没有 UI 客户端可达能力协商。仅在已确认客户端响应 `extension_ui_request` 时设置 `PI_ASK_USER_X_RPC_UI=1`；否则自动按无 UI 处理。RPC 使用 `select`/`input`，没有终端实时倒计时、快捷键或键入事件。启用 RPC 后，`manual` 模式仍有传输等待上限；到期只登记待定，不自动提交。用户主动进入 RPC 管理菜单时，客户端需同时支持 `editor` 和 `confirm`。
- **Print/JSON/无人值守**：`timeout_auto` 不空等，立即尝试获准推荐；`manual` 直接登记待定。`auto` 不为任何环境开启窗口。

## 斜杠命令

| 命令 | 功能 |
|---|---|
| `/ask-user` | 总菜单 |
| `/ask-user status` / `help` | 查看状态 / 帮助 |
| `/ask-user mode <模式> [session\|project\|global]` | 修改模式；有参数不指定范围时只改当前会话 |
| `/ask-user timeout <秒> [session\|project\|global]` | 修改等待期限 |
| `/ask-user pending [all]` | 搜索、筛选、查看、逐项或批量决定、修订、重新打开、关闭失效事项、将未落实的决定显式移交当前会话 |
| `/ask-user history` | 本项目决策历史 |
| `/ask-user policy [list\|all\|candidates\|history\|base]` | 规则查询和维护、候选确认、基础文件位置 |
| `/ask-user policy export` / `import` | 通过编辑器导出或导入；只导入为候选，范围要再次核对 |
| `/ask-user reload` | 校验最新配置并清除尚未用完的审查凭据 |
| `/ask-user deliver` | 显式重试向当前逻辑会话交付，不是落实确认 |
| `/ask-user backup` | 创建本地 SQLite 一致性快照 |

待定事项的一次答案默认为仅本次。如果选择以后也适用，需要确认新规则的内容、作用范围和实际绑定；批量填写的草稿在最终确认前没有生效。导入不会继承源文件中的用户身份、有效状态或旧会话关联。导出保留范围、决策绑定和来源摘要，不输出消息原文、不自动上传。

## 基础策略、规则和授权

基础文件：`$PI_CODING_AGENT_DIR/ask-user-policy.md` 和 `<项目根>/.pi/ask-user-policy.md`。全局缺省使用 [`config/default-policy.md`](../config/default-policy.md)。项目策略只能补充，不能用于静默放行。两层 Markdown 都在实际审查或显式查询时读取。动态规则存储在 SQLite，可设全局、项目或逻辑会话范围、分类和到期时间。

普通 Markdown 是给用户和 Agent 阅读的权威约束，插件**不猜测**其中的语义授权。当任一层有任意自然语言自定义内容时，插件不会自动采用推荐或自主结算待定决定。希望在自定义层使用机器可核验授权时，可以把该层文件写成完整的精确允许列表：

```markdown
# Ask User X exact grants v1

- Allow exact dynamic grant: <替换为审查结果中的完整 64 位十六进制绑定>
```

列表中的每行必须匹配格式。无条目的列表禁止该层全部机器授权；夹带人类可读说明的层仍按自由格式处理并拒绝自动化。列表只允许考虑匹配的动态规则，不能独立授权。多个自定义层必须同时放行，任何适用限制仍优先。

`auto_recommended` 和 `delegate` 自动执行需匹配 `decisionBinding` 或 `delegationBinding`。这是插件从**确切问题、背景、选项**计算的指纹；自动推荐还绑定被推荐的选项 ID。以后真正不同的问题不能继承这个授权。界面会显示绑定背后的问题和选择供核对（来源是插件记录，不是规则草稿文字）。没有对应记录的非结构化授权只能保存为指导或候选。没有绑定的 `delegate` 可以供 Agent 阅读，但不会被插件当作自动结算权限。

用户也可以在实际 Pi 输入中提供结构化长期指令，无须再开确认窗口。示例（以下只增加限制）：

```text
ASK_USER_POLICY {"scope":"project","category":"*","effect":"always_ask","content":"变更项目发布范围前由我本人决定。"}
```

Agent 用 `ask_user_policy.create` 持久化同样的字段。插件核对最近真实交互或 RPC 输入和当前分支用户原文；`evidence.messageId` 可选，不会信任 Agent 自报用户来源。更新既有规则的结构化指令还需包含其 `id` 和当时的 `version`；`ASK_USER_REVOKE rule_…` 可撤销已有 `delegate`/`auto_recommended` 授权。普通自然语言的长期意图保留为候选或由用户确认；单次批准、模拟用户消息、工具结果、历史推断均不会自动升级。未绑定的 `always_ask` 可能按保守策略阻止同作用域的自动选择，即使分类不同。

## 工具参考

### `ask_user`

保留原版 `question`、`context`、`options`、`questions`、`allowMultiple`、`allowFreeform`、`allowComment`、`displayMode` 等。新增 `reviewId`、`necessityReason`、`decisionKey`、`decisionCategory`、`requiresHumanDecision`、`recommendation: {optionIds, reason}`。稳定 `options[].id` 建议显式设置；推荐只能按 ID 声明。批次的各个子问题可以独立声明推荐，自动执行时须整组明确授权。`decisionKey` 仅在确实是同一逻辑决定时使用：没有稳定键时不会跨会话仅凭相同措辞去重。

核心结果：

- `review_required`：包含 `reviewId` 和精确授权绑定；策略及指南只进入相关模型请求。
- `answered`：包含 `answer` 和真实 `source`（例如 `user` 或 `timeout_auto`）；已有决定复用会额外标记 `reused`。
- `deferred`：`answer: null`、`pendingId`、版本、原因；只暂缓依赖它的工作。
- `cancelled`：`reason` 区分主动取消与运行取消；超时不是用户取消，会进入自动尝试或待定。
- `error`：真实失败，例如存储不可用；不要把它当作已保存。

### `ask_user_policy`

| action | 参数和限制 |
|---|---|
| `create` | `rule:{scope?,category?,content,effect,binding?,reason?,expiresAt?,evidence?:{messageId}}`；返回实际来源、状态、版本和是否待确认 |
| `list` | `scope/category/effect/status/source/offset/limit`，默认摘要；`summary:false` 可看完整内容 |
| `get` / `history` | `id`，历史支持 `offset` |
| `base` | 显式读取适用的基础 Markdown |
| `update` | `id,version,patch`；不能静默扩大范围 |
| `disable` / `enable` / `delete` | `id,version,reason?,evidence?`；删除保留历史；用户限制不接受 Agent 擅自撤销 |
| `merge` | `ruleIds,versions,reason`；核对同范围、同效果和绑定，生效授权的文字必须相同；限制合并保留各项原文 |

### `pending_decision`

| action | 参数和限制 |
|---|---|
| `create` | `decision:{question,options?,decisionKey?,…},blocking?,goalId?,evidence?,reason?`；不弹窗 |
| `list` | `status/sessionId/goalId/blocking/search/offset/limit` |
| `get` | `id`，当前项目；获取目标会话已保存的决定 |
| `update` | `id,version,patch`；可补背景、证据、影响和依赖，不覆盖用户已提交答案 |
| `resolve` | `id,version,ruleId,ruleVersion,answer,reason`；要求当前有适用的精确 `delegate` 权限，不会写成人工来源 |
| `dismiss` | `id,version,reason`；Agent 只能关闭已无阻塞且不要求人工决定的自身事项 |
| `acknowledge` | `id,version,summary`；只有目标逻辑会话能确认，重复确认幂等，旧版本报冲突 |

`blocking` 是 `{scope:'unknown'|'none'|'partial'|'full', affectedTasks:[], independentTasks:[]}`。`answer` 使用 `{kind:'selection',selections:['选项标题'],comment?}`、`{kind:'freeform',text}`，或者与问题对齐的批次答案。实际记录的 `source:'user_delegated'` 表示用户让 Agent 决定，不表示用户选择了某个答案。

## 交付及插件集成

保存决定、状态及定向交付记录在同一事务中完成。没有相关目标会话时不广播。运行中的目标会话在下一个安全的模型请求边界获取；空闲终端可以收到本地数据库变化通知，也可以恢复原会话或运行 `/ask-user deliver`。原会话确实无法恢复时，用户可用 `/ask-user pending` 把同项目未落实的决定移交给当前会话，旧版本不再临时交付。`resolved` 是已保存，`delivered` 是已提供给模型或由目标会话取回，`applied` 是 Agent 已确认具体版本。失败不丢决定；重复交付使用同一事项 ID 和版本，外部工作仍需检查是否此前做过。

- **pi-goal-x**（查验 0.35.1）：只在所有剩余工作均被阻塞时使用它的严格执行模式 `update_goal` 等待接口；`continuation.kind=wait`，`reason` 精确形如 `ask-user-x: decision_…[,decision_…]`（逗号不加空格），给出将来的 `deadline`，不配置模型轮询。各事项须属于当前会话和 Goal（若已关联），且标记 `blocking.scope: full`。目标会话存活期间，适配器在所有列出事项离开 pending 后发正式 `pi-goal:wake` 事件。不会修改它的配置、预算或内部状态。进程关闭、重启、插件不支持该接口时，可用 `/goal-resume` 后获取决定或恢复原会话再 `/ask-user deliver`。
- **pi-actor-subagents**（查验 0.1.37）：其子代理不自动继承扩展。用它的 `childExtensions` 白名单显式列入本插件 `extension.ts`，子代理以无 UI 路径运行；同项目共享数据库和适用项目规则，事项来源和交付范围仍按其逻辑会话隔离。关闭的子代理不被其他 Agent 默认接管；用户可恢复原会话，或在同项目新会话中显式移交。

## 备份与恢复

存储默认位于 `$PI_CODING_AGENT_DIR/ask-user-x/decisions.sqlite3`，使用 WAL。Linux 本地文件系统为支持目标，不建议放在未验证的网络文件系统。`/ask-user backup` 在运行中可生成一致性本地备份，保存在 `backups/`；不要在进程运行时只拷贝主库文件。备份包含敏感问题、策略和答案，妥善保管。

恢复前退出所有使用该库的 Pi 及子代理，保留原库目录（包括可能存在的 `-wal`、`-shm` 文件）。使用备份工具恢复到**新的**文件位置，验证后再用它替换原储存目录。不要合并旧 WAL：

```sh
node scripts/restore-db.mjs /path/to/backup.sqlite3 /path/to/new/decisions.sqlite3
```

基础 Markdown、JSON 配置及原 Pi 会话不在备份中；分别保存和恢复。迁移会检查已知的连续版本。遇到未来版本或损坏时停止并报告，不自动删库。
