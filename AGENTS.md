# AGENTS.md — 后续 AI 维护交接

接手本仓库先读本文件，再按需 `grep -n` 局部读源码。**不要全量通读**（`lib/db.js` 1667 行、`web/serve.js` 1132 行、`collect-track.js` 1287 行）。

`README.md` 是面向人的文档，但不完全跟随代码演化；**与代码冲突时以代码和本文件为准**。

---

## 1. 项目定位与技术栈红线

- **形态**：B 站直播「网游 → 三角洲行动」专区（`area_id=878`）在播主播长期采集 + 网页看板。生产跑在 HP T628（`hpt628`，Debian）的 Docker 容器 `bili-delta-live` 内，端口 **7788**。
- **技术栈**：纯 Node.js，**零依赖**。没有 `package.json`、没有 `node_modules`、没有构建步骤。
  - 采集/服务端：Node `>=22.5`（依赖内置 `node:sqlite`）
  - 仅看网页：Node `>=18` 即可
- **红线（违反即不予合入）**：
  1. **禁止引入 npm 依赖**（`node_modules/` 已在 `.gitignore`）；**禁止前端构建工具**（无 webpack/vite/tsc）；**禁止外部 CDN**（页面只用本地 `web/*.css`、`web/*.js`）。
  2. **禁止把 `cookie.txt` / `.wbi-cache.json` / `data/` 提交入库**（`.gitignore` 已覆盖，不得 `git add -f` 绕过）。
  3. **禁止改动线上 `data/` 里的数据库文件**做“修复”，数据问题一律走代码或 SQL 迁移。

---

## 2. ⚠️ 三个副本的关系（最容易踩坑的一节）

同一份代码在本机有三个位置，**内容并不总是同步**：

| 位置 | 角色 | 有无 git | 有无 `test/` | 线上是否直读 |
| --- | --- | --- | --- | --- |
| `J:\py\虚拟环境\项目\bili-delta-live` | **本仓库**（origin: `hcy9546843522/bili-delta-live`），部署源 | ✅ `master` | ❌ 无 | 否 |
| `J:\tool\Reasonix Studio WorkArea\_work` | 开发/审计副本，**唯一带 `test/` 的地方** | ❌ 无 | ✅ 8 个测试文件 | 否 |
| `hpt628:/opt/1panel/apps/bili-delta-live/app` | **线上实际运行目录**（bind mount 进容器） | ❌ | ❌ | ✅ 是 |

**标准改动流程**：

```bash
# 1) 在 _work 改代码并跑测试（部署仓没有 test/，必须去 _work 测）
cd "J:/tool/Reasonix Studio WorkArea/_work"
node --check <改过的文件> && node --test test/*.test.js     # 期望 46 项全过

# 2) 同步到本仓库（只拷改动过的文件，不要整目录覆盖）
cp <改过的文件> "J:/py/虚拟环境/项目/bili-delta-live/<同路径>"

# 3) 上传到线上并重启容器
scp -o ConnectTimeout=10 <改过的文件> hpt628:/opt/1panel/apps/bili-delta-live/app/<同路径>/
ssh hpt628 'docker restart bili-delta-live'
```

**改完必须核对 md5 三处一致**，否则会出现“本机改了、线上没变”的假成功：

```bash
ssh hpt628 'md5sum /opt/1panel/apps/bili-delta-live/app/lib/db.js'   # 与本地 md5sum 比对
```

> **关于 `BATCH_LIMIT` 的一次历史事故（2026-12-03，已修复）**：当天曾把 `lib/bili.js` 与 `web/schedule.js` 的批量值从 150 降到 75，理由是想把 URL 从 2.6KB 压到 1.3KB。**当天即被实测推翻**——风控按单轮请求总数算，与 URL 长度无关，降到 75 反而让批数从 97 翻倍到 193，直接越过阈值被限流。现已全部改回 **150**。
>
> 教训：`BATCH_LIMIT` 与 `web/schedule.js` 的 `const BATCH` **必须同步改**（前者是后端真实值，后者只用来在确认框里估算批次数和耗时），改一个漏一个会让 UI 少报一半。

---

## 3. 文件职责

### 采集端（CLI 脚本）

