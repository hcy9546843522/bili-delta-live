#!/usr/bin/env node
'use strict';

/**
 * 小时级出勤追踪采集器
 *
 * 与 collect-http.js 的区别：
 *   collect-http.js  —— 抓「此刻这个分区有哪些房间」（一次性快照）
 *   本脚本           —— 持续维护「主播池」并记录每场直播的起止（历史出勤）
 *
 * 两种模式：
 *   discover  翻页扫全分区，把新主播加入池子（请求多，一天跑一次即可）
 *   track     批量查池中所有主播的状态，记录场次（请求少，每小时跑一次）
 *   auto      discover + track（首次运行或想刷新池子时用）
 *
 * 用法：
 *   node collect-track.js --db ./data/live.sqlite              # auto（默认）
 *   node collect-track.js --mode track                         # 只追踪
 *   node collect-track.js --mode discover                      # 只发现新人
 *   node collect-track.js --mode track --dry-run               # 只看不写
 *
 * 风控友好：每批请求间随机等待，遇 412/429 立即停止不重试。
 */

const path = require('node:path');
const db = require('./lib/db.js');
const bili = require('./lib/bili.js');

const DEFAULTS = {
  dbFile: path.join(__dirname, 'data', 'live.sqlite'),
  mode: 'auto',
  maxPages: 100,
  minDelay: 2000,
  maxDelay: 3500,
  batchDelay: 3000,
  quiet: false,
  dryRun: false,
  importFile: null,
  progress: false,
  tiered: true,
  // radar 专用：扫几页榜、每页几条、什么分区
  radarPages: 2,
  radarPageSize: 50,
  radarAreaId: 878,
  // radar 的库内滞后复核：超过这么多分钟没被观测的未结束场次，主动点名查一次
  staleAuditMinutes: 20,
};

function parseArgs(argv) {
  const opts = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--db') opts.dbFile = path.resolve(next());
    else if (a === '--mode') opts.mode = next();
    else if (a === '--max-pages') opts.maxPages = Number(next());
    else if (a === '--delay') {
      const v = Number(next());
      opts.minDelay = v;
      opts.maxDelay = v;
    } else if (a === '--batch-delay') opts.batchDelay = Number(next());
    else if (a === '--import') opts.importFile = path.resolve(next());
    else if (a === '--quiet') opts.quiet = true;
    else if (a === '--progress') opts.progress = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--full') opts.tiered = false;
    else if (a === '--radar-pages') opts.radarPages = Number(next());
    else if (a === '--radar-page-size') opts.radarPageSize = Number(next());
    else if (a === '--radar-area') opts.radarAreaId = Number(next());
    else if (a === '-h' || a === '--help') {
      console.log(`用法: node collect-track.js [选项]

  --db FILE        数据库路径（默认 ./data/live.sqlite）
  --mode MODE      auto | discover | track | radar（默认 auto）
  --max-pages N    discover 时最多翻多少页（默认 100）
  --delay MS       翻页间隔毫秒（默认 2000~3500 随机）
  --batch-delay MS 批量查状态间隔毫秒（默认 3000）
  --import FILE    把已有 latest.json 里的主播导入池子（不发任何请求）
  --dry-run        只统计不写库
  --full           忽略分层，全量查池中所有主播（排障/补数时用）
  --quiet          安静模式
  --radar-pages N      radar 每轮扫几页榜（默认 2）
  --radar-page-size N  radar 每页几条（默认 50，实测上限也是 50）
  --radar-area N       radar 扫哪个分区（默认 878 三角洲行动）

三种采集模式：
  discover  按人气翻页扫全分区，往池子里加新人（请求多，一天一次）
  track     按分层刷池中主播的状态，记录场次起止（每小时一次）
  radar     按**开播时间**扫分区榜前几页，只对**池内**主播补落场次
            （每 5 分钟一次，成本恒定 2 个请求，与池子规模无关）

分层采集（默认开启）：
  热层 7 天内播过 → 每小时    温层 8~30 天  → 每 6 小时
  冷层 31~90 天   → 每天      冰层 90 天以上 → 每天（分摊到 24 个整点）

  冰层为什么不再是每周一次：7 天里只在一个漂移的瞬间扫一次，主播复播
  恰好撞上那一刻是小概率事件，等于基本漏采。现在靠 radar 主动发现复播
  （按开播时间排序，新开播的人必在第 1 页），track 的冰层只做兜底。

定时建议：
  */5 * * * * cd /opt/bili-live && node collect-track.js --mode radar --quiet
  0 * * * *   cd /opt/bili-live && node collect-track.js --mode track --quiet
  30 3 * * *  cd /opt/bili-live && node collect-track.js --mode discover --quiet`);
      process.exit(0);
    } else {
      console.error(`未知参数: ${a}`);
      process.exit(2);
    }
  }
  if (!['auto', 'discover', 'track', 'radar'].includes(opts.mode)) {
    console.error(`--mode 只能是 auto / discover / track / radar，收到 ${opts.mode}`);
    process.exit(2);
  }
  return opts;
}

const now = () => Math.floor(Date.now() / 1000);
const log = (opts, ...a) => {
  if (!opts.quiet) console.log(...a);
};

/**
 * 输出一行结构化进度，供调度器/前端实时解析。
 *
 * 用独立前缀 `##PROGRESS##` 而不是直接打 JSON：
 * 结束时那行汇总是裸 JSON，两者混在一起会让「取最后一个 { 开头的行」误判。
 * 前缀行只走 stdout，不影响 --quiet 的汇总输出。
 */
function emitProgress(opts, payload) {
  if (!opts.progress) return;
  try {
    process.stdout.write(`##PROGRESS## ${JSON.stringify({ t: now(), ...payload })}\n`);
  } catch {
    /* 输出进度失败不能影响采集本身 */
  }
}

/* ---------------------------------------------------------------- discover */

/**
 * 翻页扫全分区，把新主播加入池子。
 * 返回本次发现的房间数、新增主播数。
 */
