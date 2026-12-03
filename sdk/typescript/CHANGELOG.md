# GameAnalyticsSDK 更新记录

## v1.1.0 · 2026-12-03

- 新增 `levelProgress(attempt, checkpoint, progress)` 和 `levelEvent(attempt, checkpoint, options)`，沿用当前关卡尝试的 `level` 与 `attempt_id`。
- 接入指南包含 Capybara 波次开始与清完、首次接战、随机强化选择和能量宣泄示例。玩法事件可附带当前进度、奖励 ID、耗时、结束原因及游戏自定义数据。
- 沿用 `schema_version: 1` 和现有初始化方式。

## v1.0.0 · 2026-12-01

- 发布可直接复制的 TypeScript 源码，核心通过平台接口使用 HTTP、存储、时钟、定时器与随机源。包含可选浏览器适配器。
- 增加匿名安装标识、会话和序号管理、后台生命周期接口、离线恢复、批量上报、指数退避、`Retry-After` 和手动发送。
- 提供 M2 标准事件的类型安全辅助方法，管理启动阶段、关卡、广告机会、预加载与展示的关联字段。
- 增加 SDK 单元测试及基于 M2 固定场景的真实 Go 和 MongoDB 集成测试。
- 沿用 M2 事件契约和指标口径。关卡关联的传输字段仍为 `attempt_id`，广告展示调用结果仍为客户端 SDK 可观测结果。
