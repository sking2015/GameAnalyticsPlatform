# GameAnalyticsPlatform — MVP 设计与实施需求 v1.0

## 1. 项目目标与边界

独立建设轻量级游戏数据采集与分析平台，优先回答当前 TikTok 小游戏的四个问题：启动失败发生在哪个阶段；首个广告机会何时出现、多少新玩家到达；首局及关卡流失发生在哪里；D1 留存是否确实偏低，以及在线/单机状态是否有关联。

按 M1→M2→M3→M4 逐阶段验收。M1、M2 禁止修改现有游戏工程或生产 Game Server；M3 才接入 Cocos Creator 2.4.x。不要为未来需求提前建设微服务。初期允许同一商用 VPS 部署，但应用进程、数据库及配置逻辑独立。实际 DAU、VPS 容量及 SDK 可用接口尚待确认。

## 2. 技术选型

- 后端：Go、Gin、MongoDB 官方 Go Driver v2、log/slog。
- 前端：Vue 3、TypeScript、Vite、Element Plus、ECharts（M1 可仅用表格）。
- 数据库：MongoDB 普通 Collection，自动初始化集合、校验规则和索引；无需手工建表。
- 部署：Go 二进制 + 静态前端 + Nginx + systemd；本地开发支持 Windows。MongoDB 本地连接或环境变量配置，生产不对公网暴露。
- 不引入 Redis、Kafka、ClickHouse、微服务、复杂权限体系或实时流式计算。

建议独立仓库：

```text
GameAnalyticsPlatform/
  server/cmd/analytics/
  server/internal/{config,model,repository,ingest,analytics,admin}/
  dashboard/
  tools/simulator/
  sdk/typescript/          # M3 实现
  docs/
  deploy/                 # M4 完善
  README.md
```

## 3. M1：跑通最小数据闭环

### 3.1 功能范围

建立 Go 服务、MongoDB 连接、自动索引初始化、批量上报接口、基础查询接口、简单管理看板和独立模拟上报工具。不实现留存、漏斗或复杂聚合，不接入真实客户端。

```text
模拟上报工具 → Gin Ingest API → MongoDB events
                                    ↓
浏览器 Dashboard ← Admin API ← 查询
```

### 3.2 统一事件协议

`POST /api/v1/events/batch`，JSON 请求示例：

```json
{
  "game_id": "demo-game",
  "environment": "test",
  "events": [
    {
      "event_id": "evt-001",
      "schema_version": 1,
      "event_name": "app_boot",
      "anonymous_id": "player-001",
      "session_id": "session-001",
      "sequence": 1,
      "timestamp": "2026-12-01T07:00:00Z",
      "elapsed_ms": 0,
      "game_version": "1.0.0",
      "platform": "tiktok",
      "properties": {"startup_type": "cold"}
    }
  ]
}
```

公共字段采用 Go Struct，properties 使用动态 BSON 文档。服务端生成 received_at（BSON Date）；timestamp 亦转为 BSON Date。event_id 客户端生成且重试不变；anonymous_id 本地安装级稳定标识，不采集真实姓名、设备硬件标识或登录凭证。未来如有合法稳定账户标识，可增加独立映射；第一版明确安装级留存不是平台账户级留存。

批次最大 50 条、请求体最大 256 KiB（初始可配置值）。校验必填字段、长度、类型、时间及属性大小。整批格式校验失败返回 400，不写入。使用无序批量写入和唯一索引；已存在事件视为重复成功。仅数据库确认后返回成功；部分写入或结果不确定时允许整批重试，依靠唯一键去重。限制并发和请求时长，过载返回 429/503。不要异步接受后立即返回成功。

成功响应示例：`{"accepted": 1, "duplicates": 0}`；accepted 指本次新增数量。测试环境与生产环境必须隔离，至少在数据库和配置层隔离；生产拒绝测试项目或测试环境上报。客户端上报凭据不是不可提取的秘密，不作为强身份认证。

### 3.3 数据库

M1 仅需 `events`，可选 `games` 配置集合。初始化以下索引（幂等）：

