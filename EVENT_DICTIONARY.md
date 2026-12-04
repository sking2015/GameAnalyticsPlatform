# M2 游戏事件字典

## 公共协议

沿用 M1 的 `POST /api/v1/events/batch` 和 `schema_version: 1`。批次包含 `game_id`、`environment` 和事件数组。每条事件仍需要 `event_id`、`event_name`、`anonymous_id`、`session_id`、`sequence`、`timestamp`、`elapsed_ms`、`game_version`、`platform`、`properties` 和协议版本。时间为 RFC3339，服务将其转为 UTC BSON Date 并写入接收时间。SDK 单会话内递增 `sequence`，重传沿用原事件 ID 和事件时间。运营分析按游戏、平台和匿名安装 ID 识别安装。原始事件去重键仍为游戏和 event_id。

下表的必填属性指事件参与 M2 指标所需的业务契约。M1 上报校验与存量事件兼容。缺少关联字段或类型不符时，仍保留基础事件计数，相关样本按指标定义归入未知或跳过关联。通用维度推荐随会话的启动及有效活动事件上报，异常、广告、关卡事件也可携带。

| 通用属性 | 类型 | 业务含义 |
| --- | --- | --- |
| `device_model`、`os` | 字符串 | 合规 SDK 可用的设备型号、操作系统。禁止填写设备唯一标识 |
| `network_type`、`host_version` | 字符串 | 网络类别及宿主版本。未知时可省略 |
| `online_mode` | 枚举 | `online` 或 `offline`。省略时保留未知分组 |
| `launch_source` | 枚举字符串 | `direct`、`shortcut`、`sidebar` 等实际入口。未知时省略 |
| `duration_ms` | 非负整数，毫秒 | 实际业务耗时。耗时指标优先使用终止事件中的该值，否则使用关联事件时间差 |
| `result` | 枚举字符串 | `success` 或 `failure`。兼容 `ok`、`fail`、`error` |
| `level` | 正整数 | 从 1 开始的业务关卡编号 |
| `error_code` | 字符串 | 稳定业务错误码 |
| `stage` | 字符串 | 建议为 `engine_init`、`subpackage_load`、`login`、`player_data_init`、`scene_load`、`first_interactive` |
| 各关联 ID | 非空字符串 | 至少在同游戏、平台、安装和会话内唯一。一次尝试或调用的关联事件共用 ID |

分析投影只读取计算所需的标量。分析用字符串最多 128 字符；版本、平台等公共字段沿用 M1 限制。事件属性中避免放入姓名、登录凭证、玩家输入或精确位置。

## 启动、登录、会话

| 事件 | 必填业务属性 | 可选属性 | 含义 |
| --- | --- | --- | --- |
| `app_boot` | — | `startup_type` 及公共维度 | 客户端代码首次可观测启动 |
| `startup_stage_start` | stage、stage_trace_id | — | 某次阶段开始 |
| `startup_stage_end` | stage、stage_trace_id、result，失败时 error_code | duration_ms | 同一阶段尝试的终止 |
| `game_ready` | — | duration_ms、online_mode | 首次达到可交互游戏状态 |
| `startup_error` | stage、error_code | — | 客户端显式报告终止性启动异常 |
| `login_start` | — | — | 登录尝试开始 |
| `login_result` | result，失败时 error_code | duration_ms | 登录尝试返回结果 |
| `offline_mode_enter` | reason（字符串） | — | 确认降级为单机模式 |
| `session_show`、`session_hide`、`session_heartbeat` | — | scene、level、launch_source、online_mode | 前后台状态及有效前台心跳 |

## 首局与关卡

| 事件 | 必填业务属性 | 可选属性 | 含义 |
| --- | --- | --- | --- |
| `home_enter`、`tutorial_start`、`tutorial_complete` | scene（字符串） | duration_ms | 首页、新手教程开始及完成 |
| `level_start` | level、attempt_id | scene | 一次关卡尝试开始。SDK 内部的 level_attempt_id 写为协议属性 attempt_id，每次重试生成新值 |
| `level_complete` | level、attempt_id | duration_ms、scene | 对应尝试成功通关 |
| `level_fail` | level、attempt_id | duration_ms、reason、scene | 对应尝试明确失败 |
| `level_progress` | level、attempt_id、checkpoint、progress | scene | 关内里程碑。progress 为正整数，含义由游戏定义 |
| `level_event` | level、attempt_id、checkpoint | progress、reward_id、duration_ms、reason、custom_data、scene | 同一次关卡尝试中的玩法行为 |

Capybara 的 `progress` 是波次号，同一波的 `wave_start` 和 `wave_clear` 使用相同的值。`level_event` 的初始节点如下。

| checkpoint | 上报时机 |
|---|---|
| `battle_start` | 本次尝试首次正式接战 |
| `random_reward` | 玩家确认强化选择。可用 `reward_id` 记录所选奖励，`custom_data` 对象记录候选项等游戏专属属性 |
| `power_fire_start` | 能量宣泄实际开始 |
| `power_fire_end` | 能量宣泄结束。可带 `duration_ms` 和 `reason`，如 `released` 或 `energy_depleted` |

其他游戏可定义自己的节点。`level_event` 在已知当前阶段时可附带正整数 `progress`。进度和玩法行为均复用当前尝试的 `attempt_id`，在该次尝试结算前上报。