| 文件 | 行数 | 职责 |
| --- | --- | --- |
| `collect-track.js` | 1287 | **主采集器**。4 种模式：`auto` / `discover` / `track` / `radar`。维护主播池与每场直播起止。 |
| `collect-http.js` | — | 早期一次性快照采集，**不在自动链路**，手动可用。 |
| `collect.js` | — | 浏览器版（opencli 驱动本机 Chrome，需登录态 + `cookie.txt` + wbi 签名）。**服务端不依赖**，服务器开不了浏览器。 |

`collect-track.js` 用法（`--help` 可看全量）：

```bash
node collect-track.js --mode track      # 按分层刷池内状态（每小时）
node collect-track.js --mode discover   # 翻页扫分区，发现新人（每天）
node collect-track.js --mode radar      # 按开播时间扫榜，补落场次（每 5 分钟）
node collect-track.js --mode track --dry-run   # 只统计不写库
node collect-track.js --full                   # 忽略分层全量查（排障/补数）
```

### 服务端库

| 文件 | 行数 | 职责 |
| --- | --- | --- |
| `lib/bili.js` | 281 | B 站接口封装。`getRoomList`（分区翻页）、`get_status_info_by_uids`（批量状态，**150/批**）、`get_info`（房间号→UID）、`finger/spi`（取 buvid3/buvid4）。 |
| `lib/db.js` | 1667 | SQLite 全部读写 + 建表 + 轻量迁移 + **分层采集规划 `planTrackPool`** + 冷却/退避状态。 |
| `lib/logger.js` | 133 | 结构化日志 → `data/logs.jsonl`（上限 **5000 行**）+ 内存环形缓冲（**800 条**，供 `/api/logs`）。 |
| `lib/schedule.js` | 682 | 定时调度。`spawn` 子进程跑 `collect-track.js`，负责推进 nextAt、捕获 stderr 里的 `[限流]` 并记 warn。 |

### 前端（零框架原生 JS）

`web/serve.js`（1132 行）是零依赖 HTTP 服务，**8 个页面**：

`index.html`（实时看板）· `rooms.html`（房间明细）· `attendance.html`（主播出勤）· `discoveries.html`（新发现）· `logs.html`（运行日志）· `schedule.html`（采集设置）· `analyze.html`（数据分析）· `pool.html`（主播池）

页面脚本：`app.js`（index + rooms 共用，故到处 `if (!el) return`）、`attendance.js`、`discoveries.js`、`logs.js`、`schedule.js`、`analyze.js`、`pool.js`、`nav.js`（公共导航）。

---

## 4. 数据库 Schema 契约

数据库默认 `data/live.sqlite`，WAL 模式，`busy_timeout=30000`。

| 表 | 作用 | 关键约束 |
| --- | --- | --- |
| `streamers` | 主播池 | `uid` 主键（B 站 UID 终身不变）；`first_mode` 记录来源（discover / attendance 手动添加） |
| `streamer_names` | 历史昵称 | 主键 `(uid, uname)`；仅供搜索，**身份判定永远用 `streamers.uid`** |
| `sessions` | 每场直播 | `UNIQUE(uid, live_time)` 防重复插入；`ended=0` 表示进行中 |
| `session_area_changes` | 分区切换历史 | 一场直播中途换分区时记一条 |
| `collect_runs` | 每次采集的结果 | **验收看这张表，不看日志**（见第 6 节） |
| `meta` | KV 状态 | 见下 |

**`meta` 键的语义**（改动这些键名等于改契约）：

- `sched.state` — 调度器状态 JSON（`trackNextAt` / `radarNextAt` / 各 `*LastOk`）
- `track.cursor` — 环形轮转游标（限流中断后从断点续跑，避免永远只跑队列头部）
- `track.tier_last_run` — 各层上次执行时间（分层调度判 due）
- `track.rate_backoff_count` / `track.rate_backoff_until` — 连续限流退避（指数拉长等待）
- `radar.audit_skip` — 滞后复核的“暂时跳过”名单（查了但判不出结果的 uid，到期前不再选；上限 500 条）
- `status.cooldown_until` — **412 全局冷却截止时间**（见第 5 节）

**迁移约定**：`CREATE TABLE IF NOT EXISTS` **不会给已存在的表补列**。新增列必须走 `lib/db.js` 里的轻量迁移分支（`PRAGMA table_info` 检测后 `ALTER TABLE ADD COLUMN`），且新列必须**可选、有默认值**，保证旧库直接能跑。

---

## 5. B 站风控铁律（本项目最重要的一节）

### 5.1 `get_status_info_by_uids` 的 412 是接口级滑动窗口

实测结论（2026-12-03，多轮对照）：

