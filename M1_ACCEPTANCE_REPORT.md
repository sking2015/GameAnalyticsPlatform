# M1 验收报告

2026-12-01 在 Windows 本地使用 Go 1.26.2、Node.js 24.14.0、MongoDB 8.0.16 和无头 Chrome 验收。集成测试使用随机回环端口、独立 MongoDB 进程与数据目录，数据库名为 `game_analytics_m1_test`。

## 执行结果

| 命令 | 结果 |
| --- | --- |
| `npm.cmd run build`（`dashboard`） | TypeScript 检查与 Vite 构建通过 |
| `go test -v ./...`（`server`） | 两项 Go 测试通过，验证环境隔离、过载 429 和等待写入确认 |
| `go vet ./...`（`server`） | 通过 |
| `go build -o ../.local/analytics.exe ./cmd/analytics`（`server`） | 构建通过 |
| `node --test tools/simulator/m1.integration.test.mjs`（项目根目录） | 6 项通过，0 失败，0 跳过，含真实浏览器断言 |

集成测试运行时设置了 `M1_MONGOD`、`M1_ANALYTICS` 和 `M1_BROWSER`，分别指向 MongoDB、服务与 Chrome 可执行文件。等价复现命令见 [README](README.md#测试)。最终运行的日志位于 `.local/m1-test-RnLhvs`。

## 验收清单

| 验收项 | 实测 |
| --- | --- |
| 空库启动与自动初始化 | MongoDB 启动前，liveness 返回 200，就绪检查和有效上报返回 503。启动后自动初始化，空库汇总为 0 / 0 / 0 |
| 首次上报 | 模拟器通过真实 HTTP 上报，新增 10、重复 0。汇总为 10 / 2 / 3 |
| 同一批重发 | 新增 0、重复 10。汇总和浏览器均为 10 / 2 / 3 |
| 补一条 | 新增 1、重复 0。汇总和浏览器均为 11 / 2 / 3 |
| 混合重复与新增 | 同一批含两条不同事件及一条同批重复事件，返回新增 2、重复 1 |
| 查询及时间线 | 验证事件名、匿名用户、会话及时间范围筛选，分页、右端时间排除、游戏隔离和会话序号排序。浏览器验证属性弹窗、会话时间线和事件筛选 |
| 非法与超限请求 | 违反字段要求、错误环境或游戏、51 条批次返回 400。超过 256 KiB 返回 413。拒绝后总数仍为 11 / 2 / 3 |
| 管理端与上报鉴权 | 未授权访问页面、静态资源、管理 API 和上报接口均返回 401。授权浏览器可加载页面与数据 |
| 断线与恢复 | 停止 MongoDB 后，liveness 仍为 200，就绪检查和上报返回 503。恢复数据库后，同一事件重试新增 1，再重试计为重复 |
| 服务重启与 TTL 配置 | 恢复样本入库后，重启 Go 服务并将 TTL 从 30 天调为 31 天。初始化完成、健康检查恢复，12 / 2 / 3 仍可查询 |

## 看板截图

重发和补发后的看板截图保存在本机 `docs/m1/`。

## 未通过与未验证

最终验收运行的失败数为 0。TTL 实际清理周期、MongoDB 7.x 兼容性和生产 VPS 负载未实测。MongoDB 下载和依赖安装使用了联网执行权限，测试数据通过独立本地实例验证。

下一步在确认本轮截图与交付后，再按设计开始 M2 的固定数据集和指标断言。

## YAML 配置重构回归验收

2026-12-01 在 Windows 使用本机已安装的 MongoDB 8.2 可执行文件启动隔离测试实例，并用无头 Chrome 验证看板。集成测试的服务首次从独立工作目录读取默认 `config.yaml`，重启时从项目根目录用 `-config` 加载另一份文件，并用环境变量覆盖 TTL 和游戏白名单。

| 命令或检查 | 结果 |
| --- | --- |
| `go test -v ./...` | 通过。覆盖默认值、YAML 与环境变量优先级、相对与绝对路径、错误诊断及生产环境拒绝 local_admin |
| `go vet ./...` | 通过 |
| `go build -o ../.local/analytics-yaml.exe ./cmd/analytics` | Windows 构建通过 |
| `npm.cmd run build` | TypeScript 检查与看板构建通过 |
| `node --test tools/simulator/m1.integration.test.mjs` | 7 项通过，0 失败，0 跳过。覆盖错误配置退出、MongoDB 初始化、10 / 2 / 3 去重、补发 11 / 2 / 3、筛选、鉴权、超限、断线恢复及重启持久化 |
| `GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -o ../.local/analytics-linux-amd64 ./cmd/analytics`（对应 Go 构建环境） | 交叉编译通过，Linux VPS 运行未实测 |

集成测试日志和浏览器截图位于 `.local/m1-test-u8JkH1`。原有事件协议、MongoDB 集合与索引，以及看板查询均通过回归验收。

## 管理后台鉴权回归验收

| 验证 | 结果 |
| --- | --- |
| `go test -v ./...`、`go vet ./...` | 通过。覆盖生产 HTTPS、非回环来源的转发头不受信、生产 Cookie 属性、同源校验、临时锁定到期和旧绕过配置移除 |
| `go build`（服务和 bcrypt 哈希工具）、`npm.cmd run build -- --outDir ../.local/dashboard-auth` | Windows 后端与工具构建、前端类型检查与生产构建通过。Linux amd64 交叉编译通过 |
| `node --test tools/simulator/m1.integration.test.mjs`（MongoDB 8.2 和无头 Chrome） | 8 项通过，0 失败，0 跳过。验证正确和错误登录、管理 API 的匿名 401、刷新保留 Cookie、退出撤销 Session、到期与重启后需要重新登录、连续错误返回 429，以及埋点上报、去重、断线恢复和看板查询 |

本次集成测试日志与浏览器截图位于 `.local/m1-test-ctTbsX`。生产 HTTPS 在应用层通过模拟反向代理请求验证，实际 VPS 和反向代理部署未实测。
