# Deeplink

<p>
  <img alt="license" src="https://img.shields.io/badge/license-MIT-blue.svg" />
  <img alt="platform" src="https://img.shields.io/badge/platform-Android%208.0%2B-3ddc84.svg" />
</p>

## 简介

Deeplink 是一个面向安卓的 DS 第三方客户端，照着官方手机版的交互重做了一遍：对话、附件、历史记录、多端同步都在一个 App 里。它由轻量 WebView 壳加 React 前端组成，原生层只承担窗口、输入法与相机、文件这些系统能力；数据默认落在本机，需要跨设备时再接入配套的中继服务器。简单说，这是一个能自己拿着用、也能自己部署的私人 DS 客户端。

- **第三方项目**：与官方无任何关联，也不代表官方立场；项目名称与图标仅为说明用途，正式分发前请替换为自有素材。
- **配套中继**：本项目与 <https://github.com/xdtbp/deeplink-relay-server> 配套使用，此配套项目为中继服务器，两者共同构成一个私人的 DS 生态——中继负责接口转发、账号打通与多端同步，客户端负责界面与本地数据。同一台中继也可以接 Web 端 `deeplink-web`。
- **大量使用 AI**：界面代码、文案、文档、排错基本都在 AI 辅助下完成，本 README 与下面的架构图也是。请把「能跑通」当作最低标准，涉及账号与数据的改动建议自己复核。

> 本仓库由此前的老仓库迁移而来，自 v1.0.0 起在此更新，老仓库只保留历史版本存档。

## 功能

**对话**

- 流式输出、停止、重新生成、多版本切换、继续生成
- 深度思考可折叠（默认只展示最新部分），支持联网搜索
- Markdown、代码高亮、KaTeX 公式、Mermaid 图表
- 每条回复显示输入输出 token 与金额估算（按官方价格区分高峰 / 空闲，仅供参考）

**输入与附件**

- 拍照、相册多选、本地文件；大图预览与就地圈画标注
- 语音输入（按住说话、上滑取消），走官方 ASR
- 图片压缩：上传前按设置处理，也能批量压缩已保存的聊天图片

**数据与同步**

- 本地 IndexedDB 优先，断网也能翻历史
- 中继多端同步：SSE 实时推送 + 游标拉增量，置顶、删除、改名都会同步
- 「服务器优先模式」按需从服务器拉取聊天记录和附件；「拉取全部对话至本地」一次性把正文与附件落地
- 导入官方导出的历史 ZIP（单条不兼容只跳过），导出分块写入系统「下载」

**界面与移动端**

- 侧边栏跟手推开主界面，置顶分组、多选批量管理，上千条会话也流畅
- 浅色 / 深色 / 跟随系统，四档字号，中英双语
- 返回键逐级关闭弹层，键盘弹出时输入框上移，生成期间后台不中断

<p>
  <img src="docs/images/chat.png" width="200" alt="对话">
  <img src="docs/images/sider.png" width="200" alt="侧边栏">
  <img src="docs/images/settings.png" width="200" alt="设置">
</p>

## 程序结构

```
deeplink/
├── web/                   前端（React 18 + TypeScript + zustand）
│   ├── src/app/           应用外壳、主题、视口与安全区
│   ├── src/components/    界面组件（消息、输入、侧边栏、设置…）
│   ├── src/services/      业务与数据：对话、附件、同步、中继、更新
│   ├── src/i18n/          中英文案
│   └── rspack.config.ts   构建配置
├── ds-app/                安卓原生壳（Kotlin）
│   └── app/src/main/java/com/dschat/app/    MainActivity、原生桥、鉴权
├── scripts/               构建脚本（前端 → 资源 → APK）
├── docs/                  文档与截图
└── CHANGELOG.md           版本记录
```

| 层 | 位置 | 职责 |
| :-- | :-- | :-- |
| 表现层 | `web/src/components` | 消息流、输入框、侧边栏、设置页，纯 React |
| 状态与数据 | `web/src/services` | zustand 状态、Dexie/IndexedDB 持久化、会话与附件模型 |
| 传输层 | `web/src/services/api`、`relay*`、`syncStore` | 直连官方接口，或经中继转发；SSE 解析与增量同步 |
| 原生层 | `ds-app` | WebView 容器、`window.AndroidApp` 桥（相机、文件、录音、通知、返回键、安装 APK） |

前端产物打包进 `ds-app/app/src/main/assets/www`，离线可用；原生壳只提供网页拿不到的能力，业务逻辑全在前端。

## 工作架构（中继参与时）

![中继参与时的工作架构](docs/images/architecture.svg)

- **直连**：只填 API Key 时，客户端直接访问官方接口，不经过中继（图中虚线）。
- **中继**：设备上只存中继令牌，上游 Key 保存在中继；对话、文件、语音都从同一个出口走。
- **同步**：中继维护 `changes` 自增序列与每会话 `rev`，一台设备的改动按游标增量下发，另一台实时收到 SSE；版本冲突返回 409，由客户端裁决。
- **附件**：中继归档原件并签发下载票据，客户端按需取；「拉取全部对话至本地」可一次性把正文与附件都存到本地。
- **不透明**：中继不解析会话内容，payload 对它只是一段 JSON，因此加字段、加消息类型都不用改服务端。