- 风控由 openresty / `x-sec` 网关**按接口路径**触发。**换 UA、换出口 IP 都无效**。
- 同一时刻 `getRoomList` 返回 200 —— **只有 status 接口被封**，扫榜能力不受影响。
- **封禁靠“静默”自行解除**：实测静默 20 分钟后恢复 200（68ms），且真实在播 uid 复验 `live_status=1` 正常。
- **元凶不是量太大，而是从不让接口静默**：radar 每 5 分钟一轮、每轮都调 status，把滑动窗口无限续期（曾导致连续 16 小时解不开）。

### 5.2 因此有冷却机制，改动时必须保留

- `meta.status.cooldown_until` 存截止时间；`lib/db.js` 提供 `readStatusCooldown` / `armStatusCooldown` / `clearStatusCooldown`。
- `armStatusCooldown` **只延后、不缩短**（多进程同时撞到时取最晚），默认 20 分钟，下限钳 1 分钟。
- 全部 status 调用点（track 批次 / discover 补场次 / radar 补状态 / radar 滞后复核）都必须过冷却守卫。**冷却期内一轮请求都不发。**
- radar 在冷却期**照常扫榜**（不受影响），只是不补状态；此后 `collect_runs` 记 `live=0` 属正常。

### 5.3 `BATCH_LIMIT` 固定 150，不要再“优化”它

`lib/bili.js` 的注释里有完整实测记录，摘要：

| 单轮总批数 | 实测结果 |
| --- | --- |
| 80~99 批（旧配置 97） | 130 轮全 `ok` |
| 100~119 批（含 warm 层） | 15 轮全 `ok` |
| **166 批**（降到 75/批 那轮） | **当场被限流** |

**结论：风控按“单轮窗口内的请求总数”算，与 URL 长度无关。** 把每批从 150 降到 75 只会让总批数翻倍（97 → 193），直接越过阈值，收益为零。压总量要靠**批间隔**（`trackBatchDelay`）和**分层**，不是拆小批次。

### 5.4 其它请求纪律

- 每批之间随机等待；**遇 412/429 立即停止，不重试**（重试就是给窗口续期）。
- `get_status_info_by_uids` 实测 200 个 UID 可用、400 个因 URL 过长失败，取 150 留余量。
- 抓取间隔：`discover` 翻页 2000~3500ms 随机；`track` 批间隔默认 **3000ms**（`collect-track.js:35` 与 `lib/schedule.js:43`，可配 500~10000）。⚠️ `--help` 文本写的“默认 1500”是过时描述，**以代码为准**。

### 5.5 分层调度（`lib/db.js` 的 `TIERS`）

| 层 | 入选条件 | 频率 |
| --- | --- | --- |
| 热层 hot | 7 天内播过 | 每 1 小时 |
| 温层 warm | 8~30 天 | 每 6 小时 |
| 冷层 cold | 31~90 天 | 每 24 小时 |
| 冰层 ice | 90 天以上 | 每 168 小时，分摊到 24 个整点（`slots: 24`） |

`radar` 每 5 分钟扫分区榜前 2 页（每页 50 条，50 是接口上限），**成本恒定约 2~4 个请求，与池子规模无关** —— 它靠“按开播时间排序，新开播必在第 1 页”来兜住复播，所以冰层不需要高频。

---

## 6. 测试与验收

### 6.1 单元测试只在 `_work` 里

部署仓**没有 `test/` 目录**。测试全部跑在开发副本：

```bash
cd "J:/tool/Reasonix Studio WorkArea/_work"
node --check <改过的文件>          # 语法
node --test test/*.test.js         # 期望 46 项全过（含 db/logger/schedule 各模块）
```

测试用 `node:test` + `node:assert`，零依赖；每个用例自建临时 SQLite 文件并在 `finally` 里删干净。

### 6.2 ⚠️ 验收看 `collect_runs` 表，不要只看日志

**日志有两个盲区，会让人得出错误结论**：

1. **日志只记“有没有被限流”，不记“采到没有”。** 实测 07:15 那轮 radar 真实结果是 `live=0, skipped=227`（227 个状态一个没补上），而日志只写了一条 `info: "radar 完成"`，无 warn、无 error。
2. **日志文件会滚掉。** `data/logs.jsonl` 上限 **5000 行**，日均约 **721 行** → 只保留约 7 天，且**容器重启时截断**（只留最后 5000 行）。网页 `/api/logs` 更短，只读内存 **800 条**（约 1 天，重启即清空）。

