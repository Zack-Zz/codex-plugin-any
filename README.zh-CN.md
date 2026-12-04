# Codex Plugin Any

[English](README.md) | 简体中文

<img src="plugins/codex/assets/codex-plugin-any.png" width="80" alt="Codex Plugin Any 插件图标" />

在 Claude Code、ZCode 或 Antigravity 里讨论和编排，由本机 Codex 在指定 Git 工作树执行，再由同一宿主验收。公共技能名为 **delegate-to-codex**。Claude 包同时提供上游的审查、rescue、会话导入和可选 Stop 审查命令。

## 安装

公共任务执行器需要 Node.js 18.18 或更高版本、Git、本机可用的 Codex CLI，以及受支持 POSIX 平台上的 Python 3。宿主与 CLI 的真实验证版本以该次 Release 的验收记录为准。

正式版发布后，沿用 **ai-code** 市场安装：

- Claude Code 添加一次 `Zack-Zz/ai-code#main`，刷新市场并安装 `codex-plugin-any@ai-code`。
- ZCode 添加 [ai-code 的 ZCode 市场清单](https://raw.githubusercontent.com/Zack-Zz/ai-code/refs/heads/main/marketplace.json)，在个人市场刷新，搜索 `codex-plugin-any` 并启用。
- Antigravity 使用 [ai-code 仓库](https://github.com/Zack-Zz/ai-code) 下的版本目录 `published/antigravity/codex-plugin-any/<version>/`，或使用[源仓 Release](https://github.com/Zack-Zz/codex-plugin-any/releases) 中的原生安装 ZIP。出现在默认 Marketplace 需要 Google 另行收录。

启用原生工具调用前 Hook，并开启新聊天或重新加载插件。安装了多个委派类插件时，可以明确指定使用 delegate-to-codex。

## 使用与调整

可以直接说“让 Codex 复审 `src/orders/handler.ts`，看看第 3 条修好了没有”。在 Claude Code 中，`/codex-plugin-any:review src/orders/handler.ts` 审单文件，`/codex-plugin-any:review src/orders` 审目录。路径足以开始复审；需要比较特定版本时，可以附上分支或提交。

宿主会逐条核对问题的触发条件、原因、影响和依据。哪一条解释不清，就沿原 Codex 线程继续问。最终由宿主保留原问题编号，把补查中确认或推翻的结论合在一起，说明哪些问题成立、还缺什么证据，以及这对你的决定有什么影响。

说清完整任务并选定文件或目录即可。宿主根据实际任务、当前阶段、只读要求或允许修改的范围，以及有用的前轮答复，为每轮校准、执行、追问和纠偏撰写提示词。顶层 `prompt` 会原样发给 Codex。正式执行前，Codex 至少进行两轮内部只读校准，复述目标和验收条件。未指定访问方式时，Codex 会在这些校准中说明需要交付审查、答复还是修改，以及涉及哪些文件。宿主纠正理解、用反例检验后，直接开始已接受的任务。你不必重复原话、选择访问模式或额外确认插件的权限问题。

Codex 交回“测试通过”时，宿主应逐项查证，必要时沿原线程追问具体用例与断言。最后由当前宿主用自己的语言回答你的原问题，说明证据和未验证项。Codex 原文保留作查证。

先说“让 Codex 在这个工作树复审上次第 2、3 条，告诉我能不能合”，然后说“第 3 条再看一下并发”。要修改时，描述期望结果和目标路径，例如“修复 `src/orders` 中的第 3 条，并验证双请求场景”。宿主沿用当前会话的任务、范围和验收条件。前后台、聊天主动回报和模型认证的实际可用性以安装版本为准。

在目标工作树根目录添加普通 UTF-8 文件 `.codex-plugin-any/workflow.md` 即可修改本项目的派单和验收习惯。例如：

```markdown
---
alignment_rounds: 3
---

## 派单
交给 Codex 时带上需求编号和讨论中选定的方案。
## 验收
涉及状态持久化时，说明刷新页面后会看到什么。
## 答复
沿用上轮问题编号，单列未运行的检查。
```

顶部可选字段 `alignment_rounds` 指定最低校准轮数，默认 2，可以调高。正文可以添加项目特有的问题或调整回复格式。宿主在派单前预览合并后的工作流，并据此撰写每轮提示词；每个 job 保存被采用的快照。执行器不会在已有 `prompt` 后追加工作流。修改项目文件后，新的目标校准读取新版本。为既有结果补证时沿用该次执行的版本。维护 fork 时，也可以修改包内的 `skills/delegate-to-codex/references/workflow.md`。宿主可以在任务说明中补充验收项和相对工作树的路径限制。选定的文件或目录与路径限制说明任务获准的范围，不构成操作系统的访问边界。工作流文字不能扩大该授权范围、发布版本或选择其他会话的任务。

默认直接在原工作树执行。任务报错或取消前，文件可能已经发生修改，取消不会回滚这些修改。直接执行返回 `differences.tracked: false`，实际改动需检查工作树。

只有明确要求隔离时，宿主才设置 `brief.isolatedWorkspace: true`。此时 Codex 在临时副本中修改，成功完成后才把已接受路径范围内的改动应用到原工作树。结果列出实际应用的文件和原文件的恢复路径；失败或取消只报告副本改动，不应用到原工作树。该可选副本不复制 Git 忽略的构建依赖。

执行完成、验收依据和交付确认分别记录。等待超时可继续等待同一个 job。任务结果未知时先核实已有记录，再决定是否重新启动写任务。宿主无法主动唤醒原聊天时，可选择前台等待或在原聊天领取结果。

## 开发与发布

[宿主验证范围](docs/host-support.zh-CN.md) · [两仓开发设计](docs/design/2026-12-03-multi-host-codex-delegation.md) · [维护者发布指南](docs/publishing.zh-CN.md)

## Claude 兼容命令

| 命令 | 用途 |
| --- | --- |
| `/codex-plugin-any:setup` | 检查本机 Codex，启停可选的 Stop 审查。 |
| `/codex-plugin-any:review`、`/codex-plugin-any:adversarial-review` | 按 Git 比较目标进行原生只读审查，或额外给出质疑方向。 |
| `/codex-plugin-any:rescue` | 通过公共流程派单，先校准目标，完成后由 Claude 核查并答复。 |
| `/codex-plugin-any:transfer` | 将当前 Claude 会话通过 Codex 的原生导入能力交接给 Codex。 |
| `/codex-plugin-any:status`、`/codex-plugin-any:result`、`/codex-plugin-any:cancel` | 操作当前会话中明确选定的任务。旧记录仅支持按明确 ID 读取诊断。 |

## 本机 Codex 配置与审批

插件使用本机 Codex CLI 的模型服务与认证。未明确选择时，执行沿用本机 Codex 的模型和思考强度默认设置，原生请求省略 `model` 和 `effort`。审批默认由当前聊天的宿主 Agent 代办（`approvalMode: "host"`），不会另建审批模型。原生 `approvalPolicy`、`approvalsReviewer` 字段仍完全省略，保留 Codex 原生审批策略，不修改宿主或 Codex 全局配置。

可以直接说“这个聊天的审批都问我”“后续用 gpt-6.2-sol”“使用 max 思考强度”或“恢复这个聊天的默认设置”。宿主通过 `preferences` 查询，通过 `configure` 携带 requestId 和 `preferences`，只更新明确选择的字段：`approvalMode`（`"host"` 或 `"user"`）、`model`、`effort`。只修改审批方式不会选择模型或强度；只选择模型或强度时，另一个字段沿用本机设置，除非当前聊天已经明确选择过。`reset: true` 清除聊天覆盖，恢复本机 Codex 的模型和强度默认设置，并将审批方式恢复为 host。设置只影响当前聊天的新任务，单任务的明确 brief 只覆盖对应字段；已有任务保留已绑定设置，包括之前的模型和强度选择。

Codex 请求审批时，同一 worker 进程与 turn 保持等待，任务回执返回 `pendingDecisions`。宿主逐项核对参数、命令、路径、影响和你的原有授权，再通过 `respond` 同意、拒绝或取消该次决定。只有缺少信息、需要范围外授权，或你选择了 user 模式时才询问你。已有答复不会重复追问；宿主不得盲批、永久提升权限或伪造身份与认证。一次回应不等于任务完成，宿主继续 watch；拒绝一次操作后，Codex 仍可能换一种方式继续。

插件默认沿用本机 Codex 权限，不额外指定权限配置或覆盖沙箱。文件访问、联网和审批要求由 Codex 原生设置决定；提示词中的只读要求说明任务意图。只有明确要求使用某个权限配置时，宿主才将 `brief.permissionProfile` 设为已有的 Codex 原生命名配置，也可使用 `:read-only` 等内置名称。权限配置与可选的工作区隔离分别选择。原生审批请求仍由宿主按实际命令、影响和已有授权核对。模型服务拒绝请求时，可通过宿主 setup 命令或本机 Codex 检查登录。前后台行为和原聊天回调仍需按实际安装的宿主版本验证。

要把 Claude 会话记录单独交给 Codex，可使用 `/codex-plugin-any:transfer`。