async function discover(database, opts) {
  const seen = new Map();
  let page = 1;
  let stopReason = 'max-pages';
  // 补场次阶段也可能被限流，与翻页阶段共用这个标记
  let rateLimited = false;
  const startedAt = now();

  /*
   * 连续这么多页「空」或「无新增」，才认定真正翻到底。
   *
   * 实测 getRoomList 会在翻页中途偶发返空：第 25 页可能是空数组，第 26 页仍有 30 条。
   * 早先 collect-http.js 一遇空页就 break，结果 2092 条只采到 707 条。
   * discover 当时照抄了那个写法，同样有漏采风险（表现为某天新发现人数莫名偏少）。
   *
   * 但限流（-352/-412）与请求失败**仍然立即停**——容忍只用于「接口正常返回空」，
   * 不能拿重试去试探风控边界，那正是要把 IP 搞进小黑屋的做法。
   */
  const EMPTY_TOLERANCE = 3;
  let emptyStreak = 0;
  let dupStreak = 0;

  for (; page <= opts.maxPages; page++) {
    let list;
    try {
      list = await bili.fetchAreaPage({ page });
    } catch (err) {
      if (err.rateLimited) {
        // 走 stderr 而不是 log()：quiet 模式下 log 会被吞掉，
        // 而限流恰恰是最需要留证据的失败原因，必须让调度器捕获到。
        console.error(`[限流] 第 ${page} 页被限流，停止翻页。已拿到 ${seen.size} 个房间。`);
        stopReason = 'rate-limited';
        break;
      }
      console.warn(`[警告] 第 ${page} 页失败：${err.message}`);
      stopReason = 'request-failed';
      break;
    }

    if (!list.length) {
      emptyStreak++;
      log(
        opts,
        `  [discover] 第 ${page} 页空（连续 ${emptyStreak}/${EMPTY_TOLERANCE}），累计 ${seen.size}`
      );
      if (emptyStreak >= EMPTY_TOLERANCE) {
        stopReason = 'empty-page';
        break;
      }
      // 容忍偶发空页往后翻。间隔照旧——不能因为「这页反正是空的」就加速，
      // 请求密度是风控的敏感点，与内容无关。
      await bili.sleep(bili.randomBetween(opts.minDelay, opts.maxDelay));
      continue;
    }
    emptyStreak = 0;

    let added = 0;
    for (const r of list) {
      if (/^\d+$/.test(String(r.uid)) === false) continue;
      const uid = Number(r.uid);
      if (uid <= 0) continue;
      if (!seen.has(uid)) {
        seen.set(uid, r);
        added++;
      }
    }
    log(opts, `  [discover] 第 ${page} 页 ${list.length} 条，新 ${added}，累计 ${seen.size}`);

    emitProgress(opts, {
      kind: 'discover',
      phase: 'page',
      done: page,
      total: opts.maxPages,
      found: seen.size,
    });

    if (added === 0) {
      dupStreak++;
      if (dupStreak >= EMPTY_TOLERANCE) {
        stopReason = 'no-new';
        break;
      }
      // 只是这一页没新面孔，可能下一页又有了（热门前几页反复重叠是常态）。
      // 要求连续多页都无新增才收工，避免第 2 页一次重叠就提前结束。
      log(
        opts,
        `  [discover] 第 ${page} 页无新增（连续 ${dupStreak}/${EMPTY_TOLERANCE}），累计 ${seen.size}`
      );
      await bili.sleep(bili.randomBetween(opts.minDelay, opts.maxDelay));
      continue;
    }
    dupStreak = 0;
    await bili.sleep(bili.randomBetween(opts.minDelay, opts.maxDelay));
  }

  // 落库
  let newStreamers = 0;
  const newUids = [];
  if (!opts.dryRun) {
    // WAL 下必须用 BEGIN IMMEDIATE：默认的 BEGIN(DEFERRED) 先读后写，
    // 若另一进程在期间提交过，写入会直接报 SQLITE_BUSY_SNAPSHOT，
    // busy_timeout 不会重试（实测 errcode 517、等待 0ms）。
    database.exec('BEGIN IMMEDIATE');
    try {
      for (const r of seen.values()) {
        const isNew = db.upsertStreamer(database, {
          uid: r.uid,
          uname: r.uname,
          face: r.face,
          roomid: r.roomid,
          now: startedAt,
          mode: 'discover',
        });
        if (isNew) {
          newStreamers++;
          newUids.push(Number(r.uid));
        }
      }
      database.exec('COMMIT');
    } catch (err) {
      database.exec('ROLLBACK');
      throw err;
    }
  } else {
    for (const r of seen.values()) {
      if (!db.getStreamer(database, r.uid)) newStreamers++;
    }
  }

  /*
   * 补写场次：这一步以前是缺的，直接造成了页面上的「未采集」。
   *
   * 为什么必须在 discover 里补，而不是等下一轮 track：
   *   · 榜上这些人**此刻确实在播**，但我们只 upsert 了人、没落场次。
   *   · 而「未采集」的判定是 sessions 里查不到 last_observed_at，于是他明明
   *     刚被我们发现、正在直播，页面上却显示「未采集」，看着像采集坏了。
   *   · 等 track 来补也不可靠：track 按分层刷，若这一小时他没到点，等轮到
   *     他时人可能已经下播，那场直播就永久丢了。
   *
   * 只补「本次新增的人」而不是榜上全部 2000 人：老主播的场次由 track 维护，
   * 重复补只会让请求量翻倍，而能修好的「未采集」一个也不会多。
   * 实测今天 1874 个新发现全部显示未采集，正是这批人。
   */
  let liveSessions = 0;
  let liveNew = 0;
  let statusRequests = 0;
  if (newUids.length) {
    /*
     * 冷却期内不补状态。discover 一天只跑一次，影响很小；但一旦撞上冷却窗口
     * 还硬发请求，就又是一次「给滑动窗口续期」。
     */
    const cdUntilD = opts.dryRun ? 0 : db.readStatusCooldown(database);
    if (cdUntilD > now()) {
      console.error(
        `[冷却] status 接口冷却中（还有 ${Math.ceil((cdUntilD - now()) / 60)} 分钟），` +
          `discover 跳过为 ${newUids.length} 个新主播补状态（场次留给 track）。`
      );
    } else {
      log(opts, `  [discover] 为 ${newUids.length} 个新主播补查状态，落场次`);
    }
    for (let i = 0; i < newUids.length && cdUntilD <= now(); i += bili.BATCH_LIMIT) {
      const chunk = newUids.slice(i, i + bili.BATCH_LIMIT);
      const batchNo = Math.floor(i / bili.BATCH_LIMIT) + 1;
      const totalBatch = Math.ceil(newUids.length / bili.BATCH_LIMIT);
      let status;
      try {
        status = await bili.fetchStatusByUids(chunk);
        statusRequests++;
        // 成功即说明接口通了：清零 streak，让 track 下一轮按正常节奏跑
        if (!opts.dryRun) db.resetStatusCooldownStreak(database);
      } catch (err) {
        if (err.rateLimited) {
          // 限流立刻停：这一步是「顺手补全」，不值得为它冒风控风险。
          // 已落库的主播不受影响，只是场次要等 track 补。
          console.error(`[限流] discover 补场次第 ${batchNo} 批被限流，停止补全。`);
          armCooldown(database, opts, `discover 补场次第 ${batchNo} 批`);
          rateLimited = true;
          break;
        }
        console.warn(`[警告] discover 补场次第 ${batchNo} 批失败：${err.message}`);
        continue;
      }
      const applied = applyLiveStatus(database, chunk, status, {
        t: now(),
        dryRun: opts.dryRun,
        // 昵称/头像刚落库过，不必再刷一遍
        refreshProfile: false,
      });
      liveNew += applied.live;
      liveSessions += applied.newSessions;
      log(
        opts,
        `  [discover] 补场次 ${batchNo}/${totalBatch}：在播 ${liveNew}，新落场次 ${liveSessions}`
      );
      if (i + bili.BATCH_LIMIT < newUids.length) {
        await bili.sleep(bili.randomBetween(opts.minDelay, opts.maxDelay));
      }
    }
  }

  return {
    rooms: seen.size,
    newStreamers,
    pages: page,
    stopReason,
    // 补场次只补了新增的人，这里如实分开计数，避免和 discover 的翻页请求混淆
    requests: page + statusRequests,
    pageRequests: page,
    statusRequests,
    liveNew,
    liveSessions,
    rateLimited,
  };
}

/**
 * 把已有 latest.json 里的主播批量导入池子（不发任何请求）。
 * 用于首次建池时不额外翻页，直接复用 collector 已经拿到的数据。
 */
