# pi-ask-user-x

在 Pi 中把一次询问分成两步：先审查用户策略，再决定是否提问。暂时无法获得答案时，插件会保存待定事项，让 Agent 继续不依赖该决定的工作。用户可以稍后统一处理，原会话会收到决定并确认落实。

支持 Linux / WSL2、Pi Coding Agent 1.5.0 及后续兼容版本，需 Node.js 22.19 或更新版本。数据保存在本机 SQLite，不需要外部服务。

## 安装和开始使用

不要同时启用 `pi-ask-user` 和 `pi-ask-user-x`，两者注册相同的 `ask_user` 工具。先在自己的 Pi 配置中停用原版；本项目不会替你删除它。

```sh
bun install --frozen-lockfile
pi install "$PWD"
```

`pi install` 由你执行，会变更所选 Pi 配置。只想试跑时，可以在一个空目录用独立的 `PI_CODING_AGENT_DIR`，通过 `pi -e /绝对路径/pi-ask-user-x/extension.ts` 加载。未发布 npm 包；不要假定 `npm:pi-ask-user-x` 可用。详见[安装和迁移](docs/guide.md#安装和迁移)。

- `/ask-user pending`：处理本项目待定事项；加 `all` 查看其他项目。
- `/ask-user policy`：管理动态规则、审核候选规则、核对依据。
- `/ask-user mode manual`：等待实际用户回答，不自动选择。
- `/ask-user mode timeout_auto`：默认模式；等待用户，超时后只采用明确且已获授权的推荐，否则登记待定。
- `/ask-user mode auto`：不弹窗；只采用明确且已获授权的推荐，否则登记待定。
- `/ask-user deliver`：在原会话显式重试交付已保存的决定。交付和落实分别记录。

实际询问保持原版界面，支持单选、多选、自由文本和 2–4 个独立问题。例如，Agent 首次调用：

```json
{
  "question": "保留这次演练的本地样本吗？",
  "decisionKey": "fixture-cleanup-dry-run",
  "decisionCategory": "fixture",
  "options": [{ "id": "keep", "title": "保留" }, { "id": "discard", "title": "不保留" }],
  "recommendation": { "optionIds": ["keep"], "reason": "便于复查测试结果" }
}
```

首次返回 `review_required`。只有确实仍需询问时，才携带返回的 `reviewId` 和 `necessityReason` 重试。提供推荐不等于授权；没有推荐是正常情况。单次批准也不会默认变成长期授权。

**授权边界：** Markdown 基础策略优先。新授权必须有可验证的用户依据；普通自然语言无法核实时只记录候选项。自动化要求用户授权与确切问题、选项和推荐匹配。任意自由格式基础策略不会被机器猜测为放行；需要自动化时可采用指南中的精确许可格式。本插件管理询问和决策，不是 shell 或文件操作的安全沙箱。

[使用、配置、接口和维护](docs/guide.md) · [架构](docs/architecture.md) · [验收记录](docs/verification.md) · [更新日志](CHANGELOG.md)

基于 [edlsh/pi-ask-user v0.17.2](https://github.com/edlsh/pi-ask-user/tree/v0.17.2)，提交 `3d6a424ea65f0295ffe402eead3073c001a29468`。保留 Enzo Lucchesi 的版权和 [MIT 许可证](LICENSE)。
