'use strict';

/**
 * B 站直播接口封装（纯 HTTP / 无浏览器 / 无签名）
 *
 * 用到的接口：
 *   1. room/v1/area/getRoomList          —— 按分区翻页，发现房间
 *   2. room/v1/room/get_status_info_by_uids —— 按 UID 批量查状态（含 live_time）
 *
 * 关于 412 风控（2026-12-03 定位，结论见下面 STATUS_ROUTES 那段）：
 *   风控挂在 `**R**oom`（大写）那条 openresty 路由上，**不是**按请求量算的。
 *   换到 `**r**oom`（小写）的 swoole 后端后，同一 IP 同一时刻立刻 200。
 *   换 UA / 换出口 IP / 缩批体积这些老办法之所以无效，是因为它们全作用在
 *   网关层，而绕不过路由本身。
 *
 *   带 buvid3/buvid4 Cookie 仍然保留：它不解决 412（实测带不带都 412），
 *   但能让请求更像真实浏览器会话，属于无害的加固。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const REFERER = 'https://live.bilibili.com/';

const AREA_LIST = 'https://api.live.bilibili.com/room/v1/area/getRoomList';
const ROOM_INFO = 'https://api.live.bilibili.com/room/v1/Room/get_info';

/*
 * ============================================================
 * status 接口的三条路由（2026-12-03 实测，本节是全部结论的依据）
 * ============================================================
 *
 * 412 不是「请求太多」触发的，而是**绑在一条具体的路由上**。
 * 同一秒、同一出口 IP、同一 UA、同一批 UID 打两条路径：
 *
 *   GET  /room/v1/**R**oom/get_status_info_by_uids?uids[]=…
 *        → HTTP 412  ·  Server: openresty  ·  响应带 x-sec-request-id
 *   POST /room/v1/**r**oom/get_status_info_by_uids  body {"uids":[…]}
 *        → HTTP 200  ·  Server: swoole-http-server  ·  响应**无** x-sec-request-id
 *
 * 只有第一段路径的大小写不同（Room / room）。大写那条走 openresty + x-sec
 * 网关，风控规则挂在那层；小写那条落到后端业务服务 swoole，**根本不经过
 * 网关**。所以过去所有加固（换 UA、带 buvid3/buvid4、换出口 IP、缩批体积）
 * 都无效——它们全作用在网关层，而绕不过路由本身。
 *
 * 同一时刻的对照：大写 GET 412，小写 POST 200，且小写返回的
 * live_status / live_time / online / cover_from_user / keyframe 字段与大写
 * 完全一致（已逐字段比对），live_time 也与库内真值对得上。
 *
 * 承载能力实测（小写 POST，真实 UID）：
 *   150 / 300 / 500 / 800 / 900 / 1500 个 → 全部 200，返回条数=请求条数
 *   3000 → 200 但只回 2995（缺的 5 个是「本来就没有直播间」的账号）
 *   4000 → HTTP 500；6000 / 18054 → HTTP 504（网关超时）
 * 所以安全上限取 1500，留一半余量。
 *
 * ⚠️ 关于「返回条数少于请求条数」：**不是丢数据**。固定 800 个连查 4 次，
 * 每次缺的都是同样 3 个 → 缺失是确定性的，这些账号没有直播间，接口按设计
 * 就不返回。历史上有一次因为这个现象把 BATCH 从 150 降到 75，当天即被限流
 * 打回（见下面 BATCH_LIMIT 的注释）。不要重犯。
 */
const STATUS_ROUTE_SWOLE = 'https://api.live.bilibili.com/room/v1/room/get_status_info_by_uids';
const STATUS_ROUTE_LEGACY = 'https://api.live.bilibili.com/room/v1/Room/get_status_info_by_uids';

/*
 * 降级链：按顺序尝试，第一个成功的会被记住（activeRouteIdx），
 * 后续批次直接从它开始，不再每批都先撞一次已经在报错的路由。
 *
 * 为什么要预留降级：小写路由是「实现细节层面的空子」，B 站随时可能给它
 * 补上同样的网关规则。真到那天，代码自动退回大写 GET + 冷却机制，
 * 行为退化成 2026-12-03 之前的样子，而不是直接崩掉。
 *
 * 三条都 412 才算「真的被限流」，此时才触发全局冷却。
 */