function importFromSnapshot(database, file, opts = {}) {
  const fs = require('node:fs');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const rooms = Array.isArray(raw.rooms) ? raw.rooms : [];
  const t = now();

  let newStreamers = 0;
  let skipped = 0;

  if (!opts.dryRun) database.exec('BEGIN IMMEDIATE');
  try {
    for (const r of rooms) {
      const uid = Number(r.uid);
      if (!Number.isInteger(uid) || uid <= 0) {
        skipped++;
        continue;
      }
      if (opts.dryRun) {
        if (!db.getStreamer(database, uid)) newStreamers++;
        continue;
      }
      const isNew = db.upsertStreamer(database, {
        uid,
        uname: r.uname,
        face: r.face,
        roomid: r.roomid,
        now: t,
        // 从快照导入既不是 discover 也不是 track，单独标记，避免把
        // 导入的存量主播算成「今天发现的新人」
        mode: 'import',
      });
      if (isNew) newStreamers++;
    }
    if (!opts.dryRun) database.exec('COMMIT');
  } catch (err) {
    if (!opts.dryRun) database.exec('ROLLBACK');
    throw err;
  }

  return { rooms: rooms.length, newStreamers, skipped, requests: 0 };
}

/* ---------------------------------------------------------------- track */

/**
 * 批量查池中所有主播状态，记录场次。
 *
 * 核心逻辑：
 *   - live_status=1 → 按 live_time 归并场次（同一场不重复建行）
 *   - live_status≠1 → 关闭该主播所有未结束场次
 *   - live_time=0 但 live_status=1 异常情况 → 跳过，避免建出脏场次
 */
/**
 * 撞到 412/429 时的统一处理：把 status 接口的全局冷却推后。
 *
 * 注意只冷却 `get_status_info_by_uids`，不冷却 `getRoomList`——实测 412 精确
 * 针对前者，后者同一时刻返回 200。所以 radar 的扫榜、discover 的翻页都可以
 * 照常进行，只有「按 uid 查状态」这一步必须停。
 *
 * @returns {number} 冷却截止时间（unix 秒）；dry-run 时返回 0 且不落库
 */
function armCooldown(database, opts, where) {
  if (opts.dryRun) return 0;
  const until = db.armStatusCooldown(database);
  const mins = Math.max(1, Math.ceil((until - now()) / 60));
  console.error(
    `[冷却] ${where} 撞到限流，status 接口全局冷却 ${mins} 分钟` +
      `（至 ${new Date(until * 1000).toLocaleString('zh-CN')}），期间所有进程不再查状态。`
  );
  return until;
}

