# 客户端接入指南

适用版本为 GameAnalyticsPlatform M2 最终接口，供 M3 核对实际 Cocos Creator 2.4.x 游戏和 TikTok 桥接层。事件属性见 [事件字典](EVENT_DICTIONARY.md)，计算方式见 [指标定义](METRICS_DEFINITION.md)。

运行时诊断 V1 继续使用同一上报接口和 `schema_version: 1`。旧事件继续按错误码和阶段统计。TypeScript SDK v1.2.0 支持在 `runtimeError` 的第三个参数传入结构化诊断信息。字段限制、脱敏规则与固定指纹向量见 [运行时诊断协议](EVENT_DICTIONARY.md#运行时诊断-v1)。Cocos 及 TikTok 回调示例见 [SDK 接入指南](sdk/typescript/SDK_INTEGRATION_GUIDE.md#运行时异常)。

## 上报接口

开发回环地址为 `http://127.0.0.1:8080/api/v1/events/batch`。真机测试使用独立测试服务的 HTTPS 地址。生产地址由部署时提供，使用 HTTPS、生产游戏白名单和独立数据库。

`POST /api/v1/events/batch` 接收 UTF-8 JSON。配置上报 token 时发送 `Authorization: Bearer <ingest_token>`。管理员 Cookie 仅供管理端使用。客户端 token 可被提取，应视为上报凭据，避免赋予管理权限。

```json
{
  "game_id": "demo-game",
  "environment": "test",
  "events": [
    {
      "event_id": "9b41bfe9-212c-4628-802d-bc869baa0d18",
      "schema_version": 1,
      "event_name": "level_start",
      "anonymous_id": "2af14c34-07b8-413c-8857-ed41f0a05d28",
      "session_id": "ae9b2de0-39a5-450b-9246-6489b16b334b",
      "sequence": 7,
      "timestamp": "2026-12-01T07:59:59.250Z",
      "elapsed_ms": 8250,
      "game_version": "1.0.0",
      "platform": "tiktok",
      "properties": { "level": 1, "attempt_id": "13200f16-21c5-4296-b94c-4347a3500c74", "online_mode": "online" }
    }
  ]
}
```

```http
HTTP/1.1 200 OK
Content-Type: application/json

{"accepted":1,"duplicates":0}
```

对示例批次原样重试时，已保留的事件返回 `{"accepted":0,"duplicates":1}`。客户端应校验两个字段为非负整数，且总和等于本次发送条数，再从本地持久队列删除该批。服务器确认前可能已有部分或全部原始记录入库，随后重试仍用原事件 ID。

## 字段及标识

| 字段 | 要求 |
| --- | --- |
| `game_id`、`environment` | 批次级，游戏须在服务白名单，环境为 `test` 或 `production` 并与服务一致。切换环境时使用不同本地队列 |
| `event_id` | 1–128 字节字符串，每个逻辑事件生成一次全局随机 ID。同游戏内跨平台也要保证唯一。原始事件仍保留时按游戏及 ID 去重，TTL 到期后依靠客户端队列过期策略避免重传已确认的旧事件 |
| `schema_version`、`event_name` | 整数 `1` 和 1–64 字节的事件名字，按字典使用 |
| `anonymous_id` | 1–128 字节的随机安装 ID，首次初始化生成后持久化。清缓存、换设备及重新安装可能生成新 ID。运营分析按游戏、平台和该 ID 识别安装 |
| `session_id` | 1–128 字节的随机会话 ID，进程新启动生成。一次短暂前后台切换保留会话；确认新会话时更换 ID 并重置顺序、耗时起点及关联 ID |
| `sequence`、`elapsed_ms` | 非负整数。同会话内顺序递增，耗时为会话开始以来的毫秒。允许同一毫秒产生多条事件 |
| `timestamp` | 事件发生时的 RFC3339 时间，推荐 UTC ISO 8601 毫秒格式。允许从 2000-01-01 UTC 至服务器当前时刻后 5 分钟。补报保留原时间，服务另写 received_at |
| `game_version`、`platform` | 分别为 1–64、1–32 字节。版本使用实际构建版本，平台使用统一的小写业务标识，例如 `tiktok` |
| `properties` | JSON 对象，允许 `{}`。默认 JSON、BSON 均限 16 KiB，支持最多 20 层嵌套。分析属性的类型和单位见字典，耗时为毫秒 |

除动态属性外，服务拒绝未知的批次或事件字段。字符串字段避免首尾空白或控制字符。M2 没有账户级 `user_id` 或身份映射。平台账户标识、登录 token、个人资料和设备唯一标识应留在相应业务系统。安装 ID 和事件 ID 使用可用的可靠随机源或项目已有的经验证 UUID 工具。

## 事件触发时机

| 事件 | 何时记录 |
| --- | --- |
| `app_boot` | JS 入口首次可执行时，同次启动记一次 |
| `startup_stage_start`、`startup_stage_end` | 实际进入某阶段前记录 start，明确成功或失败后记录 end，两者带同一个 stage_trace_id |
| `game_ready`、`startup_error` | 玩家首次能交互时记录 ready。已确定启动终止时记录 error 及对应阶段，超时无回调不伪造失败 |
| `login_start`、`login_result`、`offline_mode_enter` | 发起登录时、取得实际结果时、确实切换到单机时分别记录 |
| `home_enter`、`tutorial_start`、`tutorial_complete` | 首页实际呈现、新手引导实际开始、业务确认完成时记录 |
| `level_start`、`level_complete`、`level_fail` | 开始一次可玩的尝试、业务确认通关、业务明确失败时记录。退出或退后台保留无终止事件状态 |
| `level_progress`、`level_event` | 到达关内节点或发生玩法行为时记录，复用当前尝试的 `attempt_id`。Capybara 开始和清完同一波时传相同的 `progress`，用 `checkpoint` 区分 |
| `ad_opportunity`、`ad_button_click` | 玩家确实可触发广告时生成 opportunity_id；该机会被点击时引用原 ID |
| `ad_preload_start`、`ad_preload_success`、`ad_preload_fail` | 发起预加载及取得明确结果时记录，同一预加载用同一个 preload_id |
| `ad_show_request`、`ad_show_success`、`ad_show_fail` | 每次 SDK 展示调用前生成 ad_trace_id；取得 SDK 调用的明确结果后复用该 ID 记录结果 |
| `ad_complete`、`ad_skip`、`ad_reward_granted` | 以可用回调确认完整观看或跳过。奖励实际发放成功后记录发奖，均引用对应 ad_trace_id |
| `session_show`、`session_hide`、`session_heartbeat` | 前台、后台回调确认时记录。仅在有效前台活动时发心跳，M3 建议每 30 秒一次 |
| `shortcut_offer`、`shortcut_click`、`shortcut_result` | 快捷方式入口可用、玩家点击、返回添加或使用结果时记录 |
| `sidebar_offer`、`sidebar_click`、`sidebar_reward_claim` | 侧边栏入口实际提供、点击、业务返回领取结果时记录 |
| `runtime_error`、`network_error` | 得到可归类错误时，保留错误码和已去敏的上下文 |

关卡尝试在 SDK 内可命名为 `level_attempt_id`，上报的属性名必须是 **`attempt_id`**。相同尝试的开始、通关和失败使用同一个值及关卡号。重试生成新的尝试 ID。每次广告展示调用各用一个 ad_trace_id，即使来自同一个 opportunity_id。只在实际使用某次已成功预加载的对象时把 preload_id 填到 ad_show_request；当前命中统计要求预加载成功在同一会话、同一 preload_id 且早于请求。不要把新会话的终止事件接到旧会话中的关联 ID。

## TikTok 复访奖励 V1 接入

沿用现有 TypeScript SDK 的 `track(eventName, properties)`。属性、必填条件和八种事件见 [事件字典](EVENT_DICTIONARY.md#tiktok-复访奖励-v1)。

1. 游戏从 TikTok 确认真实进入时调用 `track('revisit_entry', { campaign: 'revisit_v1', scene, launch_source })`。在客户端识别同一次进入，避免启动回调和前台回调重复记录。普通切回前台继续上报 `session_show`。保留原始 `scene`，无法确认来源时填 `unknown` 或省略 `launch_source`。
2. 一次奖励尝试生成一个 `revisit_trace_id`。相关事件沿用此 ID，并附上 `campaign: 'revisit_v1'` 和 `reward_scene`。每次查询结束都调用 `track('revisit_reward_query', ...)`。成功且 `eligible: true` 时另外记录 `revisit_reward_eligible`。成功无资格时只记录查询。失败时用 `result: 'failure'`、`stage: 'query'` 和脱敏 `error_code`。
3. 按服务端业务结果记录 `revisit_reward_granted`、`revisit_reward_duplicate` 或 `revisit_reward_grant_failed`。首次发奖事件取实际回执中的 `reward_amount`。`already_granted` 对应重复请求事件。超时或结果未知时记录发奖失败；随后收到首次发奖成功回执时可在同一尝试下补记成功。
4. TikTok 平台 API 调用且未同步抛错时记录 `revisit_reward_report_invoked`；同步抛错或异步失败可观测时记录 `revisit_reward_report_failed`。调用成功发起的计数与平台确认分开，平台奖励曝光次数不可观测。

业务重试与传输重试使用不同标识。一次新业务尝试使用新 `revisit_trace_id`，同一次业务尝试的查询重试沿用该 ID。上报失败重传由 SDK 沿用已生成的 `event_id`。由客户端确保同一次实际进入和同一首次发奖回执各只生成一条对应事件。

## 缓存、重试和错误处理

- 默认每批最多 50 条，整个 UTF-8 JSON 请求最多 256 KiB。具体限制以部署配置为准。M3 可每 15 秒或达到批限时异步刷新，关键事件可提前刷新，切后台尽力发送。应保障游戏流程独立，避免同步重 I/O。进程被杀前最后一次刷新可能无法完成。
- 本地队列按环境和游戏隔离，持久化原事件时间、会话、顺序及 ID。建议最多 1,000 条、1 MiB、7 天，且队列寿命不长于原始记录 TTL。满载时优先保存启动结果和异常，过期时丢弃并保留本地计数。一个刷新任务在途，退出或超时后按原批重试。
- 网络失败、超时、响应缺失、确认数量不匹配、429、503 及其他 5xx 按指数退避和随机抖动重试。在运行时可读的情况下遵循 `Retry-After`。确认未知时保留已发送事件。
- 413 应拆小批次。单事件仍超限时隔离该条待诊断。400 是批字段或配置验证失败，定位并隔离非法事件，避免阻塞后续批次。401 应暂停并检查上报凭据。生产 HTTP 被拒绝时检查 HTTPS 域名和代理配置。

## Cocos Creator 2.4.x TypeScript 示例

示例演示协议封装和生命周期调用。游戏项目负责提供经真机验证的 transport、随机 ID 生成器、异步调度及完整的队列保留策略。transport 需要区分网络错误和 HTTP 状态码，返回解码后的 JSON。通过 `cc.game.EVENT_SHOW` 和 `cc.game.EVENT_HIDE` 挂接回调，使用项目已适配的 `cc.sys.localStorage`。生命周期回调可靠性需在目标运行时验证。 [Cocos Creator 2.4 Game API](https://docs.cocos.com/creator/2.4/api/en/classes/Game.html) · [本地存储 API](https://docs.cocos.com/creator/2.4/api/en/classes/sys.html)

```ts
type Property = string | number | boolean
type WireEvent = {
  event_id: string; schema_version: 1; event_name: string
  anonymous_id: string; session_id: string; sequence: number
  timestamp: string; elapsed_ms: number; game_version: string; platform: string
  properties: { [key: string]: Property }
}
type Receipt = { accepted?: number; duplicates?: number }
type Post = (url: string, body: string, headers: { [key: string]: string },
  timeoutMs: number) => Promise<{ status: number; data: Receipt | null }>
type Settings = { baseUrl: string; gameId: string; environment: 'test' | 'production'
  version: string; platform: string; token?: string }

export function mountAnalytics(config: Settings, newId: () => string, post: Post) {
  const storage = cc.sys.localStorage
  const key = `analytics.${config.environment}.${config.gameId}.${config.platform}`
  let installId = ''
  let queue: WireEvent[] = []
  try {
    installId = storage.getItem(key + '.install') || newId()
    storage.setItem(key + '.install', installId)
    const saved = JSON.parse(storage.getItem(key + '.queue') || '[]')
    if (Array.isArray(saved)) queue = saved
  } catch (_) {
    // Disable this integration when install storage is unavailable.
    return null
  }
  if (!installId) return null
  let sessionId: string
  try { sessionId = newId() } catch (_) { return null }
  const sessionStart = Date.now()
  let sequence = 0
  let inFlight = false
  const save = () => storage.setItem(key + '.queue', JSON.stringify(queue))
  const track = (name: string, properties: WireEvent['properties'] = {}) => {
    if (queue.length >= 1000) return
    const at = Date.now()
    try {
      queue.push({
        event_id: newId(), schema_version: 1, event_name: name, anonymous_id: installId,
        session_id: sessionId, sequence: ++sequence, timestamp: new Date(at).toISOString(),
        elapsed_ms: Math.max(0, at - sessionStart), game_version: config.version,
        platform: config.platform, properties: { ...properties },
      })
      save()
    } catch (_) { /* retain the in-memory copy if only storage failed */ }
  }
  async function flush() {
    if (inFlight || !queue.length) return
    inFlight = true
    try {
      const batch = queue.slice(0, 50)
      const serialize = () => JSON.stringify({ game_id: config.gameId, environment: config.environment, events: batch })
      let body = serialize()
      const bytes = (value: string) => encodeURIComponent(value).replace(/%[0-9A-F]{2}/gi, 'x').length
      while (batch.length > 1 && bytes(body) > 256 * 1024) {
        batch.pop()
        body = serialize()
      }
      if (bytes(body) > 256 * 1024) throw new Error('oversized event')
      const headers: { [key: string]: string } = { 'Content-Type': 'application/json' }
      if (config.token) headers.Authorization = 'Bearer ' + config.token
      const response = await post(config.baseUrl.replace(/\/$/, '') + '/api/v1/events/batch', body, headers, 5000)
      const accepted = response.data && response.data.accepted
      const duplicates = response.data && response.data.duplicates
      if (response.status !== 200 || typeof accepted !== 'number' || typeof duplicates !== 'number' ||
          !Number.isInteger(accepted) || !Number.isInteger(duplicates) || accepted < 0 || duplicates < 0 ||
          accepted + duplicates !== batch.length) throw new Error('unconfirmed batch: ' + response.status)
      queue = queue.slice(batch.length)
      try { save() } catch (_) { /* reload may resend confirmed IDs safely */ }
    } finally {
      inFlight = false
    }
  }
  const onShow = () => track('session_show')
  const onHide = () => { track('session_hide'); void flush().catch(() => {}) }
  cc.game.on(cc.game.EVENT_SHOW, onShow)
  cc.game.on(cc.game.EVENT_HIDE, onHide)
  track('app_boot')
  return { track, flush, dispose() {
    cc.game.off(cc.game.EVENT_SHOW, onShow)
    cc.game.off(cc.game.EVENT_HIDE, onHide)
  } }
}
```

TikTok SDK 文档提供 `TTMinis.game.request`。项目可能通过 `tt`、`wx` 或自有桥接层调用，M3 需现场确认实际接口、状态码字段和 HTTPS 域名白名单。SDK 无法取得可选维度时省略相应字段。缺少必需业务回调时，保留可观测的前置事件，缺少启动结束或观看确认时留给报表判定。平台确认展示、平台启动成功率、广告收入和 eCPM 使用平台侧数据。 [TikTok 网络 API](https://developers.tiktok.com/docs/en/mini-games-sdk-network-request) · [TikTok 真机与域名排查](https://developers.tiktok.com/docs/en/mini-games-development-troubleshooting)
