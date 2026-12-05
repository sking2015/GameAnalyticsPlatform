# GameAnalyticsSDK v1.2.0 接入指南

SDK 将客户端可观测事件批量发送到 `POST /api/v1/events/batch`。字段、事件触发条件及统计口径见 [事件字典](../../EVENT_DICTIONARY.md)、[指标定义](../../METRICS_DEFINITION.md)。服务端上报协议、错误码及正文示例见 [客户端协议](../../CLIENT_INTEGRATION_GUIDE.md)。

## 安装与初始化

解压发布包，把 `src/` 复制到 Cocos Creator 2.4.x 工程的 `assets/scripts/GameAnalyticsSDK/src/`，保留文件结构。从 `src/index` 导入。浏览器预览若使用可选的 Fetch 适配器，把 `adapters/browser.ts` 复制到同级 `adapters/`。游戏构建直接编译这些 TypeScript 文件。已接入 v1.0.0 的工程可以替换整套 SDK 源码，并在相应玩法回调中调用新增的 `levelProgress()` 和 `levelEvent()`。

在启动入口创建一个实例，并将其传给各业务模块。尽可能在首个可执行的游戏入口记录 `boot`，使首屏之前的可观测阶段进入统计。构建模板和首场景应共享实例与生命周期订阅，避免重复初始化或重复记录 `app_boot`。各构建注入对应环境的地址、游戏 ID、平台、版本和上报 token。

```ts
import { createAnalytics } from './GameAnalyticsSDK/src/index'
import type { PlatformAdapter, Request, Response, StorageAdapter } from './GameAnalyticsSDK/src/index'

// 这些方法由游戏工程的宿主桥提供。
interface GameHost {
  send(request: Request): Promise<Response>
  storage: StorageAdapter
  secureId(): string
  monotonicMs(): number
}

export function initAnalytics(host: GameHost) {
  const adapter: PlatformAdapter = {
    request: request => host.send(request),
    storage: host.storage,
    createId: () => host.secureId(),
    now: () => Date.now(),
    monotonicNow: () => host.monotonicMs(),
    schedule(callback, ms) {
      const timer = setTimeout(callback, ms)
      return () => clearTimeout(timer)
    },
    log: code => console.info('[Analytics]', code),
  }
  const sdk = createAnalytics({
    baseUrl: 'https://analytics-test.example.com',
    gameId: 'your-test-game',
    environment: 'test',
    gameVersion: '1.0.0',
    platform: 'tiktok',
    ingestToken: 'replace-with-test-ingest-token',
    debug: true,
  }, adapter)
  sdk.events.boot('cold')
  return sdk
}
```

## 运行时异常

升级时替换整套 `src/`，平台 Adapter、环境配置和已持久化队列继续使用。旧版 `runtimeError(code, stage)` 和 `runtimeError(code, stage, sanitizedMessage)` 仍可调用。新增结构化用法适用于 Cocos 资源加载回调和 TikTok 宿主错误回调。

```ts
// 资源加载失败回调中。路径、Bundle 和类型使用游戏定义的稳定值。
sdk.events.runtimeError('ASSET_LOAD_FAILED', 'scene_load', {
  error: loadError, bundleName: 'battle',
  assetPath: 'textures/coin', assetType: 'SpriteFrame', scene: 'Battle',
})

// 游戏的集中 JS 异常处理入口，error 可以是 Error、字符串或宿主错误对象。
sdk.events.runtimeError('JS_ERROR', 'gameplay', {
  error, scene: 'Battle', level: currentLevel, wave: currentWave,
})
```