async function track(database, opts) {
  // 分层：只查「到期」的层。池子只增不减，全量查会让请求量随规模线性膨胀。
  let plan;
  if (opts.tiered === false) {
    const all = database.prepare('SELECT uid FROM streamers').all().map((r) => Number(r.uid));
    plan = { uids: all, tiers: null, chosenTiers: null, total: all.length };
    log(opts, `  [track] --full：忽略分层，全量查询 ${all.length} 个主播`);
  } else {
    plan = db.planTrackPool(database, now(), db.readTierLastRuns(database));
  }

  const pool = plan.uids;
  if (!pool.length) {
    log(opts, '  [track] 本轮没有到期的层，跳过（各层都还在各自周期内）');
    // 空转：什么都没查，也没发请求。
    // 这里必须显式标记 idle，否则主流程会把它记成 status='ok'，
    // 而趋势图只取 status='ok' 的点——空转那次的 pool/live 全是 0，
    // 画出来就是"主播和观众突然归零"，看着像采集中断（实测已发生）。
    // pool 用 plan.total 而不是 0：池子规模没变，记 0 同样会污染趋势。
    return {
      pool: plan.total,
      poolTotal: plan.total,
      tiers: plan.tiers,
      live: 0,
      newSessions: 0,
      newStreamers: 0,
      closed: 0,
      requests: 0,
      skipped: 0,
      rateLimited: false,
      idle: true,
    };
  }

  /*
   * status 接口冷却检查。
   *
   * 这一层必须独立于上面的「分层」：分层只决定「查哪些人」，冷却决定
   * 「此时能不能查任何人」。412 期间发出去的每一批都是在给滑动窗口续期，
   * 所以冷却期内整轮直接返回，一个请求都不发。
   *
   * 结果带上 cooldownUntil，前端与运行记录据此显示「本轮因冷却跳过」，
   * 而不是误显示成「查了 0 人」。
   */
  if (!opts.dryRun) {
    const cooldownUntil = db.readStatusCooldown(database);
    if (cooldownUntil > now()) {
      const waitMin = Math.ceil((cooldownUntil - now()) / 60);
      console.error(
        `[冷却] status 接口仍在冷却，还有 ${waitMin} 分钟。本轮 track 不发任何请求。`
      );
      return {
        pool: plan.total,
        poolTotal: plan.total,
        tiers: plan.tiers,
        live: 0,
        newSessions: 0,
        newStreamers: 0,
        closed: 0,
        requests: 0,
        skipped: 0,
        rateLimited: false,
        idle: true,
        cooldownUntil,
      };
    }
  }

  /*
   * 从上次中断的位置接着查（环形轮转）。
   *
   * planTrackPool 每次返回的数组顺序是稳定的，而下面的循环固定从下标 0 开始，
   * 于是「每轮都只跑完前 N 批就被告警打断」时，池子后 3/4 永远轮不到。
   * 12-02 的漏采就是这么发生的：热层 14408 人、排在第 45 批的主播，
   * 每轮都在轮到他之前就断了，整整 6 小时的直播没记进库。
   *
   * 游标存在 meta 里（跨进程、跨重启），按 pool.length 取模，池子规模变化
   * 也不会越界。完整跑完时游标自然会绕一圈回到起点。
   */
  const cursorStart = pool.length > 1 ? db.readTrackCursor(database) % pool.length : 0;
  const rotated =
    cursorStart > 0 ? pool.slice(cursorStart).concat(pool.slice(0, cursorStart)) : pool;
  if (cursorStart > 0) {
    log(opts, `  [track] 从游标 ${cursorStart}/${pool.length} 处接续（上一轮没查完）`);
  }

  const tierNote = plan.chosenTiers
    ? `（${plan.chosenTiers.map((id) => `${plan.tiers[id].label} ${plan.tiers[id].total}`).join(' / ')}）`
    : '';
  log(
    opts,
    `  [track] 池中 ${plan.total} 个主播，本轮查 ${rotated.length} 个${tierNote}，` +
      `分 ${Math.ceil(rotated.length / bili.BATCH_LIMIT)} 批`
  );

  const totalBatches = Math.ceil(rotated.length / bili.BATCH_LIMIT);
  emitProgress(opts, {
    kind: 'track',
    phase: 'start',
    done: 0,
    total: totalBatches,
    pool: rotated.length,
    live: 0,
    newSessions: 0,
  });

  let live = 0;
  let newSessions = 0;
  let closed = 0;
  let skipped = 0;
  let requests = 0;

  /*
   * 渐进恢复（2026-12-03）。
   *
   * 冷却到期不等于接口已解封 —— 过去只要一到点就直接跑满 96 批，
   * 结果每一批都在给滑动窗口续期，于是「等 20 分钟 → 撞 412 → 再等 20 分钟」
   * 循环了 4.5 小时解不开。
   *
   * 现在改为：只要 streak>0（说明上一轮撞过 412），本轮就按「恢复模式」跑：
   *   · 第一批当成探测批。它成功 → 说明真解封了，清零 streak，后续按正常节奏跑完；
   *     它失败 → armCooldown 会把 streak 推进一格并按指数冷却（40/80/160 分钟），
   *     本轮立即停，不再继续撞。
   *   · 批间隔放大到至少 2 倍（不低于 6 秒），把恢复首轮的请求密度压低，
   *     符合「少量多次、批次间留间隔」的经验（见 B站采集限流问题技术报告）。
   *
   * 注意这里**不缩减批数**：换路由后每轮只有 9~12 批，总量早已不是瓶颈，
   * 缩减批数只会牺牲覆盖率（漏采比慢更糟）。这段恢复模式的逻辑保留着，
   * 是为了「小写路由哪天也被加上网关规则」时能自动退化成旧行为而不失控。
   */
  const recovering = !opts.dryRun && db.readStatusCooldownStreak(database) > 0;
  const batchDelay = recovering
    ? Math.max(Math.floor(opts.batchDelay * 2), 6000)
    : opts.batchDelay;
  let streakCleared = !recovering;
  if (recovering) {
    log(
      opts,
      `  [track] 恢复模式：上一轮撞过 412，批间隔放大到 ${batchDelay}ms，` +
        `第一批成功后恢复正常节奏`
    );
  }
  // track 刷池时也可能撞见从没见过的人（discover 漏掉的），要如实计数。
  // 之前这里没有这个变量，upsertStreamer 的返回值被直接丢弃，
  // 导致前端永远显示「新增 0 人」——那不是没发现新人，是根本没统计。
  let newStreamers = 0;
  let rateLimited = false;
  // 被限流打断时停在 rotated 的哪个下标（-1 表示跑完了）
  let rateLimitStopAt = -1;

  /*
   * 批次覆盖率（2026-12-04）。
   *
   * 起因：空响应窗口（见 lib/bili.js 的 EMPTY_RETRY_DELAYS）会让整批 1500 人
   * 一个都查不到，但这一轮仍然记 'ok'。实测 12-04 的 8 轮 track 平均只有 67.6%
   * 的批次真正落了库，从 collect_runs 的 status 完全看不出来。
   * 现在把「应跑几批 / 真正成功几批」一起落库，半残轮次能被 SQL 直接筛出来。
   */
  let batchesOk = 0;
  /*
   * 空响应三档退避都用尽仍未取到的批次，推迟到整轮末尾补采。
   *
   * 为什么必须补：空响应是按「累计 UID 查询量」算的短窗口（实测十几秒到一分钟），
   * 跳过不补的话，被丢掉的永远是队列尾部 —— 也就是冷层/冰层那些本来就不常刷的
   * 主播，他们的场次结束时间会越来越粗，而且没有任何告警。
   * 一轮跑完时已过去数分钟，窗口必然结束，此时补采成功率接近 100%。
   */
  const pendingBatches = [];
  // 补采成功的批次数（只用于末尾那条汇总日志；覆盖率用 batchesOk 口径）
  let replenished = 0;

  /*
   * 把一批 status 结果落库。
   *
   * 抽成闭包是为了让「整轮末尾的补采」复用同一段逻辑 —— 两份落库代码必然
   * 会漂移（discover 当年就是因为另写一份而漏掉场次落库）。
   */
  const applyBatch = (chunk, status) => {
    const t = now();

    // 每批一个短事务；同样用 IMMEDIATE，避免与 radar 并发时提交阶段快照冲突
    if (!opts.dryRun) database.exec('BEGIN IMMEDIATE');
    try {
      for (const uid of chunk) {
        const st = status.get(Number(uid));

        // 接口没返回这个 UID：不臆测状态，跳过（不能当成下播，否则会误关场次）
        if (!st) {
          skipped++;
          continue;
        }

        if (st.live_status === 1 && st.live_time > 0) {
          live++;
          if (!opts.dryRun) {
            // 注意：这里查的 uid 全部来自 streamers 表（见 planTrackPool
            // 和上面的 --full 分支），所以 upsertStreamer 对本轮每个 uid
            // 都必然返回 false，isNew 恒为假。保留这段计数是为了语义完整，
            // 但「track 不产生新增」是结构性的，不是漏统计——真正发现新人
            // 的是 discover，它扫专区榜、会遇到池外的 uid。
            const isNew = db.upsertStreamer(database, {
              uid,
              uname: st.uname,
              face: st.face,
              roomid: st.roomid,
              now: t,
              mode: 'track',
            });
            if (isNew) newStreamers++;
            const r = db.recordLive(database, {
              uid,
              liveTime: st.live_time,
              title: st.title,
              // 封面随场次落库：接口本来就返回，不额外发请求
              cover: st.cover,
              areaId: st.area_id,
              areaName: st.area_name,
              online: st.online,
              now: t,
            });
            if (r.created) newSessions++;
            closed += r.closed;
          }
        } else {
          // 确认不在播 → 收尾所有未结束场次
          if (!opts.dryRun) {
            closed += db.closeOpenSessions(database, uid);
          }
        }
      }
      if (!opts.dryRun) database.exec('COMMIT');
    } catch (err) {
      if (!opts.dryRun) database.exec('ROLLBACK');
      throw err;
    }
  };

  for (let i = 0; i < rotated.length; i += bili.BATCH_LIMIT) {
    const chunk = rotated.slice(i, i + bili.BATCH_LIMIT);
    const batchNo = Math.floor(i / bili.BATCH_LIMIT) + 1;

    let status;
    try {
      status = await bili.fetchStatusByUids(chunk);
      requests++;
      batchesOk++;
      /*
       * 恢复模式下第一批就成功了 → 接口确实解封。
       * 立刻清零 streak，让本轮剩余批次按正常间隔跑完；
       * 若不清零，下一次偶发 412 会直接按上一轮的高 streak 冷却几个小时。
       */
      if (recovering && !streakCleared) {
        db.resetStatusCooldownStreak(database);
        streakCleared = true;
        log(opts, '  [track] 探测批成功，接口已恢复，恢复正常节奏');
      }
    } catch (err) {
      if (err.rateLimited) {
        // 同 discover：quiet 模式下 log() 会静默，必须走 stderr 留下证据
        console.error(
          `[限流] 第 ${batchNo} 批被限流，停止。已完成 ${batchNo - 1}/${totalBatches} 批。` +
            (recovering ? '（恢复模式探测失败，冷却将按指数延长）' : '')
        );
        armCooldown(database, opts, `track 第 ${batchNo} 批`);
        rateLimited = true;
        rateLimitStopAt = i; // 记住断点，供下面的游标推进
        break;
      }
      if (err.emptyResponse) {
        // 不在这里硬撞：bili 内部已按 1.2s→5s→15s 退避过三档，仍然为空说明
        // 这一批整个落在窗口里。推迟到整轮末尾补采，那时窗口早就过去了。
        //
        // 这里**故意用 log() 而不是 console.warn**：调度器会把 stderr 里的
        // [警告] 抓成一条 warn 记进日志（见 lib/schedule.js 的 warnLines），
        // 若这里就 console.warn，补采成功也会留下「track 有 N 条警告」——
        // 2026-12-04 用户抱怨的「一直频繁刷警告」正是这种虚惊。
        // 只有补采最后仍没取到，才是真漏采，才值得告警（见下方补采段）。
        log(opts, `  [track] 批 ${batchNo} 空响应，已推迟到本轮末尾补采`);
        pendingBatches.push({ chunk, batchNo, reason: 'empty' });
        continue;
      }
      if (err.networkError) {
        /*
         * 网络层瞬时错误（2026-12-04 上线验证时实测到）。
         *
         * 容器刚重启，13 批里 3 批 fetch failed，一分钟后同接口立刻恢复 200。
         * 旧代码在这里直接 continue 丢掉，那 3 批（约 4500 人）整轮没采到，
         * 覆盖率掉到 76.9%，而日志里只有三行看不出后果的「批失败」。
         *
         * 与空响应同样处理：推迟到末尾补采，成功就打 info，失败才告警。
         */
        log(opts, `  [track] 批 ${batchNo} 网络抖动（${err.message}），已推迟到本轮末尾补采`);
        pendingBatches.push({ chunk, batchNo, reason: 'network' });
        continue;
      }
      console.warn(`[警告] 第 ${batchNo} 批失败：${err.message}`);
      continue;
    }

    applyBatch(chunk, status);

    log(opts, `  [track] 批 ${batchNo}/${totalBatches}：在播 ${live}，新场次 ${newSessions}，收尾 ${closed}`);

    emitProgress(opts, {
      kind: 'track',
      phase: 'batch',
      done: batchNo,
      total: totalBatches,
      pool: pool.length,
      live,
      newSessions,
      closed,
    });

    if (i + bili.BATCH_LIMIT < rotated.length) {
      await bili.sleep(batchDelay);
    }
  }

  /*
   * 补采：把主循环里因空响应窗口而没取到的批次再查一遍。
   *
   * 时机就是这里 —— 一轮 10 批 × 3 秒间隔跑完至少 30 秒，加上窗口期的退避和
   * 后续批次，通常已经过去几分钟，远超实测的窗口长度。
   *
   * 补采失败不再无限重试：记进 batchesOk 之外的差额（batches_total - batchesOk），
   * 覆盖率会自动体现。真被限流则照常 armCooldown 并停止补采。
   */
  if (pendingBatches.length && !rateLimited) {
    log(
      opts,
      `  [track] 补采 ${pendingBatches.length} 个空响应批次（第 ${pendingBatches
        .map((p) => p.batchNo)
        .join('/')} 批）`
    );
    for (const { chunk, batchNo } of pendingBatches) {
      await bili.sleep(batchDelay);
      let status;
      try {
        status = await bili.fetchStatusByUids(chunk);
        requests++;
        batchesOk++;
        replenished++;
      } catch (err) {
        if (err.rateLimited) {
          console.error(`[限流] 补采第 ${batchNo} 批被限流，停止补采。`);
          armCooldown(database, opts, `track 补采第 ${batchNo} 批`);
          rateLimited = true;
          break;
        }
        console.warn(`[警告] 补采第 ${batchNo} 批仍失败：${err.message}`);
        continue;
      }
      applyBatch(chunk, status);
      log(opts, `  [track] 补采批 ${batchNo} 完成：在播 ${live}，新场次 ${newSessions}，收尾 ${closed}`);
    }
    const lost = pendingBatches.length - replenished;
    if (lost > 0) {
      // 补采也失败 = 这一轮真正永久漏掉的人。必须让运维在日志里一眼看到，
      // 不能只留在 collect_runs 的 batches_ok 差额里等别人去查。
      console.warn(
        `[警告] 补采完成 ${replenished}/${pendingBatches.length} 批，` +
          `仍有 ${lost} 批未取到（约 ${lost * bili.BATCH_LIMIT} 人本轮状态未刷新）`
      );
    } else {
      log(opts, `  [track] 补采全部成功（${replenished}/${pendingBatches.length} 批）`);
    }
  }

  // 只有真正跑完（没被限流打断）才记这一层「已执行」，
  // 否则被限流的那次会让整层以为查过了，白白等一个周期。
  if (!rateLimited && !opts.dryRun && plan.chosenTiers) {
    db.saveTierLastRuns(database, plan.chosenTiers, now());
  }

  /*
   * 推进轮转游标：这一轮停在哪里，下一轮就从哪里接着查。
   * 这是「限流只能跑完前 1/4 时，后 3/4 也能被覆盖」的唯一保证。
   */
  if (!opts.dryRun) {
    if (rateLimited && rateLimitStopAt >= 0) {
      db.saveTrackCursor(database, (cursorStart + rateLimitStopAt) % Math.max(1, pool.length));
    } else if (!rateLimited && cursorStart > 0) {
      // 完整跑完一整圈，游标归位，下轮重新从池头开始
      db.saveTrackCursor(database, 0);
    }
  }

  /*
   * 限流退避：连续被限流时指数拉长等待窗口，避免按原节奏继续撞配额。
   * 退避窗口由主流程开头检查（见 runModeGuard），到期前直接跳过。
   */
  if (!opts.dryRun) {
    if (rateLimited) {
      const prev = db.readRateBackoff(database);
      const consecutive = prev.consecutive + 1;
      const wait = db.rateBackoffSeconds(consecutive);
      db.saveRateBackoff(database, { consecutive, until: now() + wait });
      console.error(
        `[退避] 连续第 ${consecutive} 次被限流，接下来 ${Math.round(wait / 60)} 分钟不再发起请求。`
      );
    } else {
      const prev = db.readRateBackoff(database);
      if (prev.consecutive > 0 || prev.until > 0) {
        db.saveRateBackoff(database, { consecutive: 0, until: 0 });
      }
    }
  }

  emitProgress(opts, {
    kind: 'track',
    phase: rateLimited ? 'rate-limited' : 'done',
    done: rateLimited ? requests : totalBatches,
    total: totalBatches,
    pool: plan.total,
    checked: pool.length,
    live,
    newSessions,
    newStreamers,
    closed,
    rateLimited,
  });

  return {
    pool: plan.total,
    checked: pool.length,
    tiers: plan.tiers,
    live,
    newSessions,
    newStreamers,
    closed,
    requests,
    skipped,
    rateLimited,
    // 覆盖率口径：应跑几批 / 真正成功落库几批（补采成功的也计入）。
    // 差额 = 这一轮永久漏采的人数（每批约 1500），写进 collect_runs 才能被 SQL 看见。
    batchesTotal: totalBatches,
    batchesOk,
    pendingCount: pendingBatches.length,
  };
}

