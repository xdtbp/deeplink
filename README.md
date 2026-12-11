# Deeplink

<p>
  <img alt="license" src="https://img.shields.io/badge/license-MIT-blue.svg" />
  <img alt="platform" src="https://img.shields.io/badge/platform-Android%208.0%2B-3ddc84.svg" />
  <img alt="web" src="https://img.shields.io/badge/Web-React%2018%20%2B%20TypeScript-3178c6.svg" />
</p>

## 简介

Deeplink 是一个面向 Android 的 DS 第三方客户端：轻量 Kotlin WebView 壳 + React 前端。对话、附件、历史、多账号与多端同步都在一个 App 里完成；需要跨设备时再接入配套的中继服务器。

- **第三方项目**：与官方无任何关联；项目名称与图标仅作说明用途，正式分发前请替换为自有素材。
- **配套中继**：<https://github.com/xdtbp/deeplink-relay-server>。中继负责接口转发、账号打通、DS 网页账号托管与多端同步；不接中继也能单独使用本地账号。
- **AI 辅助**：界面、文案与文档大量使用 AI 辅助完成。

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

**界面与交互**

- 侧边栏跟手推开，置顶分组、多选、搜索与定位；上千条会话仍可流畅浏览。
- 浅色 / 深色 / 跟随系统，四档字号，中英双语。
- 提供首次启动的简单引导。

## 结构图

```mermaid
flowchart TB
  subgraph APP["Android App"]
    direction TB
    SHELL["MainActivity / WebView 壳<br/>权限 · 相机 · 文件 · 录音<br/>返回键 · APK 安装 · 安全区"]
    DSE["DsWebEngine<br/>本地 DS 隐藏 WebView"]
    SHELL --- DSE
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

  SHELL <-->|"JS Bridge"| UI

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
| 本地 DS | 官方网页 | 隐藏 WebView 直连官方 |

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
├── ds-app/                      Android 原生壳（Kotlin）
│   └── app/src/main/java/com/dschat/app/
│       ├── MainActivity.kt      WebView、桥、返回键、更新与安装
│       ├── DsWebEngine.kt       本地 DS 隐藏 WebView 与流式对话
│       ├── DsWebLoginActivity.kt  DS 网页登录
│       ├── LocalAccounts.kt     本地账号、DS 列表/详情、余额与用量
│       └── DshAuth.kt           DSH 账号登录
├── scripts/                     构建脚本：前端 → 资源 → APK
├── docs/                        构建、功能、同步协议与截图
├── CHANGELOG.md                 版本记录
└── README.md
```

## 快速开始

1. **下载安装**：到 [GitHub Releases](https://github.com/xdtbp/deeplink/releases) 或 [Gitee Releases](https://gitee.com/xdtbp/deeplink/releases) 下载最新 APK，支持 Android 8.0+。
2. **首次启动**：阅读权限说明与免责声明，按引导登录账号 / 填写 API Key / 导入历史。
3. **开始对话**：登录 DSH 或 DS 网页账号，或在「设置 → 数据管理」填写开放平台 API Key。
4. **可选**：需要多端同步或服务器 DS 账号时，再配置中继。

### 从源码构建

需要 Node.js 22+、pnpm（corepack）、JDK 17+、Android SDK。

```bash
# 1. 前端
cd web
corepack pnpm install
NODE_ENV=production node node_modules/@rspack/cli/bin/rspack.js build -c rspack.config.ts

# 2. 同步到 Android 工程
cd ..
bash scripts/sync-assets.sh

# 3. 构建 APK
cd ds-app
./gradlew assembleDebug
```

产物：`ds-app/app/build/outputs/apk/debug/app-debug.apk`。更完整的签名与 SDK 说明见 [docs/BUILD.md](docs/BUILD.md)。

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

- 建议把 Android System WebView 更新到最新；过低版本缺少部分 CSS `flex gap` 能力，间距会异常。
- DS 网页账号依赖官方网页接口，接口调整、限频或风控可能影响可用性；客户端会尽量给出明确提示（例如“官方重新生成过于频繁”）。
- 本项目按 MIT「按现状」提供，不承诺官方接口长期稳定。

## 许可

本项目以 **MIT** 协议开源，详见 [LICENSE](LICENSE)。

前端部分基于 DeepSeek 官方 `chat-demo`（MIT, Copyright © 2026 DeepSeek）修改，原始许可证保留在 [web/LICENSE](web/LICENSE)，第三方说明见 [NOTICE.md](NOTICE.md)。

### 免责声明

- 本项目为个人学习与自用目的开发的第三方客户端，与官方无任何关联。
- 项目中的产品名称、图标等素材版权归其权利人所有；正式分发前请替换为自有品牌素材。
- 使用账号令牌访问官方接口属于非公开用法，可能随官方策略变化而失效，请自行评估账号风险。
- AI 生成内容仅供参考，请自行甄别。