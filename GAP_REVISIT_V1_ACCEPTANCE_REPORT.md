# GAP TikTok 新版复访奖励分析 V1 验收报告

## 交付范围

运营分析新增「复访分析」标签页，提供渠道统计、每日趋势、奖励业务统计和异常诊断。管理员可用 `GET /api/v1/admin/analytics?game_id=<game>&section=revisit` 查询复访模块，可继续使用 `all_games=true` 及日期、版本、平台筛选。省略 `section` 时，响应在原有七个模块之后附加复访模块。环境由当前实例配置和数据库隔离。

## 修改文件

| 文件 | 修改 |
| --- | --- |
| `server/internal/analytics/revisit.go` | 聚合渠道、趋势、奖励事件及尝试、异常和追踪记录 |
| `server/internal/analytics/report.go`、`sections.go` | 扩充事件属性投影白名单，注册独立查询并纳入完整报告 |
| `server/internal/analytics/revisit_test.go` | 验证指标、关联作用域、异常、筛选、空数据和完整报告 |
| `dashboard/src/Analytics.vue` | 增加标签页及统计说明，复用通用表格和用户、会话追踪 |
| `tools/simulator/m2.integration.test.mjs`、`fixture.mjs`、`capture.mjs` | 验证真实 HTTP、MongoDB、环境隔离及可选 Chrome 页面链路 |
| `EVENT_DICTIONARY.md`、`METRICS_DEFINITION.md`、`CLIENT_INTEGRATION_GUIDE.md`、`README.md` | 更新协议、统计口径、接入和模块说明 |

`server/internal/repository/analytics.go` 的 MongoDB 投影直接读取 `analytics.PropertyNames`，新增字段随白名单生效。原有 128 字符分析投影上限、50,000 条查询上限、并发槽和请求超时继续生效。独立复访查询仅读取八种复访事件，无需加载日活动或用户历史。

## 事件协议与统计口径

客户端沿用 TypeScript SDK `track`、`schema_version: 1` 和 `POST /api/v1/events/batch`。`campaign` 为 `revisit_v1`，`reward_scene` 为 `REVISIT_EDUCATION` 或 `ADD_TO_DESKTOP`。两种奖励当前均为 20 钻石，统计读取实际回执金额。

| 事件 | 统计用途 |
| --- | --- |
| `revisit_entry` | 一条事件对应一次确认的真实进入。按 `launch_source`、原始 `scene` 和统计时区自然日分析，未识别来源归 `unknown`。前后台切换沿用原会话事件 |
| `revisit_reward_query` | 查询次数与查询失败次数。成功无资格用 `eligible: false`，仅计入查询次数 |
| `revisit_reward_eligible` | 获得资格的事件数和安装数 |
| `revisit_reward_granted` | 观测到的首次发奖事件数、安装数及 `reward_amount` 合计 |
| `revisit_reward_duplicate` | `already_granted` 重复请求次数，金额统计只读取首次发奖事件 |
| `revisit_reward_grant_failed` | 发奖失败次数及异常诊断 |
| `revisit_reward_report_invoked` | 已调用且未同步抛错的平台 API 次数 |
| `revisit_reward_report_failed` | 观测到的平台上报失败次数及异常诊断 |

安装按游戏、平台和匿名安装 ID 去重。查询失败、发奖失败和上报失败按 `stage`、`error_code`、`reward_scene`、`game_version` 聚合。独立模块返回最近 30 条异常供用户和会话追踪。

转化率以游戏、平台、安装、奖励场景和 `revisit_trace_id` 识别尝试。只关联当前筛选范围内的事件，允许跨会话。分子为同时观测到资格与首次发奖的尝试数。分母为有资格的尝试数扣除其中已领取的尝试，同一尝试同时出现首次发奖和重复回执时归为首次发奖。零分母返回 `value: null`。缺少有效场景或关联 ID 的事件保留基础计数。旧版侧边栏和桌面快捷方式事件继续参与原有指标。

金额反映客户端观察到的首次发奖，服务端完整账本未接入。上报调用不代表 TikTok 平台确认，平台奖励曝光次数不可观测。

## 测试结果

验收日期为 2026-12-04，使用本机隔离的 MongoDB 8.2 测试实例。

| 检查 | 结果 |
| --- | --- |
| `go test -count=1 ./...`，设置 `M1_MONGOD` | 通过，覆盖复访单元测试及真实 MongoDB 仓储测试 |
| `npm exec -- vue-tsc --noEmit` | 通过 |
| `npm exec -- vite build --configLoader native --outDir ../.local/dashboard-revisit` | 通过。当前沙箱限制默认 Vite 临时目录写入，使用原生配置加载器和预建的工作区输出目录 |
| `M2_CAPACITY=1` 下运行 M1、M2 模拟器集成测试 | 16 项全部通过。10,000 和 50,000 条完整报告查询返回 200，100,000 条完整查询返回 422。独立复访查询跳过这 100,000 条无关事件，返回空表 |
| 设置 `M1_BROWSER` 后运行 M2 模拟器集成测试 | 7 项全部通过。验证原有七个页面、复访表格与统计说明、异常会话追踪 |

复访用例覆盖两种奖励场景、成功无资格、首次发奖、重复请求、查询失败、发奖失败、平台上报失败、同一事件重传、同一安装多次尝试、不同安装、测试与生产配置隔离、各筛选项、新旧事件共存、空数据与零分母。独立报告和完整报告中的复访结果一致。

本地浏览器截图位于 `.local/m2-test-ggUCsh/revisit.png`，容量结果位于 `.local/m2-test-qI8wgg/capacity.json`。

## 部署步骤

1. 在 `dashboard` 运行 `npm ci` 和 `npm run build`。在 `server` 运行 `go test ./...`，再为目标操作系统构建 `./cmd/analytics`。将可执行文件与对应的 `dashboard/dist` 作为同一版本发布。
2. 先部署到测试环境。沿用现有配置中的 MongoDB、统计时区、游戏白名单、管理员和上报凭据。由当前环境配置选择相应数据库，应用复用原有事件集合和索引。
3. 重启测试服务，检查 `/health/live` 和 `/health/ready`。登录后验证复访标签页、`section=revisit` 与完整报告。通过测试客户端上报两种奖励场景，核对各 20 钻石的首次发奖、重复请求、异常追踪，以及游戏、日期、版本和平台筛选。
4. 测试验收后，经人工发布流程更新生产二进制及前端资源。沿用生产 HTTPS 代理与现有生产配置。验收失败时将二进制和前端资源一起回退至上一个版本。

本次验收使用本地隔离实例与模拟器数据。Capybara 真机联调及生产发布待实际部署验证。
