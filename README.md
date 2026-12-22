# Deeplink

<p>
  <img alt="license" src="https://img.shields.io/badge/license-MIT-blue.svg" />
  <img alt="platform" src="https://img.shields.io/badge/platform-Android%208.0%2B-3ddc84.svg" />
  <img alt="web" src="https://img.shields.io/badge/Web-React%2018%20%2B%20TypeScript-3178c6.svg" />
</p>

## 简介

Deeplink 是一个面向 Android 的 DS 第三方客户端，基于 **MyGo** 构建（Go 服务 + 内嵌 React WebUI）。对话、附件、历史、多账号、语音识别与多端同步都在一个 App 里完成；需要跨设备时再接入配套的中继服务器。自 **2.0.0** 起项目全面重构到 MyGo。

- **第三方项目**：与官方无任何关联；项目名称与图标仅作说明用途，正式分发前请替换为自有素材。
- **配套中继**：<https://github.com/xdtbp/deeplink-relay-server>。中继负责接口转发、账号打通、DS 网页账号托管与多端同步；不接中继也能单独使用本地账号。
- **AI 辅助**：界面、文案与文档大量使用 AI 辅助完成。
- **旧版迁移**：从旧版本升级时，首次启动会自动迁移历史会话、图片与附件、本地账号与登录令牌、用户设置以及已下载的本地语音识别模型，并清理旧缓存；迁移过程带进度显示且仅执行一次。

> 本仓库自 v1.0.0 起在此更新，旧仓库只保留历史版本存档。

## 核心能力

**对话与搜索**

- 流式输出、停止、继续生成、重新生成。
- 深度思考与正文分开渲染，可折叠；联网搜索的来源、摘要与正文引用角标可查看。
- Markdown、代码高亮、KaTeX、Mermaid；回复底部显示 token 用量与金额估算（仅供参考）。

**账号与数据源**

- 三类数据源：**本地**（本机对话与本地账号）、**中继 API**、**DS 网页账号**（服务器 DS / 本地 DS）。
- 历史、模型、余额按数据源隔离；切换数据源自动拉取对应列表。
- DS 网页账号为官方实时映射，不在本机保存会话副本；本地 DS 通过隐藏 WebView 直连官方。

**语音与输入**

- 本地端侧语音识别，支持中文、中英及多语种模型按需下载；支持“按住说话”、上滑取消与转写，以及对话朗读。
- 外接键盘与主流输入法兼容，支持 Enter 与组合键行为自定义。

**分享与图片**

- 对话分享长图支持 Markdown、公式、表格、代码块、图片与附件、思考摘要、搜索来源和二维码，过长对话提供截断确认。
- 手机模式分享预览浮窗居中并支持上拉展开，平板模式以右侧栏预览，均可通过系统返回键关闭；本地对话支持仅生成图片分享。
- 图片编辑支持画笔标注、裁剪与撤销重做，并修复平板模式下的画笔定位偏移。

**界面与交互**

- 手机与平板双布局：平板模式支持跟手拖拽侧边栏、右侧快捷跳转、页边距与界面缩放设置。
- 长对话与上千条侧边栏会话采用按需渲染与局部更新，滚动、侧边栏开合和快速跳转保持流畅。
- 浅色 / 深色 / 跟随系统，多档字号，中英双语；提供首次启动引导与界面功能指引。
- DS 账号登录页提供返回箭头与「退出」按钮，支持系统返回键取消登录。
- 权限申请、缓存清理与存储分析可在设置中按需完成。

## 结构图

```mermaid
flowchart TB
  subgraph APP["MyGo · Go 服务"]
    direction TB
    SERVER["Go 服务<br/>账号 · 会话 · 文件 · 语音 · 更新"]
    DSE["DS 网页引擎"]
    SERVER --- DSE
  end

  subgraph WEB["Web 前端 · React + Zustand"]
    direction TB
    UI["components<br/>消息 · 输入 · 侧边栏 · 设置 · 引导"]
    SVC["services<br/>状态与业务"]
    CHAT["chat<br/>消息 · 分支 · 版本 · 流式累积"]
    CLIENT["client<br/>数据源适配"]
    API["api<br/>官方接口 · SSE"]
    I18N["i18n<br/>中文 / 英文"]
    UI --> SVC
    SVC --> CHAT
    SVC --> CLIENT
    SVC --> API
    UI --- I18N
  end

  SERVER <-->|"Bridge"| UI

  subgraph LOCAL["本机存储"]
    IDB["IndexedDB<br/>会话 · 草稿 · 设置"]
    FILES["本地文件<br/>附件 · 图片"]
  end

  subgraph REMOTE["远端 / 外部"]
    OFFICIAL["官方 DeepSeek API"]
    DSWEB["DS 网页"]
    RELAY["中继服务器<br/>接口转发 · DS 托管 · 多端同步"]
  end

  SVC --> IDB
  SVC --> FILES
  CLIENT --> OFFICIAL
  CLIENT --> DSWEB
  CLIENT --> RELAY
  DSE <--> DSWEB
```


**数据源**