- `{game_id:1,event_id:1}` 唯一索引。
- `{game_id:1,timestamp:-1,_id:-1}` 列表及时间范围查询。
- `{game_id:1,session_id:1,sequence:1}` 会话追踪。
- `{game_id:1,event_name:1,timestamp:-1}` 事件统计。
- `{received_at:1}` TTL，默认 30 天，可配置。TTL 清理非实时，生产删除前评估保留需求。

M2 才按需要增加 users、sessions、user_daily_activity、daily_metrics；不提前建大量集合。所有日期使用 UTC 存储，业务统计默认 Asia/Manila（UTC+8），可配置并在 UI 明示。

### 3.4 接口与看板

- `GET /health/live`：进程存活。
- `GET /health/ready`：带短超时的数据库可用检查。
- `GET /api/v1/admin/summary`：指定游戏和时间范围内事件总数、不同匿名用户数、会话数、最近上报时间。
- `GET /api/v1/admin/events`：分页事件列表，可按游戏、时间、事件名、匿名用户、会话筛选。
- `GET /api/v1/admin/sessions/:id/events`：按 sequence 展示会话时间线，必须限制游戏范围。

单页看板：顶部服务状态、事件数、匿名用户数、会话数；下方事件列表（时间、游戏、事件、用户、会话、版本、属性详情）；刷新按钮与基础筛选。无需复杂视觉设计或实时推送。查询必须分页、限定时间和最大页大小；管理 API 及看板须鉴权，本地开发可通过明确的本地配置简化，不能将此配置用于公网。

### 3.5 M1 验收

模拟器应通过真实 HTTP 上报，而非直接插数据库。固定生成 2 个用户、3 个会话、10 条事件（每条唯一），看板显示 10/2/3；重复发送同一批仍为 10/2/3；增加一条新事件变为 11/2/3。验证筛选、会话排序、非法请求、超大批次、数据库断开、恢复后重试、服务重启后数据仍存在。无 MongoDB 时 readiness 失败，不能返回假写入成功。自动化测试使用独立测试数据库，不删除生产数据。

交付 README、配置示例、模拟器运行命令、接口示例、测试报告和截图。M1 验收通过后才开始 M2。

## 4. M2：最小运营分析与确定性验证

### 4.1 事件字典

统一使用 event_name。事件属性按需添加，保留 schema_version。模拟器生成下列事件，真实埋点位置由 M3 检查代码确定。

| 模块 | 事件 | 核心属性 |
|---|---|---|
| 启动 | app_boot, startup_stage_start, startup_stage_end | stage, stage_trace_id, duration_ms, result, error_code |
| 启动 | game_ready, startup_error | duration_ms, stage, error_code |
| 登录 | login_start, login_result, offline_mode_enter | duration_ms, result, error_code, reason |
| 首局 | home_enter, tutorial_start, tutorial_complete | scene, duration_ms |
| 关卡 | level_start, level_complete, level_fail | level, attempt_id, duration_ms, reason |
| 广告 | ad_opportunity, ad_button_click, ad_show_request, ad_show_success, ad_show_fail, ad_complete, ad_skip, ad_reward_granted | placement, level, ad_trace_id, opportunity_id, duration_ms, error_code |
| 广告预加载 | ad_preload_start, ad_preload_success, ad_preload_fail | preload_id, duration_ms, placement |
| 会话 | session_show, session_hide, session_heartbeat | scene, level, launch_source, online_mode |
| 快捷入口 | shortcut_offer, shortcut_click, shortcut_result, sidebar_offer, sidebar_click, sidebar_reward_claim | result, error_code, source |
| 异常 | runtime_error, network_error | error_code, sanitized_message, stage |

设备与环境属性：平台、游戏版本、宿主版本、OS、设备型号、网络类型（仅 SDK 合规可用字段）。启动阶段建议 engine_init、subpackage_load、login、player_data_init、scene_load、first_interactive；不存在或无法观测的阶段不伪造。SDK show 成功不等同实际可见广告展示；若无展示回调，界面明确标注 SDK 成功代理指标。

### 4.2 M2 页面与口径