/* ---------------------------------------------------------------- radar */

/**
 * 把一批「刚查过状态」的 UID 落成场次。
 *
 * radar 和 discover 都要做同一件事：拿到 statusMap 后，把其中**确认在播**的
 * 人写成一场直播。抽成函数是为了让两边口径永远一致 —— 之前 discover 就是
 * 漏了这一步，只登记了人没登记场次，导致页面上成片显示「未采集」。
 *
 * 三条不可动摇的约定：
 *   1. 没返回这个 UID → 跳过。不臆测状态，更不能当成下播。
 *   2. live_status ≠ 1 → 跳过。**绝不在这里收尾场次**，收尾只归 track 管。
 *      否则 radar 每小时扫 12 次，任何一次榜单没覆盖到他就会误关正在播的场次。
 *   3. live_time = 0 但有 live_status = 1（接口偶发的脏数据）→ 跳过，
 *      否则会建出 live_time=0 的幽灵场次。
 *
 * @param {boolean} refreshProfile 顺手刷新昵称/头像/房间号。
 *   radar 要开（复播的人常改过名），discover 刚 upsert 过所以不用重复。
 */
function applyLiveStatus(database, uids, statusMap, { t, dryRun, refreshProfile = false }) {
  const out = { live: 0, newSessions: 0, closed: 0, skipped: 0, hitUids: [] };

  if (!dryRun) database.exec('BEGIN IMMEDIATE');
  try {
    for (const uid of uids) {
      const st = statusMap.get(Number(uid));
      if (!st) {
        out.skipped++;
        continue;
      }
      if (st.live_status !== 1 || !(st.live_time > 0)) {
        out.skipped++;
        continue;
      }

      out.live++;
      out.hitUids.push(uid);
      if (dryRun) continue;

      if (refreshProfile) {
        db.upsertStreamer(database, {
          uid,
          uname: st.uname,
          face: st.face,
          roomid: st.roomid,
          now: t,
          // mode 传 null：不改 first_mode。它记录的是「这个人是怎么进来的」，
          // 被 radar 刷新一次昵称不该改变这个事实。
          mode: null,
        });
      }

      const r = db.recordLive(database, {
        uid,
        liveTime: st.live_time,
        title: st.title,
        // 封面随场次落库：接口本来就返回，不额外发请求
        cover: st.cover,
        areaId: st.area_id,
        areaName: st.area_name,
        online: st.online,
        now: t,
      });
      if (r.created) out.newSessions++;
      out.closed += r.closed;
    }
    if (!dryRun) database.exec('COMMIT');
  } catch (err) {
    if (!dryRun) database.exec('ROLLBACK');
    throw err;
  }

  return out;
}

