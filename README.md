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
go run ./cmd/bcrypt-hash
go build -o ../.local/analytics.exe ./cmd/analytics
Pop-Location
# 将上一步输出的哈希填入 config.yaml 的 dashboard.admin_password_hash。
.\.local\analytics.exe
```

### Linux

在项目根目录执行。运行环境也可直接使用预先构建的 Linux 可执行文件和 `dashboard/dist`。

```sh
(cd dashboard && npm ci && npm run build)
[ -e config.yaml ] || cp config.example.yaml config.yaml
mkdir -p .local
(cd server && go run ./cmd/bcrypt-hash)
# 将上一步输出的哈希填入 config.yaml 的 dashboard.admin_password_hash。
(cd server && go build -o ../.local/analytics ./cmd/analytics)
./.local/analytics
```

从其他目录启动时，可通过 `-config` 指定文件，例如 `/opt/game-analytics/analytics -config /etc/game-analytics/config.production.yaml`。从 `server` 目录直接运行源码可用 `go run ./cmd/analytics -config ../config.yaml`。

在浏览器打开 `http://127.0.0.1:8080/`。服务自动初始化 `events`、`users` 与 `user_daily_activity` 及相应索引，升级既有数据库时会回填尚存的事件。初始化期间存活检查返回 200，就绪检查和有效上报返回 503。MongoDB 可用后服务会自动重试。静态页面和 API 由同一个服务提供。开发前端时可在 `dashboard` 下运行 `npm.cmd run dev`，Vite 会把 API 和健康检查代理到本机 8080。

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

## M2 运营分析