`collect_runs` 表**没有任何清理逻辑**（实测已存 18 天），是唯一可靠的验收入口：

```sql
-- 最近几轮 track 是否被限流
SELECT datetime(started_at,'unixepoch','+8 hours') AS t, mode, requests, pool_size, live_count, status
  FROM collect_runs WHERE mode='track' ORDER BY started_at DESC LIMIT 10;

-- 按天统计限流轮次（健康值：0）
SELECT date(started_at,'unixepoch','+8 hours') AS d, mode, COUNT(*) AS n,
       SUM(status='rate-limited') AS rl, SUM(status='ok') AS ok
  FROM collect_runs WHERE started_at > strftime('%s','now') - 3*86400
 GROUP BY d, mode ORDER BY d DESC;

-- 卡死检测：相邻两轮最大间隔应 ≤ 90 分钟
SELECT (MAX(started_at)-MIN(started_at))/60 AS span_min, COUNT(*) FROM collect_runs
 WHERE mode='track' AND started_at > strftime('%s','now') - 86400;
```

### 6.3 ❌ 不要用 `requests` 判断 track 是否失败

**这是本会话踩过的坑，务必注意。** `pool_size` 记的是**全池人数**（约 1.7 万），而分层调度每轮**只跑到期的那几层**，所以正常轮次的 `requests` 本来就只有 `ceil(pool/150)` 的六到八成。

实测健康轮次：`req=92 / 95 / 97 / 116` 全是 `status='ok'`。**拿“比 119 少就是被截断”去判断会全线误报。**

唯一的失败信号是 `status = 'rate-limited'`。

---

## 7. 部署

线上用官方 `node:24-alpine` 镜像**直接挂载源码**，没有 Dockerfile、没有构建步骤 —— **改代码只需 `scp` + `docker restart`**。

编排在 `hpt628:/opt/1panel/docker/compose/bili-delta-live/docker-compose.yml`，要点：

```yaml
user: "0:0"                                        # 源码属主是 Windows UID，node 用户写不进库
command: ["node","web/serve.js","--host","0.0.0.0","--port","7788"]
volumes:
  - /opt/1panel/apps/bili-delta-live/app:/app      # 整个 /app 就是挂载
ports: ['7788:7788']
```

- **必须带 `--host 0.0.0.0`**，默认只监听 `127.0.0.1`，宿主机端口映射不进容器。
- **重启前先备份线上文件**（历史做法是 `TS=$(date +%Y%m%d-%H%M%S)` 存一份）。
- 健康检查打 `/api/attendance/stats`。

小主机**没有 rsync**，传文件用 `scp` 或 `tar czf - | ssh hpt628 "tar xzf - -C <目录>"`。

---

## 8. 运行时行为要点

- **调度器默认关闭**，只在网页「采集设置」里显式开启后才自动跑。这样“顺手起个看板”不会意外触发对 B 站的请求。
- 启动顺序有讲究：**必须先 `sc.status()` 再 `sc.start()`**。`start()` 内部会立刻执行一次 `tick()`，若此时配置读不到就会按默认值判断并误发请求（历史上因此误跑过一次 discover）。
- `serve.js` 里 `getScheduler()` 懒加载 `lib/schedule.js`，并把同一个 `lib/db.js` 实例传进去（`dbModule`），**不要绕过它另建连接**，否则会重现 `database is locked`。
- 调度记录 `status` 的含义：`ok`（完整）/ `rate-limited`（被限流截断，数据不完整）/ `idle`（本轮无到期层，零请求）/ `error` / `running`（异常残留，说明进程没收尾）。

---

## 9. 编码与提交约定

1. **局部精准修改**：只在目标函数内动刀，禁止顺手重构或格式化无关代码。
2. **先 `grep -n` 定位再改**，不要整文件重写（`db.js` 1667 行，整写必丢逻辑）。
3. 注释写**为什么**，尤其是风控相关的每一个数字背后都有实测记录（见 `lib/bili.js` 头注释、`test/db-cooldown.test.js` 的注释），**不要删掉这些实测记录**。
4. 提交信息用中文描述性句式，一次只做一件事，例如：
   - `修复采集并发写库的 BUSY_SNAPSHOT：写事务改 BEGIN IMMEDIATE`
   - `房间明细排版压缩：表格高度 +93px、行高 72→32`
5. 收尾自查：`git status` 只有预期文件；`data/`、`cookie.txt` 零改动。