/**
 * 开播雷达：按**开播时间**扫分区榜前几页，只对**池内**主播补落场次。
 *
 * 为什么需要它（这是整个分层方案能不能成立的关键）：
 *
 * 分层的核心假设原本是「休眠主播复播时，discover 会重新发现他」。实测下来
 * 这个闭环对冰层基本不成立，两条原因：
 *   1. discover 按 sort_type=online（人气）排序，冰层主播人气低，排在最末尾；
 *   2. 更致命的是 discover 的有效页数极不稳定——实测晚高峰能翻到 80 页以上，
 *      凌晨十几页就空。低人气主播能不能被扫到，取决于当时榜单有多长。
 *
 * 而 getRoomList 支持 sort_type=live_time，实测**严格**按开播时间倒序
 * （45 对相邻项、0 违反）。也就是说：任何人只要刚开播，他就必然出现在第 1 页。
 * 这是一个「时间维度」的入口，和 discover 的「人气维度」入口互补。
 *
 * 两个必须知道的实测事实：
 *   · 榜单记录里**没有 live_time 字段**，只有 online / 房间信息。所以想拿到
 *     场次需要的 live_time，必须再调一次 get_status_info_by_uids。
 *   · page_size 上限是 50：传 100 只会返回 20 条（参数被截断）。所以固定 50。
 *
 * 成本模型：每轮 = radarPages 次榜单请求 + ceil(命中人数/BATCH_LIMIT) 次状态请求。
 * 第 1 页覆盖最近约 1~3 分钟的开播，第 2 页到 5 分钟左右。默认 2 页，
 * 每 5 分钟一轮 → 每天约 288×2=576 次榜单请求，加上少量状态请求。
 * （命中人数通常几十个，一批就够；对比热层 track 每轮 9~12 批的突发，
 * radar 是更平缓的涓流。）
 *
 * 只处理「确认在播」的人，**绝不因为没看到就关闭场次**：radar 只看得到榜上
 * 前几页的人，没看到某人不代表他下播了。收尾一律交给 track，否则会误关。
 */
