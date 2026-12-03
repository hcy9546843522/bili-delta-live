#!/usr/bin/env node
'use strict';

/**
 * status 接口路由体检：一次看清「哪几条路由现在能用」。
 *
 * 为什么需要它：
 *   本项目绕开 412 的方式，是走**不经 openresty 网关**的小写 room 路由
 *   （详见 lib/bili.js 里 STATUS_ROUTES 那段实测）。这是实现细节层面的
 *   空子，B 站随时可能补上规则。补上之后，采集侧会自动降级到老路由并
 *   进入冷却——那是「不崩」，但不等于「没事」。所以需要一个人工可读的
 *   探针，在告警之前就看出路由已经不行了。
 *
 * 用法：
 *   node tools/check-status-route.js              # 用池内真实 UID 体检
 *   node tools/check-status-route.js --uids 1,2,3 # 指定 UID
 *   node tools/check-status-route.js --json        # 机器可读输出
 *   node tools/check-status-route.js --cap 1500    # 顺带测容量上限
 *
 * ⚠️ 体检本身也发请求。默认只发 3~4 个、间隔 1.2 秒；**别循环跑**。
 *
 * 退出码：0 = 主路由（swoole POST）可用；1 = 主路由不可用，需人工介入。
 */

const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.resolve(__dirname, '..');
const bili = require(path.join(ROOT, 'lib', 'bili.js'));

/* ---------------------------------------------------------------- 参数 */

const args = process.argv.slice(2);
const hasFlag = (name) => args.includes(`--${name}`);
const flagValue = (name, fallback = null) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};

const asJson = hasFlag('json');
const capArg = flagValue('cap');
const uidsArg = flagValue('uids');

/* ---------------------------------------------------------------- 取样本 UID */

/**
 * 优先从库里取「最近活跃」的主播 UID：他们大概率有直播间，能验证到
 * live_status / live_time 这些关键字段是否真的返回，而不是只看 HTTP 200。
 *
 * 取不到库（比如在没跑过采集的机器上体检）就退回一组固定 UID。
 */
function pickUids() {
  if (uidsArg) {
    return uidsArg
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => n > 0);
  }

  const dbFile = path.join(ROOT, 'data', 'live.sqlite');
  if (fs.existsSync(dbFile)) {
    try {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(dbFile, { readOnly: true });
      const rows = db
        .prepare(
          `SELECT uid FROM streamers
            WHERE roomid > 0
            ORDER BY last_seen_at DESC
            LIMIT 12`
        )
        .all();
      db.close();
      const uids = rows.map((r) => Number(r.uid)).filter((n) => n > 0);
      if (uids.length) return uids;
    } catch (err) {
      if (!asJson) console.error(`（读库失败，改用固定 UID：${err.message}）`);
    }
  }

  // 固定回退：几个长期存在的直播间账号
  return [22934, 86091, 110805, 166920];
}

/* ---------------------------------------------------------------- 体检 */

/**
 * 打一条路由，返回结构化结果。
 *
 * 不直接调 bili.fetchStatusByUids，因为它内部有降级链，会把「这条路由坏了」
 * 掩盖成「整体成功」。体检必须**逐条单独打**才看得出问题在哪。
 */
