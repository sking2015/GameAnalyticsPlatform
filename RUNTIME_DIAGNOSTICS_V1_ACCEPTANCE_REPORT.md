# GAP Runtime Diagnostics V1 验收报告

验收日期为 2026-12-05。测试使用模拟的 Cocos/TikTok 宿主 Adapter、本地 Go 服务、隔离的 MongoDB 8.2 实例及无界面 Chrome。测试和模拟生产实例使用独立数据库。实际 Capybara 真机联调由下一阶段集成验证。

## 交付与兼容性

- SDK v1.2.0 可将 `sdk/typescript/src/` 整目录复制到 Cocos Creator 2.4.x 工程。结构化调用、固定指纹测试向量和接入示例见 [事件字典](EVENT_DICTIONARY.md#运行时诊断-v1)和 [SDK 接入指南](sdk/typescript/SDK_INTEGRATION_GUIDE.md#运行时异常)。
- 旧 SDK 的双参数及字符串消息调用、离线队列、批量发送、重试、安装 ID 与去重键保持兼容。新字段为可选属性，沿用 `runtime_error`、`POST /api/v1/events/batch` 与 `schema_version: 1`。更新服务端与看板后，历史无指纹事件保留在各自的 `legacy` 分组。
- 诊断读取复用 `events` 和既有 `game_event_time` 等索引。无需增加集合、索引、迁移脚本、回填或重写历史事件。

## API 与看板

| 管理员接口 | 返回内容 |
| --- | --- |
| `GET /api/v1/admin/analytics?section=exceptions` | 原有异常类型、设备及版本、最近 30 条追踪记录 |
| `GET /api/v1/admin/analytics/exceptions` | 指纹组、筛选范围的去重总体、页码及 `has_more`；支持 `sort=events` 或 `sort=users` |
| `GET /api/v1/admin/analytics/exceptions/details` | 须提供完整分组键。返回该组统计、设备与场景分布，以及当前页的原始事件样本及其诊断字段 |

列表使用 `game_id` 或 `all_games=true`，并接受 `date_from`、`date_to`、`environment`、`game_version`、`platform`、`event_name`、`error_code`、`stage`、`error_fingerprint`、`page` 和 `page_size`。日期按部署统计时区解释。详情需单个游戏、版本、平台、事件类型、错误码、阶段及指纹，并沿用选定的日期与环境。已有会话 API 接收对应版本和环境，继续按会话顺序分页。

指纹投影最多读取 50,001 条候选文档以判定上限。达到 50,000 条时可返回结果。超过上限时报 HTTP 422，需按日期、游戏或其他条件缩小范围。列表响应不传输堆栈。详情样本一次最多读取 10 条，设备及场景分布各显示前 10 项。指标计算见 [异常诊断口径](METRICS_DEFINITION.md#运行时异常诊断)。

## 验收证据

Go 全量测试、SDK TypeScript 检查与 15 项单元测试、看板生产构建均通过。真实 HTTP、MongoDB 和 Chrome 的 SDK 集成运行报告 6 项通过；M1 和 M2 模拟器回归报告 15 项通过。SDK 验收包含生产构建看板的实际浏览器操作。

本机容量测试在 50,000 条事件上聚合出 800 组和 1,000 个去重安装。请求每页 25 组，首次响应为 HTTP 200，耗时 1,338 毫秒，响应体 8,558 字节。加入第 50,001 条后返回 422，按错误指纹缩小范围后返回 200。这是本机测试结果。

| 场景 | 验证 |
| --- | --- |
| 新旧协议 | 旧版上报进入原异常类型表及 `legacy` 分组，字符串调用仍上报。错误对象中的抛错 getter 与递归调用不会影响游戏 |
| 资源异常归并 | 同一资源只改动态 URL 参数时指纹不变。两种资源生成独立组。测试上报 7 条资源异常，分别得到 6 条和 1 条 |
| JS 异常拆分 | `TypeError` 和 `RangeError` 分组不同。详情保留 `bundles/game.min.js:104:22` 和后续帧 |
| 去重与隔离 | 资源异常组内分别为 2 个和 1 个安装，总体仍为 2 个。重传计为重复。覆盖不同游戏、版本、平台、日期及测试与模拟生产配置 |
| 数据安全 | 独立校验属性类型、UTF-8 字节及帧数。对凭证、带参 URL、敏感属性和注入标记的直接 API 验证使用真实 MongoDB 上已持久化的记录 |
| 诊断操作 | 从类型表下钻到指纹列表及详情，复用原始属性窗口和会话追踪；验证复制信息中的发布包堆栈 |
| 原有功能 | M1、M2 及 SDK 测试覆盖启动、漏斗、关卡、广告、留存、复访、上报重试与离线重启 |
| 容量 | 模拟器上报 50,000 条诊断事件，API 只返回一页指定数量的短字段。补报 1 条触发 HTTP 422，按指纹筛选后可继续查询 |

- [真实 API 响应](docs/runtime-diagnostics/runtime-diagnostics-api.json)
- [容量边界响应与耗时](docs/runtime-diagnostics/runtime-diagnostics-capacity.json)
- [异常类型下钻后的指纹列表](docs/runtime-diagnostics/runtime-diagnostics-groups.png)
- [异常详情、样本与发布包堆栈](docs/runtime-diagnostics/runtime-diagnostics-detail.png)

## 复现和部署

1. 在 `server` 执行 `go test -count=1 ./...` 并构建 `./cmd/analytics`。在 `dashboard` 执行 `npm ci` 和 `npm run build`。在 `sdk/typescript` 执行 `npm ci`、`npm run check`、`npm test`。
2. 将 `M1_ANALYTICS`、`M1_MONGOD`、`M1_DASHBOARD` 指向本机编译的服务、MongoDB 可执行文件和看板构建目录。设置 `M1_BROWSER` 指向 Chrome 可执行文件以启用浏览器验收与截图，设置 `GAP_RUNTIME_CAPACITY=1` 以执行 50,001 条容量用例。
3. 在 `sdk/typescript` 执行 `npm run test:integration`。从仓库根目录执行 `node --test tools/simulator/m1.integration.test.mjs tools/simulator/m2.integration.test.mjs`。真实响应、截图与服务日志位于测试输出所列的 `.local/` 目录。
4. 测试发布时将 Go 可执行文件与同一提交的 `dashboard/dist` 一起更新。沿用测试环境配置、测试数据库、允许的游戏 ID、时区和管理员配置。重启后检查 `/health/live` 与 `/health/ready`，用测试构建上报两种资源错误和两种 JS 异常，再核对环境筛选、分组、详情和会话追踪。
5. 测试与游戏真机联调通过后，由发布人员把相同提交构建的服务与看板发布到生产实例。沿用生产 HTTPS 路由、生产环境配置、生产数据库和现有 TTL。先验证健康检查、旧版异常表及新指纹接口，再切换小游戏的生产构建。回滚时一起恢复上一个版本的二进制和看板资源。