async function radar(database, opts) {
  const pages = Math.max(1, Math.min(Number(opts.radarPages) || 2, 20));
  const pageSize = Math.max(1, Math.min(Number(opts.radarPageSize) || 50, 50));
  const areaId = Number(opts.radarAreaId) || 878;

  /*
   * status 接口冷却期内，radar **照常扫榜**，但绝不再调 get_status_info_by_uids。
   *
   * 这是整套冷却机制能不能生效的关键：radar 每 5 分钟一轮，若冷却期内还去补状态，
   * 每次调用都在给滑动窗口续期，冷却就永远到不了期 —— 12-02 13:49 起连续 16 小时
   * 解不了封，正是这个形状（近 24h 最大静默只有 6 分钟）。
   *
   * 扫榜本身不受影响：412 精确针对 status 接口，同一时刻 getRoomList 返回 200。
   * 所以冷却期只是「拿不到 live_time、落不了场次」，榜单发现能力不丢。
   */
  const cdUntil = opts.dryRun ? 0 : db.readStatusCooldown(database);
  const coolingDown = cdUntil > now();

  // 榜上所有房间，按 uid 去重（相邻两页会有重叠，实测常见）
  const rooms = new Map();
  let requests = 0;
  let stopReason = 'max-pages';
  let rateLimited = false;

  for (let page = 1; page <= pages; page++) {
    let list;
    try {
      list = await bili.fetchAreaPage({ areaId, page, pageSize, sortType: 'live_time' });
      requests++;
    } catch (err) {
      if (err.rateLimited) {
        // 与 discover/track 一致：限流立刻停，不重试试探边界
        console.error(`[限流] radar 第 ${page} 页被限流，停止。已拿到 ${rooms.size} 个房间。`);
        rateLimited = true;
        stopReason = 'rate-limited';
        break;
      }
      console.warn(`[警告] radar 第 ${page} 页失败：${err.message}`);
      stopReason = 'request-failed';
      break;
    }

    if (!list.length) {
      stopReason = 'empty-page';
      break;
    }
    for (const r of list) {
      if (r.uid > 0 && !rooms.has(r.uid)) rooms.set(r.uid, r);
    }

    emitProgress(opts, {
      kind: 'radar',
      phase: 'page',
      done: page,
      total: pages,
      found: rooms.size,
    });

    if (page < pages) await bili.sleep(bili.randomBetween(opts.minDelay, opts.maxDelay));
  }

  const scanned = [...rooms.keys()];

  // 求交：只关心池内的人。池外新人交给 discover，radar 不越界——
  // 否则每轮都会往池子里塞几十个“路过的人”，池子会被噪声灌满。
  const known = db.filterKnownUids(database, scanned);
  const targets = scanned.filter((uid) => known.has(uid));

  if (!targets.length) {
    return {
      scanned: scanned.length,
      known: 0,
      live: 0,
      newSessions: 0,
      closed: 0,
      requests,
      skipped: 0,
      rateLimited,
      stopReason,
    };
  }

  // 补状态：榜单没有 live_time，必须再查一次才能落场次
  if (coolingDown) {
    console.error(
      `[冷却] status 接口冷却中（还有 ${Math.ceil((cdUntil - now()) / 60)} 分钟），` +
        `radar 本轮只扫榜、不补状态，落不了场次。`
    );
    return {
      scanned: scanned.length,
      known: targets.length,
      live: 0,
      newSessions: 0,
      closed: 0,
      requests,
      skipped: targets.length,
      rateLimited,
      stopReason,
      cooldownUntil: cdUntil,
    };
  }

  let status;
  try {
    status = await bili.fetchStatusByUids(targets);
    requests++;
    /*
     * 查询成功 = 接口通了。清零 streak，让 track 下一轮按正常节奏跑
     * 而不是误判成「恢复模式」。只清 streak，不动冷却截止时间——
     * 若另一进程刚把冷却推到未来，那个时间必须保留。
     */
    if (!opts.dryRun) db.resetStatusCooldownStreak(database);
  } catch (err) {
    if (err.rateLimited) {
      console.error('[限流] radar 状态查询被限流，本轮放弃。');
      armCooldown(database, opts, 'radar 状态查询');
      rateLimited = true;
    } else {
      console.warn(`[警告] radar 状态查询失败：${err.message}`);
    }
    return {
      scanned: scanned.length,
      known: targets.length,
      live: 0,
      newSessions: 0,
      closed: 0,
      requests,
      skipped: targets.length,
      rateLimited,
      stopReason: 'request-failed',
    };
  }

  const t = now();
  const applied = applyLiveStatus(database, targets, status, {
    t,
    dryRun: opts.dryRun,
    // 复播的人很可能改过名或换过封面，顺手刷新
    refreshProfile: true,
  });
  const { live, newSessions, closed } = applied;
  let skipped = applied.skipped;

  log(
    opts,
    `  [radar] 扫 ${pages} 页 ${scanned.length} 个房间，池内 ${targets.length}，` +
      `在播 ${live}，新场次 ${newSessions}`
  );

  /* -------------------------------------------------- 库内滞后场次复核 */

  /*
   * 为什么单靠扫榜不够（12-02 漏采的第二个根因）：
   * 榜单按开播时间倒序，只覆盖最近十几分钟新开播的人。一个早于窗口开播、
   * 又恰好被 track 漏掉的主播，radar 结构上永远看不见他 —— 那天主播 15:34
   * 开播，16:00 后早已掉出前 100 名，而 track 因限流每轮都在轮到他之前就断了。
   *
   * 这里换个方向：不看榜单，直接看库。凡是 `ended=0` 但很久没被观测的场次，
   * 都按 uid 直接点名复核一次。
   *
   * 与上面扫榜的关键区别（不能混为一谈）：
   *   · 扫榜时「榜上没有某人」绝不代表他下播了 —— 所以 applyLiveStatus 只处理
   *     确认在播的人，绝不收尾。
   *   · 这里是**主动点名查**的 uid，接口明确回 live_status=0 就是确认下播，
   *     可以收尾。否则这些幽灵场次会永远挂在「在播」列表里。
   */
  const auditMaxAge = Math.max(5, Number(opts.staleAuditMinutes) || 20) * 60;
  const stale = db.planStaleAudit(database, t, {
    maxAgeSec: auditMaxAge,
    /*
     * 这里跟着 BATCH_LIMIT 走是**安全**的，不是偷懒：复核是「主动点名查」的
     * 单个请求，limit 从 150 提到 1500 并不会让请求数变化（都是 1 个），
     * 只是每次多覆盖一些人。当前库内 ended=0 约 970 条，一轮就能清干净，
     * 反而比原来分 7 轮清理更快脱离僵尸状态。
     */
    limit: bili.BATCH_LIMIT,
  });

  let audited = 0;
  let auditClosed = 0;
  let auditLive = 0;

  if (stale.uids.length) {
    let auditStatus = null;
    try {
      auditStatus = await bili.fetchStatusByUids(stale.uids);
      requests++;
    } catch (err) {
      if (err.rateLimited) {
        console.error('[限流] radar 滞后复核被限流，本轮放弃复核。');
        armCooldown(database, opts, 'radar 滞后复核');
        rateLimited = true;
      } else {
        console.warn(`[警告] radar 滞后复核失败：${err.message}`);
      }
    }

    if (auditStatus) {
      audited = stale.uids.length;
      const noAnswer = []; // 接口没返回的 uid：不能让它们卡住队首
      if (!opts.dryRun) database.exec('BEGIN IMMEDIATE');
      try {
        for (const uid of stale.uids) {
          const st = auditStatus.get(Number(uid));
          // 接口没返回这个 UID：不臆测，跳过（不能当成下播）
          if (!st) {
            skipped++;
            noAnswer.push(uid);
            continue;
          }
          if (st.live_status === 1 && st.live_time > 0) {
            auditLive++;
            if (!opts.dryRun) {
              // 确认还在播：刷新 last_observed_at，场次自然离开滞后集合
              db.recordLive(database, {
                uid,
                liveTime: st.live_time,
                title: st.title,
                cover: st.cover,
                areaId: st.area_id,
                areaName: st.area_name,
                online: st.online,
                now: t,
              });
            }
          } else if (!opts.dryRun) {
            // 主动点名查证为不在播 → 收尾。这是唯一允许 radar 收尾的场景。
            auditClosed += db.closeOpenSessions(database, uid);
          }
        }
        if (!opts.dryRun) {
          /*
           * 查不到状态的人暂时挪出队列（1 小时后重新有资格）。
           * 不这么做的话，这些 uid 的 last_observed_at 永远不会前进，
           * 每轮都排在最前、每轮都被重复查，后面的人永远轮不到 ——
           * 就是原 bug 的形状又换了个地方出现。
           */
          if (noAnswer.length) db.markAuditSkip(database, noAnswer, t + 3600, t);
          database.exec('COMMIT');
        }
      } catch (err) {
        if (!opts.dryRun) database.exec('ROLLBACK');
        throw err;
      }
    }
  }

  if (audited) {
    log(
      opts,
      `  [radar] 滞后复核 ${audited} 人（最久 ${Math.round((t - stale.oldest) / 60)} 分钟未观测）：` +
        `在播 ${auditLive}，收尾 ${auditClosed}`
    );
  }

  emitProgress(opts, {
    kind: 'radar',
    phase: 'done',
    done: pages,
    total: pages,
    scanned: scanned.length,
    known: targets.length,
    live,
    newSessions,
    audited,
    auditClosed,
  });

  return {
    scanned: scanned.length,
    known: targets.length,
    live,
    newSessions,
    closed: closed + auditClosed,
    requests,
    skipped,
    rateLimited,
    stopReason,
    // 滞后复核（库内久未观测的场次）的产出，与扫榜是两条独立的路
    audited,
    auditLive,
    auditClosed,
    // 复播名单落日志：这是「冰层主播回来了」的直接证据，排查漏采时最有用
    hitUids: applied.hitUids.slice(0, 50),
  };
}

/* ---------------------------------------------------------------- 主流程 */