async function probeRoute(route, uids, timeoutMs = 25000) {
  const started = Date.now();
  const out = {
    id: route.id,
    method: route.method,
    url: route.url,
    ok: false,
    http: null,
    code: null,
    returned: 0,
    requested: uids.length,
    liveFieldOk: null,
    ms: 0,
    error: null,
  };

  try {
    let res;
    if (route.method === 'POST') {
      res = await fetch(route.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Referer: 'https://live.bilibili.com/',
          Origin: 'https://live.bilibili.com',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
            '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        },
        body: JSON.stringify({ uids }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } else {
      const qs = uids.map((u) => `uids[]=${u}`).join('&');
      res = await fetch(`${route.url}?${qs}`, {
        headers: {
          Referer: 'https://live.bilibili.com/',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
            '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    }

    out.http = res.status;
    out.server = res.headers.get('server') || '';
    out.secRequestId = res.headers.get('x-sec-request-id') || '';

    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      out.error = `返回非 JSON（前 60 字：${text.slice(0, 60)}）`;
      out.ms = Date.now() - started;
      return out;
    }

    out.code = json.code;
    const data = json.data || {};
    out.returned = Object.keys(data).length;

    /*
     * 字段完整性：光看 HTTP 200 不够。风控页或降级响应也可能带 200，
     * 必须确认 live_status 真的在。这里把「返回了至少一条」时的字段一并记下。
     */
    const first = Object.values(data)[0];
    if (first) {
      out.liveFieldOk =
        typeof first.live_status === 'number' && typeof first.live_time === 'number';
      out.liveCount = Object.values(data).filter((v) => Number(v.live_status) === 1).length;
    }

    out.ok = res.status === 200 && json.code === 0 && out.returned > 0 && out.liveFieldOk === true;
    if (!out.ok && !out.error) {
      if (res.status !== 200) out.error = `HTTP ${res.status}`;
      else if (json.code !== 0) out.error = `code=${json.code} ${json.message || json.msg || ''}`;
      else if (out.returned === 0) out.error = '返回 0 条（空 data）';
      else if (!out.liveFieldOk) out.error = '缺少 live_status / live_time 字段';
    }
  } catch (err) {
    out.error = err.name === 'TimeoutError' ? `超时 ${timeoutMs}ms` : err.message;
  }

  out.ms = Date.now() - started;
  return out;
}

/** 顺带量一下大批量的容量，看当前路由还能吃多大。 */
async function probeCapacity(route, uids, size) {
  // 样本不够就重复填充（接口对重复 uid 会自己去重，容量测试只关心 HTTP 行为）
  const chunk = [];
  for (let i = 0; i < size; i++) chunk.push(uids[i % uids.length]);
  const started = Date.now();
  try {
    const res = await fetch(route.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Referer: 'https://live.bilibili.com/',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
          '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
      body: JSON.stringify({ uids: chunk }),
      signal: AbortSignal.timeout(60000),
    });
    const text = await res.text();
    let returned = 0;
    let code = null;
    try {
      const j = JSON.parse(text);
      code = j.code;
      returned = Object.keys(j.data || {}).length;
    } catch {
      /* 非 JSON 就只报 HTTP 状态 */
    }
    return { size, http: res.status, code, returned, ms: Date.now() - started };
  } catch (err) {
    return { size, http: 'ERR', error: err.message, ms: Date.now() - started };
  }
}

/* ---------------------------------------------------------------- 输出 */

const MARK = { true: '✅', false: '❌' };

function printHuman(results, capacity) {
  console.log('');
  console.log('='.repeat(74));
  console.log(`B 站 status 接口路由体检   ${new Date().toLocaleString('zh-CN')}`);
  console.log('='.repeat(74));

  for (const r of results) {
    console.log('');
    console.log(`${MARK[r.ok]} ${r.id}  ${r.method} ${r.url}`);
    console.log(`   HTTP ${r.http ?? '—'}   code ${r.code ?? '—'}   ` +
      `返回 ${r.returned}/${r.requested}   耗时 ${r.ms}ms`);
    if (r.server) console.log(`   服务端：${r.server}` +
      (r.secRequestId ? '   ⚠️ 带 x-sec-request-id（经过了风控网关）' : '   （未经过风控网关）'));
    if (r.liveCount !== undefined) console.log(`   其中在播：${r.liveCount}`);
    if (r.error) console.log(`   问题：${r.error}`);
  }

  if (capacity && capacity.length) {
    console.log('');
    console.log('-'.repeat(74));
    console.log('容量（POST 单批能带多少个 UID）');
    for (const c of capacity) {
      const verdict = c.http === 200 && c.code === 0 ? '✅' : '❌';
      console.log(`  ${verdict} ${String(c.size).padStart(5)} 个 → HTTP ${c.http} ` +
        `code ${c.code ?? '—'} 返回 ${c.returned ?? '—'}  ${c.ms}ms` +
        (c.error ? `  ${c.error}` : ''));
    }
  }

  const primary = results[0];
  console.log('');
  console.log('='.repeat(74));
  if (primary && primary.ok) {
    console.log(`结论：主路由 ${primary.id} 正常，采集可正常运行。`);
  } else {
    console.log(`结论：主路由 ${primary ? primary.id : '—'} 不可用！`);
    const alt = results.find((r) => r.ok);
    if (alt) {
      console.log(`      采集会自动降级到 ${alt.id}（${alt.method}），但请尽快检查。`);
    } else {
      console.log('      所有路由都不可用，采集会进入冷却。需要人工介入。');
    }
  }
  console.log('='.repeat(74));
  console.log('');
}

/* ---------------------------------------------------------------- 主流程 */

(async () => {
  const uids = pickUids();
  const sample = uids.slice(0, 8);

  const results = [];
  for (const route of bili.STATUS_ROUTES) {
    // GET 路由样本别超过它的安全批量（这里样本很小，实际不会触发）
    if (route.method === 'GET' && sample.length > bili.GET_SAFE_UIDS) {
      results.push({
        id: route.id,
        method: route.method,
        url: route.url,
        ok: false,
        http: null,
        code: null,
        returned: 0,
        requested: sample.length,
        liveFieldOk: null,
        ms: 0,
        error: `样本 ${sample.length} 个超过 GET 安全批量 ${bili.GET_SAFE_UIDS}，跳过`,
      });
      continue;
    }
    results.push(await probeRoute(route, sample));
    // 间隔 1.2 秒：体检本身也会计入请求密度，别把探针变成压力源
    await bili.sleep(1200);
  }

  let capacity = null;
  if (capArg) {
    const size = Math.max(1, Number(capArg) || bili.BATCH_LIMIT);
    const primary = bili.STATUS_ROUTES[0];
    capacity = [await probeCapacity(primary, uids, size)];
  }

  if (asJson) {
    console.log(JSON.stringify({ at: Date.now(), uids: sample, results, capacity }, null, 2));
  } else {
    printHuman(results, capacity);
  }

  // 退出码：主路由能用就是 0，方便放进 cron / 监控里当告警信号
  process.exit(results[0] && results[0].ok ? 0 : 1);
})();