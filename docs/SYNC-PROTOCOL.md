# 同步协议约定（客户端 ↔ 中继）

> 本文是客户端与服务端对齐用的契约。客户端已按此实现，服务端未实现的部分客户端自动降级，不会坏。
> 关键原则：**能抄写就别让客户端推，推是兜底。**

## 1. 同步服务器

客户端在「设置 → 数据管理 → 同步服务器」里从已配置的中继中选一台，默认选配置里的第一台。

- 配置键：`chat-demo:relay` 里的 `syncServerId`
- 只有这台参与同步；其它中继仅做接口分流
- 用户切到另一台后，下次同步只对新的那台生效

## 2. 抄写（chatMirror）

### 能力声明

服务端在 `GET /api/v1/relay/info` 的 `capabilities` 里加：

```json
{ "chatMirror": true }
```

没有这个标志，客户端认为服务端不会抄写，继续走手动上传（现有行为）。

### 抄写怎么做

客户端在**每个聊天请求**的 query 里带会话 id（不要用自定义请求头——不在服务端 CORS allow-headers 里会直接让整个请求预检失败）：

```http
POST /api/v1/proxy/anthropic/v1/messages?session_id=ab6b449d-480c-4d78-87b5-c766cf60d6a6
Content-Type: application/json
x-relay-token: shr_xxx
```

标题同样走 query：`&session_title=<urlencoded>`（可选）。

服务端在代理该请求时，把「本轮 user 消息 + 完整 assistant 回复」按会话 id 抄写到 sync 存储：

- `id` = query 里的 `session_id`
- `updatedAt` = 本轮结束时间
- `payload` = 与服务端现有 `PUT /api/v1/sync/sessions/:id` 的 payload 同构（会话 JSON）
- 抄写产生的变更要走 `changes` 序列，让其它设备能拉到

### 客户端行为

| 情况 | 客户端 |
| --- | --- |
| `chatMirror` 存在 **且** 聊天接口走的就是这台同步服务器 | **不 push**，只 pull；删除仍单独上报 |
| `chatMirror` 不存在 | 照旧双向 push（防止服务端没实现导致丢数据） |
| 聊天接口走的是别处（账号/直连/另一台中继） | 照旧 push |

## 3. 删除

### 立即上报

用户删除会话时，客户端立刻调用：

```http
DELETE /api/v1/sync/sessions/:id
{ "baseRev": 3 }
```

- 成功 → 本地立即删除
- 失败（断网 / 服务端不可用）→ **不删本地数据**，只打标记 `pendingDelete`

### 离线标记

- 存储：`localStorage["chat-demo:pending-delete"] = ["<sessionId>", ...]`
- UI：会话标题加删除线，右上角 `<Hint>` 说明：
  > 暂时无法连接同步服务器，当前仅标记为删除，下次同步时将会上报服务器
- 三点菜单里出现「撤销删除」（只对被标记的会话显示），点击清除标记并恢复

### 下次同步

同步开始时先把 `pending-delete` 里的 id 逐个 `DELETE`：

- 成功 → 从标记列表移除，并真正删除本地数据
- 仍失败 → 保留标记，等下次

### 服务端语义（回收站）

- `DELETE` 不物理删除，而是 `deleted=true` + `deletedAt`
- 保留时长由服务端「数据保留策略」决定（1 天 / 7 天 / 14 天 / 1 个月）
- 期间可在 WebUI 恢复：把 `deleted` 置回 false，`changes` 里出现 `deleted: false` 的变更，客户端据此恢复本地
- 超过保留期或被「彻底删除」：从 `changes` 中消失（客户端不再收到该 id）

## 4. 冲突规则

**删除优先于更新。** 这是硬规则，避免「A 设备删了，B 设备一同步又把它传回去」。

同步时对每条远端变更：

| 远端状态 | 本地有 | 本地无 |
| --- | --- | --- |
| `deleted: true` | **删本地**，不看本地是否更新 | 忽略（本来就没有） |
| `deleted: false`，`updatedAt` 更新 | 覆盖本地 | 写入本地 |
| `deleted: false`，本地更新 | 本地推上去（走 LWW） | — |