(async () => {
  const opts = parseArgs(process.argv.slice(2));
  const database = db.openDb(opts.dbFile);
  const startedAt = now();

  if (opts.dryRun) log(opts, '【dry-run】只统计，不写数据库\n');

  const runId = opts.dryRun
    ? null
    : Number(
        database
          .prepare(
            'INSERT INTO collect_runs (started_at, mode, status) VALUES (?, ?, ?)'
          )
          .run(startedAt, opts.mode, 'running').lastInsertRowid
      );

  let result = { pool: 0, live: 0, newStreamers: 0, newSessions: 0, closed: 0, requests: 0, skipped: 0 };
  let status = 'ok';

  /*
   * 退避窗口检查：连续被限流后，在退避期结束前直接不发请求。
   *
   * 这必须是**进程级**的检查而不是调度级：cron 与内置调度器都会按时启动本脚本，
   * 如果不在这里拦住，退避就只是写进 meta 的一句空话，请求照样按时撞上去。
   *
   * 踩过的坑（2026-12-03 修）：这里以前只把 status 设成 'backoff'，**没有真的
   * 跳过执行** —— 后面的 try 块照样跑，请求照发。于是退避在 12-02~12-03 的
   * 连续限流期间完全没起作用，每一轮都在给风控窗口续期。现在用 skipRun 把
   * 三个采集分支全部关掉，只留 finally 去写运行记录。
   *
   * radar 不参与这个退避：它是分钟级的轻量任务，且是发现复播的主力，
   * 全停会让新开播的人彻底没人记录。radar 的 status 调用由**接口级冷却**看住
   * （见下方 status.cooldown_until），扫榜不受影响。
   */
  const backoff = opts.dryRun || opts.mode === 'radar' ? { until: 0 } : db.readRateBackoff(database);
  const skipRun = backoff.until > now();
  if (skipRun) {
    const waitMin = Math.ceil((backoff.until - now()) / 60);
    console.error(
      `[退避] 连续限流后仍在退避窗口内，还有 ${waitMin} 分钟。本轮 ${opts.mode} 跳过，不发任何请求。`
    );
    status = 'backoff';
    result.backoffUntil = backoff.until;
  }

  try {
    if (skipRun) {
      // 退避窗口内：不碰任何采集分支，直接落到 finally 去写「本轮跳过」的运行记录
      log(opts, '  退避窗口内，本轮不采集。');
    } else if (opts.importFile) {
      log(opts, `▶ import：从 ${opts.importFile} 导入主播（不发请求）`);
      const im = importFromSnapshot(database, opts.importFile, opts);
      log(
        opts,
        `  完成：${im.rooms} 条房间，新增 ${im.newStreamers} 个主播` +
          (im.skipped ? `，跳过 ${im.skipped} 条无效` : '') +
          '\n'
      );
      result.newStreamers += im.newStreamers;
    }

    if (opts.mode === 'radar') {
      log(opts, '▶ radar：按开播时间扫榜，为池内复播者补落场次');
      const r = await radar(database, opts);
      /*
       * 冷却跳过时不能写「完成」。
       *
       * 2026-12-03 的盲区：radar 在冷却期只扫榜、一个状态都不补，
       * live/newSessions 全是 0，但 rateLimited=false 且 known>0，
       * 于是这里记成 ok、日志写「radar 完成」。看日志的人以为一切正常，
       * 实际已经几小时没落任何场次（房间明细里最新的开播时间停在 80 分钟前）。
       * 现在用 cooldownUntil 显式区分，并给出可读的原因。
       */
      if (r.cooldownUntil) {
        log(
          opts,
          `  跳过：status 接口冷却中（至 ${new Date(r.cooldownUntil * 1000).toLocaleString('zh-CN')}），` +
            `只扫了 ${r.scanned} 个房间，未补状态、未落场次\n`
        );
      } else {
        log(
          opts,
          `  完成：扫 ${r.scanned} 个房间，池内 ${r.known}，在播 ${r.live}，` +
            `新场次 ${r.newSessions}，${r.requests} 次请求，停止原因 ${r.stopReason || '—'}\n`
        );
      }
      result.pool = r.known;
      result.live = r.live;
      result.newSessions = r.newSessions;
      result.closed = r.closed;
      result.skipped = r.skipped;
      result.requests += r.requests;
      if (r.rateLimited) status = 'rate-limited';
      // 因 status 接口冷却而只扫榜：单独标记，别混进 ok 让日志和趋势图看不出问题
      else if (r.cooldownUntil) status = 'cooldown';
      // 扫了一轮但榜上前几页没有池内的人：这是完全正常的（池子只有几千人，
      // 而全站每分钟开播几百个）。标记 idle，别让它污染趋势图。
      else if (r.known === 0) status = 'idle';
      if (r.cooldownUntil) result.cooldownUntil = r.cooldownUntil;
    }

    if (opts.mode === 'auto' || opts.mode === 'discover') {
      log(opts, '▶ discover：扫描分区，更新主播池');
      const d = await discover(database, opts);
      log(
        opts,
        `  完成：${d.rooms} 个房间，新增 ${d.newStreamers} 个主播，` +
          `${d.pageRequests || d.pages} 页，停止原因 ${d.stopReason}` +
          (d.statusRequests
            ? `；补场次 ${d.statusRequests} 批，在播 ${d.liveNew}，落场次 ${d.liveSessions}`
            : '') +
          '\n'
      );
      result.newStreamers = d.newStreamers;
      result.newSessions += d.liveSessions || 0;
      result.requests += d.requests;
      if (d.rateLimited || d.stopReason === 'rate-limited') status = 'rate-limited';
    }

    if (opts.mode === 'auto' || opts.mode === 'track') {
      log(opts, '▶ track：刷新全部主播状态');
      const t = await track(database, opts);
      log(
        opts,
        `  完成：池中 ${t.pool}，在播 ${t.live}，新场次 ${t.newSessions}，` +
          `新增 ${t.newStreamers || 0} 人，收尾 ${t.closed}\n`
      );
      Object.assign(result, {
        pool: t.pool,
        live: t.live,
        newSessions: t.newSessions,
        closed: t.closed,
        skipped: t.skipped,
        // 覆盖率口径只有 track 有：discover/radar 的「批」含义不同，不混算。
        batchesTotal: t.batchesTotal,
        batchesOk: t.batchesOk,
      });
      // 用 += 而不是写进 Object.assign：auto 模式下 discover 已经算过新增，
      // 若在这里直接赋值会把 discover 的成果覆盖成 track 的 0（实测会从
      // 347 掉到 0）。叠加才是对的：auto = discover 发现 + track 发现。
      result.newStreamers += t.newStreamers || 0;
      result.requests += t.requests;
      if (t.rateLimited) status = 'rate-limited';
      // 因 status 接口冷却而整轮跳过：单独标记 cooldown。之前它落到下面
      // 的 idle 分支，日志和趋势图都看不出「是风控挡住的」而不是「没有到期层」。
      else if (t.cooldownUntil) status = 'cooldown';
      // 空转（没有到期的层）不算一次有效采集：标记 idle，
      // 让趋势图（只取 status='ok'）跳过这个点。auto 模式下若 discover
      // 真的跑过，则保持 ok——那次确实干了活。
      else if (t.idle && opts.mode === 'track') status = 'idle';
      // 冷却跳过的 run 也要留下 cooldownUntil，
      // 否则页面只会看到「查了 0 人」，误以为采集正常但池子空了。
      if (t.cooldownUntil) result.cooldownUntil = t.cooldownUntil;
    }
  } catch (err) {
    status = 'error';
    console.error(`\n[失败] ${err.message}`);
    process.exitCode = 1;
  } finally {
    // 失败路径可能残留一个未结束的事务（ROLLBACK 自己也可能因锁失败），
    // 先无条件尝试回滚；没有事务时 SQLite 会报错，忽略即可。
    // 不回滚的话，后面的运行记录 UPDATE 会继续在旧事务里撞 517。
    try { database.exec('ROLLBACK'); } catch {}
    if (runId !== null) {
      // 收尾写运行记录时，另一轮采集可能正持有写锁。BEGIN IMMEDIATE + busy_timeout
      // 之后已很少见，但仍留一次重试：不能因为写记录失败把整轮任务标成 error。
      const upd = database.prepare(
        `UPDATE collect_runs
            SET finished_at = ?, pool_size = ?, live_count = ?,
                new_streamers = ?, new_sessions = ?, requests = ?, status = ?,
                batches_total = ?, batches_ok = ?
          WHERE id = ?`
      );
      let saved = false;
      for (let attempt = 1; attempt <= 3 && !saved; attempt++) {
        try {
          upd.run(
            now(),
            result.pool,
            result.live,
            result.newStreamers,
            result.newSessions,
            result.requests,
            status,
            // 只有 track 会填这两个；其它模式（无 track）写 NULL，表示「不适用」而非「0%」
            result.batchesTotal ?? null,
            result.batchesOk ?? null,
            runId
          );
          saved = true;
        } catch (err) {
          if (attempt === 3) console.error(`[警告] 运行记录写入失败：${err.message}`);
          else await bili.sleep(1000);
        }
      }
    }

    if (!opts.dryRun) {
      const s = db.stats(database);
      log(opts, '──── 当前库状态 ────');
      log(opts, `  主播总数    ${s.streamers}`);
      log(opts, `  累计场次    ${s.sessions}`);
      log(opts, `  进行中      ${s.open_sessions}`);
      log(opts, `  累计时长    ${s.total_hours} 小时`);
      log(opts, `  数据库      ${opts.dbFile}`);
    }
    database.close();
  }

  if (opts.quiet && !process.exitCode) {
    // 安静模式下用一行 JSON 汇总，方便 cron 日志留痕
    console.log(
      JSON.stringify({
        at: new Date().toISOString(),
        mode: opts.mode,
        status,
        ...result,
      })
    );
  }
})();