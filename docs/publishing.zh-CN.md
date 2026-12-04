# Codex Plugin Any 维护者发布指南

[English](publishing.md) | 简体中文

从本源仓发布 `codex-plugin-any`，再把已验证的正式 Release 登记到共享 `ai-code`
市场。源仓入口是 [Build & publish plugins](../.github/workflows/release.yml)，中央
登记是另一条运行。构建、发布、市场登记和真实宿主验收分别报告。

## 选择产品版本

`plugins/codex/product.json` 是产品身份、版本、宿主和资源白名单的唯一来源。
按 `product_id` 独立选择版本；本仓、市场其他产品和打包工具仓不一起升号。
本产品的 Claude Code、ZCode、Antigravity 包共用一个版本。

准备版本前，对照本产品最近已公开正式 Release 的发行内容。使用已更新的
ai-code checkout 只读检查版本；制品构建仍可固定在旧工具版本：

```sh
python3 /ai-code绝对路径/tooling/plugin_tool.py release version-status --root /codex-plugin-any绝对路径 --plugin codex-plugin-any
```

结果含 `suggested_version`，基线可来自规范标签或市场记录。把基线版本/提交与
真实源仓 Release 核对；预留标签不代表已公开。本地标签缺失或无法核对远端，
不代表首次发布。

| 发行内容与公开状态 | 操作 |
|---|---|
| 尚无已公开正式 Release | 初始正式候选保持 `1.0.0` |
| 内容未变；已有标签但 Release 缺失/draft | 复用预留版本继续发布 |
| 内容未变且已公开；市场未同步 | 保留原 Release，恢复登记 |
| 内容未变且已公开；市场一致 | 跳过新发布，报告核验结果 |
| 发行内容有变化 | 默认在本产品最近正式版上只升一个 patch |
| 候选尚未公开 | Review、修复和重跑检查共用同一候选版本 |

发行内容包括白名单资源、宿主适配/生成内容、公开产品元数据和发行 README。
测试、CI、发行输入以外的维护文档、其他插件、仅改版本号、仅为升号编写的说明
及验收记录维护，不单独构成新版本理由。源码提交/哈希变化本身不充分。保留既有
`0.x` 历史，身份迁移延续原序列。主/次版本、跳号和 preview 需要用户明确指定。
不得移动已有标签或覆盖同版本公开资产。

仅在需要准备版本时，用已更新 ai-code 的
`release prepare-version --root /源仓绝对路径 --plugin codex-plugin-any
--version VERSION --notes-file /private/tmp/notes.md`，先预览，再在授权范围内
加 `--apply`。说明含 `### English`、`### 中文`，不含版本标题。本地辅助命令
不构成 Git、发布或安装授权。

`--version` 可省略，工具采用 `suggested_version`；有变化且已存在未发候选时沿用
该候选。preview 仍需明确选择。

## 验证并交付源码

读取适用的 `AGENTS.md` 和 ai-code 项目发布技能。检查两仓工作区，保留无关本地
改动。项目工作流样板见[使用说明](../README.zh-CN.md)。使用 Python 3.11+，
以及当前 release workflow 指定的 Codex CLI 版本（目前为 `0.173.0`）。从源仓运行：

```sh
npm ci --no-audit --no-fund
npm test
npm run build
npm run test:native
python3 scripts/check-packages.py --tools /固定版本ai-code绝对路径
```

`npm run build` 会调用 Codex 生成协议类型。原生测试需要能创建系统沙箱的机器，
使用空账号目录与仅监听本机的模型 fixture 核对线程、工具执行及限定文件回带。
无法运行的检查须单独说明。

制品打包使用独立、干净的 ai-code checkout，提交必须等于
`plugins/codex/release/toolchain.lock.json`。不要重置维护者有改动的 ai-code 工作区，
也不要只为使用新版版本辅助工具而改锁。中央 `distribution.json` 必须允许该提交。
无真实宿主证据时验收保持 null。复审最终 diff，仅提交推送用户明确授权的文件，
确认本次源仓内容与中央配置分别进入各自 main 后再运行远端流程。首次接通时，
先把 ai-code 工具/版本门禁与来源登记推至中央 main，再运行源仓 build/publish。

