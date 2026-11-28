# 开发和验收记录

## 基线和环境

- 唯一基线：[`edlsh/pi-ask-user`](https://github.com/edlsh/pi-ask-user)，tag `v0.17.2`，提交 `3d6a424ea65f0295ffe402eead3073c001a29468`，npm `pi-ask-user@0.17.2`。许可证为 MIT，保留 `Copyright (c) 2026 Enzo Lucchesi`。基线选用可标识的发布版本，不采用其他衍生项目。
- 核对上游 Schema、批次、各类终端和 RPC 回退、取消、事件、历史渲染、Skill 和工具提示。保留三份上游测试文件；仅将 `index.test.ts` 的 TypeBox mock 切换到 Pi 宿主提供的包名。隔离克隆上运行 `bun install --frozen-lockfile`、`bun run check`，原版 181 项测试、类型检查、宿主检测、文档样例和包内容均通过。
- 实际环境：WSL2 Linux `6.18.58.1-microsoft-standard-WSL2`，Node `22.22.2`，SQLite `3.51.2`，Bun `1.3.14`，npm `10.9.7`。目标 Pi `1.5.0` 与已安装的 `1.6.0` 分别经实际 CLI 验证。目标 Pi 的 `engines.node` 为 `>=22.19.0`；`node:sqlite` 可在该环境加载，Node 仍可能给出 experimental 提示。

## 实际实现

| 阶段 | 主要实现 |
|---|---|
| 基础 | `src/config.ts`、`src/store.ts`：规范项目路径、配置、Node SQLite、两步迁移、审计、备份与恢复 |
| 策略 | `src/policy.ts`：Markdown、作用域、证据核验、防重放、版本和历史、候选与确认 |
| 询问 | `src/decision.ts`、`src/review.ts`、`src/ask.ts`、`extension.ts`：一次性审查、上下文副本、精确推荐绑定、模式和取消 |
| 待定和管理 | `src/pending.ts`、`src/tools.ts`、`src/commands.ts`：持久化、版本冲突、去重、管理、批量提交、策略联动和作用域隔离 |
| 交付和集成 | `extension.ts`、`src/goal.ts`：定向/可重试交付、落实确认、显式移交、正式 Goal 等待接口 |
| 兼容 | `index.ts`、`single-select-layout.ts`、`tern.ts`、`settings.ts`：原版组件和外观参数、旧历史渲染、默认事件隐私收紧 |

关键设计和权限边界见 [architecture.md](architecture.md)；安装、配置、工具操作、备份恢复和迁移见 [guide.md](guide.md)。

## 验证命令与结果

- `bun install --frozen-lockfile`；`bun run test`：Bun 197 项通过（其中 181 项为上游回归测试），Node 17 项通过。Node 测试覆盖候选隔离、防伪造与重放、Markdown 限制和精确绑定、审查失效和清理、三种模式及取消、仅出现在选项标题里的推荐字样不会被识别、并发写、冲突、回滚、恢复、事务交付、移交与确认。
- `bun run typecheck`、`bun run build`、`bun run check:package`、`bun run check:docs`：严格类型检查、源代码扩展包 dry-run、文件清单和工具 Schema 样例。
- `bun run check:host`：上游宿主回归，真实 Pi 类型、TUI 组件、注册、Schema、窗口、历史渲染。模拟终端调度的结果不代替实际终端测试。
- `bun run check:x-host`（默认启动依赖中的 **Pi 1.5.0**）；`ASK_USER_TEST_PI=/path/to/pi-1.6.0 bun run check:x-host`：实际 Pi CLI，回环地址的脚本化模型服务，不需生产密钥。检查真实 RPC、无 UI 的持久化待定、另一进程的管理提交、目标会话交付及同轮确认、可信输入来源、授权的 auto、真实 RPC 超时后自动选择、provider 失败重试、真实 compaction、防止长期策略进入请求历史。通过 Python 标准库 PTY 驱动真实终端，实测 Overlay 选择和 Inline 文本，检查倒计时和 `/ask-user status`。在待定事项菜单中分别实测选择答案、明确委托两条分支：都附加 `project / delegate` 规则，通过 `Review and submit now` 预览、确认，并核对决定和规则确已落库。
- `ASK_USER_TEST_GOAL_ENTRY=/path/to/pi-goal-x/extensions/goal.ts bun run check:x-host`：隔离的 Pi 1.5.0 实测 `pi-goal-x` 0.35.1，严格执行等待、跨进程提交、用正式令牌唤醒、恢复和确认；核对原 Goal 设置文件不被修改。
- `ASK_USER_TEST_ACTOR_ENTRY=/path/to/pi-actor-subagents/extensions/actor-subagents/index.ts bun run check:x-host`：隔离的 Pi 1.5.0 实测 `pi-actor-subagents` 0.1.37，按其 `childExtensions` 白名单加载；真实无 UI 子会话完成审查并落库，父会话未收到询问窗。
- 安装/卸载：隔离的 `HOME` 和 `PI_CODING_AGENT_DIR`；Pi 1.5.0 `install <本地目录>`、`list`、`remove <同一路径>`、`list`，结果最后为 `No packages installed.`。另将 `npm pack` 生成的归档用 `npm install --prefix <临时目录>` 实际安装，再从归档内的 `extension.ts` 通过同一宿主测试。未推送、发布或更改用户现有 Pi 配置。

## 兼容边界与剩余验证

- 无法机器核实任意自然语言的含义；不把普通转述、单次答案或历史推断当作授权。自由格式基础 Markdown 默认禁止机器授权，可以有明确的精确许可层。自动化并非通用工具的安全沙箱。
- RPC 没有可达协商或终端键入事件，需要已支持 UI 的客户端显式启用；`manual` 的传输期限只会转待定。未在第三方 RPC 客户端逐一测试。
- 实际决策的持久化及通知不依赖 Goal。关闭或重启原宿主后，尚未使用的实时 Goal 等待令牌不由本插件自行推断；保留手动 Goal 恢复和会话交付路径。
- 未使用真实 Tern 客户端；已运行上游的 Tern 卡片/交互测试。脚本化本地 provider 覆盖 Pi 的请求边界，不代表逐个云供应商的协议和计费行为都已验证。
- 未将本记录中的自动化行为映射为规格每个测试行均已执行。例如终端隐藏、缩放与同时输入模式各路径主要依赖上游及钩子回归，不声称对所有终端实施了人工实机检查。

后续维护：升级 Pi 前在独立仓库运行两套宿主回归。升级 SQLite schema 时保留原库快照并测试迁移与回滚。优先扩展可机读的授权契约，而不是增加会放宽权限的语义猜测。
