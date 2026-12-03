# codex-plugin-any 多宿主委派与插件发布设计

| 项目 | 内容 |
| --- | --- |
| 文档状态 | 2026-12-03 设计复审通过，进入本地实现。分端验证见[宿主验证范围](../host-support.zh-CN.md) |
| 插件源码基线 | `Zack-Zz/codex-plugin-any@db52e28`，源自 OpenAI 的 Claude Code 插件 |
| 市场源码基线 | `Zack-Zz/ai-code@f9cd27b` |
| 首批宿主 | Claude Code、ZCode、Antigravity 的本地工作区 |
| 执行器与市场 | 本机 Codex CLI 的 App Server，现有 `ai-code` 市场 |

## 1. 用户获得什么

用户只与当前宿主聊天。宿主与用户讨论方案、记住决定、组织任务和判断证据。本机 Codex 在指定工作树执行调查、复审、修改和验证。三个宿主共用一份工作流和执行核心，各有独立安装包。开发仓发布版本，市场仓核验并登记正式版。

| 用户连续发出的指令 | 宿主应做什么 | 验收观察点 |
| --- | --- | --- |
| “先讨论列表筛选怎么做。” → “按第二种方案做，只改列表页，刷新后保留筛选。” | 第一轮讨论，第二轮带上选定方案、工作树、范围和刷新用例派单 | Codex 若只回“编译通过”，宿主要补查刷新行为，或指出缺少的实测环境 |
| “只复审上次第 2、3 条，告诉我能不能合。” → “第 3 条再看并发。” → “只修第 3 条。” | 找回两条原文、比较基准和触发条件。前两轮只读。最后一轮根据修复指令校准修改范围 | 保留原编号和原任务。最终分别给出合并依据、第 3 条改动和验证结果 |
| “后台跑完告诉我。” → 用户停止发消息 | 宿主跟踪指定 job，结束后回到原聊天核对结果 | 成功和失败都能主动答复。单独看到任务面板完成只算进程状态可见 |
| 执行中说“第 3 条重点看并发。” | 支持即时追加的宿主把补充送入正在工作的 turn | 同一 thread、同一 turn 的回执及最终证据均体现补充。其他聊天不受影响 |

首个可用版本交付三端的前台派单、验收、完成后续问和经验证的授权修改。后台主动回报、活动轮追加及重开恢复各自有独立能力标记和验收步骤。完整开发覆盖这些阶段，宿主缺失的原生能力要在支持矩阵中准确标出。

能力矩阵随版本记录 `宿主 / 操作系统 / 宿主与 Codex 版本 / 安装包哈希 / 能力 / 结果 / 证据`。能力项包括前台执行、归属与续问、授权可写、静默后台回报、活动追加、重开恢复。结果分别标为待验、实测通过或受限。阶段 A 以前三端新插件均为待验。

## 2. 以什么为迁移基线