## 核对 GitHub 前置条件

通过已授权入口读取线上设置；YAML 不能证明已经配置。核对：

- 两仓 Actions 已开启，当前 workflow 已在 main。
- 源仓 `plugin-release`、中央 `plugin-marketplace` 的分支限制和 required reviewers，
  操作账号能否调度，以及谁能批准待部署作业。
- 将 GitHub App 安装到中央 `Zack-Zz/ai-code`，授予仓库 Actions 读写权限。源仓
  `Zack-Zz/codex-plugin-any` 的仓库级 Actions 变量 `MARKETPLACE_APP_ID` 填 App
  的 General 设置页显示的 **Client ID**。将对应 PEM 存为源仓 `plugin-release`
  环境下的 Actions secret `MARKETPLACE_APP_PRIVATE_KEY`。工作流生成只面向
  `ai-code` 的短期令牌。源仓 `GITHUB_TOKEN` 的授权范围是源仓自身。
- 缺少 Client ID 或私钥时，工作流照常公开 GitHub Release，并跳过自动市场登记。
  运行摘要会列出经验证的手动登记字段。如果两项均已配置，申请令牌或调度失败时，
  通知作业会报告具体失败。
- 中央 `distribution.json` 已登记 `codex-plugin-any`、源仓、`plugins/codex`、三个
  宿主和确切工具提交。

Agent 在用户授权内准备和启动；配置环境审核人时，由有资格的审核人在 GitHub
批准待部署作业，不绕过保护。缺少登录或权限时，报告卡在哪一步，使用正常登录/
设置入口；不在聊天、日志或源码中索取或暴露令牌和私钥。

## 构建、发布与恢复登记

在源仓 main 选择 **Build & publish plugins**，`plugin=codex-plugin-any`。

`runner_mode` 默认 `hosted`，确认 GitHub runner 资源不可用后显式选择 `local`。
源仓准备、发布、通知和中央登记沿用该选择；单独调度中央入口时，其 plan/deploy
同样支持 `runner_mode`。工作流在专用 macOS self-hosted runner 执行真实测试和
打包，GitHub Release、中央市场写入及已配置的环境审批继续经过 Actions。
这里的市场是共享 `ai-code` 插件市场，与 GitHub Actions Marketplace 是两回事。

1. `operation=build` 检查、独立验包并保存可下载 artifacts，不远端写 tag、Release
   或市场。
2. `operation=publish` 执行相同检查，通过 `plugin-release` 创建/复用不可变
   `codex-plugin-any/vVERSION` 标签和 Release，并逐件回读公开附件。
3. 正式 Release 公开后运行受 `plugin-release` 保护的 `notify-marketplace`。GitHub App
   已配置时，该作业调度中央 main 的 **Register external plugin release**。缺配置时，
   运行摘要提供手动登记字段。preview 到公开 Release 为止。
4. 跟进中央只读 plan 和受 `plugin-marketplace` 保护的 deploy。通知仅观察 120 秒，
   源仓运行成功时，市场仍可能 pending；读取中央终态和最终市场记录后再说登记完成。

## 恢复不可用的 runner