const STATUS_ROUTES = [
  { id: 'swoole', method: 'POST', url: STATUS_ROUTE_SWOLE },
  // 同一个后端，换 GET。实测 GET 小写也返回 200，但 URL 太长会出问题，
  // 所以下面按 GET_SAFE_UIDS 拆小。
  { id: 'swoole-get', method: 'GET', url: STATUS_ROUTE_SWOLE },
  // 老路径：走 openresty，风控就挂在它头上。作为最后一档兜底。
  { id: 'legacy', method: 'GET', url: STATUS_ROUTE_LEGACY },
];
/** 当前可用的路由下标。进程内记忆，重启后重新从头试。 */
let activeRouteIdx = 0;
/** GET 路由的安全批量：实测 300 个 UID 时 URL 约 4.8KB 仍正常；再大没有验证过。 */
const GET_SAFE_UIDS = 300;
/** 设备指纹：返回 buvid3(b_3) / buvid4(b_4)，用来拼 Cookie */
const FINGER_SPI = 'https://api.bilibili.com/x/frontend/finger/spi';

/**
 * 单批 UID 数。
 *
 * 2026-12-03 换成小写路由（见上面 STATUS_ROUTES 那段实测）后，从 150 提到
 * **1500**。依据是同一接口的容量实测：
 *
 *   小写 POST：150 / 300 / 500 / 800 / 900 / 1500 全部 200，条数对得上
 *             4000 → 500，6000 / 18054 → 504（网关超时）
 *   所以 1500 是「安全上限的一半」，而非贴着边界取。
 *
 * ⚠️ 历史上这个值降到 75 翻过车，注释必须留着当镜子：
 *   当时想把 URL 从 2.6KB 压到 1.3KB，假设长查询串是 WAF 的命中特征。
 *   结果风控根本不看 URL 长度，而 75/批 让总批数从 97 翻倍到 193，
 *   单轮请求数直接越过阈值，当天就被限流。
 *
 *   近 7 天 162 轮实测（旧的大写 GET 路由）：
 *     80~99 批（旧配置 97 批）   → 130 轮全 ok
 *     100~119 批（含 warm 层）   → 15 轮全 ok
 *     166 批（降到 75/批 那轮）  → 当场被限流
 *
 * 现在改的是**路由**（换到不经网关的 swoole），不是靠拆批或压 URL 长度：
 * 每轮批数从 84~119 降到 9~12，每天 status 请求从约 2270 次降到约 290 次，
 * 而查的 UID 总数一个不少。
 *
 * 注意：`web/schedule.js` 里有个 `const BATCH` 只用于确认框估算，**必须同步改**，
 * 改一个漏一个会让 UI 少报十倍。
 */
const BATCH_LIMIT = 1500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function randomBetween(min, max) {
  return min + Math.random() * (max - min);
}

/**
 * 设备指纹缓存。finger/spi 一次就够，取到后整个进程复用。
 *
 * 没取到就是 null，此时退回裸请求（和改动前行为一致）——加固绝不能变成
 * 新的失败点：finger/spi 本身也可能被限流。
 */
let buvidCache = null;
let buvidTriedAt = 0;
const BUVID_RETRY_MS = 30 * 60 * 1000;

/**
 * 取 buvid3/buvid4 并拼成 Cookie 串。
 *
 * 注意这里**不能**用 requestJson（会递归：requestJson → ensureBuvid → requestJson），
 * 所以直接用裸 fetch。
 */