现有 Claude 命令经 `codex-rescue` 调用 `codex-companion.mjs`，由 App Server 执行。前台和 detached worker 共用任务执行逻辑。普通持久 task 支持续问，原生 review 使用临时线程。有针对性的多轮复审采用持久只读 task。[派单规则](https://github.com/openai/codex-plugin-cc/blob/db52e28f4d9ded852ab3942cea316258ae4ef346/plugins/codex/commands/rescue.md) · [命令入口](https://github.com/openai/codex-plugin-cc/blob/db52e28f4d9ded852ab3942cea316258ae4ef346/plugins/codex/scripts/codex-companion.mjs) · [Codex 执行器](https://github.com/openai/codex-plugin-cc/blob/db52e28f4d9ded852ab3942cea316258ae4ef346/plugins/codex/scripts/lib/codex.mjs)

| 当前代码或行为 | 开发决策 |
| --- | --- |
| App Server 初始化读取 Claude manifest，客户端身份和 serviceName 带 Claude 名称 | 注入插件版本、宿主身份、资源目录。App Server 的连接、协议、事件解析和进程管理共用。[初始化](https://github.com/openai/codex-plugin-cc/blob/db52e28f4d9ded852ab3942cea316258ae4ef346/plugins/codex/scripts/lib/app-server.mjs) |
| `state.mjs` 按工作树存状态，依赖 `CLAUDE_PLUGIN_DATA` 或系统临时目录。部分显式 job 选择绕过会话过滤 | 新任务采用独立命名空间与统一归属校验。上游已有“另一聊天持 ID 可取消”的测试，作为新旧行为边界。[状态](https://github.com/openai/codex-plugin-cc/blob/db52e28f4d9ded852ab3942cea316258ae4ef346/plugins/codex/scripts/lib/state.mjs) · [任务选择](https://github.com/openai/codex-plugin-cc/blob/db52e28f4d9ded852ab3942cea316258ae4ef346/plugins/codex/scripts/lib/job-control.mjs) · [上游测试](https://github.com/openai/codex-plugin-cc/blob/db52e28f4d9ded852ab3942cea316258ae4ef346/tests/runtime.test.mjs) |
| `--resume-last` 在缺少会话身份时可查询最近线程。同范围存在活动任务时可拒绝 resume | 新工作流按明确的 task 和 thread 定位。完成后续问、活动中补充分别使用不同协议操作。[命令入口](https://github.com/openai/codex-plugin-cc/blob/db52e28f4d9ded852ab3942cea316258ae4ef346/plugins/codex/scripts/codex-companion.mjs) |
| broker 忙时另一连接只可插入 interrupt。部分 RPC 执行路径在 busy 或断连时会改走新进程 | 保留单活动输出流。为 steer 和 interrupt 提供定位到原活动连接的控制通道。[Broker](https://github.com/openai/codex-plugin-cc/blob/db52e28f4d9ded852ab3942cea316258ae4ef346/plugins/codex/scripts/app-server-broker.mjs) · [连接回退](https://github.com/openai/codex-plugin-cc/blob/db52e28f4d9ded852ab3942cea316258ae4ef346/plugins/codex/scripts/lib/codex.mjs) |
| Claude 有 JSONL 导入、Stop 自动审查、SessionEnd 清理和原样转发的命令语义 | 这些入口由 Claude 适配器拥有。新的 Claude 派单入口也经过公共校准和宿主验收。[生命周期](https://github.com/openai/codex-plugin-cc/blob/db52e28f4d9ded852ab3942cea316258ae4ef346/plugins/codex/scripts/session-lifecycle-hook.mjs) · [结果处理](https://github.com/openai/codex-plugin-cc/blob/db52e28f4d9ded852ab3942cea316258ae4ef346/plugins/codex/skills/codex-result-handling/SKILL.md) |

## 3. 产品目录和模块边界

三个安装包从同一产品目录构建。公共运行时和委派规则来自下列共享源码。

```text
codex-plugin-any/
  catalog.json
  plugins/codex/                   保留上游源目录，产品 ID 为 codex-plugin-any
    product.json                   产品身份、版本、支持的宿主、资源白名单
    release.json                   双语发行输入与各宿主验收引用
    release/                       安装说明、版本记录、打包工具锁定文件
    skills/delegate-to-codex/
      SKILL.md                     共用的派单、追问和验收规则
      references/                  工作流样例、交接字段、结果格式
    runtime/
      cli.mjs                      版本化的 JSON 操作入口
      host-context.mjs             原生事件、工作树、一次性调用凭据
      workflow.mjs                 公共/项目说明与快照摘要
      codex/{executor,isolation}.mjs  权限配置、原生协议、快照与差异回带
      jobs/{alignment,selection,task-prompt,engine,store,worker}.mjs  任务归属、去重、控制连接与结果
    adapters/{claude,zcode,antigravity}/
                                   各端模板、入口脚本、钩子与专用资源
    LICENSE
    NOTICE
  tests/                           上游回归、公共契约、宿主契约和打包测试
  .github/workflows/               PR/main 检查与手动发布
  .github/scripts/                 发行回执通知
  docs/design/
```

**公共工作流**规定何时派单、传哪些上下文、证据不足时如何续问。它引用包内统一相对路径的调用说明和入口。各宿主可以在这些路径提供自己的实现。**宿主适配器**取得真实会话和工作树，调用公共 CLI，处理等待与回复。**运行时**接收适配器验证后的调用上下文，持有任务和 Codex 会话。依赖方向始终为宿主入口 → 公共 CLI → 任务及 Codex 模块。

首版使用 Node 脚本，宿主通过原生工具的一行 JSON 请求和一次性 ticket 调用 CLI，结果从标准输出读取。无需另装全局插件服务。增加第四个宿主时，提交宿主模板、上下文绑定、调用入口及能力测试。其任务状态与执行协议沿用公共实现。需要 MCP 的宿主可另外适配传输层。

## 4. 工作流与三端适配

### 4.1 宿主如何派单、收结果

1. **确定任务。** 宿主把当前聊天中的目标、排除项、已选方案和验收要求整理成任务 Prompt。用户派单后即可进入校准。
2. **要求复述。** 首次 `align` 只读。Codex 返回对目标、边界、假设和验收项的理解。宿主读回本轮结果，逐项与原要求核对。
3. **纠正与反例。** 理解偏差由宿主用具体问题在同一线程纠正。宿主再用一个能区分正确与错误实现的反例检验回答。每次关联上一轮的 job 和结果版本。默认至少两轮，项目可在工作流文件顶部用 `alignment_rounds` 增加轮数。遇到已有上下文无法决定的业务取舍才向用户询问。
4. **确认理解后执行。** 普通任务在既有只读校准中描述交付物和涉及的路径。宿主读回最近一次反例回答，核对是否符合 Prompt。调用 start 或 continue 时传路径或任务号和新的请求号即可。新任务目标重新校准。
5. **理解与验收。** 宿主以最初的全部发现为底稿，逐项核实在什么条件下触发、哪处代码导致、谁会受到影响、证据能说明什么。若 Codex 只给出术语或笼统结论，宿主针对缺口在同一线程发 `followup`。答复仍有歧义时继续问。缺少实际环境才可查明的，说明还缺哪项验证。
6. **组织答复。** 通过 `result.reviewHistory` 对照原始审查和各轮澄清，保留原编号，把被推翻的判断改正，同时保留其他仍成立的发现。宿主用自己的语言先回答用户关心的决定，再解释问题的实际表现、依据和影响；调用 `assess` 保存这份判断。有真实送达回执的宿主才做 `ack`。

执行中需要及时纠偏时，宿主用 `watch(afterProgressVersion=0)` 等待该轮第一条公开计划或进度，每次处理后用返回的进度版本继续等待。若执行方向偏离已约定范围，宿主用 `steer(expectedTurnId)` 提醒当轮 Codex。没有公开进度时等待终态或超时。

### 4.2 各端如何接到同一工作流

**维护者可调整的工作流。** 把派单时机、任务交接格式和验收回复样板放在公共 Skill 的 `references/workflow.md`。维护者改一份 Markdown，重新打包即可同时更新三端。项目可在实际工作树根放 `.codex-plugin-any/workflow.md`，补充项目的派单要求、团队用语、验收例子和输出顺序。运行时只在当前工作树内读取有大小上限的普通 UTF-8 文件，拒绝符号链接及越界路径。回执记录哪一版说明参与本次请求；项目正文作为带来源的上下文交给模型。缺少文件时采用包内样板。

| 修改目标 | 调整位置 | 如何验证 |
| --- | --- | --- |
| 三端默认怎么讨论、派单和验收 | 公共 Skill、`references/workflow.md` | 同一组自然语言用例跑三端，比较交接字段和最终答复 |
| 一个项目需要什么测试证据、按什么顺序回复 | 工作树的 `.codex-plugin-any/workflow.md` | 在两个工作树放不同说明，核对每次任务使用的来源和摘要 |
| 宿主调用语法和等待方式 | 对应宿主适配器 | 只回归该宿主的原生入口及公共契约 |

宿主在派单前调用只读 `workflow` 操作取得正文、来源和摘要，据此整理交接。首轮 align 读取并保存当前工作流。目录模式的后续提问、派单和补查沿用该快照，宿主可从结果读取该次执行的依据。公共默认文件为 [workflow.md](../../plugins/codex/skills/delegate-to-codex/references/workflow.md)；本仓的[使用示例](../../README.zh-CN.md)可直接作为项目约定起点。工作流在预览后、首次派单前更新时，以首次校准实际返回的正文为准。

优先级为用户本轮明确要求、项目约定、包内默认样板。项目说明不创建任务、不运行 shell，也不能替用户授予写权限、改变任务归属、启用外部工具或越过发布审批。新校准读取当前项目说明，执行中的修改对已发送请求无效。为既有结果补证沿用原快照。

| 宿主 | 首版接入 | 后台与兼容 |
| --- | --- | --- |
| Claude Code | 原生 manifest、编排 Skill 和旧命令桥接。新入口通过 PreToolUse 绑定本次请求，旧入口保留 SessionStart 导出的 session ID | review、adversarial-review、rescue 和启用后的 Stop 审查由原 Claude 会话走公共流程。transfer 可以独立导入会话。关闭旧聊天只清理它名下的旧资源，迁移测试覆盖新旧状态互不可操作。[Claude 插件规范](https://code.claude.com/docs/en/plugins/manifest-reference) |
| ZCode | `.zcode-plugin/plugin.json`、Skill、`hooks/hooks.json`。Hook 提供 `session_id`、`cwd` 和对应工具调用信息。用一次真实调用验证到 helper 的传值 | 优先验证原生后台子智能体等待指定 job 并把结果交回主聊天。异步 shell hook 的结束与聊天收到结果分别记录。[插件](https://zcode.z.ai/cn/docs/plugin) · [Hooks](https://zcode.z.ai/cn/docs/hooks) · [后台子智能体](https://zcode.z.ai/en/docs/subagents) |
| Antigravity | 根 `plugin.json`、Skill、`hooks.json`。从 Hook 输入取得 `conversationId`、`workspacePaths`。Skill 用自身目录的相对脚本路径。hook 入口按插件根定位 | 先用宿主管理的等待命令做延迟探针，再接真实只读 Codex。记录用户静默时是否回到原聊天、重开后会话是否仍能验证。[插件](https://antigravity.google/docs/build-plugins/) · [Hooks](https://antigravity.google/docs/hooks) |

适配器优先使用宿主可验证的会话传递。只有 Hook 拥有会话时，Hook 在识别到本插件的固定工具调用后，创建与操作、工作树和本次调用绑定的一次性凭据，helper 从私有状态消费。禁止按“当前仓库最后一个活跃聊天”注入身份。桌面探针需证明两个并发聊天互不串单。公共运行时要求可靠归属。Hook 未生效时入口直接退出，不能用最近聊天或最近任务代替。此处隔离面向正常宿主和插件调用，同一 OS 用户下任意程序读取本机文件属于另一种信任模型。

### 4.3 接入新的指挥 Agent

1. 在 `adapters/<host>/` 新增宿主清单与原生钩子。在 `runtime/host-context.mjs` 接入其真实会话 ID、所选工作树及调用改写格式，在 `runtime/cli.mjs` 提供该端的等待方法。会话无法绑定时返回错误。
2. 通过 `product.json` 声明宿主资源。让新入口调用同一个 `delegate-to-codex` 和共享运行时，复用目标校准、纠偏、验收与版本确认。新增的专有命令同样接入该入口。如果 ai-code 打包工具尚未识别该宿主，需一并增加打包和市场清单支持，并更新受信工具版本。
3. 在 `tests/host-delegation.test.mjs` 加入该端真实事件格式，运行“误解→纠正→反例→中途指正→补证→宿主答复”以及另一聊天无法读写该任务的场景。再用该宿主的原生安装包，验证真实聊天能否按样板回复、用户静默时能否自动回到原聊天。

## 5. 运行时接口与数据

三端新入口通过原生工具发送一条带任务 Prompt 的 JSON 请求。PreToolUse 钩子识别插件调用、绑定宿主会话和目标工作树，并签发供本次调用使用的一次性 ticket。用户自行组织的指令和宿主结合聊天上下文整理的 Prompt 都可派单。

### 5.1 身份及持久化

| 标识 | 定义与用途 |
| --- | --- |
| 所有者 | `hostId + conversationId + worktreeRoot`。适配器获取宿主会话，核心验证工作树 realpath，区分同一仓库的不同 worktree。无法证明归属时，不允许读取或控制历史任务。 |
| `taskId` | 一个用户目标，贯穿多轮派单和验收。一个聊天可以有多项任务。宿主可按明确引用定位，多个候选须消歧。 |
| `jobId` | 一次具体执行。完成后续问创建新 job。status、wait、result 可明确指向某次执行。 |
| `threadId`、`turnId` | Codex 上下文及其中一轮。持久任务绑定 thread，job 记录实际 turn。两个 ID 均由 App Server 返回。 |
| `requestId` | 一次逻辑变更请求的去重键。重发同一动作复用该值。同一键配不同正文、权限或目标时返回冲突。 |

建议以文件存储首版状态。每用户私有数据目录下按所有者和任务划分，任务记录保存绑定、各 job 摘要、活动轮、请求摘要、交付状态和结果引用。较大的日志与原始结果按 job 单存。三个宿主另共享按规范工作树索引的写任务占用记录。安装目录只读，重启恢复依赖持久目录。

首版用用户私有数据根下的 state.json 同时登记任务、请求及跨宿主写占用。Python 3 的 POSIX fcntl 锁覆盖完整读改写，进程关闭时由操作系统释放。状态文件在同一目录原子替换。job 结果与事件分文件保存。保存结果后才发布终态。

| 并发窗口 | 原子操作和恢复 |
| --- | --- |
| 两个进程用同一 requestId 同时 start | 在状态事务内按所有者预留请求摘要和唯一 task/job ID，再启动 worker。命中原请求返回原绑定。预留后崩溃也从该绑定恢复。 |
| 两个 continue 同时指向同一 task | 在同一任务记录上校验版本、写入请求与新 job、占住唯一活动位置，持久化后发送 RPC。只有成功占位的 worker 可以发送。 |
| worker 在派发前退出 | 根据已持久化的派发标记终结未发出的任务，释放其匹配的写占用。原请求重试可取得失败原因，其他写任务可以继续。 |
| worker 已退出，Codex 可能仍在执行 | 将“本地 worker 退出”和“服务端 turn 已终结”独立保存。在发送前持久记录尝试，收到回执后记对应 turn。发送结果未知时保留活动位置和写占用，阻止新写或续问，从已知进程与服务端证据恢复。 |

写占用以规范工作树为键，包含 task/job、进程实例和本次占用的唯一代号。只有持有同一代号并核对终态的 worker 或恢复程序才能释放。恢复时仅看 PID、超时或文件年龄均不足以断定任务已停止。旧实例迟到的清理不能删除新实例的占用。

### 5.2 CLI 契约

每个宿主通过原生 Hook 绑定一次调用，公共 CLI 输出带 schema 版本的 JSON。整个协议复用同一所有者和工作树边界。

| 操作 | 输入要点 | 行为 |
| --- | --- | --- |
用户可以指定文件，如“复审 src/orders/handler.ts”，或指定目录，如“复审 src/orders”。宿主通过互斥的 `file`、`directory` 字段发送请求，原生钩子将目标解析为绝对路径。Git 工作树使用相对工作树的文件或目录范围，普通文件夹也可审查。单文件任务按文件身份关联，同目录相邻文件各自定位任务；写回限定为所选文件。后续提问可直接沿用路径。相同路径有多个任务时按目标选择，已知具体任务或答复时可指定 taskId 或 jobId。哈希等摘要为可选信息。

| 操作 | 路径之外的主要输入 | 行为 |
| --- | --- | --- |
| `preferences / configure` | 修改附 requestId、preferences，或 reset=true | 查询或更新当前聊天的新任务设置，不修改全局配置。 |
| `respond` | requestId、taskId、jobId、expectedTurnId、decisionId、decision，可选 answers/content/source | 在原 worker 连接回答等待中的决定，然后继续 watch。 |
| `workflow` | 无 | 返回工作流正文、来源、最低轮数和宿主等待方式。 |
| `align` 首轮 | requestId、prompt，可选 kind、brief.acceptance、brief.paths | Codex 在已有的校准轮中说明要交付审查、回答或修改，以及涉及的文件。宿主核对目标，运行时校验路径范围。 |
| `align` 后续轮 | requestId、question、questionKind | 在原线程纠正和挑战。可用 jobId 指明刚读的回答。 |
| `accept-alignment` | requestId、assessment | 宿主记录为什么认可本轮回答。 |
| `start / continue` | requestId 和目标路径或 taskId | 按已经接受的说明执行。相同请求重试仍指向原 job。 |
| `list / status / wait / watch` | 可选 taskId、jobId、等待时限 | 查看进度，或持续等待选中的轮次。 |
| `steer / cancel` | requestId；追加时附 expectedTurnId 和补充说明 | 使用原连接，明确目标改变时重新校准。 |
| `result / followup` | 补查附 requestId 和 question | 复审的 result 附该次执行到所选轮的 reviewHistory，依次包含轮次、问题、状态和答复；其他已执行任务可用 includeReviewHistory=true 取回。补查失败或取消后可以在同线程用新的 requestId 重试，只读补证不会重新执行原写任务。 |
| `assess` | requestId、review | 宿主逐项记录判断和依据，运行时核对最终答复是否照抄本次执行或任一补查的原文。 |
| `ack` | requestId、delivery、实际发出的 deliveredAnswer | 答复已送达后核对评估中的原句，再记录交付。 |

首次校准和反例提问使用以下业务载荷，每次调用带 `schemaVersion: 1`。宿主在内部维护请求号。

```json
{"schemaVersion":1,"operation":"align","directory":"src/orders","requestId":"orders-1","prompt":"复审第 3 条并发更新问题。指出哪个测试真正覆盖并发写入，给出能否合并的依据。"}
```

```json
{"schemaVersion":1,"operation":"align","directory":"src/orders","requestId":"orders-2","questionKind":"challenge","question":"如果只有串行测试通过，你能证明并发更新正确吗？"}
```

操作回执至少包含 `ok`、`requestId`、本次可用的 task/job/thread/turn 标识、执行状态。失败附机器可判定的错误和可恢复性，例如身份不符、任务忙、活动轮已变、回执未知、执行器不可用。权限不足时给出被阻操作。不存在或无权查看的外部任务不暴露其名称、输出或持有者。

## 6. 权限、竞争与故障恢复

**Codex 原生审批。** 启动、恢复线程和追加执行轮时完全省略 `approvalPolicy`、`approvalsReviewer`，保留原生策略。默认由当前聊天的宿主 Agent 审核，不另建 SOL 审批模型。遇到审批时，同一 worker 进程、连接和 turn 保持等待；`start / wait / watch / status` 返回 `pendingDecisions`。宿主逐项读取 `params`，核对命令、路径、影响与原有授权，合适的直接 `respond`，不反复追问已回答的问题。缺少外部用户信息、需要范围外授权或显式 user 模式时才询问用户。不得盲批、永久提升权限、伪造身份或认证。校准和补查仍只读，修改仍在所选范围的隔离副本执行。

`respond` 携带 `requestId`、`taskId`、`jobId`、`expectedTurnId`、`decisionId`，以及 `decision: "approve" | "decline" | "cancel"`；按原请求需要可附 `answers`、`content`。实际取得用户回答后才可以使用 `source: "user"`，宿主判断不能伪称用户回答。一次响应不等于任务完成，继续 watch 原 job 并处理后续决定；拒绝单次操作后 Codex 可以继续。拒绝与取消该次决定不等同于整个任务成功或终止；任务状态以之后的回执为准。

**当前聊天设置。** Codex 执行默认 `model: "gpt-6.2-sol"`、`effort: "max"`、`approvalMode: "host"`，审批者始终是当前宿主，和执行模型分开。宿主把用户自然语言设置映射为 `preferences` 查询和 `configure` 修改。修改带独立 `requestId` 和 `preferences: {approvalMode: "host" | "user", model, effort}`，仅传需要修改的项；`configure` 带 `reset: true` 恢复默认。设置按宿主与会话隔离，仅影响新任务。任务首次校准时保存设置，单任务明确 `brief.model / brief.effort / brief.approvalMode` 可覆盖；已有任务和活动 turn 不受之后修改影响。user 模式必须取得用户真实回答。以上设置不改全局配置，不扩大任务权限。真实桌面自然语言设置和审批仍需三端验收。

公共运行时拥有带版本的执行配置，声明沙箱模式、文件根、可用工具与 MCP、网络、子进程环境和所需 Codex 认证。对模型服务的认证与允许任务工具使用的凭据分别处理。若无法兑现文件或外部操作边界，返回 `unsupported_scope` 并说明可执行的较小范围。用真实执行器探针核实各支持平台的限制。

新运行时每个活动 job 持有独立的 App Server 与控制 socket，由原 worker 接收输出、steer 和 interrupt，避免不同宿主争用同一服务进程。Claude 的兼容审查和救援命令使用同一公共门禁。完成后的补查沿原 thread 恢复。向活动轮追加或取消必须命中该轮的原连接。通用重试只用于可以安全重复的读操作，已经发送的启动、续问、追加或取消不得在新的 App Server 上自动整段重放。

**限定修改范围。** 允许写整个目标工作树时使用经验证的 workspace-write 配置。只授权部分文件时，优先用可验证的更细粒度限制。否则在隔离副本上执行，保留当前授权输入和未提交改动，仅将授权路径的差异回带。回带前复核目标文件与派单快照一致。遇到路径越界、符号链接越界、冲突或目标文件已被其他工具修改时暂停回带，交付冲突明细。只读与可写能力按宿主和平台分别验收。

**写回与恢复。** 仅在 Codex 正常完成后回带。先在同文件系统检验免覆盖硬链接能力，再逐文件移开原件、核对快照，并用免覆盖安装提交字节。竞争时保留用户文件和恢复引用。若编辑器持有旧文件句柄，成功发布后也保留原 inode 的可定位链接，直至明确清理。遇到中断或失败，只报告隔离差异。

**同一工作树多任务。** 不同聊天可并行读取。参与本插件的写任务在同一真实工作树互斥。遇到已有写任务，返回占用状态或由宿主另选工作树。非插件编辑器和用户仍可改文件，因此结果记录开始/结束基准，不能把用户预先存在的差异算作 Codex 修改。

| 触发条件 | 行为与恢复条件 |
| --- | --- |
| 已完成后追问 | 沿绑定 thread 开新轮次，上一轮基准与当前工作树有变化时带上差异。缺失线程时报告，不默默选择最近任务。 |
| 运行中追加 | broker 将控制请求送到原 App Server，活动输出仍归原 worker。使用 `threadId + expectedTurnId`，回执确认和最终结果体现补充分开验收。明确拒绝且原轮已结束时，可转为下一轮。丢回执先查事件及请求记录，写入型补充不自动重发。[steer 协议](https://learn.chatgpt.com/docs/app-server#steer-an-active-turn) |
| 用户取消、宿主关闭 | 区分取消请求、已确认中断、自然完成和结果未知。仅终止核实属于该任务的进程。检查已产生文件差异。宿主关闭时按其生命周期释放自己的资源，保存未读结果，其他聊天的 worker 继续执行各自的任务。 |
| 后台等待超时、重复通知 | 继续等待原 job，不重启执行。终态结果先持久化。后台回报时宿主先读取、验收再确认交付。通知可重复到达，按 job 和结果版本处理。 |
| worker 退出或宿主重开 | 事件由原 worker 接收并持久化。聊天重开且原 worker 仍持有活动流时，wait 重新读取该 job 的记录。worker 断开后，现有 broker 会释放 socket 归属且没有事件重放。只在已验证的服务端查询能证明该轮终态时补记，其他情况标记结果未知。没有可靠唤醒手段的端提供前台等待或重开领取已有结果。 |
| 旧版升级 | 保留已有 Claude 原生安装和历史存储的解释。新旧任务、broker 路径及写接口隔离。旧 v1 记录只有在会话和工作树都能验证时才可显式接认。 |

执行状态沿 `queued → running → completed / failed / cancelled` 演进，中断意图和结果未知独立保存。宿主验收记录可为证据足够、需要补查或需要用户决定。执行成功但缺少证据时宿主可继续追问。不能因已有 job 终态直接向用户宣告验收通过。

## 7. 包如何构建、安装和升级

建议新公开产品 ID 为 `codex-plugin-any`，依据新产品身份准备首个正式版 `1.0.0`。上游 `codex` 的 1.0.6 是源码基线。独立产品以维护者身份署名，保留上游 Apache-2.0 LICENSE 和 NOTICE。Claude 命令在新产品命名空间提供，保留必要的旧参数和显式 rescue 行为。用户安装文档说明两个插件的名称、入口和迁移方式。现有 `ai-agent-delegation` 可参考其交接与验收场景，本产品自带本机 Codex 执行器。

采用 `ai-code` 的产品 schema 2。`core_skills` 登记 `delegate-to-codex`，三端得到同一份 `SKILL.md`。`resources` 逐文件列出公共运行时、参考文档、提示、schema 和版权文件。`host_resources` 只向对应宿主添加入口、钩子、命令和其他专用文件。两种资源不得覆盖同一目标路径，文件均来自产品目录。不同宿主可把不同源文件映射到同一个约定的包内私有入口，例如 `skills/delegate-to-codex/scripts/invoke.mjs`。公共 Skill 只需描述该入口。脚本通过 Node 显式启动。[产品登记规则](https://github.com/Zack-Zz/ai-code/blob/f9cd27be07a28e21c969625d9529c5e25202f23f/tooling/plugin_tools/registry.py) · [宿主包生成](https://github.com/Zack-Zz/ai-code/blob/f9cd27be07a28e21c969625d9529c5e25202f23f/tooling/plugin_tools/rendering.py)

| 宿主 | 包内入口 | 用户如何获取正式版 |
| --- | --- | --- |
| Claude Code | `.claude-plugin/plugin.json`、Skill、所需 `commands/`、`agents/`、`hooks/hooks.json` | 已添加 ai-code 市场的用户刷新并搜索产品。清单使用源仓 Release 的 archive ZIP 和校验值。 |
| ZCode | `.zcode-plugin/plugin.json`、Skill、`hooks/hooks.json` | 添加 ai-code 根 `marketplace.json` 的完整 URL，刷新后在个人市场搜索。条目提供源仓 ZIP、包内路径和 SHA-256。 |
| Antigravity | 根 `plugin.json`、Skill、所需 `hooks.json` | 从 ai-code 的版本化 Git 子目录或源仓 Release ZIP 安装。默认 Marketplace 的搜索另依赖 Google 合作伙伴收录。[Google 发布规范](https://antigravity.google/docs/build-plugins/#publish-to-the-antigravity-marketplace) |

CI 使用锁定的依赖和明确版本的 Codex CLI 生成协议类型、检查 JS/TS，然后将每个包复制到无源码、无相邻插件的临时目录。核对运行时导入、worker 和 broker 启动路径、提示、schema、哈希及 LICENSE/NOTICE。生产包只需要对应宿主、兼容 Node 和已安装可用的 Codex CLI。Node 下限先沿用上游声明，以声明下限和主要 CI 版本分别跑包外启动测试。本机缺 Codex、登录或所需协议时输出具体原因。各平台和宿主版本的支持以实际验收记录为准。

## 8. 两个仓库怎样发布到同一个市场

**版本的唯一来源在开发仓，市场的唯一写入者在 ai-code。** 开发仓不维护第二份公开市场。中央仓的本地 `catalog.json` 继续只登记本仓产品。拟扩展 `distribution.json` 的配置版本，以 `external_sources` 把产品 ID 绑定到受信的源仓、产品路径和允许的宿主。检查本地、外部及已退役 ID 的冲突。已有同仓记录、正式入口和历史附件继续有效。[现有本地 catalog](https://github.com/Zack-Zz/ai-code/blob/f9cd27be07a28e21c969625d9529c5e25202f23f/tooling/plugin_tools/registry.py#L353-L375) · [现有单仓约束](https://github.com/Zack-Zz/ai-code/blob/f9cd27be07a28e21c969625d9529c5e25202f23f/tooling/plugin_tools/distribution.py#L592-L601)

### 8.1 一次发版的顺序

```mermaid
flowchart TD
    source["源仓公开正式 Release · S"] -->|通知| plan["ai-code 核验制品、生成计划 · B"]
    plan --> stage["写固定安装目录和暂存回执 · D"]
    stage --> catalog["更新正式记录和市场清单 · C"]
    catalog --> readback["回读成功，报告已登记"]
    stage -. 清单写入失败 .-> recover["保留旧入口，核验暂存回执"]
    recover -->|按最新市场基准重算计划| plan
```

**可重建的工具版本。** 在源产品的 `release/toolchain.lock.json` 固定 ai-code 打包工具的完整提交，以公共资源登记该文件，使冻结源码、安装包与验证回执绑定到同一工具版本。源仓据此选取工具。中央的受信配置独立列出允许使用的 ai-code 工具提交，市场计划、暂存回执和正式记录均绑定实际提交。中央只读验证时用该受信版本重建完整 bundle 与各宿主安装包，写市场使用当前受信控制程序。升级打包工具时先登记新提交，再切换生产端，保留对旧记录的验证。回归中用两版会生成不同字节的工具验证旧版历史仍然可读。[整包重算](https://github.com/Zack-Zz/ai-code/blob/f9cd27be07a28e21c969625d9529c5e25202f23f/tooling/plugin_tools/release/core.py#L132-L139) · [历史安装包重算](https://github.com/Zack-Zz/ai-code/blob/f9cd27be07a28e21c969625d9529c5e25202f23f/tooling/plugin_tools/markets.py#L365-L382)

1. 源仓 `main` 提供 **Build & publish plugins / 构建与发布插件**，只接受 `plugin` 和 `operation=build|publish`。按完整提交 SHA 固定 ai-code 构建/发布工具，在独立 checkout 检查冻结源码。运行原测试、三端构建、可信源码独立复验，归档 release bundle、三端 installer、开发下载包、`release.json`、双语说明和 SHA256SUMS。临时制品不跟踪入 Git。
2. `build` 到 Actions artifacts 为止。`publish` 在 `plugin-release` 环境创建或复用不可变 `<id>/v<version>`，逐件回读附件后公开 Release。preview 公开为 Prerelease。只有已核验的 stable Release 才进入通知作业。同版公开字节不同需新版本。[现有发布入口](https://github.com/Zack-Zz/ai-code/blob/f9cd27be07a28e21c969625d9529c5e25202f23f/.github/workflows/release.yml)
3. 源仓独立作业调用 ai-code 的 `register-external-release.yml`，向 `main` 发 `workflow_dispatch`。用仅安装于目标仓的 GitHub App 签发短期令牌，使用目标仓的 Actions 写权限。源仓自身的 `GITHUB_TOKEN` 仅覆盖源仓。App 凭据由受保护作业管理。用于写市场内容的 `contents: write` 只在受保护的中央部署作业使用。[GitHub token](https://docs.github.com/en/actions/concepts/security/github_token) · [GitHub 调度 API](https://docs.github.com/en/rest/actions/workflows?apiVersion=2026-03-10#create-a-workflow-dispatch-event)
4. 中央只读 plan 从本仓配置解析来源，自行核对 Release ID、标签、源仓提交、真实附件和安装闭包。计划绑定 `ai-code/main` 的基准 SHA 与计划哈希。新输入的 URL、脚本和分支不能选择市场写入目的地。在有写权限的步骤只运行 ai-code 的可信代码，外部产品内容作为输入。
5. `plugin-marketplace` 环境按经过核验的计划部署。先写 Antigravity 固定安装目录和暂存回执，回读目录，再提交正式市场清单、发布记录和指针。第二次回读成功后，任务汇总给出正式市场提交。已配置环境审批时等待审批。[现有市场工作流](https://github.com/Zack-Zz/ai-code/blob/f9cd27be07a28e21c969625d9529c5e25202f23f/.github/workflows/marketplace.yml) · [现有两阶段写入](https://github.com/Zack-Zz/ai-code/blob/f9cd27be07a28e21c969625d9529c5e25202f23f/.github/scripts/deploy_marketplace.py#L420-L478)

### 8.2 通知、状态与归属

| 通知或回执字段 | 来源和校验 |
| --- | --- |
| `plugin`、`version` | 源仓 product。中央据此查配置、推导规范 tag，核对当前产品 ID 所有者。 |
| `release_id`、`source_sha` | 源仓公开 Release 的 ID 和冻结提交。中央按登记的仓库查 Release、解析 tag，验证源码在该仓 main 可达。 |
| `bundle_sha256` | 源仓回读完整 bundle 后计算。中央再次读取公开 bundle 和独立 installer，从冻结源码复验并逐项比对。 |
| 中央 `workflow_run_id`、`html_url` | 固定 GitHub REST API 版本 `2026-03-10`。源仓保存中央运行链接。HTTP 200 表示 GitHub 创建了运行。 |
| 最终登记结果 | 中央记录产品、版本、Release ID、源仓提交、分发提交、市场提交与结果。源仓摘要可区分已发版、登记中、登记失败、已登记。审批等待或观察超时保留中央链接。 |

幂等按“来源仓库、产品 ID、版本”定位，并比对 Release ID、冻结提交和内容哈希。GitHub run ID 只用于跟踪一次执行。中央已有更高正式版本时保留新指针，旧通知显示已被更新版本取代。同一版本已经登记且所有公开事实一致时返回 `already_deployed`。

新记录保留 `repository` 作为源仓，并在新 schema 明确记录市场仓。旧记录按源码和市场同仓读取。源码提交 **S** 在来源仓校验。市场计划基准 **B**、包含固定安装字节的分发提交 **D**、正式清单提交 **C** 在 ai-code 校验。C 写入后才产生，因此由部署回执记 C。跨仓实现需去除对 S 与 B 做同一 Git 祖先比较的假设。重放原始计划时使用 B 中的配置与来源绑定，当前写入仍要核对当前登记权限。[源码与安装目录核验](https://github.com/Zack-Zz/ai-code/blob/f9cd27be07a28e21c969625d9529c5e25202f23f/tooling/plugin_tools/markets.py#L325-L384) · [暂存回执重放](https://github.com/Zack-Zz/ai-code/blob/f9cd27be07a28e21c969625d9529c5e25202f23f/tooling/plugin_tools/markets.py#L404-L424)

### 8.3 市场失败时怎样恢复

| 失败位置 | 谁重试、从哪里恢复 | 完成判据 |
| --- | --- | --- |
| 通知限流、临时错误、响应丢失 | 源仓先查已拿到的中央 run ID 或公开记录。确需补发时使用同一回执，仅重试通知，按 Retry-After 有限退避。鉴权错误先修权限。 | 中央运行可定位。重复通知收敛到同一个版本记录。 |
| 中央计划过期、B 已变化 | 中央基于最新 main 从头重新生成计划并通过对应保护。可信工作流升级时，从当前 main 新建登记运行。 | 新计划哈希与写入时基准一致。 |
| 多个产品同时发布、通知乱序 | 内外部发布共用中央部署并发组。使用 `queue: max` 和关闭运行中取消。被取消的排队任务仍可按原 Release 补登记。按版本比较拒绝倒退。[Actions 队列](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency) | 其他产品条目完好，同一产品最新正式版仍可搜索。 |
| D 已写，C 未完成 | 中央读取 `published/staged/<id>/<version>.json`，复核原配置、计划、Release、与已落地目录字节。基于当前 main 重新计划，继续写正式清单，消费该版本回执。 | 原入口在 C 产生前可用，成功后公开记录指向已核验的安装字节。 |
| C 可能已写，最后回读超时 | 中央先读取正式记录、当前索引、原生市场条目和固定目录。匹配则返回已登记。仅有暂存回执则走上一行。 | 公开事实一致才报告市场完成。 |
| 来源不符、tag 移动、同版本异字节或回执损坏 | 停止自动重试。维护者定位来源或回执冲突。真正改变公开制品时从源仓发布新版本。 | 不覆盖不可变附件、不移动旧标签、不强推市场。 |

维护者可在 ai-code 的 **Register external plugin release** 手工提交同一组通知字段。公开 Release 成功、中央市场更新成功、用户实际搜索/安装成功是三个可单独确认的结果。

## 9. 两仓实施文件清单

下表列出两个仓库各自的实施范围。

| codex-plugin-any 的文件 | 工作内容 |
| --- | --- |
| `catalog.json`、`plugins/codex/{product.json,release.json,release/}` | 建立产品、白名单、双语输入、打包工具锁定文件、真实验收引用及独立发布身份。 |
| 现有 `plugins/codex/` 内新增 `runtime/`、`skills/`、`adapters/` | 按第 2–6 节迁移。保留上游版权与重要回归，现有 Claude 市场和 README 明确指向新的分发方式。 |
| `package.json`、`package-lock.json`、`scripts/bump-version.mjs`、`tsconfig.app-server.json` | 移除第二套版本来源，调整冻结版本与类型生成路径，保持本地项目测试入口。 |
| `.github/workflows/pull-request-ci.yml`、新增 `.github/workflows/release.yml` | PR/main 公共门禁。主分支提供 build/publish，使用固定版本的中央工具。 |
| 新增 `.github/scripts/notify_marketplace.py`、`tests/release-contract.test.mjs` | 传递已核验回执，记录中央运行链接，覆盖 preview、重复通知和断线。 |
| `tests/runtime.test.mjs`、`tests/fake-codex-fixture.mjs`、宿主/打包契约测试、两种语言的 README 与发行指引 | 将当前行为、新行为和真实宿主能力分别验证，提供可安装和可搜索的入口。 |

| ai-code 的文件 | 工作内容 |
| --- | --- |
| `distribution.json` | 新配置版本增加 external_sources。产品 ID 的来源、允许宿主及历史归属纳入校验和计划。 |
| 新增 `.github/workflows/register-external-release.yml`。调整 `.github/workflows/marketplace.yml`、`.github/workflows/ci.yml` | 接已登记源仓通知与人工补登记。统一 plan/deploy 路径及并发组。CI 为历史核验提供匹配来源的只读 Git 对象。 |
| `.github/scripts/deploy_marketplace.py` | 源仓客户端读取 tag/Release/附件，市场客户端管理市场基准、D、C 和回读。默认的 GitWriter 目的地需要显式绑定 ai-code。 |
| `tooling/plugin_tools/distribution.py`、`markets.py`、`cli.py` | 调整来源校验、计划/记录兼容、所有权、已部署判断、旧计划重放及本地 marketplace check。缺少外部历史时提示具体源仓与 SHA。 |
| `tests/test_marketplace_workflow.py`、`tests/test_marketplace_deploy.py`、`tests/tooling/test_distribution.py`、`tests/tooling/test_public_markets.py` | 使用两个历史独立的临时仓库覆盖登记、两次写入、并发、重复通知、回执丢失和旧同仓记录。 |
| `docs/publishing{,.zh-CN}.md`、`docs/installation{,.zh-CN}.md` | 记录跨仓登记与补登记，以及 Claude/ZCode 搜索、Antigravity 安装和官方收录差异。 |

市场原生清单、`published/index.json`、逐版公开记录、`published/marketplaces.lock.json` 与 `published/antigravity/<id>/<version>/` 由正式工作流生成。中央 `release.yml` 的本仓产品列表继续只处理 ai-code 自有插件。GitHub App、Actions 启用状态、两个保护环境及凭据配置列为首次联调的外部前提。

## 10. 分阶段交付与验收

| 阶段 | 交付 | 退出条件 |
| --- | --- | --- |
| A. 宿主探针 | 三端分别从原生入口调用延迟返回唯一标记的 helper，核对身份、工作树、前台回执与后台回报 | 每端记录原生版本、两聊天归属、用户静默期间是否回报。后台不成立时明确前台能力。 |
| B. 公共运行时和迁移 | 先为归属、sandbox、持久线程和并发写回归补失败用例，再逐步抽取上游代码 | fake Codex 回归通过，新旧会话与存储互不干扰，安装包脱离源码可运行。 |
| C. 三端首版工作流 | 讨论转实施、指定编号复审、缺证据续问、显式转可写 | 每端在真实只读任务和临时可写工作树上完成第 1 节的连续指令。 |
| D. 后台与活动轮控制 | 后台回报、重开领取、steer、取消和不明回执恢复 | 在每个声明支持的宿主做桌面实测。即时追加保留 turn，重试无重复修改。 |
| E. 跨仓发布，可与 B/C 并行 | 先验证中央登记与恢复，再接入源仓通知与三端打包 | 两仓本地失败注入通过，GitHub build 制品可复验。正式发布授权后才执行远端 publish、市场回读与原生搜索/安装。 |

| 用例 | 最小验证环境 | 通过条件 |
| --- | --- | --- |
| T01 派单与同线程续问 | fake Codex。三端桌面 + 本机 Codex | 证据不足会续问。同 thread、新 job/turn。宿主最终回答原问题。 |
| T02 同仓不同聊天和多工作树 | 两个聊天、两个 worktree、已知对方 jobId | 读、等待、续问、追加、取消全部检查归属。关闭 A 后 B 持续工作。 |
| T03 只读转定向实施 | 临时工作树，包括用户已有改动 | 只读轮无写入。新授权只影响目标范围。原有改动保留，未授权 Git/远端动作受限。 |
| T04 同时写与失败恢复 | 两个宿主、两个 worker，分别注入请求预留后、RPC 发出后和终态落盘前的崩溃 | 同一工作树只有一个插件写任务。重复 start 只得到原绑定，并发 continue 只有一方占位。旧 turn 未知时保留写占用，旧实例不能释放新占用。 |
| T05 后台与取消 | 延迟成功、失败、超时、重复通知、用户取消及重开 | 终态与交付确认分开。取消时交代已改内容。只有用户静默时原聊天确实回复才标记支持主动回报。 |
| T06 活动追加竞态 | fake Codex 注入错 turn、刚完成、回执丢失。真实只读任务 | 回执及最终结果可绑定目标轮。补充不串会话、不升级沙箱、不重复执行写操作。 |
| T07 包完整性与兼容 | 三个空安装目录、三端原生加载、上游兼容用例 | 公共字节相同，宿主专用资源正确，脚本不依赖 checkout。新 Skill 和显式旧操作各走正确路径。 |
| T08 两仓登记与恢复 | 两个历史独立的 Git 仓，模拟 GitHub Release/API | 中央升级打包工具后仍能登记旧工具的制品、恢复 D 后故障并校验历史。重复或乱序通知无倒退，C 后丢回执可读回，同版本改字节会被拒绝。 |
| T09 公开发现与安装 | 获授权后的真实 GitHub/原生市场与干净测试配置 | Release 附件、三端安装版本、中央记录一致。Claude/ZCode 一次添加市场后可搜索，Antigravity 版本目录可安装。官方收录另存证据。 |

开发每一阶段记录源码 SHA、包哈希、宿主/CLI 版本、工作树基准、测试方式、实测结果及未验证项。此前针对上游的 16 项定向测试和协议检查仅作为迁移基线。本文不将它们计入新插件的验收结果。公开 README、安装说明和发行说明提供中英双语，内部设计使用中文。

三端分别用“先答错范围、纠正后再挑战、执行仅称测试通过、补证后交付宿主结论”的回归检验公共协议。桌面自然语言模型是否按指引准确识别语义仍独立验收。

## 11. 评审与开工条件

- **产品与兼容。** 核定三端均由宿主编排、Codex 执行，确认独立产品 ID 和 Claude 显式旧入口的迁移方式。
- **权限与隔离。** 核定可信会话传递、写授权、同工作树并发、回执未知的处理。桌面身份探针和限制写入的测试是开放相应能力的前置条件。
- **分发与恢复。** 核定两个仓库独立发布职责、中央市场的写权限、来源登记与 D/C 两阶段恢复。产品发布、市场更新和官方收录分别验收。
- **开发状态。** 用户授权本轮复核通过后直接开发。已按 A–E 阶段开展两仓本地实现。实现、Git 交付、实际发布和宿主安装分别按对应授权执行。
