# Codex Plugin Any 维护者发布指南

[English](publishing.md) | 简体中文

项目工作流与默认样板见[使用说明](../README.zh-CN.md)。产品身份、版本、宿主和资源白名单位于 `plugins/codex/product.json`。打包使用 Python 3.11+；原生协议测试使用 Codex CLI 0.173.0。打包工具固定为 `plugins/codex/release/toolchain.lock.json` 标记的 ai-code 提交。

在源仓运行 `npm ci`、`npm test`、`npm run build`。在支持系统沙箱的终端运行 `npm run test:native`。测试使用空账号目录和仅监听本机的模型 fixture，核对真实线程、沙箱工具调用及限定文件回带。另准备固定版本的 ai-code 干净 checkout，在源仓根运行 `python3 scripts/check-packages.py --tools /绝对路径/ai-code`。没有真实宿主证据时保留 null。用固定工具的 `release prepare-version` 准备版本和双语说明。

在 GitHub 启用 Actions，配置源仓 `plugin-release` 环境。为中央调度安装 GitHub App，给 `Zack-Zz/ai-code` 的 Actions 写权限。配置变量 `MARKETPLACE_APP_ID` 和环境密钥 `MARKETPLACE_APP_PRIVATE_KEY`。先在中央仓登记产品、启用外部登记入口和 `plugin-marketplace` 环境。

在 main 上运行 **Build & publish plugins**。选择 `build` 下载验过的制品，选择 `publish` 创建或复用不可变标签与 Release。正式版在附件回读之后通知中央登记。preview 只发布 Release。查看中央运行链接确认市场结果。通知失败时，先查发布回执与已有中央运行，再重跑通知 job，或在中央登记入口使用原回执补登记。市场更新失败可用同一份未变 Release 恢复；保留原标签和字节。

首次真实宿主验收覆盖前台复审和续问、同一工作树两个聊天、授权范围内修改、失败或取消，以及用户不再发消息时的主动回报。宿主版本与包哈希独立记录，区分构建、发布和原生使用状态。