## 广告

| 事件 | 必填业务属性 | 可选属性 | 含义 |
| --- | --- | --- | --- |
| `ad_opportunity` | placement（字符串）、opportunity_id | level | 一次可触发广告机会 |
| `ad_button_click` | opportunity_id | ad_trace_id、placement、level | 玩家点击前述机会 |
| `ad_show_request` | ad_trace_id、opportunity_id、placement | preload_id、level、reward_expected（布尔） | 发起一次 SDK 展示调用。每次重试生成新的 ad_trace_id，实际使用预加载才带上对应 preload_id |
| `ad_show_success` | ad_trace_id | duration_ms、placement | SDK 展示调用成功结果 |
| `ad_show_fail` | ad_trace_id、error_code | duration_ms、placement | SDK 展示调用失败结果 |
| `ad_complete`、`ad_skip` | ad_trace_id | placement、duration_ms | SDK 完整观看、跳过回调 |
| `ad_reward_granted` | ad_trace_id | placement | 业务确认发奖成功 |
| `ad_preload_start` | preload_id、placement | — | 一次预加载开始 |
| `ad_preload_success`、`ad_preload_fail` | preload_id，失败时 error_code | placement、duration_ms | 预加载完成结果 |

有效广告展示、广告收入和 eCPM 由平台数据提供。M2 展示 SDK 调用与客户端回调的观测结果。

## 入口与异常

| 事件 | 必填业务属性 | 可选属性 | 含义 |
| --- | --- | --- | --- |
| `shortcut_offer`、`shortcut_click`、`sidebar_offer`、`sidebar_click` | source（字符串） | — | 主屏幕快捷入口和侧边栏机会及点击 |
| `shortcut_result`、`sidebar_reward_claim` | source、result | error_code | 添加快捷方式或侧边栏领奖结果 |
| `runtime_error`、`network_error` | error_code | stage、sanitized_message（字符串） | 运行时或网络异常。消息须先去除凭证和个人信息 |

触发时机、上报重试及 Cocos Creator 2.4.x 代码示例见 [客户端接入指南](CLIENT_INTEGRATION_GUIDE.md)。真实项目中的回调与桥接方式由 M3 真机验证。

## TikTok 复访奖励 V1

复用公共协议和 `schema_version: 1`。以下必填属性属于客户端业务契约，沿用通用自定义属性的写入校验。旧版侧边栏和桌面快捷方式事件继续使用原协议。

| 属性 | 类型 | 含义 |
| --- | --- | --- |
| `campaign` | 字符串 | 本版固定为 `revisit_v1` |
| `revisit_trace_id` | 非空字符串 | 一次奖励业务尝试的关联 ID。同一游戏、平台、安装和奖励场景内，每次新尝试用新 ID。同一次尝试的查询、发奖和上报沿用 ID，跨会话续接也沿用 ID。能确认对应入口时，入口可携带该 ID |
| `reward_scene` | 枚举字符串 | `REVISIT_EDUCATION` 或 `ADD_TO_DESKTOP` |
| `scene` | 字符串或非负整数 | TikTok 原始进入场景。数值场景建议转为字符串并保留原值 |
| `launch_source` | 枚举字符串 | `sidebar`、`shortcut`、`scan_qrcode`、`direct` 或 `unknown`。无法识别时可省略 |
| `reward_amount` | 非负整数 | 服务端首次发奖成功响应中的实际钻石数量，当前两种奖励均为 20 |
| `eligible` | 布尔值 | 成功查询返回的资格。查询失败时可省略 |
| `result` | 枚举字符串 | `success` 或 `failure` |
| `error_code` | 字符串 | 稳定的脱敏错误码 |
| `duration_ms` | 非负整数 | 当前操作耗时，单位毫秒 |
| `stage` | 字符串 | 异常发生阶段，推荐 `query`、`grant`、`report` |

每个复访事件都携带 `campaign`。奖励业务事件还携带 `revisit_trace_id` 和 `reward_scene`，可附带 `duration_ms`。

| 事件 | 其他必填属性 | 触发时机 |
| --- | --- | --- |
| `revisit_entry` | 可识别时填 `scene`、`launch_source` | 确认一次真实外部进入时记录一次。普通前后台切换沿用会话事件 |
| `revisit_reward_query` | `result`，成功时 `eligible`，失败时 `stage`、`error_code` | 每次资格查询返回成功、失败或超时时记录。成功无资格填 `eligible: false` |
| `revisit_reward_eligible` | `eligible: true` | 观测到本次尝试获得资格时记录 |
| `revisit_reward_granted` | `reward_amount` | 客户端收到服务端首次发奖成功结果时记录 |
| `revisit_reward_duplicate` | — | 服务端返回 `already_granted` 时记录，表示已有领取记录 |
| `revisit_reward_grant_failed` | `stage`、`error_code` | 发奖请求失败或客户端观测到超时时记录 |
| `revisit_reward_report_invoked` | — | TikTok 平台 API 已调用且未同步抛错时记录，调用计数只反映客户端观测 |
| `revisit_reward_report_failed` | `stage`、`error_code` | 平台上报发生同步异常或可观测的异步失败时记录 |