登录后选择「运营分析」。八个模块共用日期、游戏、版本和平台筛选。留存按设置中的统计时区和自然日计算，D1、D3、D7 未成熟时显示「暂无数据」。可从异常记录打开对应的用户事件列表或会话时间线。TikTok 新版复访奖励的统计口径见 [指标定义](METRICS_DEFINITION.md#tiktok-复访奖励)。

「异常分析」支持从异常类型下钻到错误指纹、脱敏堆栈和原始事件样本。SDK v1.2.0 可上报结构化运行时诊断。实际 API 响应、截图及部署步骤见 [运行时诊断验收报告](RUNTIME_DIAGNOSTICS_V1_ACCEPTANCE_REPORT.md)。

```powershell
node tools/simulator/m2.mjs --mode fixed --date 2026-11-19
node tools/simulator/m2.mjs --mode random --date 2026-11-21 --users 500 --seed 31
node tools/simulator/m2.mjs --mode random --date 2026-11-21 --users 100 --version 1.1.0 --device Pixel-8 --online offline --platform tiktok
```

模拟器通过真实上报接口写入数据，固定使用 `test` 环境。建议在独立测试库或测试游戏中运行。固定模式默认复用设计中的 10 位玩家与 2026-11-28 日期，可用 `--date` 改成较早的日期以验证成熟的 D7。相同参数重跑时沿用事件 ID，可用 `--delivery initial` 和 `--delivery late` 分开验证迟到补报。随机模式支持 `--seed` 重现样本。命令会跳过未来时间的事件并显示数量。使用 `--zone` 与看板的统计时区对齐。

事件契约、指标口径和接入示例见 [事件字典](EVENT_DICTIONARY.md)、[指标定义](METRICS_DEFINITION.md)和 [客户端接入指南](CLIENT_INTEGRATION_GUIDE.md)。实测结果见 [M2 最终验收报告](M2_FINAL_ACCEPTANCE_REPORT.md)。

## M3.1 客户端 SDK

将 `sdk/typescript/src/` 复制到游戏工程。使用本地打包的 SDK 时，发布包位于 `sdk/typescript/release/`，解压后复制其中的 `src/`。浏览器预览可选用随包提供的浏览器适配器，TikTok 小游戏使用由游戏工程提供的宿主适配器。初始化、全部标准事件示例与联调步骤见 [SDK 接入指南](sdk/typescript/SDK_INTEGRATION_GUIDE.md)。

在 `sdk/typescript` 中执行 `npm ci`、`npm run check` 和 `npm test` 可复现编译及单元测试。为 `npm run test:integration` 提供指向构建后 Go 服务和本地 `mongod` 的 `M1_ANALYTICS`、`M1_MONGOD` 环境变量，测试会启动独立实例和数据库。实际结果见 [SDK 验收报告](sdk/typescript/SDK_ACCEPTANCE_REPORT.md)。

## 配置

完整参数及取值范围见 [config.example.yaml](config.example.yaml)。配置优先级从低到高为程序默认值、YAML、非空的 `ANALYTICS_*` 环境变量。默认从进程工作目录读取 `config.yaml`，文件缺失时可继续用默认值和环境变量启动。通过 `-config` 指定的文件必须存在。未知字段、非法值或不允许的配置组合会导致服务退出并输出诊断。

`-config` 的相对路径以进程工作目录为准。YAML 的 `dashboard.dir` 以所选 YAML 文件所在目录为准，省略时使用同一基准下的 `../dashboard/dist`。兼容旧行为，`ANALYTICS_DASHBOARD_DIR` 的相对路径以进程工作目录为准。绝对路径可直接使用。

看板使用单管理员账号。首次启动需在 `dashboard.admin_password_hash` 填写 bcrypt 哈希。可以从 `server` 目录运行 `go run ./cmd/bcrypt-hash`，终端会隐藏输入并输出哈希。已有哈希时可跳过生成步骤。升级旧配置时删除 `dashboard.local_admin` 和明文 `dashboard.admin_password`。含实际凭证的运行文件使用被 Git 忽略的 `config.yaml` 或 `config.<名称>.yaml`。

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
| `dashboard.admin_user` | `ANALYTICS_ADMIN_USER` | 空 |
| `dashboard.admin_password_hash` | `ANALYTICS_ADMIN_PASSWORD_HASH` | 空，必须填写，支持 cost 10–14 |
| `dashboard.session_ttl_seconds` | `ANALYTICS_SESSION_TTL_SECONDS` | 86400（24 小时，固定有效期） |
| `analytics.time_zone` | `ANALYTICS_TIME_ZONE` | `Asia/Manila` |
| `analytics.query_max_days` | `ANALYTICS_QUERY_MAX_DAYS` | 7 |
| `analytics.startup_observation_seconds` | `ANALYTICS_STARTUP_OBSERVATION_SECONDS` | 60 |
| `ingest.token` | `ANALYTICS_INGEST_TOKEN` | 空 |
| `ingest.max_batch` | `ANALYTICS_MAX_BATCH` | 50 |
| `ingest.max_body_bytes` | `ANALYTICS_MAX_BODY_BYTES` | 262144 |
| `ingest.max_properties_bytes` | `ANALYTICS_MAX_PROPERTIES_BYTES` | 16384 |

服务需要数据库账号具备创建集合和索引、修改集合及 TTL、移除旧 TTL 索引以及读写业务集合的权限。首次升级会将原始事件的全量 TTL 索引迁为部分 TTL 索引，历史投影确认后原始事件才能过期。统计时区随历史库固定，换时区需使用独立库或迁移。原始事件和服务接收以 UTC BSON Date 保存。部署独立环境时使用不同数据库和数据库账号。

生产服务使用回环地址，公网 HTTPS 由同机反向代理终止。代理必须保留原始 Host，并覆盖转发协议和客户端 IP。以下为 HTTPS 虚拟主机中的转发配置。

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Real-IP $remote_addr;
}
```

生产应用拒绝非 HTTPS 请求。会话 Cookie 使用 HttpOnly、SameSite=Strict，HTTPS 下设置 Secure。登录和退出等写操作要求 `Origin` 与当前站点同源。单一客户端在 15 分钟内累计 5 次错误登录后锁定 15 分钟，锁定时返回 429 和 `Retry-After`。会话在退出、到期或服务重启后失效。

## HTTP 接口

```powershell
curl.exe http://127.0.0.1:8080/health/live
curl.exe http://127.0.0.1:8080/health/ready
```

健康接口无需登录。浏览器打开看板后会检查登录状态，未登录时转到 `/login`。管理 API 要求会话 Cookie，未登录时返回 401。通过 PowerShell 调用可使用以下流程。

```powershell
$base = 'http://127.0.0.1:8080'
$credential = Get-Credential -UserName 'admin' -Message '请输入看板管理员密码'
$body = @{
  username = $credential.UserName
  password = $credential.GetNetworkCredential().Password
} | ConvertTo-Json
$origin = @{ Origin = $base }
Invoke-RestMethod "$base/api/v1/admin/auth/login" -Method Post -Headers $origin -ContentType 'application/json' -Body $body -SessionVariable adminSession
Remove-Variable body
Invoke-RestMethod "$base/api/v1/admin/auth/status" -WebSession $adminSession
Invoke-RestMethod "$base/api/v1/admin/summary?game_id=demo-game" -WebSession $adminSession
Invoke-RestMethod "$base/api/v1/admin/auth/logout" -Method Post -Headers $origin -WebSession $adminSession
```

看板从 `GET /api/v1/admin/config` 读取当前游戏白名单、时区和环境。游戏客户端上报独立于管理员会话，配置上报令牌时使用 Bearer 凭据。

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

事件列表和汇总查询须提供 `game_id` 或 `all_games=true`，可选 `event_name`、`anonymous_id`、`session_id`、`platform`。同一参数可重复传入多个值，匹配其中任意一个，不同参数同时生效。传入 `from` 和 `to` 时必须成对提供 RFC3339 时间，也可用 `from_local` 和 `to_local` 提供统计时区的本地日期时间（如 `2026-12-01T15:30`）。查询范围为 `[from, to)`，省略时默认统计时区的当日。事件列表按事件时间降序，会话时间线按 `sequence` 升序。两者均支持传 `page=last` 跳到最后一个可访问页。分页参数为 `page`（1–10000）和 `page_size`（1–100，默认 50），响应的 `has_more` 表示能否继续翻页。

看板的下拉选项由 `GET /api/v1/admin/filter-values` 返回。传入游戏、时间范围和 `field`（`event_name`、`anonymous_id`、`session_id`、`platform` 或 `game_version`），可用 `search` 按内容查找，单次最多返回 100 个不同值。运营分析下拉框使用统计时区的 `date_from` 和 `date_to`，两个日期均包含。选择游戏「全部」时，事件、汇总和下拉选项接口使用 `all_games=true` 代替 `game_id`，查询当前环境所有获准的游戏。汇总按游戏分别去重匿名用户和会话。会话时间线仍要求 `game_id`。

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
$env:M2_CAPACITY = '1'
node --test tools/simulator/m2.integration.test.mjs
Push-Location server
go test -count=1 ./...
Pop-Location
```

先构建前端，再运行集成测试。脚本生成独立的 YAML 配置，在回环端口创建测试库并在结束时关闭自己启动的进程。设置 `M2_CAPACITY=1` 时验证 10,000、50,000 和 100,000 条真实 HTTP 上报的容量边界。设置 `M1_MONGOD` 后，Go 测试还会启动自己的 MongoDB TTL 测试实例。日志、截图和容量 JSON 保存到忽略的 `.local/m1-test-*` 和 `.local/m2-test-*`。M1 的原始验收见 [M1 验收报告](M1_ACCEPTANCE_REPORT.md)。
