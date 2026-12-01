# GameAnalyticsPlatform

M1 提供从 HTTP 批量上报到 MongoDB 持久化，再到浏览器看板的链路。服务使用 Go、Gin 和 MongoDB Go Driver v2。看板使用 Vue 3、TypeScript、Vite 和 Element Plus。

## 启动

需要 Go 1.26、Node.js 22.12+ 和 MongoDB 7.0+。以下命令在仓库根目录执行。已有监听在本机 27017 的开发 MongoDB 时可以直接使用，否则在独立终端启动本地实例。

```powershell
New-Item -ItemType Directory -Force .local/mongo-data | Out-Null
mongod --bind_ip 127.0.0.1 --port 27017 --dbpath .local/mongo-data
```

### Windows

在项目根目录的 PowerShell 中构建前端和服务，再从根目录运行服务。已有可执行文件和 `dashboard/dist` 时，可直接准备配置并启动。

```powershell
Push-Location dashboard
npm.cmd ci
npm.cmd run build
Pop-Location

if (-not (Test-Path -LiteralPath config.yaml)) {
  Copy-Item -LiteralPath config.example.yaml -Destination config.yaml
}
New-Item -ItemType Directory -Force .local | Out-Null
Push-Location server
go build -o ../.local/analytics.exe ./cmd/analytics
Pop-Location
.\.local\analytics.exe
```

### Linux

在项目根目录执行。运行环境也可直接使用预先构建的 Linux 可执行文件和 `dashboard/dist`。

```sh
(cd dashboard && npm ci && npm run build)
[ -e config.yaml ] || cp config.example.yaml config.yaml
mkdir -p .local
(cd server && go build -o ../.local/analytics ./cmd/analytics)
./.local/analytics
```

从其他目录启动时，可通过 `-config` 指定文件，例如 `/opt/game-analytics/analytics -config /etc/game-analytics/config.production.yaml`。从 `server` 目录直接运行源码可用 `go run ./cmd/analytics -config ../config.yaml`。

在浏览器打开 `http://127.0.0.1:8080/`。服务自动创建 `events` 集合、校验规则及五个索引。初始化期间存活检查返回 200，就绪检查和有效上报返回 503。MongoDB 可用后，服务会自动完成初始化。静态页面和 API 由同一个服务提供。开发前端时可在 `dashboard` 下运行 `npm.cmd run dev`，Vite 会把 API 和健康检查代理到本机 8080。

## 模拟上报

在仓库根目录运行以下命令，每条命令执行后点击看板的“刷新”。首次运行请使用空的开发数据库，例如将 `mongodb.database` 设为一个新的 `m1_manual_test`。固定事件 ID 允许重复执行同一批次进行去重验证，已入库事件保留第一次写入的时间和属性。

```powershell
$anchor = (Get-Date).ToUniversalTime().ToString('o')
node tools/simulator/simulate.mjs --mode initial --at $anchor
node tools/simulator/simulate.mjs --mode repeat --at $anchor
node tools/simulator/simulate.mjs --mode extra --at $anchor
```

| 步骤 | 新增 | 重复 | 看板事件 / 匿名用户 / 会话 |
| --- | ---: | ---: | --- |
| 首次发送 | 10 | 0 | 10 / 2 / 3 |
| 重发 | 0 | 10 | 10 / 2 / 3 |
| 补一条 | 1 | 0 | 11 / 2 / 3 |

模拟器可用 `--mode all` 连续执行三步，`--at` 指定事件起始时间，`--url` 和 `--game` 指定目标和游戏。默认模拟时间从当前时刻开始，持续 23 秒。数据跨统计日时，在看板输入覆盖该批次的起止时间。设置了上报令牌时，模拟器从 `ANALYTICS_INGEST_TOKEN` 读取。模拟器固定发送 `test` 环境。

## 配置

完整参数及取值范围见 [config.example.yaml](config.example.yaml)。配置优先级从低到高为程序默认值、YAML、非空的 `ANALYTICS_*` 环境变量。默认从进程工作目录读取 `config.yaml`，文件缺失时可继续用默认值和环境变量启动。通过 `-config` 指定的文件必须存在。未知字段、非法值或不允许的配置组合会导致服务退出并输出诊断。

`-config` 的相对路径以进程工作目录为准。YAML 的 `dashboard.dir` 以所选 YAML 文件所在目录为准，省略时使用同一基准下的 `../dashboard/dist`。兼容旧行为，`ANALYTICS_DASHBOARD_DIR` 的相对路径以进程工作目录为准。绝对路径可直接使用。

示例配置仅启用测试环境的回环地址模式。程序默认关闭 `dashboard.local_admin`，生产即使监听在回环地址也必须关闭该项，并设置 Basic Auth 凭证、上报令牌以及生产游戏白名单。含真实凭证的运行文件使用被 Git 忽略的 `config.yaml` 或 `config.<名称>.yaml`。