| 页面 | 指标及定义 |
|---|---|
| 总览 | DAU = 当日 game_ready 或有效前台活动的去重用户；新增 = 首次有效活动用户；事件量；数据更新时间 |
| 启动 | JS 可观测启动成功率 = 同一启动会话中 game_ready 的会话数 / app_boot 会话数；按阶段统计显式失败及未完成（独立列）；成功耗时 P50/P95；登录失败及单机降级率 |
| 首局漏斗 | 新用户首次会话的 app_boot→game_ready→level_start(1)→level_complete(1)；独立的首次广告机会→点击→展示调用成功→完整观看漏斗；同一用户/会话按时间顺序去重 |
| 关卡 | 进入 UV、通关 UV、完成尝试数、失败尝试数、重试次数、平均耗时；未进入下一关与最后可观测场景单独展示，不把失败等同离开 |
| 广告 | 首次机会触达率、首次机会距 game_ready 耗时、首个广告关卡分布；机会点击率按 opportunity_id；播放成功率按唯一 ad_trace_id；完整观看率以成功展示调用为分母；预加载命中率、等待时间、发奖异常 |
| 留存 | D1 = 首次有效活动日为 D 的用户中，在 D+1 有有效活动的人数 / D 新增人数；D1 未结束显示未成熟；按首次会话在线/单机状态分组，未知单列 |
| 异常 | 按错误码、启动阶段、设备、版本聚合事件数与受影响用户数，支持点击查看会话 |

所有比率明确分母；分母为零显示 N/A。P50/P95 采用 nearest-rank（排序后取 ceil(p*N)），标注样本量。超时或无终止事件不能断言崩溃，显示未观察到完成。最近未结束的启动/会话标为进行中或待判定，例如启动观察窗口默认 60 秒、可配置。留存按自然日而非 24 小时窗口。迟到事件按事件时间归属，定期补算，服务端保留接收时间用于排查。

平台启动尝试可能在 JS 加载前失败，自建系统不可观测；不得将自建启动成功率冒充 TikTok 平台成功率。用户清缓存或换设备可能导致 anonymous_id 改变；不得把安装级 D1 当成账户级 D1。平台真实展示量、收入、eCPM 不能通过客户端事件推算；M2 可提供手工录入/CSV 导入预留项，非必需，缺失显示未导入，不生成假收入。

### 4.3 固定验收数据集

固定日期 D=2026-11-28（Asia/Manila），10 个此前无有效活动记录的模拟安装用户各有一次启动：

- U01–U08 启动成功，U09 登录阶段明确失败、U10 分包阶段明确失败；U01–U06 首次有效会话在线，U07–U08 单机。
- U01–U06 开始第一关；U01–U04 完成第一关；U01–U03 开始第二关。
- U01–U04 首次会话到达广告机会，分别距 game_ready 10、20、30、40 秒；U01–U03 点击，每人一个 ad_trace_id；U01、U02 展示调用成功，U03 失败；U01 完整观看且发奖，U02 跳过；U01 预加载命中。
- D+1 仅 U01、U07 有有效游戏活动；无其他返回用户。
- 8 个成功启动耗时分别为 1000、1500、2000、2500、3000、3500、4000、8000 ms。

预期结果（分母不能混用）：

| 指标 | 预期 |
|---|---:|
| JS 可观测启动成功率 | 8/10 = 80% |
| 首次有效活动新增用户 | 8 |
| 第一关进入率（有效新增） | 6/8 = 75% |
| 第一关进入后通关率 | 4/6 = 66.67% |
| 第二关进入率（有效新增） | 3/8 = 37.5% |
| 首次广告触达率（有效新增） | 4/8 = 50% |
| 首次广告触达平均时间 | 25s |
| 广告机会点击率 | 3/4 = 75% |
| 广告展示调用成功率 | 2/3 = 66.67% |
| 完整观看率 | 1/2 = 50% |
| 已成功展示调用的预加载命中率 | 1/2 = 50% |
| D1 留存 | 2/8 = 25% |
| 在线组 D1 | 1/6 = 16.67% |
| 单机组 D1 | 1/2 = 50% |
| 启动 P50 / P95 | 2500 / 8000 ms |

以上全部为测试数据，并非线上实际表现。模拟器另生成重复、乱序、迟到、缺失结束、重试、跨日、不同版本、不同游戏及空数据样本。固定数据使用独立 test DB，可重复运行；自动化断言每项预期结果。检查筛选后的分子分母同口径；补算后不重复计数。