| 数据源 | 会话存放 | 主要通道 |
| :-- | :-- | :-- |
| 本地 | 本机 IndexedDB | 官方 API / 本地 DSH / API Key |
| 中继 API | 中继服务器 | 中继 `/api/v1/client/*` |
| 服务器 DS | 官方网页 | 中继代理官方网页接口 |
| 本地 DS | 官方网页 | DS 网页引擎直连官方 |

## 目录结构

```text
deeplink_app/
├── web/                         React 18 + TypeScript 前端
│   ├── src/app/                 应用外壳、主题、视口、安全区
│   ├── src/components/          UI：消息、输入、侧边栏、设置、引导…
│   ├── src/services/            状态与业务
│   │   ├── api/                 官方 API、SSE、错误与模型
│   │   ├── chat/                消息、分支、版本、流式累积、持久化
│   │   ├── client/              数据源适配：本地 / 中继 / DS
│   │   ├── markdown/            Markdown、引用与公式
│   │   └── speech/              语音识别与朗读
│   ├── src/i18n/                中文 / 英文
│   └── rspack.config.ts         前端构建配置
├── *.go                         Go 服务：账号、会话、DS、文件、更新…
├── dsnative/                    平台能力集成模块
├── modules/localasr/            端侧语音识别模块
├── native_bridge.js             同步桥接脚本
├── mygo.config.ts               MyGo 构建配置
├── resources/                   应用图标与资源
├── docs/                        构建、功能、同步协议与截图
├── CHANGELOG.md                 版本记录
└── README.md
```


## 快速开始

1. **下载安装**：到 [GitHub Releases](https://github.com/xdtbp/deeplink/releases) 或 [Gitee Releases](https://gitee.com/xdtbp/deeplink/releases) 下载最新 APK，支持 Android 8.0+。
2. **首次启动 / 升级**：如从旧版本升级，首次启动会自动迁移历史数据并显示进度；随后阅读权限说明与免责声明，按引导登录账号 / 填写 API Key / 导入历史。
3. **开始对话**：登录 DSH 或 DS 网页账号，或在「设置 → 数据管理」填写开放平台 API Key。
4. **可选**：需要多端同步或服务器 DS 账号时，再配置中继。

### 从源码构建

需要 Node.js 22+、Go 1.22+、JDK 17+ 与 Android SDK。

```bash
# 安装前端与构建工具依赖
npm install
npm --prefix web install

# 构建 Android 安装包
./node_modules/.bin/mygo build -platform android
```

产物位于 `build/android/deeplink-<version>.apk` 与 `.aab`。更多说明见 [docs/](docs/)。

## 中继服务器（可选）

中继是独立项目：[xdtbp/deeplink-relay-server](https://github.com/xdtbp/deeplink-relay-server)。Node 22+，数据集中在 `data/`。

```bash
# 首次启动会打印管理员账号与随机密码
RELAY_PORT=8443 RELAY_HOST=127.0.0.1 node src/server.mjs
```

在客户端「设置 → 数据管理 → 中继服务器配置」中填写地址与中继密钥；地址带协议、不带结尾斜杠。多台中继时指定一台负责同步，其余只做接口分流。

- **直连**：只填 API Key 时，客户端直接访问官方接口，不经过中继。
- **中继 API**：设备只保存中继令牌，上游 Key 留在中继；对话、文件、语音走同一出口。
- **服务器 DS**：中继托管 DS 网页账号，客户端通过中继读取官方会话。
- **同步**：中继维护 `changes` 与每会话 `rev`，一台设备的改动按游标增量下发，另一台通过 SSE 实时收到。
- **刷新**：侧边栏下拉即为主动回源；中继 API 重新请求服务器列表，DS 账号重新拉取官方历史列表。

## 兼容性

- 仅提供 arm64-v8a 安装包，支持 Android 8.0 及以上。
- 建议把 Android System WebView 更新到最新；过低版本缺少部分 CSS `flex gap` 能力，间距会异常，旧版 WebView 已提供运行时与桥接兜底。
- DS 网页账号依赖官方网页接口，接口调整、限频或风控可能影响可用性；客户端会尽量给出明确提示（例如“官方重新生成过于频繁”）。
- 本项目按 MIT「按现状」提供，不承诺官方接口长期稳定。

## 文档

- [架构说明](docs/ARCHITECTURE.md)
- [功能说明](docs/FEATURES.md)
- [构建指南](docs/BUILD.md)
- [同步协议](docs/SYNC-PROTOCOL.md)
- [故障排查](docs/TROUBLESHOOTING.md)

## 许可

本项目以 **MIT** 协议开源，详见 [LICENSE](LICENSE)。

前端部分基于 DeepSeek 官方 `chat-demo`（MIT, Copyright © 2026 DeepSeek）修改，原始许可证保留在 [web/LICENSE](web/LICENSE)，第三方说明见 [NOTICE.md](NOTICE.md)。

### 免责声明

- 本项目为个人学习与自用目的开发的第三方客户端，与官方无任何关联。
- 项目中的产品名称、图标等素材版权归其权利人所有；正式分发前请替换为自有品牌素材。
- 使用账号令牌访问官方接口属于非公开用法，可能随官方策略变化而失效，请自行评估账号风险。
- AI 生成内容仅供参考，请自行甄别。