| YAML 字段 | 兼容环境变量 | 程序默认值 |
| --- | --- | --- |
| `server.addr` | `ANALYTICS_ADDR` | `127.0.0.1:8080` |
| `server.environment` | `ANALYTICS_ENV` | `test` |
| `server.concurrency` | `ANALYTICS_CONCURRENCY` | 16 |
| `server.timeout_seconds` | `ANALYTICS_TIMEOUT_SECONDS` | 3 |
| `mongodb.uri` | `ANALYTICS_MONGO_URI` | `mongodb://127.0.0.1:27017` |
| `mongodb.database` | `ANALYTICS_DB` | `game_analytics_test` |
| `mongodb.ttl_days` | `ANALYTICS_TTL_DAYS` | 30 |
| `games.allowlist` | `ANALYTICS_GAMES`（逗号分隔） | `[demo-game]`，仅限测试 |
| `dashboard.dir` | `ANALYTICS_DASHBOARD_DIR` | `../dashboard/dist` |
| `dashboard.local_admin` | `ANALYTICS_LOCAL_ADMIN` | `false` |
| `dashboard.admin_user` | `ANALYTICS_ADMIN_USER` | 空 |
| `dashboard.admin_password` | `ANALYTICS_ADMIN_PASSWORD` | 空 |
| `analytics.time_zone` | `ANALYTICS_TIME_ZONE` | `Asia/Manila` |
| `analytics.query_max_days` | `ANALYTICS_QUERY_MAX_DAYS` | 7 |
| `ingest.token` | `ANALYTICS_INGEST_TOKEN` | 空 |
| `ingest.max_batch` | `ANALYTICS_MAX_BATCH` | 50 |
| `ingest.max_body_bytes` | `ANALYTICS_MAX_BODY_BYTES` | 262144 |
| `ingest.max_properties_bytes` | `ANALYTICS_MAX_PROPERTIES_BYTES` | 16384 |

服务启动需要数据库用户具备创建集合及索引、修改集合及 TTL、读取和写入事件的权限。事件日期和服务接收日期都以 UTC 的 BSON Date 保存。部署独立环境时使用不同数据库和数据库账号。

## HTTP 接口

```powershell
curl.exe http://127.0.0.1:8080/health/live
curl.exe http://127.0.0.1:8080/health/ready
curl.exe 'http://127.0.0.1:8080/api/v1/admin/summary?game_id=demo-game'
curl.exe 'http://127.0.0.1:8080/api/v1/admin/events?game_id=demo-game&event_name=app_boot&anonymous_id=player-001&page=1&page_size=20'
curl.exe 'http://127.0.0.1:8080/api/v1/admin/sessions/session-001/events?game_id=demo-game'
```

启用鉴权时给管理请求加 `-u 用户名`，curl 会提示输入密码。健康接口公开。看板从 `GET /api/v1/admin/config` 读取当前游戏白名单、时区和环境。

上报接口示例中的时间为发出请求时的 UTC 时间。

```powershell
$event = @{
  event_id = 'manual-001'; schema_version = 1; event_name = 'app_boot'
  anonymous_id = 'player-001'; session_id = 'session-001'; sequence = 1
  timestamp = (Get-Date).ToUniversalTime().ToString('o'); elapsed_ms = 0
  game_version = '1.0.0'; platform = 'tiktok'; properties = @{ startup_type = 'cold' }
}
$body = @{ game_id = 'demo-game'; environment = 'test'; events = @($event) } | ConvertTo-Json -Depth 8
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:8080/api/v1/events/batch' -ContentType 'application/json' -Body $body
```

成功响应为 `{"accepted":1,"duplicates":0}`。同一游戏内相同 `event_id` 计为重复成功。协议字段全部必填，版本为 1，属性必须为对象（允许 `{}`），时间必须为 RFC3339，范围从 2000-01-01 UTC 至服务当前时间后 5 分钟。格式错误、环境错误或条数超限返回 400，整批写入前完成验证。请求体过大返回 413，过载返回 429，数据库失败或写入结果不确定返回 503。收到 429 或 503 时使用相同的事件 ID 重试整批。

查询必须提供 `game_id`，可选 `event_name`、`anonymous_id`、`session_id`。传入 `from` 和 `to` 时必须成对提供 RFC3339 时间，也可用 `from_local` 和 `to_local` 提供统计时区的本地日期时间（如 `2026-12-01T15:30`）。查询范围为 `[from, to)`，省略时默认统计时区的当日。事件列表按事件时间降序，会话时间线按 `sequence` 升序。分页参数为 `page`（1–10000）和 `page_size`（1–100，默认 50），响应的 `has_more` 表示能否继续翻页。

看板的下拉选项由 `GET /api/v1/admin/filter-values` 返回。传入游戏、时间范围和 `field`（`event_name`、`anonymous_id` 或 `session_id`），可用 `search` 按内容查找，单次最多返回 100 个不同值。选择游戏「全部」时，事件、汇总和下拉选项接口使用 `all_games=true` 代替 `game_id`，查询当前环境所有获准的游戏。汇总按游戏分别去重匿名用户和会话。会话时间线仍要求 `game_id`。

## 测试

```powershell
New-Item -ItemType Directory -Force .local | Out-Null
Push-Location server
go test ./...
go vet ./...
go build -o ../.local/analytics.exe ./cmd/analytics
Pop-Location

$env:M1_MONGOD = (Get-Command mongod).Source
$env:M1_ANALYTICS = (Resolve-Path .local/analytics.exe).Path
# 可选。有此项时执行真实浏览器断言并保存 PNG。
$env:M1_BROWSER = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
node --test tools/simulator/m1.integration.test.mjs
```

先构建前端，再运行集成测试。脚本生成独立的 YAML 测试配置，通过默认文件和 `-config` 分别启动服务。脚本只启动新的回环监听进程，使用独立数据目录和测试库，并在结束时关闭自己启动的进程。每次运行的日志和截图保存在 `.local/m1-test-*`。实际验收结果见 [M1_ACCEPTANCE_REPORT.md](M1_ACCEPTANCE_REPORT.md)。
