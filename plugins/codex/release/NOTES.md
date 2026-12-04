# Release notes / 发布说明

## 1.0.5

### English

- Antigravity keeps one Codex connection across alignment, execution, and follow-up turns. Read progress in Antigravity and open the original Desktop conversation after the host confirms delivery and releases the thread.
- The connection is released after confirmed interruption or ten idle minutes between turns. A writer conflict or worker exit before dispatch keeps the accepted alignment available for retry. A turn with an unknown outcome still needs verification before another execution attempt.

### 中文

- Antigravity 在对齐、正式执行和补证期间复用同一个 Codex 连接。任务进行中可在 Antigravity 查看进度，宿主确认交付并释放线程后可打开原 Codex 桌面会话。
- 确认中断或两轮之间空闲满十分钟时释放连接。线程写锁冲突或工作进程在派发前退出时，保留已接受的对齐供重试。执行结果未知时，先核对原任务状态再决定是否重试。

## 1.0.4

### English

- Delegated tasks run in the original worktree and inherit Codex's native file access, networking and approval settings. A temporary editable copy or a named Codex permission profile is available when explicitly requested. Direct edits remain in the worktree if a turn is cancelled or fails.
- The host writes the prompt for each alignment, execution, follow-up and steering turn. The plugin forwards it verbatim.
- Antigravity can reopen the original Codex thread. The next delegation restores native defaults for threads saved with the plugin's old read-only setting. Each host waits for Codex to release the thread before the next round can begin.

### 中文

- 委托默认直接在原工作树执行，沿用 Codex 原生的文件访问、联网和审批设置。明确要求时可使用临时副本或指定已有的 Codex 权限配置。任务取消或失败前的直接修改会留在原工作树。
- 宿主为对齐、执行、追问和中途纠正分别编写提示词，插件原样转发。
- Antigravity 仍可打开原 Codex 线程。使用过插件旧只读设置的线程会在下一次委托时恢复原生默认权限。各宿主都会等 Codex 释放线程后再开始下一轮。

## 1.0.3

### English

- New Antigravity delegations can be reopened in the Codex Desktop sidebar under the original project after the delegated turn ends. The original thread keeps its messages and model settings. Its default title starts with the model reported for the latest completed delegated turn.
- Codex Desktop opens those threads with its built-in read-only profile. Antigravity still runs delegated tools under the selected workspace and network restrictions. No global Codex configuration is required.

#### Update Antigravity to 1.0.3

After `ai-code` publishes 1.0.3, uninstall the previous version, install the fixed 1.0.3 directory, and confirm the installed version.

```sh
agy plugin uninstall codex-plugin-any && \
agy plugin install 'https://github.com/Zack-Zz/ai-code/tree/main/published/antigravity/codex-plugin-any/1.0.3' && \
agy plugin list
```

### 中文

- 新建的 Antigravity 委派在执行结束后，可从 Codex 桌面侧栏的原项目打开。原线程保留消息和模型设置，默认标题开头显示最近一轮已完成委派实际报告的模型。
- Codex 桌面使用内置只读权限打开这些线程。Antigravity 委派执行仍遵守选定的工作区范围与联网限制。无需修改全局 Codex 配置。

#### 将 Antigravity 插件更新到 1.0.3

等 `ai-code` 市场登记 1.0.3 后，先卸载旧版，再从固定版本目录安装，最后确认安装版本。

```sh
agy plugin uninstall codex-plugin-any && \
agy plugin install 'https://github.com/Zack-Zz/ai-code/tree/main/published/antigravity/codex-plugin-any/1.0.3' && \
agy plugin list
```

## 1.0.2

### English

- Added a plugin icon showing the conversation, Codex terminal, and host review. All three installers include the same image. The ZCode marketplace entry, Antigravity logo, Claude directory metadata, and plugin READMEs reference it.
- Cancelling a write keeps its edits in the isolated workspace when Codex finishes during cancellation. A late completion can no longer override a confirmed interruption.

### 中文

- 新增插件图标，用对话气泡、Codex 终端和验收勾表示派单、执行与验收。三个宿主的安装包内均包含同一张图标，ZCode 市场条目、Antigravity 插件标志、Claude 目录元数据及插件说明均已引用。
- 取消写任务时，如果 Codex 恰好完成，修改会保留在隔离目录。已确认中断的任务也会忽略后到的完成通知，保护原工作区。

## 1.0.1

### English

- New tasks from Claude Code, ZCode, and Antigravity inherit the model and reasoning effort configured in local Codex. Specify either setting for a chat or task to override that field. Existing tasks keep their settings and continue on the same Codex thread.
- On macOS, the Codex sandbox grants read access to the system OpenSSL configuration file used at startup by official Node.js binaries. This fixes the native preflight with Node.js 22.

### 中文

- Claude Code、ZCode 和 Antigravity 派出的新任务默认沿用本机 Codex 的模型与思考强度。可以在聊天或任务中单独指定任一项。已开始的任务保留原设置，并继续使用原 Codex 线程。
- 在 macOS 上，Codex 沙箱允许读取官方 Node.js 启动所需的系统 OpenSSL 配置文件，修复了 Node.js 22 的原生环境检查。

## 1.0.0

### English

- Delegate worktree tasks to local Codex from Claude Code, ZCode and Antigravity through a shared, customizable workflow.
- Select a file or directory by path. Reviewers can read the original findings alongside later clarifications, retry evidence checks and explain the corrected findings in the host conversation.
- Describe a complete task with a prompt and selected path. Codex explains the intended review, answer or changes and affected files during two or more internal read-only alignment turns. The host checks that understanding and starts the accepted task without repeated original wording, access mode or a plugin permission confirmation.
- Keep the same worker and turn waiting for approvals, expose `pendingDecisions` and let the current host review each request and `respond`, then continue watching. Retain native approval policy, conversation ownership and scoped writeback; ask the user only for missing information or authority, or in user approval mode.
- Default Codex execution to `gpt-6.2-sol` with effort `max` and `approvalMode: "host"`. Natural-language chat settings use `preferences` and `configure` (including reset), apply to new tasks and allow per-task brief overrides without changing global configuration. The host checks each result criterion before delivering its own answer.
- Route Claude review/rescue/Stop through the same workflow and retain the transcript-import command. Publish stable versions through the shared ai-code marketplace.

### 中文

- 在 Claude Code、ZCode、Antigravity 聊天中委派本机 Codex，通过公共样板和项目工作流调整交接与验收。
- 指定文件或目录即可复审。宿主能一起查看初审和多轮补查记录，逐项核对、纠正并用自己的语言交付。
- 用完整任务说明和目标路径派单。Codex 在至少两轮内部只读校准中说明交付审查、答复还是修改及涉及文件。宿主核对理解后直接开始，不需重复原话、访问模式或确认插件权限。
- 审批期间同一 worker 与 turn 持续等待，通过 `pendingDecisions` 返回请求，由当前宿主逐项核对、`respond` 并继续 watch。保留原生审批策略、会话归属和限定范围写回；仅在缺少信息、需要范围外授权或 user 审批模式下询问用户。
- Codex 默认使用 `gpt-6.2-sol`、思考强度 `max` 和 `approvalMode: "host"`。聊天中的自然语言设置通过 `preferences`、`configure`（含 reset）处理，只影响新任务，允许单任务 brief 覆盖，不改全局配置。宿主逐项验收、补证并用自己的语言交付。
- Claude 审查、rescue 与 Stop 审查经过同一公共工作流，保留原生会话导入，正式版本由 ai-code 共享市场登记。
