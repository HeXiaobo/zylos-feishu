# 飞书机器人功能地图

| 功能 | 入口（命令、接口或文件:行号） | 怎么真跑一次 | 正常结果长什么样 | 花钱、发消息或写数据 |
|---|---|---|---|---|
| 机器人事件接收与处理 | `src/index.js:1256`；`handleMessage` | 本地 fixture 调处理器，不启动服务 | 事件路由到 DM/群策略，拒绝路径不外发 | 线上会收发消息；只跑离线 fixture |
| 群准入、@ 与只读群 | `src/index.js:1419-1479`；`src/lib/watch-mentions.js` | `/bin/bash scripts/check-func-map.sh`：完整 `npm test` + `send.js` 只读群拒绝子测 | 被关注人提及路由被动送达；只读群拒绝路径通过 | 空 HOME、空凭据环境；离线 mock/fixture；不连接线上收发 |
| 私聊与 owner 绑定 | `src/index.js:1178-1203`；`src/admin.js` | 完整 `npm test`，包含 owner 离线测试 | owner 识别正确，陌生人按策略拒绝 | 管理命令会写本地配置；不触发管理命令 |
| 收到的富文本附件 | `src/index.js:506`、`:1092`；`src/lib/post-attachments.js` | `node --test test/post-attachments.test.js` | 附件去重、有效文件进入下载器，失败保留文本元信息 | 线上下载/写文件；离线测试用 fixture |
| 回复线程与文本 | `scripts/send.js`；`src/lib/reply-target.js` | 完整 `npm test` 的回复目标与线程 fixture | DM/群消息落在正确 thread | 只跑离线 mock，不发真实消息 |
| 卡片与媒体发送 | `scripts/send.js`；`test/send-card-media.test.js` | 该测试通过隔离子进程和 mock 发送层运行 | Card 2.0 只走一次 mock 发送；错误输入不外发 | 真跑会发消息/上传；离线测试不外发 |
| 主动提及转换 | `src/lib/at-mention.js`；`src/lib/mention.js` | 完整 `npm test` 的提及转换 fixture | 支持的行首提及生成原生 at 节点，代码块/引用保留 | 本地转换；发出后会发消息 |
| C4 收发桥与回执 | `src/lib/c4.js`；`scripts/send.js` | 本地脚本测试 mock C4 子进程 | 接收/发送结果有状态，失败不假报成功 | 真实桥会发消息；跳过 |
| 凭据与日志脱敏 | `src/lib/config.js`；`src/lib/redact.js` | 完整 `npm test` 的脱敏 fixture | 合成凭据输出为脱敏占位 | 本地测试；不输出凭据 |
| 安装升级钩子 | `hooks/post-install.js`、`hooks/post-upgrade.js` | 仅看代码/语法；不执行安装 | 开关关闭时跳过工具安装 | 可能安装工具/写配置；跳过 |

## 最近两周出过的毛病

以下来自合并 PR；`bash scripts/check-func-map.sh` 跑完整离线 `npm test` 与全部 JS 语法，不代表覆盖线上行为。

- #149 富文本帖子中的附件未送达 agent；`test/post-attachments.test.js` 覆盖附件提取、去重和坏输入路径。
- #147 被关注人提及与只读群路由；`test/watch-mentions.test.js` 的路由 fixture 覆盖被动路由和禁止回群。隔离安装后，真实 `send.js` 只读群拒绝子测通过；没有连线上收发。
- #145 自动群提及转换；完整 `npm test` 包含 `at-mention`/`mention` 回归，覆盖离线输入转换。
- #143 Card 2.0 媒体发送；`test/send-card-media.test.js` 用 mock 运行真实 CLI 入口，覆盖发送/回复调用形状。
- #142 卡片模式与 owner 邀请群 allowlist；完整 `npm test` 包含 owner 测试，不能证明线上群 allowlist 配置正确。
- #139 上游精简合并后群成员提及和可复制卡片；完整 `npm test` 覆盖卡片 CLI fixture，不能证明所有线上消息格式。
- #137 旧 Core 缺 assistant ack 兼容；完整 `npm test` 包含 `test/c4.test.js`，只证明本地兼容 fixture。
- 样本反证：`/bin/bash scripts/test-func-map-check.sh` 验证检查器拒绝不存在的仓库路径，并用系统 `/bin/bash` 对照 `C` 与 `en_US.UTF-8` 下变量后接中文标点的写法；完整检查器需在 UTF-8 locale 下运行一次。`test/watch-mentions.test.js` 内的离线 fixture 验证只读群发送被拒绝。