本地侧同理：本地已标记删除的会话，**不参与 push**，只等 DELETE 成功。

## 5. 附件

附件不进独立通道。会话 payload 里每条消息的 `files[]` 已经带 `storageId`（中继归档 id），所以：

- 会话同步 = 附件元数据同步
- 换设备后，`MessageFile` 用 `storageId` 现场换票据 URL（已实现，见 `services/relayFiles.ts`）
- 原文件由服务端 `/api/v1/files/originals` 保存，保留策略与聊天数据一致

## 6. 存储占用统计（storage-accounting-v1）

客户端展示服务器占用只认一个接口：

```http
GET /api/v1/storage
x-relay-token: shr_xxx
```

返回结构见服务端 `docs/STORAGE-RULE.md`。要点：

- `rule` 必须是 `storage-accounting-v1`、`units` 必须是 `bytes`，否则客户端判定版本不匹配
- `scope=global`（管理员）或 `scope=self`（普通用户）；blobs 是共享物理目录，响应里会标注
- `totalLive = chat.payloadBytes + attachments.physicalBytes`，**不含备份**；`totalWithBackups` 单列
- 附件用物理文件字节（sha256 去重），不是 `app_files.size` 的逻辑累加
- 服务端没有该接口（404）时客户端显示"不支持统一口径"，不回退到旧 `sync/state.bytes`

## 7. 实时变更（SSE）与置顶

### SSE

```http
GET /api/v1/sync/stream
x-relay-token: shr_xxx
Accept: text/event-stream
```

服务端返回：

```
: connected

event: change
data: {"id":"...","rev":3,"updatedAt":1750000000000,"deleted":false,"cursor":42}

: ping
```

约定：

- 只推本用户；只推「有变化」和最小元数据，不推正文
- 没有历史回放：断线期间的变更靠重连后补一次 `sync`
- 25s 心跳；客户端断线按 1s→30s 指数退避，回前台立即重连
- 客户端不用 `EventSource`（不能带 `x-relay-token`），用 fetch 流解析

### 置顶

```http
PATCH /web/chats/:id/pin
Content-Type: application/json
x-relay-token: shr_xxx

{ "pinned": true }
```

- `GET /api/v1/sync/index` 返回 `pinned`，并按 `pinned DESC, updated_at DESC` 排序
- `pinned` 不参与 `rev`，也不触发 SSE；其他设备下次索引同步时看到
- 客户端本地立即更新，再上报；失败不回滚

## 8. 服务端待实现清单（给服务端）

1. `capabilities.chatMirror` 标志
2. 代理聊天时按 query 里的 `session_id` 抄写会话，写进 sync 序列
3. `DELETE` 改为软删除（回收站 + `deletedAt`），保留策略可配
4. WebUI 的回收站：列表 / 恢复 / 彻底删除
5. `GET /api/v1/sync/state` 增加回收站计数（已存在 `deleted` 字段即可）

客户端已全部按上述实现，缺哪项就自动退回旧行为。


## 服务端 CORS 头补全（必须）

WebView 页面 origin 是 `https://appassets.androidplatform.net`，以下客户端请求头会触发 CORS 预检，但**当前服务端 `Access-Control-Allow-Headers` 没有列出它们**，导致请求被浏览器直接拦掉（客户端报 `Failed to fetch`，服务端根本收不到请求）：

| 头 | 用途 | 状态 |
|---|---|---|
| `x-relay-stream-id` | 流式续推（服务端 `proxy.mjs` 已读取） | 缺 |
| `last-event-id` | 续推游标（服务端已读取） | 缺 |
| `x-file-name` | 附件原件归档名（服务端 `routes.mjs` 已读取） | 缺 |
| `x-file-mime` | 附件原件归档 MIME（服务端已读取） | 缺 |

服务端把这四个头加进 allow-headers 即可恢复续推与附件归档。之前加的 `x-relay-session-id` 已改走 query，不再需要放行。