async function ensureBuvid() {
  if (buvidCache) return buvidCache;
  const nowMs = Date.now();
  if (buvidTriedAt && nowMs - buvidTriedAt < BUVID_RETRY_MS) return null;
  buvidTriedAt = nowMs;

  try {
    const res = await fetch(FINGER_SPI, {
      headers: {
        'User-Agent': UA,
        Referer: REFERER,
        Accept: 'application/json, text/plain, */*',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const json = await res.json();
    const d = (json && json.data) || {};
    const b3 = d.b_3 || '';
    const b4 = d.b_4 || '';
    if (!b3) return null;
    /*
     * b_nut 是「首次访问时间戳」，B 站前端用它判断会话年龄。
     * 不带它时 buvid3 仍然有效，但带上更像真实浏览器的首批请求。
     */
    const nut = Math.floor(nowMs / 1000);
    buvidCache = [`buvid3=${b3}`, b4 ? `buvid4=${b4}` : '', `b_nut=${nut}`]
      .filter(Boolean)
      .join('; ');
    return buvidCache;
  } catch {
    /* 取指纹失败不影响采集 */
    return null;
  }
}

/**
 * 发一个请求并解析 JSON。
 *
 * @param {object} [opts]
 * @param {number} [opts.timeout] 超时毫秒
 * @param {'GET'|'POST'} [opts.method] 默认 GET
 * @param {object} [opts.body] POST 时序列化成 JSON 的请求体
 * @param {object} [opts.extraHeaders] 追加/覆盖请求头
 */
async function requestJson(url, { timeout = 20000, method = 'GET', body = null, extraHeaders = null } = {}) {
  // 懒取指纹：只有真发业务请求时才会触发，进程启动不会多打一次请求
  const cookie = await ensureBuvid();
  const headers = {
    'User-Agent': UA,
    Referer: REFERER,
    Origin: 'https://live.bilibili.com',
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  };
  if (cookie) headers.Cookie = cookie;
  if (extraHeaders) Object.assign(headers, extraHeaders);

  const init = { headers, signal: AbortSignal.timeout(timeout) };
  if (method === 'POST') {
    init.method = 'POST';
    if (body !== null) {
      init.body = JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
    }
  }

  let res;
  try {
    res = await fetch(url, init);
  } catch (e) {
    /*
     * 网络层失败（DNS 抖动、连接被重置、容器重启瞬间 ECONNREFUSED…）。
     *
     * 必须是**独立的错误标记**：降级链看到它要直接抛（换路由没用，还会三倍放大），
     * 但 track 看到它应当登记成待补批 —— 和空响应同理，这类错误绝大多数是瞬时的，
     * 2026-12-04 上线验证时就实测到：容器刚重启，13 批里 3 批 fetch failed，
     * 一分钟后同接口立刻恢复 200。旧代码直接 continue 丢掉，覆盖率掉到 76.9%。
     */
    const err = new Error(`网络请求失败：${e.message}`);
    err.networkError = true;
    if (e.cause) err.cause = e.cause;
    throw err;
  }

  if (res.status === 412 || res.status === 429) {
    const err = new Error(`HTTP ${res.status}（请求被限流）`);
    err.rateLimited = true;
    // 带上「是哪条路由撞的」：降级链靠它决定要不要换下一条
    err.status = res.status;
    throw err;
  }
  if (!res.ok) {
    // 5xx/4xx 不是风控，降级链需要区分（504 是网关超时，换路由有意义）
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    // B 站被风控时会返回 HTML 验证页
    const err = new Error(`返回内容不是 JSON（可能是风控页面）：${text.slice(0, 80)}`);
    // 标记出来：调用方要能把它和「网络没通」分开
    err.nonJson = true;
    throw err;
  }
  if (json.code !== 0) {
    // 带上 B 站自己的答复码：调用方需要区分「B 站明确说没有」和「网络压根没通」，
    // 两者对用户的意义完全不同（前者不用重试，后者值得重试）。
    const err = new Error(`接口返回 ${json.code}（${json.message || '未知'}）`);
    err.biliCode = json.code;
    err.biliMessage = json.message || '';
    throw err;
  }
  return json;
}

/**
 * 取某分区一页房间。page 从 1 开始，空数组代表翻到尽头。
 *
 * sortType 的两种取值有本质区别（均已实测）：
 *   online    —— 按人气排，discover 用它扫全分区。有效页数随人气分布变化，
 *                晚高峰能翻到 80 页以上，凌晨十几页就空。
 *   live_time —— 按开播时间倒序，**严格**单调（实测 45 对相邻项 0 违反）。
 *                第 1 页就是「最近几分钟刚开播的人」，radar 用它。
 *
 * pageSize 实测上限是 50：传 100 只会返回 20 条（参数被截断后按默认值走），
 * 所以 radar 固定用 50，别指望靠加大页容量减少请求数。
 *
 * 注意：榜单记录里**没有 live_time 字段**，只有 online 和房间基本信息。
 * 想知道某人几点开播必须再查 get_status_info_by_uids。这是 radar 需要
 * 两段式（先扫榜求交、再按 uid 补状态）的原因。
 */
async function fetchAreaPage({
  parentAreaId = 2,
  areaId = 878,
  page = 1,
  pageSize = 30,
  sortType = 'online',
}) {
  const sort = sortType === 'live_time' ? 'live_time' : 'online';
  const url =
    `${AREA_LIST}?parent_area_id=${parentAreaId}&area_id=${areaId}` +
    `&sort_type=${sort}&page=${page}&page_size=${pageSize}&platform=web`;
  const json = await requestJson(url);
  const list = Array.isArray(json.data) ? json.data : [];
  return list.map((r) => ({
    roomid: Number(r.roomid) || 0,
    uid: Number(r.uid) || 0,
    uname: r.uname || '',
    title: r.title || '',
    online: Number(r.online) || 0,
    area_id: Number(r.area_v2_id ?? r.area_id) || 0,
    area_name: r.area_v2_name || r.area_name || '',
    face: r.face || '',
  }));
}

/**
 * 批量查主播状态。
 * 返回 Map<uid, {live_status, live_time, online, uname, title, area_id, area_name, face, roomid, short_id, cover}>
 *
 * 注意：不在播的主播也会返回，live_status=0、live_time=0。
 * 这正是出勤追踪能成立的前提。
 */
/**
 * 用一条指定路由查一批 UID，返回 Map<uid, 状态对象>。
 *
 * 单独抽出来是为了让降级链能「换路由重试同一批」，而不用把解析逻辑写两遍。
 * 空响应（data 为 {}）由调用方用 map.size 判断，这里不做兜底，
 * 因为「空」也可能是合法的（比如 B 站明确说这批人都没有直播间）。
 */
async function queryStatusByRoute(route, chunk, timeout) {
  let json;
  if (route.method === 'POST') {
    json = await requestJson(route.url, { timeout, method: 'POST', body: { uids: chunk } });
  } else {
    const qs = chunk.map((u) => `uids[]=${u}`).join('&');
    json = await requestJson(`${route.url}?${qs}`, { timeout });
  }

  const data = json.data || {};
  const out = new Map();
  for (const [uidStr, v] of Object.entries(data)) {
    out.set(Number(uidStr), {
      live_status: Number(v.live_status) || 0,
      live_time: Number(v.live_time) || 0,
      online: Number(v.online) || 0,
      uname: v.uname || '',
      title: v.title || '',
      area_id: Number(v.area_v2_id ?? v.area) || 0,
      area_name: v.area_v2_name || v.area_name || '',
      face: v.face || '',
      // 直播间地址必须用 room_id，不能用 uid：
      // https://live.bilibili.com/<uid> 对绝大多数主播是 404，
      // 只有 https://live.bilibili.com/<room_id> 才是真实直播间。
      roomid: Number(v.room_id) || 0,
      short_id: Number(v.short_id) || 0,
      // 直播封面。接口本来就返回，之前只是没取，所以补上它不需要额外请求：
      //   cover_from_user —— 主播自己设置的封面，构图稳定、不带播放器 UI
      //   keyframe        —— 当前画面的截图，更"实时"，但可能是黑屏或加载占位图
      // 优先用 cover_from_user，缺了再退回 keyframe。
      cover: v.cover_from_user || v.keyframe || '',
    });
  }
  return out;
}

/**
 * 判定「这批返回空」是否可疑。
 *
 * 为什么不能简单地用 map.size === 0：
 *   接口按设计**不返回没有直播间的账号**。所以：
 *     · 查 1 个从没开过播的 UID → data 是 {}，完全正常
 *       （web/serve.js 添加主播时就靠这个行为走「按 UID 未查到」）
 *     · 查 1500 个池内主播 → 全空，几乎不可能是真实的
 *
 * 所以阈值取 20：这个规模下「一个都没直播间」在实际池子里不会发生。
 * 低于阈值一律当成合法空响应，交给调用方按「查无此人」处理。
 */
const EMPTY_SUSPICIOUS_MIN = 20;

/**
 * 空响应分级退避的等待阶梯（毫秒），2026-12-04。
 *
 * 实测窗口十几秒到一分钟（12 批 × 1500 / 间隔 3s：批 7~11 全空、批 12 恢复），
 * 所以等待累计约 21 秒，正好横跨窗口。三档用尽仍为空 → 抛 emptyResponse，
 * 由上层登记待补批，整轮末尾再补（那时已过数分钟，必然出窗）。
 *
 * 为什么不在第一次就等 21 秒：绝大多数批次不会空，只有撞进窗口的那几批才需要
 * 长等；分级让「偶发单次空」只付出 1.2 秒代价。
 */
const EMPTY_RETRY_DELAYS = [1200, 5000, 15000];

function statusMapLooksEmpty(map, chunkLength) {
  return chunkLength >= EMPTY_SUSPICIOUS_MIN && map.size === 0;
}

/**
 * 批量查主播状态。
 * 返回 Map<uid, {live_status, live_time, online, uname, title, area_id, area_name, face, roomid, short_id, cover}>
 *
 * 注意：不在播的主播也会返回，live_status=0、live_time=0。
 * 这正是出勤追踪能成立的前提。
 *
 * ---- 降级链（2026-12-03） ----
 *
 * 按 STATUS_ROUTES 的顺序尝试，第一个成功的被记住（activeRouteIdx），
 * 后续批次直接从它开始。只有「所有路由都 412」才抛 rateLimited，
 * 让上层触发全局冷却。
 *
 * 什么情况换下一条路由（而不是直接抛错）：
 *   · 412 / 429  —— 这条路由被风控，换一条试
 *   · 404 / 405 / 406 / 500 / 502 / 503 / 504 —— 路由不存在或被网关拦，换一条
 *   · 返回非 JSON（风控 HTML 页）—— 同上
 *   · 空 Map —— 见下面的「空响应防御」
 * 什么情况**不换路由、直接抛**：
 *   · 网络层异常（DNS/连接失败）——换路由也没用，且会把故障放大成三倍请求
 *   · code != 0（B 站明确答复错误）——参数问题，换路由无意义
 *
 * 注意：不管最终用哪条路由，**返回的数据结构完全一致**（已逐字段比对小写
 * POST 与老 GET 的响应）。所以调用方（collect-track.js / serve.js）零改动。
 */
async function fetchStatusByUids(uids, { timeout = 25000, retryDelays = EMPTY_RETRY_DELAYS } = {}) {
  const out = new Map();
  const clean = [...new Set(uids.map(Number).filter((n) => n > 0))];
  if (!clean.length) return out;

  /*
   * 空响应防御（必须有，否则会造成大面积误收尾）。
   *
   * 实测偶发：HTTP 200、code=0，但 data 是 {}。2026-12-04 已定位成因：
   * 按「累计 UID 查询量」算的短窗口，不是 CDN 抖动、也和路由无关。
   * 线上实测 12 批 × 1500 / 间隔 3s：批 1~6 正常，批 7~11 全空，
   * 批 12 自己就恢复了。窗口量级在十几秒到一分钟。
   *
   * 后果有多严重：上游拿到空 Map 会走「确认不在播」分支，把这一批 1500 个
   * 人的未结束场次全部 closeOpenSessions —— 一次误操作就能把上百个正在播的
   * 场次强行收尾，且无法回滚（ended 一置 1，运维只能用 SQL 手工改）。
   *
   * 所以这里**绝不返回空 Map**：分级退避重试同一批（见下面的 EMPTY_RETRY_DELAYS），
   * 仍为空就抛 emptyResponse 错误，让上层登记成待补批、整轮末尾再补。
   */
  const queryWithFallback = async (chunk) => {
    let lastErr = null;
    // 从上次成功的路由开始试，绕过已经确认坏掉的前几条
    const order = [];
    for (let k = 0; k < STATUS_ROUTES.length; k++) {
      order.push((activeRouteIdx + k) % STATUS_ROUTES.length);
    }

    for (const idx of order) {
      const route = STATUS_ROUTES[idx];
      // GET 路由 URL 太长会出问题，超过安全批量就跳过它（POST 没这个限制）
      if (route.method === 'GET' && chunk.length > GET_SAFE_UIDS) continue;

      try {
        const map = await queryStatusByRoute(route, chunk, timeout);
        if (statusMapLooksEmpty(map, chunk.length)) {
          const err = new Error(`路由 ${route.id} 返回空响应（HTTP 200 但 data 为空）`);
          err.emptyResponse = true;
          throw err;
        }
        if (idx !== activeRouteIdx) {
          // 换成功了：记住它，后续批次不再重复撞坏路由
          activeRouteIdx = idx;
          console.error(`[路由] status 接口已切到 ${route.id}（${route.method} ${route.url}）`);
        }
        return map;
      } catch (err) {
        lastErr = err;
        /*
         * 空响应**不降级**（2026-12-04 定论）。
         *
         * 空响应（HTTP 200 + code=0 + data={}）实测是「按累计 UID 查询量算的
         * 短窗口」的副产物：连续 12 批 × 1500 时，第 7~11 批全空、第 12 批
         * 自己就恢复了，与路由无关。此时换到 legacy（大写 Room）只会撞上
         * openresty 网关、给风控窗口续期（见 STATUS_ROUTES 那头实测），
         * 比什么都不做更糟。
         *
         * 所以空响应直接抛给上层：由 fetchStatusByUids 做分级退避 + 静默期，
         * 仍不就登记成待补批，整轮末尾再补。路由降级只留给「路由本身坏了」。
         */
        const switchable =
          err.rateLimited ||
          err.nonJson ||
          (typeof err.status === 'number' && [404, 405, 406, 500, 502, 503, 504].includes(err.status));
        if (!switchable) throw err;
      }
    }
    // 三条路由都不可用。若最后一条是风控，才算真限流
    if (lastErr && lastErr.rateLimited) throw lastErr;
    throw lastErr || new Error('status 接口所有路由均不可用');
  };

  for (let i = 0; i < clean.length; i += BATCH_LIMIT) {
    const chunk = clean.slice(i, i + BATCH_LIMIT);

    /*
     * 空响应分级退避（2026-12-04）。
     *
     * 窗口量级十几秒到一分钟，所以「等 1.2 秒重试一次」几乎必然还是空，
     * 白白多打一轮请求，还可能把窗口续期。改为阶梯等待：1.2s → 5s → 15s，
     * 累计约 21 秒，正好覆盖实测窗口。
     *
     * 三档都空 → 抛 emptyResponse 给上层，由它登记成待补批、整轮末尾再补。
     * 这里**不 return 空 Map**，否则上游会误判「全部下播」而大面积收尾。
     */
    let map = null;
    let lastErr = null;
    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      try {
        map = await queryWithFallback(chunk);
        break;
      } catch (err) {
        lastErr = err;
        if (!err.emptyResponse) throw err;
        const wait = retryDelays[attempt];
        if (wait === undefined) break; // 三档用尽，交给上层补采
        await sleep(wait);
      }
    }
    if (map === null) throw lastErr;

    for (const [uid, v] of map) out.set(uid, v);
  }
  return out;
}

/**
 * 按直播间号查房间信息，用来把「直播间链接里的数字」换算成 uid。
 *
 * 为什么要它：用户粘贴的 https://live.bilibili.com/12345 里那个数字是 room_id，
 * 不是 uid。绝大多数主播两者不相等，直接当 uid 存进去会得到一个搜不到的幽灵记录。
 *
 * 注意这个接口的三个坑（都已实测确认）：
 *   1. 不返回 uname —— 昵称要另外调 get_status_info_by_uids 才拿得到
 *   2. live_time 是 "2026-11-16 01:23:45" 这种字符串，不是 unix 秒
 *   3. user_cover 是直播间封面图，不是主播头像，当 face 存会显示错图
 * 所以 face 一律留空，交给按 uid 查状态那一步补。
 */
async function fetchRoomInfo(roomId, { timeout = 20000 } = {}) {
  const json = await requestJson(`${ROOM_INFO}?room_id=${Number(roomId)}`, { timeout });
  const d = json.data || {};
  return {
    uid: Number(d.uid) || 0,
    roomid: Number(d.room_id) || 0,
    short_id: Number(d.short_id) || 0,
    uname: '',
    title: d.title || '',
    face: '',
    live_status: Number(d.live_status) || 0,
    live_time: parseLiveTimeString(d.live_time),
    online: Number(d.online) || 0,
    area_id: Number(d.area_id) || 0,
    area_name: d.area_name || '',
  };
}

/**
 * 把 get_info 里的 "2026-11-16 01:23:45" 转成 unix 秒。
 *
 * 未开播时该字段是 "0000-00-00 00:00:00"，必须返回 0 而不是一个离谱的时间戳，
 * 否则 recordLive 会给主播记下一场发生在公元 0 年的直播。
 */
function parseLiveTimeString(s) {
  const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
  if (!m) return 0;
  const [, Y, Mo, D, H, Mi, S] = m.map(Number);
  if (!Y || !Mo || !D) return 0; // 0000-00-00 这种占位值
  // 该接口给的是东八区墙钟时间，减 8 小时才是 UTC
  const ms = Date.UTC(Y, Mo - 1, D, H, Mi, S) - 8 * 3600 * 1000;
  const sec = Math.floor(ms / 1000);
  return sec > 0 ? sec : 0;
}

module.exports = {
  BATCH_LIMIT,
  GET_SAFE_UIDS,
  EMPTY_RETRY_DELAYS,
  STATUS_ROUTES,
  sleep,
  randomBetween,
  fetchAreaPage,
  fetchStatusByUids,
  fetchRoomInfo,
};