`RuntimeErrorDetails` 支持显式提供 `sanitizedMessage`、`errorName`、`stackTrace`、`sourceFile`、`lineNumber`、`columnNumber`。可用 `runtimeErrorDiagnostics(code, details)` 查看生成的协议字段，用固定示例验证指纹。错误处理函数不等待上报。游戏有统一重试或全局错误回调时，在合适的一处上报并沿用游戏自身限频，避免重复订阅。客户端仍须保证模板中没有玩家输入或凭证，特别是宿主失败回调可能带完整请求或玩家数据。应使用稳定的自定义错误原因替代此类原始消息。见 [诊断协议与固定测试向量](../../EVENT_DICTIONARY.md#运行时诊断-v1)。

联调时在测试宿主分别触发两种资源的加载失败及两类 JS 错误。登录异常分析，检查指纹、堆栈中的发布包位置和对应会话。保留每个 `gameVersion` 的发布包及 source map，便于根据上报坐标还原源码。

## 配置

| 参数 | 含义及默认值 |
| --- | --- |
| `baseUrl` | 服务地址，SDK 自动拼接 `/api/v1/events/batch`。生产环境要求 HTTPS。 |
| `gameId`、`environment` | 游戏 ID 与数据环境。使用后端允许的游戏 ID。环境为 `test` 或 `production`，须与部署匹配。 |
| `gameVersion`、`platform` | 当前构建版本与稳定的平台值，例如 `1.0.0`、`tiktok`。 |
| `ingestToken` | 部署配置的上报 token，生产环境必填。SDK 通过 Bearer header 发送。上报 token 随客户端分发，应当按可提取的凭证处理。管理员凭证及后台 Session 只用于后台。 |
| `enabled`、`debug` | 默认启用、关闭调试。运行时用 `setEnabled`、`setDebug` 修改。禁用暂停采集和发送，已缓存事件仍保留，已在传输的请求可能完成。 |
| `batchSize`、`maxBatchBytes`、`maxPropertiesBytes` | 默认值也是上限，依次为 50 条、256 KiB UTF-8 请求正文、16 KiB 属性 JSON 与保守 BSON 大小。 |
| `maxQueueEvents`、`maxQueueBytes`、`maxEventAgeMs` | 默认上限为 1,000 条、1 MiB UTF-8 缓存、7 天。队列空间不足时淘汰最早入队且未发送中的事件。 |
| `flushIntervalMs`、`requestTimeoutMs` | 默认 15,000 ms 自动发送间隔、5,000 ms 请求超时。达到批量条数时安排立即发送。 |
| `retryBaseMs`、`retryMaxMs` | 默认 1,000 ms 和 60,000 ms。指数退避带抖动，最大值至少为初始值。对于限流及可重试的服务器响应，服务器 `Retry-After` 可以延长等待。 |

可选数值以正整数字节、条数或毫秒传入。无效可选值回退到默认值。无效必填配置使 SDK 禁用，打开调试时可检查 `invalid_configuration`。

## 实现平台桥

- `request` 将 URL、POST、JSON 字符串、headers 和毫秒超时传给宿主。将 HTTP 状态映射到 `status`，把响应 JSON 或文本映射到 `body`，可读 HTTP 响应头映射到 `headers`。HTTP 400、429 等仍作为 HTTP 响应返回。DNS、断网及超时用 Promise reject。宿主支持取消请求时，超时应终止传输。
- `storage.get/set` 支持同步与 Promise 实现。保证同一作用域只有一个写者，使用宿主持久化 API 按键保存字符串。异步存储要确保 Promise 最终完成或失败。较小的存储配额可通过 `maxQueueBytes` 配置。存储不可用时当前运行期间仍会缓存，但重启可能丢失安装 ID 或队列。
- `createId` 每次生成不同的随机标识，建议基于平台安全随机源生成 UUID。不可把账号、设备硬件 ID、时间戳或单独的递增计数器当作标识。随机源不可用时可以抛出，SDK 会忽略相关事件并在调试模式报告。
- `now` 返回 Unix epoch 毫秒。建议提供 `monotonicNow` 返回单调毫秒，以便调整系统时钟时耗时与重试计时保持稳定。`schedule` 要异步执行回调并返回可取消函数。
- `deviceInfo` 可提供 `device_model`、`os`、`network_type`、`host_version`。缺失的维度省略。可选 `isOnline` 返回宿主网络可达提示，和业务 `online_mode` 独立。可选 `random` 只用于退避抖动，返回 0～1。可选 `log` 只接收诊断代码。
- 可选浏览器适配器 `createBrowserAdapter` 支持 Fetch、Web Crypto、localStorage。使用安全上下文，优先同源或本地代理。跨域由部署提供 CORS，涉及 `Authorization`、`Content-Type` 预检和 `Retry-After` 响应头暴露。

### TikTok 小游戏与构建模板

在目标 TikTok 宿主验证网络命名空间、实际请求回调对象、HTTP 状态、错误回调和 header 可见性。将请求的 headers 映射到小游戏网络 API 使用的 `header`，超时单位为毫秒。若读不到 `Retry-After`，SDK 仍会指数退避。配置小游戏许可请求域名、有效 HTTPS 证书及最终上报 URL，并通过开发工具和真机分别发出测试事件。将实际宿主实现与构建模板保留在游戏工程。

官方参考：[TikTok 小游戏网络请求](https://developers.tiktok.com/docs/en/mini-games-sdk-network-request) · [TikTok 小游戏开发排查](https://developers.tiktok.com/docs/en/mini-games-development-troubleshooting) · [Cocos Creator 2.4 语言支持](https://docs.cocos.com/creator/2.4/manual/en/scripting/language-support.html)

## 标识、队列与生命周期

- 安装 ID 按环境、游戏和平台持久化，版本升级沿用。卸载、清数据或换平台会产生新的安装标识。队列额外按目标地址隔离，同一地址升级版本时保留原事件的版本与会话。
- 每个 SDK 实例开始一个会话。普通后台切回继续当前会话。标志一次新游戏运行时显式 `startSession()`，随后设置启动入口与在线模式。会话内序号从 1 递增，拒绝或丢弃事件可产生空号。关联对象只用于创建它的 SDK 会话。业务切换到单机或在线时在真实切换处调用 `setContext`，传入仍有效的全部上下文字段。
- 事件时间是采集时的 UTC 时间，耗时为毫秒。重试与重启补报沿用原事件 ID、时间、序号和属性。服务端按 `(game_id, event_id)` 去重，原始事件超过服务端保留期时不保证继续去重。
- `track(name, properties?)` 返回是否进入本地异步处理。属性只使用 JSON 兼容值。存储检查点完成前，进程被杀死可能丢失最新事件。业务流程无需等待 SDK，也不要将返回值作为业务执行条件。
- `flush()` 返回本轮 `status`、`accepted`、`duplicates`、`dropped`、`pending`。状态包括 `sent`、`empty`、`deferred`、`blocked`、`disabled`。`pending` 为完成时在队列中的数量，`dropped` 计本轮识别出的过期或明确被服务端拒绝的事件。已确认批次独立移除，回执缺失或数量不符时保留整个未确认批次。手动 `flush()` 仍遵守退避时间。配置、鉴权或其它不可自动恢复的错误会暂停自动发送，修正配置后用相同游戏、平台、环境和地址创建新实例以读取旧队列。
- 在宿主前台回调调用 `sdk.onForeground()`，在后台回调调用 `void sdk.onBackground()`，后者尝试立即保存和发送。平台可能在发送完成前挂起。已有统一生命周期上报时，可直接调用事件助手 `sessionShow`、`sessionHide` 并按需 `flush`。

## 标准事件调用示例

以下片段放在各自的实际业务回调中。成功、失败、提前关闭等互斥分支择实际发生者上报，关联对象由发起处传给相应结果回调。显式耗时使用毫秒。传输网络可达和游戏业务在线状态分别记录。

```ts
const e = sdk.events
const ok = { result: 'success' } as const
const failed = (code: string) => ({ result: 'failure', error_code: code } as const)

// 每个新会话最早的可执行入口。
e.boot('cold')
// 开始加载分包，随后在结果回调中记录。
const subpackage = e.stageStart('subpackage_load')
e.stageEnd(subpackage, ok)                       // 成功分支
e.stageEnd(subpackage, failed('PACKAGE_LOAD'))  // 失败分支
e.startupError('subpackage_load', 'PACKAGE_LOAD') // 确认启动异常时
const login = e.loginStart()
e.loginResult(login, ok)                        // 登录成功分支
e.loginResult(login, failed('LOGIN_TIMEOUT'))   // 登录失败分支
sdk.setContext({ online_mode: 'offline', launch_source: 'direct' })
e.offlineModeEnter('login_timeout')             // 实际切到单机时
e.gameReady(1250)                              // 游戏就绪时，耗时可选
e.homeEnter('home')
e.tutorialStart('tutorial')
e.tutorialComplete('tutorial', 12000)

// 关卡实际开始、失败、重试、最终通关。
const attempt = e.levelStart(1, 'level')
e.levelFail(attempt, 'time_limit')
const retry = e.levelRetry(attempt)             // 产生新的 attempt_id
e.levelEvent(retry, 'battle_start')
e.levelProgress(retry, 'wave_start', 2)
e.levelEvent(retry, 'random_reward', {
  progress: 2, rewardId: 'attack_speed',
  customData: { offered_reward_ids: ['attack_speed', 'shield', 'heal'] },
})
e.levelEvent(retry, 'power_fire_start', { progress: 2 })
e.levelEvent(retry, 'power_fire_end', { progress: 2, durationMs: 800, reason: 'released' })
e.levelProgress(retry, 'wave_clear', 2)
e.levelComplete(retry)

// 预加载发起与 SDK 回调。切勿把未命中的预加载传给展示请求。
const preload = e.preloadStart('reward_continue')
e.preloadResult(preload, ok)                    // 成功分支
e.preloadResult(preload, failed('NO_FILL'))     // 失败分支
const opportunity = e.adOpportunity('reward_continue', 1)
e.adClick(opportunity)                         // 玩家真实点击时
const ad = e.adShowRequest(opportunity, { preload, rewardExpected: true })
e.adShowResult(ad, ok)                          // 广告 SDK 展示调用明确成功
e.adShowResult(ad, failed('SHOW_FAIL'))         // 广告 SDK 调用明确失败
e.adComplete(ad)                               // 明确完整观看
e.adSkip(ad)                                   // 明确提前关闭
e.adRewardGranted(ad)                          // 游戏实际发奖成功后

// 提示实际曝光、玩家点击和平台可确认的结果。
e.shortcutOffer('home')
e.shortcutClick('home')
e.shortcutResult('home', ok)
e.sidebarOffer('home')
e.sidebarClick('home')
e.sidebarRewardClaim('home', ok)

// 示例使用事件助手上报生命周期，也可改用 SDK 生命周期方法。
e.sessionShow({ scene: 'home' })
e.heartbeat({ scene: 'level', level: 1 })       // 游戏前台定时采样
e.sessionHide({ scene: 'home' })
void sdk.flush()
e.runtimeError('SCENE_ERROR', 'home', 'scene initialization failed')
e.networkError('LOGIN_TIMEOUT', 'login')
sdk.track('custom_game_action', { action: 'open_settings' })
```

阶段开始与结束复用 `stage_trace_id`，关卡结果复用 `attempt_id`，广告机会、点击和展示请求关联 `opportunity_id`，每次展示请求生成新的 `ad_trace_id`。只有同一会话、同一广告位、已记录成功且本次真正使用的预加载对象才应传入，SDK 会填充其 `preload_id`。多次发奖应按真实业务记录，以保留奖励异常诊断。运行时拿不到明确观看结果、平台曝光或广告收入时，省略无证据的事件或属性。

## 调试与接入验收

用独立测试地址、测试游戏和测试 token 在 Cocos 浏览器预览和 TikTok 开发工具分别验证。检查启动能正常完成、真实服务收到 UTC 时间与平台版本字段、关卡和广告关联 ID 正确、重复事件发送只存一条。打开调试后用宿主日志检查拒绝和缓冲诊断，关闭网络后采集、重启、恢复网络并检查回执及看板查询。模拟限流时检查实际请求间隔。再在真机验证首次启动、前后台切换、离线补报、广告各实际回调和域名白名单。真机验证由游戏接入工程完成。