选择 `runner_mode=local` 前，先按中央的[runner 配置与恢复指南](https://github.com/Zack-Zz/ai-code/blob/main/docs/release-runners.zh-CN.md)
准备环境。只登记到源仓的 runner 不能执行中央作业：个人账号下两仓须分别注册，
安装目录、runner 配置和工作目录各自独立。使用专用账号或 VM，授权发布以外保持
两端 runner 停止。注册与机器配置另需明确授权，fallback 辅助程序不会代为安装。

先看作业日志和 annotations。测试/构建失败需要修复真实失败；通知查找超时意味着
中央结果未知，要继续查找；等待环境审批时需要审核人处理。这些都不能据此认定
runner 无资源。确认资源不可用后，本产品旧运行仍活跃时先取消并等待终态，
再切换；已到终态则不再取消。不要
并行启动 hosted 与 local 发布。源仓 Release 已公开时，只使用下方原已验证事实
恢复中央登记。runner 恢复不升插件版本、不替换同版资产。上传或部署中断后，先查
标签、附件、回执和中央记录，再决定下一步。

从已更新 ai-code checkout 使用共享辅助程序。默认输出只读 JSON 计划；
`--dispatch` 需要本次构建授权，且只在同一已复核 main SHA 启动 local build，
不会发布：

```sh
python3 /ai-code绝对路径/.github/scripts/release_fallback.py --repo Zack-Zz/codex-plugin-any --run-id OLD_RUN --plugin codex-plugin-any
python3 /ai-code绝对路径/.github/scripts/release_fallback.py --repo Zack-Zz/codex-plugin-any --run-id OLD_RUN --plugin codex-plugin-any --dispatch
```

辅助程序不取消旧作业。自动切换要求旧运行已到终态、有明确 hosted runner
分配失败注释、没有业务测试失败，且 main SHA 未变。main 前进时，复核当前源码
后显式构建其完整 SHA。Local build 成功后，再在用户发布授权内以它的确切
`head_sha` 作为 `expected_sha` 发布：

```sh
gh workflow run release.yml --repo Zack-Zz/codex-plugin-any --ref main -f plugin=codex-plugin-any -f operation=build -f runner_mode=local -f expected_sha=REVIEWED_MAIN_SHA
gh workflow run release.yml --repo Zack-Zz/codex-plugin-any --ref main -f plugin=codex-plugin-any -f operation=publish -f runner_mode=local -f expected_sha=LOCAL_BUILD_HEAD_SHA
```

两条命令依次执行：build 成功后才能运行第二条。main 变化则停止并重新复核，
不能用旧失败自动发布新提交。保留运行链接并跟到终态。

旧版运行名只有 `Build & publish plugins / 构建与发布插件`，未绑定产品，会返回
`manual_review`。即使容量告警属实，也要通过原输入/日志核对产品和源码，再以
`expected_sha` 绑定已审 main SHA 显式构建；辅助程序的 `--plugin` 值不能证明
旧运行属于该产品。

内容已公开则跳过新发版。先核对原发布回执和已有中央运行，再恢复通知或在中央
登记入口提交原已验证的 `plugin`、`version`、`release_id`、`source_sha`、
`bundle_sha256`。与未变 Release 和完整 bundle 核对，不以当前 HEAD 代替，不猜测
字段。`already_deployed` 表示相同事实已核对；`superseded` 表示旧版没有替换最新
指针。同版本字节冲突不能靠移动标签或覆盖资产修复，应按真实内容变化准备新版本。

只有中央资源不可用时，先等待旧登记运行终态，再用原已验证回执字段从中央 main
调度 `runner_mode=local`：

```sh
gh workflow run register-external-release.yml --repo Zack-Zz/ai-code --ref main -f plugin=codex-plugin-any -f version=VERSION -f release_id=RELEASE_ID -f source_sha=SOURCE_SHA -f bundle_sha256=BUNDLE_SHA256 -f runner_mode=local
```

这不重新公开源仓 Release。保留中央环境审批，在替代运行结束后核对最终记录。

在中央仓只读验证最终状态，先取回所需源仓/tag 对象，再运行：

```sh
python3 tooling/plugin_tool.py marketplace check --root /ai-code绝对路径 --source-root https://github.com/Zack-Zz/codex-plugin-any=/codex-plugin-any绝对路径
```

分别报告两仓提交 SHA、版本/标签、构建与发布运行链接、Release 链接、登记结果和
市场核验结果。其他产品版本和公开入口保持原样。安装另需授权。首次真实宿主验收
覆盖前台复审/续问、同一工作树两个聊天、授权写入、失败/取消，以及用户不再发消息
时的主动回报；宿主版本与包哈希单独记录。

下一会话可使用内部接续文本 [publish-handoff.zh-CN.txt](publish-handoff.zh-CN.txt)。