## 快速开始

1. **下载**：到 [Releases](https://github.com/xdtbp/deeplink/releases)（GitHub）或 [Gitee Releases](https://gitee.com/xdtbp/deeplink/releases)（国内推荐）下载最新 APK，支持 Android 8.0 及以上。
2. **首次启动**：先看权限用途与免责声明，同意后进入引导页，可完成权限申请、登录或填 API Key、导入历史。
3. **配置凭证**：登录账号，或在「设置 → 数据管理」填入开放平台 API Key，二者满足其一即可对话。
4. **可选**：需要多端同步就接一台中继，见下一节；不接也能单独用。
5. **从源码构建**：Node 22 + pnpm（前端）、JDK 17 + Android SDK（安卓），`scripts/` 下依次执行 `build-web.sh`、`sync-assets.sh`、`build-apk.sh`，细节见 [docs/BUILD.md](docs/BUILD.md)。

> 界面的间距依赖 CSS `flex gap`，WebView 低于 84（2017–2020 年的出厂版本）时部分间距会消失，建议把「Android System WebView」更新到最新。

## 中继服务器配置指南

中继是独立项目：[xdtbp/deeplink-relay-server](https://github.com/xdtbp/deeplink-relay-server)。Node 22+（用内置 `node:sqlite`，零第三方依赖），数据全在一个 `data/` 目录里，Windows / Linux / macOS 都能跑。

**1. 部署中继**

```bash
# 首次启动会在控制台打印管理员账号与随机密码
RELAY_PORT=8443 RELAY_HOST=127.0.0.1 node src/server.mjs

# Windows 无窗口启动
wscript.exe 启动-无窗口.vbs

# 开机自启（Windows）
node scripts/install-autostart.mjs
```

默认只监听 `127.0.0.1:8443`，公网使用时保持这样，前置一层 Nginx / Caddy 反代并配上 HTTPS，再把对外地址告诉客户端（中继侧更细的安全建议见该仓库的「公网安全配置指南」）。

**2. 在 WebUI 里配置上游**

打开 `http://127.0.0.1:8443`，用控制台打印的管理员账号登录，然后：

- 填上游地址（默认官方 API）与上游 Key；没有 API Key 时也能挂网页版账号
- 需要多设备时按设备签发令牌（设备授权登录也可以）

**3. 客户端接入**

在客户端「设置 → 数据管理 → 同步与附件 → 中继服务器相关」里：

| 设置项 | 作用 |
| :-- | :-- |
| 中继服务器配置 | 填地址（形如 `https://relay.example.com`）与令牌 |
| 同步服务器 | 多台中继时，指定哪一台负责同步；其余只做接口分流 |
| 服务器优先模式 | 开启后按需从服务器拉取聊天记录和附件 |
| 拉取全部对话至本地 | 手动一次性下载全部正文与附件，之后断网可翻 |
| 始终同步最新消息 | 保持长连接，别的设备一改这边就到 |

地址要带协议、不带结尾斜杠；反向代理后一般不用再写 `:8443`。

**4. 接口出口**

「接口设置」页里，网页搜索、文件解析、语音服务可以分别选择走账号、走 API Key 或走某台中继；对话出口跟随模型选择。也可以全部指向同一台中继，省事。

**5. 排错**

- `401 / 403`：令牌不对或已失效，在 WebUI 重新签发后回填。
- 连不上：确认端口放行、协议（HTTP / HTTPS）与地址一致；反代要透传 `Host` 与 `X-Forwarded-Proto`，并关闭响应缓冲，否则流式输出会被攒成一坨。
- 同步能拉不能推：先看「同步服务器」是否选中了这台。
- 提示导出接口不可用：中继版本较旧，客户端会自动退回逐条拉取，升级中继即可。

更多协议细节见 [docs/SYNC-PROTOCOL.md](docs/SYNC-PROTOCOL.md)，中继侧设计见 [docs/relay-design.md](docs/relay-design.md)。

## 许可

本项目以 **MIT** 协议开源，详见 [LICENSE](LICENSE)。

前端部分基于 DeepSeek 官方 `chat-demo`（MIT, Copyright © 2026 DeepSeek）修改，原始许可证保留在 [web/LICENSE](web/LICENSE)，第三方说明见 [NOTICE.md](NOTICE.md)。

### 免责声明

- 本项目为个人学习与自用目的开发的第三方客户端，与官方无任何关联。
- 项目中的产品名称、图标等素材版权归其权利人所有；正式分发前请替换为自有品牌素材，以规避商标风险。
- 使用账号令牌访问官方接口属于非公开用法，可能随官方策略变化而失效，请自行评估账号风险。
- 本项目按 MIT 协议「按现状」提供，不对数据丢失、账号异常等后果承担责任。
- AI 生成内容仅供参考，需自行甄别。