### 4.4 性能策略

初期允许对有限时间范围直接聚合（默认查询 1 天，最长 7 天可配置），限制并发和查询时间，避免全表扫描。留存使用用户每日活动及首次活动索引；不得对每日 UV 直接求和。出现实际性能瓶颈后再增加定时聚合，或 M4 前按压测结果增加必要的日统计；不能用日 P95 的平均值冒充多日 P95。聚合任务幂等、可补算、禁止重叠运行。

M2 交付：事件字典、指标定义、固定测试数据、断言测试、页面截图、实际查询性能报告。建议增加小型可调负载测试（例如 10 万事件、每批 50 条，记录写入吞吐、查询 P95、内存、CPU），不得把本地结果视为生产容量证明。

## 5. M3：真实客户端接入

先审查现有 Cocos Creator 2.4.x TikTok 项目：入口 JS、分包加载、登录等待、单机降级、首场景、首局、广告封装及快捷入口。输出实际埋点映射表。不能为了埋点重构现有业务，不能改变登录、奖励、存档逻辑或启动行为。对 VPS 不可达、HTTP 500、超时、弱网、新玩家无缓存及单机恢复在线做开发环境真机测试；不要关闭生产服务。

实现 TypeScript AnalyticsManager，提供 track(name, properties)、session 管理、异步 flush 和平台适配器。客户端初始化与游戏业务不互相等待。初始参数：每 15 秒或累计 50 条触发上报；关键事件尽快异步上报；前台心跳 30 秒；切后台尝试 flush；失败指数退避带随机抖动；本地队列最多 1000 条或 1 MiB，7 天过期，优先保留关键启动与异常事件。单个上报任务在途，避免反复并发；持久化 event_id，成功确认后删除，部分失败按协议重试。队列、存储、序列化异常必须隔离，不能让埋点导致游戏异常。上报时避免重型同步 I/O；不保证应用被杀时最后事件一定到达。遵守 TikTok 网络域名、隐私披露和数据采集要求；不记录 token、用户输入、精确位置等无关信息。

M3 验收：真实测试设备数据可见；完整会话时间线可追踪；首局和广告事件与实际操作相符；服务断开时游戏仍可正常运行（相对原本业务行为）；恢复后补传且不重复；测试环境不会污染生产；埋点前后启动耗时和性能对比。广告预加载本身可作为独立优化变更，不强制与埋点同次上线，避免干扰故障归因。

## 6. M4：部署及线上诊断

确认商用 VPS CPU、内存、磁盘、当前数据库/进程负载。独立 systemd 服务、独立 DB 账号及数据库，Nginx HTTPS，管理端鉴权，MongoDB 仅内网或本机访问。配置 CPU/内存限制、连接池、并发限额、查询超时、日志轮转、磁盘告警。Go GOMEMLIMIT 为软限制；系统硬限制应实测。MongoDB 聚合也会消耗共享主机资源，必须优先保证游戏 Server。外部健康检查与续费提醒建议独立于 VPS。

先部署验证接口，再小范围发布/测试客户端，确认数据稳定后上线。保留关闭埋点的配置或回滚方案。采集友商最近 14 天平台数据，标记 VPS 停机/恢复、游戏版本、买量变化，并核对时区、用户/会话分母及统计范围。上线前历史无法由新埋点恢复；不能承诺马上诊断所有原因。上线后首先交付启动阶段、首局漏斗、首次广告触达、成熟 D1 及在线/单机对比。相关性不等于因果。

## 7. 当前交付指令（给 Codex）

本轮仅实现 M1，阅读本设计后检查工作区，建立独立工程。不提前实现 M2–M4，不接入现有客户端，不更改现有商用 Server，不自动部署生产。实现可运行的最小闭环和真实 HTTP 模拟器；不得仅用前端 mock 伪造成功。编写 README、自动初始化、配置样例、自动化测试及 M1_ACCEPTANCE_REPORT.md，报告实际命令、结果、未通过项、未验证项和下一步建议。对无法运行的依赖明确说明，不得声称通过未执行的测试。M1 验收后再开始 M2。
