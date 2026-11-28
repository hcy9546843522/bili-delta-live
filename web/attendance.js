'use strict';

/* 主播出勤页：搜索主播 → 看日历热力图 + 场次明细 */

const $ = (sel) => document.querySelector(sel);

const state = {
  uid: null,
  streamer: null,
  days: 120,
  calendar: null,
  sessions: [],
  activeResult: null,
  // 日历当前选中的日期；默认落在今天（数据窗口的最后一天）
  selectedDay: null,
  // 日历当前显示的月份（'YYYY-MM'）。一次只显示一个月，靠翻页切换。
  calMonth: null,
  // 趋势图的时间范围（天数）：7 / 30 / 90，只影响趋势面板，不改接口窗口
  trendDays: 30,
  // 直播日切分点：该时刻之前仍算前一天（默认凌晨 3 点）
  dayCut: 3,
};

/* ---------------------------------------------------------------- 工具 */

async function getJson(url) {
  const res = await fetch(url, { cache: 'no-store' });
  return res.json();
}

async function postJson(url, payload) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {}),
  });
  let data;
  try {
    data = await res.json();
  } catch {
    data = { ok: false, error: `服务端返回了非 JSON（HTTP ${res.status}）` };
  }
  return data;
}

const pad = (n) => String(n).padStart(2, '0');

/** 秒 → "3小时24分" / "42分" */
function humanDuration(sec) {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s}秒`;
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  if (h === 0) return `${m}分`;
  if (m === 0) return `${h}小时`;
  return `${h}小时${m}分`;
}

/** 小时数，保留一位小数 */
function hours(sec) {
  return Math.round((sec / 3600) * 10) / 10;
}

/** 东八区格式化：2026-11-15 21:03 */
function fmtTime(epochSec) {
  const d = new Date((epochSec + 8 * 3600) * 1000);
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
  );
}

function fmtDay(dayStr) {
  const [, m, d] = dayStr.split('-');
  return `${Number(m)}月${Number(d)}日`;
}

// 周一 → 周日。与网格列序一致：周一在左、周日在右。
const WEEK_LABELS = ['一', '二', '三', '四', '五', '六', '日'];

function shortNum(n) {
  const v = Number(n) || 0;
  if (v >= 10000) return `${(v / 10000).toFixed(1)}万`;
  return String(v);
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[c]);
}

/* ---------------------------------------------------------------- 未就绪 */

/** 走本地图片代理：绕开 Chromium ORB 拦截，并让图床返回缩略图 */
function imgProxy(url, size) {
  return url ? `/img?u=${encodeURIComponent(url)}${size ? `&s=${size}` : ''}` : '';
}

function showUnavailable(msg) {
  const box = $('#unavailable');
  box.style.display = 'block';
  box.innerHTML = `<div class="error-box">
    <strong>出勤数据还没准备好</strong><br />
    ${escapeHtml(msg)}<br /><br />
    先跑一次采集：
    <code>node collect-track.js --mode auto</code><br />
    之后每小时跑 <code>node collect-track.js --mode track</code> 就能积累出勤记录。
  </div>`;
}

/* ---------------------------------------------------------------- 搜索 */

async function doSearch() {
  const q = $('#streamer-search').value.trim();
  const data = await getJson(`/api/attendance/search?q=${encodeURIComponent(q)}&limit=50`);
  if (!data.available) {
    showUnavailable(data.error || '数据库不可用');
    return;
  }

  const box = $('#search-results');
  if (!data.results.length) {
    box.innerHTML = `<div class="loading">没找到匹配的主播</div>`;
    return;
  }

  box.innerHTML = data.results
    .map(
      (s) => `<div class="result-item" data-uid="${s.uid}">
        <img class="face" src="${escapeHtml(imgProxy(s.face, '48x48'))}" alt="" loading="lazy"
             onerror="this.style.visibility='hidden'" />
        <span class="r-name">${escapeHtml(s.uname || '(未知)')}</span>
        <span class="r-uid">UID ${s.uid}</span>
        <span class="r-count">${s.session_count} 场</span>
      </div>`
    )
    .join('');

  for (const el of box.querySelectorAll('.result-item')) {
    el.addEventListener('click', () => selectStreamer(Number(el.dataset.uid)));
  }
}

/* ---------------------------------------------------------------- 详情 */

async function selectStreamer(uid) {
  state.uid = uid;
  for (const el of document.querySelectorAll('.result-item')) {
    el.classList.toggle('active', Number(el.dataset.uid) === uid);
  }
  await loadDetail();
}

async function loadDetail() {
  if (!state.uid) return;
  $('#detail').style.display = 'block';

  const data = await getJson(
    `/api/attendance/streamer/${state.uid}?days=${state.days}`
  );
  if (!data.available || data.error) {
    showUnavailable(data.error || '加载失败');
    return;
  }

  state.streamer = data.streamer;
  state.calendar = data;
  state.sessions = data.sessions || [];

  renderHeader();
  renderStats();
  renderCalendar();
  renderTrend();
  renderSessions();
}

function renderHeader() {
  const s = state.streamer;
  $('#streamer-name').textContent = s.uname || '(未知)';
  $('#face').src = imgProxy(s.face, '96x96');
  $('#face').style.visibility = s.face ? 'visible' : 'hidden';

  // 直播间地址必须用 roomid：https://live.bilibili.com/<uid> 对绝大多数主播是 404。
  // 老库里可能有主播还没回填到 roomid，此时退回按昵称搜索，别给一个必然 404 的链接。
  const roomUrl = s.roomid
    ? `https://live.bilibili.com/${s.roomid}`
    : `https://search.bilibili.com/live?keyword=${encodeURIComponent(s.uname || s.uid)}`;
  const roomText = s.roomid ? '直播间 ↗' : '在 B 站搜索 ↗';

  $('#streamer-meta').innerHTML =
    `UID ${s.uid} · 收录于 ${fmtTime(s.first_seen_at)} · ` +
    `<a href="${escapeHtml(roomUrl)}" target="_blank" rel="noreferrer" style="color:var(--blue)">${roomText}</a>`;
}

function renderStats() {
  const sum = state.calendar.summary;
  const items = [
    ['活跃天数', `${sum.active_days} 天`, `统计窗口 ${sum.tracked_days} 天内`],
    ['累计直播', `${hours(sum.total_seconds)} 小时`, `${sum.session_count} 场`],
    ['日均时长', humanDuration(sum.avg_seconds_per_active_day), '仅算有直播的天'],
    ['最长一场', humanDuration(sum.longest_seconds), ''] ,
    [
      '当前状态',
      sum.live_now ? '直播中' : '未开播',
      sum.live_now ? '正在进行' : '最近一次见下方',
    ],
  ];

  $('#detail-stats').innerHTML = items
    .map(
      ([label, value, sub]) => `<div class="stat">
        <div class="stat-label">${label}</div>
        <div class="stat-value">${escapeHtml(value)}</div>
        <div class="stat-sub">${escapeHtml(sub)}</div>
      </div>`
    )
    .join('');
}

/* ---------------------------------------------------------------- 日历 */

function renderCalendar() {
  const days = state.calendar.days;
  if (!days.length) {
    $('#calendar').innerHTML = `<div class="loading">暂无数据</div>`;
    return;
  }

  // 分档：按当天时长相对最大值取 4 档，避免个别超长直播压平其余。
  // 用整个窗口的最大值而不是「当月的最大值」，否则翻到某个月时
  // 同一段时长会因为分母变了而换颜色，跨月没法对比。
  // realMax 单独保留：maxSec 的兜底值 1 只用于避免除零，
  // 但图例要说人话——一个没有任何记录的主播不该显示「最长一天 1秒」。
  const realMax = Math.max(0, ...days.map((d) => d.seconds));
  const maxSec = Math.max(realMax, 1);
  const levelOf = (sec) => {
    if (!sec) return 0;
    const r = sec / maxSec;
    if (r > 0.66) return 4;
    if (r > 0.4) return 3;
    if (r > 0.15) return 2;
    return 1;
  };

  const byDay = new Map(days.map((d) => [d.day, d]));
  const todayKey = days[days.length - 1].day;
  const firstDay = days[0].day;

  // 可翻阅的月份：从窗口第一天所在月到本月。窗口之外的月份没有数据，
  // 翻过去只会是满屏空格，所以不让翻。
  const months = [];
  for (let m = monthOf(firstDay); m <= monthOf(todayKey); m = nextMonth(m)) months.push(m);
  // 存进 state：翻页事件靠它算上一页/下一页
  state.calMonths = months;

  // 当前显示的月份：默认本月；换主播或换时间窗后若已不在范围内，回落到本月。
  if (!state.calMonth || !months.includes(state.calMonth)) {
    state.calMonth = monthOf(todayKey);
  }

  // 选中日期必须落在当前月份里，否则详情区会停在一个看不见的日期上。
  if (!state.selectedDay || monthOf(state.selectedDay) !== state.calMonth) {
    state.selectedDay = lastActiveDayIn(byDay, state.calMonth) || null;
  }

  const idx = months.indexOf(state.calMonth);
  // 注意：这里不能叫 nextMonth —— 会遮蔽上面的 nextMonth() 函数，
  // 而 months 的生成循环就在本函数里调用它（const 的 TDZ 会直接抛错）。
  const prevKey = idx > 0 ? months[idx - 1] : null;
  const nextKey = idx < months.length - 1 ? months[idx + 1] : null;

  const nav = `<div class="cal-nav">
      <button type="button" class="cal-nav-btn" data-cal-nav="prev" ${
        prevKey ? '' : 'disabled'
      } title="${prevKey ? `${monthLabel(prevKey)}` : '已是最早一月'}">‹</button>
      <strong class="cal-month">${monthLabel(state.calMonth)}</strong>
      <button type="button" class="cal-nav-btn" data-cal-nav="next" ${
        nextKey ? '' : 'disabled'
      } title="${nextKey ? `${monthLabel(nextKey)}` : '已是最新一月'}">›</button>
      ${
        state.calMonth === monthOf(todayKey)
          ? ''
          : '<button type="button" class="cal-today-btn" data-cal-nav="today">回到本月</button>'
      }
      <span class="spacer"></span>
      <span class="cal-nav-sum">${monthSummary(state.calMonth, byDay)}</span>
    </div>`;

  // 该月的格子：1 号到月末。窗口内的天用真实数据（可能在窗口外→占位），
  // 前后用占位格补齐成完整的周。
  const cells = [];
  const lead = dowIndex(`${state.calMonth}-01`);
  for (let i = lead; i > 0; i--) cells.push({ day: shiftDay(`${state.calMonth}-01`, -i), muted: true });

  const lastDate = Number(daysInMonth(state.calMonth));
  for (let d = 1; d <= lastDate; d++) {
    const key = `${state.calMonth}-${pad(d)}`;
    const rec = byDay.get(key);
    // 数据窗口之外的日子（窗口从 firstDay 开始到 todayKey 结束）只是占位：
    // 既没有观测，也不该让人误以为「这天没播」。
    if (!rec) cells.push({ day: key, muted: true, outside: true });
    else cells.push({ day: key, data: rec });
  }
  for (let i = 1; cells.length % 7; i++) {
    cells.push({ day: shiftDay(`${state.calMonth}-${lastDate}`, i), muted: true });
  }

  const weekHead = `<div class="cal-weekdays">
      ${WEEK_LABELS.map((w, i) => `<span class="${i >= 5 ? 'weekend' : ''}">${w}</span>`).join('')}
    </div>`;

  let grid = '';
  for (const c of cells) {
    const num = Number(c.day.slice(8));
    if (c.muted) {
      grid += `<span class="cal-cell muted"><span class="cal-num">${num}</span></span>`;
      continue;
    }
    const d = c.data;
    const dow = dowIndex(d.day);
    const cls = ['cal-cell', `lv${levelOf(d.seconds)}`];
    if (d.seconds) cls.push('has');
    if (d.day === todayKey) cls.push('today');
    if (d.day === state.selectedDay) cls.push('selected');
    const tip = d.seconds
      ? `${fmtDay(d.day)} 周${WEEK_LABELS[dow]} · ${d.sessions} 场 · 共 ${humanDuration(d.seconds)}`
      : `${fmtDay(d.day)} 周${WEEK_LABELS[dow]} · 未开播`;
    grid += `<button type="button" class="${cls.join(' ')}" data-day="${d.day}" data-dow="${dow}" title="${escapeHtml(tip)}">
        <span class="cal-num">${num}</span>
      </button>`;
  }

  const legend = `
    <div class="cal-legend">
      <span>少</span>
      <span class="cal-cell lv0"></span>
      <span class="cal-cell lv1"></span>
      <span class="cal-cell lv2"></span>
      <span class="cal-cell lv3"></span>
      <span class="cal-cell lv4"></span>
      <span>多</span>
      <span style="margin-left:14px">${
        realMax > 0 ? `最长一天 ${humanDuration(realMax)}` : '暂无直播记录'
      }</span>
    </div>`;

  $('#calendar').innerHTML = `
    ${nav}
    <div class="cal"><div class="cal-grid">${weekHead}${grid}</div></div>
    <div id="cal-detail" class="cal-detail"></div>
    ${legend}`;

  renderDayDetail(state.selectedDay);
}

/* ---------------------------------------------------- 月份相关的小工具 */

/** 'YYYY-MM-DD' → 'YYYY-MM' */
function monthOf(dayStr) {
  return String(dayStr).slice(0, 7);
}

/** 'YYYY-MM' → 下一个月，跨年时进位 */
function nextMonth(monthStr) {
  const [y, m] = monthStr.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${pad(m + 1)}`;
}

/** 'YYYY-MM' → '2026年11月' */
function monthLabel(monthStr) {
  const [y, m] = monthStr.split('-').map(Number);
  return `${y}年${m}月`;
}

/** 该月有多少天。用「下月 0 号」拿，闰年由 Date 自己处理。 */
function daysInMonth(monthStr) {
  const [y, m] = monthStr.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** 该月里最后一个有直播的天，用作翻页后的默认选中 */
function lastActiveDayIn(byDay, monthStr) {
  let last = null;
  for (const [day, rec] of byDay) {
    if (monthOf(day) === monthStr && rec.seconds > 0 && (!last || day > last)) last = day;
  }
  return last;
}

/** 该月的汇总，写在翻页控件右侧 */
function monthSummary(monthStr, byDay) {
  let sec = 0;
  let count = 0;
  let peak = 0;
  let active = 0;
  for (const [day, rec] of byDay) {
    if (monthOf(day) !== monthStr) continue;
    sec += rec.seconds;
    count += rec.sessions;
    peak = Math.max(peak, rec.peak_online || 0);
    if (rec.seconds > 0) active++;
  }
  if (!sec) return '<span class="dim">本月没有直播</span>';
  return `${active} 天 · ${count} 场 · 合计 ${humanDuration(sec)} · 峰值 ${shortNum(peak)}`;
}

/** 翻到某个月 */
function gotoMonth(monthStr) {
  state.calMonth = monthStr;
  renderCalendar();
}

/** 某天是周几，周一=0。用 UTC 计算，避免受浏览器本地时区影响。 */
function dowIndex(dayStr) {
  const [y, m, d] = dayStr.split('-').map(Number);
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
}

/** 日期字符串（YYYY-MM-DD）加减天数，同样走 UTC，不涉及时区换算。 */
function shiftDay(dayStr, delta) {
  const [y, m, d] = dayStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d) + delta * 86400000);
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

/** 时间戳 → 东八区的「11-17」与「21:03」两个片段 */
function fmtParts(epochSec) {
  const dt = new Date((Number(epochSec) + 8 * 3600) * 1000);
  return {
    day: `${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`,
    hm: `${pad(dt.getUTCHours())}:${pad(dt.getUTCMinutes())}`,
  };
}

/**
 * 选中某天，显示当天每一场的起止与时长。
 *
 * 数据来自 /api/attendance/streamer/:uid 的 days[].detail —— 后端已随日历
 * 一起下发，所以点格子**不发任何请求**。
 */
function renderDayDetail(dayStr) {
  const box = document.querySelector('#cal-detail');
  if (!box) return;
  const day = (state.calendar.days || []).find((d) => d.day === dayStr);
  if (!day) {
    box.innerHTML = '';
    return;
  }

  const dow = dowIndex(dayStr);
  const items = (day.detail || []).slice().sort((a, b) => a.start - b.start);

  const head = `<div class="cd-head">
      <strong>${fmtDay(dayStr)}</strong>
      <span class="cd-dow">周${WEEK_LABELS[dow]}</span>
      ${
        day.seconds
          ? `<span class="cd-sum">${day.sessions} 场 · 合计 ${humanDuration(day.seconds)} · 峰值 ${shortNum(day.peak_online)}</span>`
          : `<span class="cd-sum dim">这天没有开播</span>`
      }
    </div>`;

  const list = items.length
    ? `<div class="cd-list">${items
        .map((it) => {
          const s = fmtParts(it.start);
          const e = fmtParts(it.end);
          // 整场的真实开播/结束时刻：跨天段必须用它，不能用当天这一段的起点。
          // 这一段是 00:00 开始的，若照搬就会写成「前一天 00:00」，让人误以为
          // 主播凌晨 0 点开的播——实际整场是前一天 22:58。
          const sReal = fmtParts(it.session_start);
          const eReal = fmtParts(it.session_end);
          const cross = it.continued_from_prev || it.continues_next;

          // 跨天场的整场起止必须带日期：「11-17 18:53 → 11-18 01:41」。
          // 旧写法「前一天 18:53 → 01:41」会被读成当天 18:53→01:41（6小时48分），
          // 跟日历只统计的 1小时41分对不上，所以拆成整场 / 当天两行。
          const whole = it.ended
            ? `${sReal.day} ${sReal.hm} → ${eReal.day} ${eReal.hm}`
            : `${sReal.day} ${sReal.hm} → 直播中`;

          // 当天这一段的边界：跨到前一天就从 00:00 起算，跨到次日就截到 24:00
          const segFrom = it.continued_from_prev ? '00:00' : s.hm;
          const segTo = !it.ended ? '现在' : it.continues_next ? '24:00' : e.hm;

          const line = cross
            ? `<span class="cd-tag">跨天场</span>
               <span class="cd-time">${whole}</span>
               <span class="cd-dur">${it.ended ? `整场 ${humanDuration(it.session_seconds)}` : '直播中'}</span>
               <span class="cd-peak">峰值 ${shortNum(it.peak_online)}</span>`
            : `<span class="cd-time">${s.hm} → ${!it.ended ? '<span class="cd-live">直播中</span>' : e.hm}</span>
               <span class="cd-dur">共 ${humanDuration(it.seconds)}</span>
               <span class="cd-peak">峰值 ${shortNum(it.peak_online)}</span>`;
          const sub = cross
            ? `<div class="cd-sub">日历只统计当天这一段：${segFrom} → ${segTo}，共 ${humanDuration(it.seconds)}</div>`
            : '';
          return `<div class="cd-item">
            <div class="cd-line">${line}</div>
            ${sub}
            ${it.title ? `<div class="cd-title">${escapeHtml(it.title)}</div>` : ''}
          </div>`;
        })
        .join('')}</div>`
    : '';

  box.innerHTML = head + list;
}

/** 点日历格子：切换选中并更新详情 */
function selectDay(dayStr) {
  state.selectedDay = dayStr;
  for (const el of document.querySelectorAll('#calendar .cal-cell[data-day]')) {
    el.classList.toggle('selected', el.dataset.day === dayStr);
  }
  renderDayDetail(dayStr);
}

/* ---------------------------------------------------------------- 趋势 */

/** 6.5 → "06:30"；用于刻度与平均值 */
function fmtHour(hour) {
  const total = Math.round(hour * 60);
  const h = Math.floor(total / 60) % 24;
  const m = total % 60;
  return `${pad(h)}:${pad(m)}`;
}

/** 东八区某天 0 点的 epoch 秒 */
function dayStartEpoch(dayStr) {
  const [y, m, d] = dayStr.split('-').map(Number);
  return Date.UTC(y, m - 1, d) / 1000 - 8 * 3600;
}

/**
 * 时刻所属的直播日：把时刻往前挪 cutHour 小时，再取日期。
 * 默认 3 点切分时，17 号 23:00 开播 → 直播日 17 号；
 * 次日 01:41 下播也仍算 17 号，不会被拆到两天。
 */
function broadcastDayOf(epochSec, cutHour) {
  const dt = new Date((Number(epochSec) + 8 * 3600 - cutHour * 3600) * 1000);
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

/** 从各自然日的 detail 里还原整场；同一场跨天会出现两次，按 id 去重 */
function sessionsFromDays(days) {
  const map = new Map();
  for (const d of days) {
    for (const it of d.detail || []) {
      if (map.has(it.id)) continue;
      const start = Number(it.session_start);
      const end = Number(it.session_end);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
      map.set(it.id, {
        id: it.id,
        start,
        end,
        ended: !!it.ended,
        peak: Number(it.peak_online) || 0,
        title: it.title || '',
      });
    }
  }
  return [...map.values()];
}

/** 按直播日汇总：时长算整场，开播取最早，下播取最晚 */
function buildBroadcastDays(sessions, cutHour) {
  const map = new Map();
  for (const s of sessions) {
    const day = broadcastDayOf(s.start, cutHour);
    const rec = map.get(day) || {
      day,
      seconds: 0,
      sessions: 0,
      peak: 0,
      firstStart: s.start,
      lastEnd: s.end,
      ended: true,
      // 当天每一场的起止：时段条要按段画，不能从首场开播一路涂到末场下播
      segments: [],
    };
    rec.seconds += s.end - s.start;
    rec.sessions += 1;
    rec.peak = Math.max(rec.peak, s.peak);
    rec.firstStart = Math.min(rec.firstStart, s.start);
    rec.lastEnd = Math.max(rec.lastEnd, s.end);
    rec.ended = rec.ended && s.ended;
    rec.segments.push({ start: s.start, end: s.end });
    map.set(day, rec);
  }
  return map;
}

/** 时刻在直播日时间轴上的位置（小时）：切分点 = 0，次日切分点 = 24。
 *  传入 dayStr（该场开播归属的直播日）时按它算——下播时刻可能已过午夜，
 *  不能拿它自己再算一次直播日，否则 11-14 的场次会被拆到 11-15。 */
function timeAxisPos(epochSec, cutHour, dayStr) {
  const day = dayStr || broadcastDayOf(epochSec, cutHour);
  return (Number(epochSec) - dayStartEpoch(day) - cutHour * 3600) / 3600;
}

/** 时间轴位置 → 时钟文字（只到 HH:MM，不写「次日」） */
function posClock(pos, cutHour) {
  const total = Math.round((cutHour + pos) * 60);
  const h = Math.floor((total % 1440) / 60);
  const m = total % 60;
  return `${pad(h)}:${pad(m)}`;
}

/** 时间轴位置是否已经越过午夜（切分点起算 ≥ 24:00） */
function posCrossesMidnight(pos, cutHour) {
  return Math.round((cutHour + pos) * 60) >= 1440;
}

/** 某时刻的时钟文字（只到 HH:MM） */
function clockInDay(epochSec) {
  return fmtParts(epochSec).hm;
}

/** 某时刻是否已跨到直播日的下一天 */
function isNextDay(epochSec, dayStr) {
  return fmtParts(epochSec).day !== dayStr.slice(5);
}

/** 跨日标记：用 +1 小徽标代替「次日」两个字，时刻列才能对齐 */
const CROSS_MARK = '<span class="tl-cross" title="跨日（+1 天）">+1</span>';

/** 单根柱子：height 按 value/max 的百分比给，0 值给 zero 样式。
 *  label 是柱顶的精确小时数（1 位小数），空字符串则不显示。 */
function trendBar(value, max, cls, tip, label) {
  const pct = max > 0 ? Math.max(0, (value / max) * 100) : 0;
  return `<div class="trend-col" title="${escapeHtml(tip)}">
      <div class="trend-bar ${cls}${pct <= 0 ? ' zero' : ''}" style="height:${pct.toFixed(1)}%"></div>
      ${label ? `<span class="trend-val" style="bottom:calc(${pct.toFixed(1)}% + 2px)">${label}</span>` : ''}
    </div>`;
}

/**
 * 每日直播时段条。
 * 折线图只能看「几点开、几点下」，两个点之间的横向关系不够直观；
 * 改成每天一行、横轴 24 小时的时段条：条左端 = 开播，右端 = 下播，
 * 长度就是当天播了多久，行尾再写一遍精确时刻和时长。
 */
/**
 * 合并重叠或间隔很小的场次。
 * 一天几百场（反复开播/下播或采集抖动）时，原样画会造成密集噪点，
 * 行尾也会拼出几百段时刻。5 分钟以内的间隔视为连续直播，超过的保留空档。
 */
function mergeSegments(segs, toleranceSec = 300) {
  const sorted = segs.slice().sort((a, b) => a.start - b.start);
  const out = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    if (last && s.start <= last.end + toleranceSec) {
      last.end = Math.max(last.end, s.end);
    } else {
      out.push({ start: s.start, end: s.end });
    }
  }
  return out;
}

function timelineHtml(rows, cutHour) {
  // 只列有直播的直播日；停播日不占行，否则 90 天会拉成一屏空白
  const active = rows.filter((r) => r.stat).sort((a, b) => (a.day < b.day ? 1 : -1));
  if (!active.length) return `<div class="loading">这段时间没有直播</div>`;

  const ticks = [0, 6, 12, 18, 24];
  const axis = `<div class="tl-axis">
      <span class="tl-day"></span>
      <div class="tl-track tl-track-axis">${ticks
        .map(
          (h) =>
            `<span style="left:${(h / 24) * 100}%">${posClock(h, cutHour)}${
              h === 24 ? CROSS_MARK : ''
            }</span>`
        )
        .join('')}</div>
      <span class="tl-times"></span>
      <span class="tl-dur"></span>
    </div>`;

  const lines = active
    .map((r) => {
      const st = r.stat;
      const raw = (st.segments || []).slice().sort((a, b) => a.start - b.start);
      if (!raw.length) raw.push({ start: st.firstStart, end: st.lastEnd });

      // 图形按合并后的连续区间画，行尾只写首末和真实场次数：
      // 218 场逐段列出来会把时刻列撑爆，看起来像乱码。
      const segs = mergeSegments(raw);
      const count = raw.length;
      const first = raw[0];
      const last = raw[raw.length - 1];

      const spans = segs.map((seg) => {
        const sp = timeAxisPos(seg.start, cutHour, r.day);
        const ep = timeAxisPos(seg.end, cutHour, r.day);
        const left = (Math.min(24, Math.max(0, sp)) / 24) * 100;
        const right = (Math.min(24, Math.max(0, ep)) / 24) * 100;
        const cross = posCrossesMidnight(ep, cutHour) || isNextDay(seg.end, r.day);
        return { left, right, width: Math.max(0.6, right - left), cross };
      });
      const bars = spans
        .map(
          (s) =>
            `<span class="tl-bar${s.cross ? ' cross' : ''}" style="left:${s.left.toFixed(2)}%;width:${s.width.toFixed(2)}%"></span>`
        )
        .join('');
      // 同一天多场之间的停播空档用灰色块填满，视觉上把这一天连成一段，
      // 但灰色明确表示「这段时间没在播」。首场前、末场后不铺灰。
      const gap =
        spans.length > 1
          ? `<span class="tl-gap" style="left:${spans[0].left.toFixed(2)}%;width:${(
              spans[spans.length - 1].right - spans[0].left
            ).toFixed(2)}%"></span>`
          : '';

      const firstSp = timeAxisPos(first.start, cutHour, r.day);
      const firstCross =
        posCrossesMidnight(firstSp, cutHour) || isNextDay(first.end, r.day);
      const lastSp = timeAxisPos(last.start, cutHour, r.day);
      const lastCross =
        posCrossesMidnight(lastSp, cutHour) || isNextDay(last.end, r.day);

      const times =
        count === 1
          ? `${posClock(firstSp, cutHour)} → ${clockInDay(first.end, r.day)}${
              firstCross ? CROSS_MARK : ''
            }`
          : `${posClock(firstSp, cutHour)} → ${clockInDay(last.end, r.day)}${
              lastCross ? CROSS_MARK : ''
            } · ${count} 场`;

      const tipLines = raw.slice(0, 8).map((seg) => {
        const sp = timeAxisPos(seg.start, cutHour, r.day);
        const cross = posCrossesMidnight(sp, cutHour) || isNextDay(seg.end, r.day);
        return `${posClock(sp, cutHour)} → ${clockInDay(seg.end, r.day)}${
          cross ? '（+1）' : ''
        }`;
      });
      const tip =
        `${fmtDay(r.day)} · ${count} 场 · 共 ${humanDuration(st.seconds)}` +
        (count > 1
          ? '\n' + tipLines.join('\n') + (count > 8 ? `\n…共 ${count} 场` : '')
          : '');

      return `<div class="tl-row" title="${escapeHtml(tip)}">
        <span class="tl-day">${r.day.slice(5)} 周${WEEK_LABELS[dowIndex(r.day)]}</span>
        <div class="tl-track">${gap}${bars}</div>
        <span class="tl-times">${times}</span>
        <span class="tl-dur">${humanDuration(st.seconds)}</span>
      </div>`;
    })
    .join('');

  return `<div class="tl">${axis}${lines}</div>`;
}

/**
 * 出勤趋势：按「直播日」聚合。
 * 时长按时长柱状图；开播/下播时刻用 24 小时轴上的折线，比柱状图直观。
 * 数据复用日历已加载的 days，切范围/切分点都不重新发请求。
 */
function renderTrend() {
  const box = $('#trend-chart');
  if (!box) return;
  const all = (state.calendar && state.calendar.days) || [];
  if (!all.length) {
    box.innerHTML = `<div class="loading">暂无数据</div>`;
    return;
  }

  const cutHour = state.dayCut;
  const statMap = buildBroadcastDays(sessionsFromDays(all), cutHour);

  // 只画数据窗口末尾的 N 天；窗口本身不足 N 天就按实际天数画
  const n = Math.min(state.trendDays, all.length);
  const rows = all
    .slice(-n)
    .map((d) => ({ day: d.day, stat: statMap.get(d.day) || null }));

  const active = rows.filter((r) => r.stat);
  const totalSec = active.reduce((s, r) => s + r.stat.seconds, 0);
  const maxSec = Math.max(0, ...active.map((r) => r.stat.seconds));
  const avgStartPos = active.length
    ? active.reduce((s, r) => s + timeAxisPos(r.stat.firstStart, cutHour, r.day), 0) / active.length
    : null;
  const avgEndPos = active.length
    ? active.reduce((s, r) => s + timeAxisPos(r.stat.lastEnd, cutHour, r.day), 0) / active.length
    : null;
  let latest = null;
  let latestPos = -Infinity;
  for (const r of active) {
    // 比的是「在直播日时间轴上有多晚」，不是绝对时间。否则最近的 00:56
    // 会盖过更早那天的 02:07，可用户问的是每天最晚下播到几点。
    const pos = timeAxisPos(r.stat.lastEnd, cutHour, r.day);
    if (pos > latestPos) {
      latestPos = pos;
      latest = r;
    }
  }

  const step = n <= 7 ? 1 : n <= 30 ? 5 : 15;
  const xAxis = `<div class="trend-x">${rows
    .map(
      (r, i) =>
        `<span>${i % step === 0 || i === rows.length - 1 ? r.day.slice(5) : ''}</span>`
    )
    .join('')}</div>`;

  const durBars = rows
    .map((r) =>
      trendBar(
        r.stat ? r.stat.seconds : 0,
        maxSec,
        '',
        r.stat
          ? `${fmtDay(r.day)} · ${r.stat.sessions} 场 · 共 ${humanDuration(r.stat.seconds)} · 峰值 ${shortNum(r.stat.peak)}`
          : `${fmtDay(r.day)} · 未开播`,
        // 柱顶精确到 0.1 小时；90 天太密时由 .dense 隐藏
        r.stat && r.stat.seconds ? hours(r.stat.seconds).toFixed(1) : ''
      )
    )
    .join('');

  const windowNote = state.trendDays > all.length ? `（数据窗口仅 ${all.length} 天）` : '';
  const avgStartCross = active.length && posCrossesMidnight(avgStartPos, cutHour);
  const avgEndCross = active.length && posCrossesMidnight(avgEndPos, cutHour);
  const latestCross = active.length && isNextDay(latest.stat.lastEnd, latest.day);
  const timeNote = active.length
    ? `平均开播 ${posClock(avgStartPos, cutHour)}${avgStartCross ? CROSS_MARK : ''} · 平均下播 ${posClock(avgEndPos, cutHour)}${avgEndCross ? CROSS_MARK : ''} · 最晚下播 ${clockInDay(latest.stat.lastEnd)}${latestCross ? CROSS_MARK : ''}（${latest.day.slice(5)}）`
    : '这段时间没有直播';

  box.innerHTML = `
    <div class="trend-block">
      <div class="trend-head">
        <span class="trend-name">每日直播时长</span>
        <span class="trend-note">最近 ${rows.length} 天${windowNote} · 开播 ${active.length} 天 · 合计 ${humanDuration(totalSec)} · 停播 ${rows.length - active.length} 天</span>
      </div>
      <div class="trend-plot" style="--bar-h:120px">
        <div class="trend-scale"><span>${maxSec ? `${hours(maxSec)}h` : '0'}</span><span>${maxSec ? `${hours(maxSec / 2)}h` : '0'}</span><span>0</span></div>
        <div class="trend-main">
          <div class="trend-bars${n > 30 ? ' dense' : ''}">${durBars}</div>
          ${xAxis}
        </div>
      </div>
    </div>
    <div class="trend-block">
      <div class="trend-head">
        <span class="trend-name">每日开播 / 下播时刻</span>
        <span class="trend-note">${timeNote}</span>
      </div>
      <div class="trend-legend">
        <span class="lg-note">最近在上 · 条长 = 当天直播时长 · 只列有直播的直播日</span>
      </div>
      ${timelineHtml(rows, cutHour)}
    </div>`;
}

/* ---------------------------------------------------------------- 场次表 */

function renderSessions() {
  const rows = state.sessions;
  $('#session-hint').textContent = rows.length ? `最近 ${rows.length} 场` : '';

  const tbody = $('#sessions-table tbody');
  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="loading">还没有场次记录</td></tr>`;
    return;
  }

  tbody.innerHTML = rows
    .map((s) => {
      const dur = s.estimated
        ? `≥ ${humanDuration(s.duration)}`
        : humanDuration(s.duration);
      const pill = s.ended
        ? '<span class="pill ended">已结束</span>'
        : '<span class="pill live">直播中</span>';
      return `<tr>
        <td class="num">${fmtTime(s.live_time)}</td>
        <td class="num">${dur}</td>
        <td class="num">${shortNum(s.peak_online)}</td>
        <td>${pill}</td>
        <td class="sess-area">${sessionAreaText(s)}</td>
        <td>${escapeHtml(s.title || '')}</td>
      </tr>`;
    })
    .join('');
}

/** 场次分区：切过分区就显示「开播 → 当前」，否则只显示当前分区 */
function sessionAreaText(s) {
  const curName = s.area_name || '';
  const startName = s.start_area_name || '';
  if (startName && curName && startName !== curName) {
    return `${escapeHtml(startName)} <span class="sess-area-arrow">→</span> ${escapeHtml(curName)}`;
  }
  return escapeHtml(curName || '—');
}

/* ---------------------------------------------------------------- 导出 */

function exportSessions() {
  if (!state.sessions.length) return;
  const header = ['开播时刻', '时长(秒)', '时长', '峰值人气', '状态', '标题'];
  const lines = state.sessions.map((s) =>
    [
      fmtTime(s.live_time),
      s.duration,
      humanDuration(s.duration),
      s.peak_online,
      s.ended ? '已结束' : '直播中',
      s.title || '',
    ]
      .map((v) => {
        const t = String(v);
        return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
      })
      .join(',')
  );

  const csv = `\uFEFF${[header.join(','), ...lines].join('\r\n')}`;
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${state.streamer.uname || state.streamer.uid}-场次.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

/* ---------------------------------------------------------------- 初始化 */

async function init() {
  const stats = await getJson('/api/attendance/stats');

  if (!stats.available) {
    $('#db-sub').textContent = '数据库不可用';
    $('#pool-hint').textContent = '';
    showUnavailable(stats.error || '数据库不可用');
    return;
  }

  $('#db-sub').textContent =
    `${stats.streamers} 位主播 · ${stats.sessions} 场记录 · ${stats.total_hours} 小时`;
  $('#pool-hint').textContent = `池中共 ${stats.streamers} 位主播`;

  if (stats.last_run && stats.last_run.finished_at) {
    $('#pool-hint').textContent += ` · 上次采集 ${fmtTime(stats.last_run.finished_at)}`;
  }

  // 支持从看板直接跳进来：/attendance.html?uid=12345
  const params = new URLSearchParams(location.search);
  const uidParam = Number(params.get('uid'));
  if (Number.isFinite(uidParam) && uidParam > 0) {
    // 搜索框填上 UID，并跑一次搜索，让左侧列表也有内容且能高亮当前项
    $('#streamer-search').value = String(uidParam);
    await doSearch();
    await selectStreamer(uidParam);
    return;
  }

  await doSearch();
}

let searchTimer = null;
$('#streamer-search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(doSearch, 220);
});

/* ---------------------------------------------------------------- 手动添加 */

/**
 * 把主播按 UID / 直播间链接写进池子。
 *
 * 关键点：不管 B 站有没有查到资料，只要写库成功就必须给出明确回执。
 * 否则用户会以为失败了、反复点，白消耗请求。
 */
async function addStreamer() {
  const input = $('#add-input');
  const btn = $('#btn-add');
  const box = $('#add-result');
  const raw = input.value.trim();

  const show = (html, cls) => {
    box.style.display = 'block';
    box.className = `add-result ${cls || ''}`;
    box.innerHTML = html;
  };

  if (!raw) {
    show('<span class="ar-err">先填 UID 或直播间链接</span>', 'err');
    return;
  }
  // 数字至少要 3 位，纯文字说明用户填的是昵称——那应该用上面的搜索框
  if (!/\d{3,}/.test(raw)) {
    show('<span class="ar-err">没识别出数字 ID。昵称请用上面的搜索框</span>', 'err');
    return;
  }

  btn.disabled = true;
  btn.textContent = '查询中…';
  show('<span class="ar-dim">正在向 B 站查询（最多 2 个请求）…</span>');

  let data;
  try {
    data = await postJson('/api/attendance/add', { raw });
  } catch (err) {
    show(`<span class="ar-err">请求失败：${escapeHtml(err.message)}</span>`, 'err');
    btn.disabled = false;
    btn.textContent = '写入池子';
    return;
  }

  btn.disabled = false;
  btn.textContent = '写入池子';

  if (!data.ok) {
    const notes = (data.notes || []).map((n) => escapeHtml(n)).join('；');
    show(
      `<span class="ar-err">✗ 添加失败：${escapeHtml(data.error || '未知原因')}</span>` +
        (notes ? `<div class="ar-notes">${notes}</div>` : ''),
      'err'
    );
    return;
  }

  const s = data.streamer || {};
  const name = s.uname || '(未取到昵称)';
  const liveTag = data.found
    ? data.live && data.live.live_status === 1
      ? '<span class="badge live">正在直播</span>'
      : '<span class="badge mute">未开播</span>'
    : '<span class="badge warn">B 站未返回资料</span>';

  // 头像用本地代理，避免图床的 ORB 拦截
  const face = s.face
    ? `<img class="face" src="${escapeHtml(imgProxy(s.face, '48x48'))}" alt=""
         onerror="this.style.visibility='hidden'" />`
    : '<img class="face" alt="" style="visibility:hidden" />';

  const lines = [
    `<div class="ar-row">
       ${face}
       <strong class="ar-name">${escapeHtml(name)}</strong>
       ${liveTag}
       <span class="badge ${data.created ? 'ok' : 'mute'}">${data.created ? '已写入' : '已在库中'}</span>
     </div>`,
    `<div class="ar-meta">
       UID ${s.uid || data.uid}` +
      (data.resolvedFrom === 'roomid'
        ? ` · 由直播间号 ${data.inputId} 换算`
        : '') +
      ` · 来源 <code>manual</code>` +
      (s.roomid
        ? ` · <a href="https://live.bilibili.com/${s.roomid}" target="_blank" rel="noreferrer">直播间 ↗</a>`
        : '') +
      `</div>`,
  ];

  if (data.found && data.live) {
    const bits = [];
    if (data.live.title) bits.push(`标题：${escapeHtml(data.live.title)}`);
    if (data.live.online) bits.push(`人气：${shortNum(data.live.online)}`);
    if (data.live.area_name) bits.push(`分区：${escapeHtml(data.live.area_name)}`);
    if (bits.length) lines.push(`<div class="ar-meta">${bits.join(' · ')}</div>`);
  }

  if (!data.found) {
    lines.push(
      `<div class="ar-notes">UID 已入库，但 B 站没有返回这位主播的资料` +
        `（可能是 UID 不对，或该账号已注销）。库里会保留这条记录，` +
        `下次 track 采集时仍会尝试查询。</div>`
    );
  }

  if (data.recorded) {
    lines.push(
      `<div class="ar-notes ar-ok">查到此刻正在直播，已一并记入一场出勤</div>`
    );
  } else if (data.found && (!data.live || data.live.live_status !== 1)) {
    lines.push(
      `<div class="ar-notes">当前未开播，所以暂时没有场次；` +
        `之后每小时 track 会自动补上他的开播记录。</div>`
    );
  }

  if (data.notes && data.notes.length) {
    lines.push(
      `<div class="ar-notes">${data.notes.map((n) => escapeHtml(n)).join('；')}</div>`
    );
  }

  show(lines.join(''), 'ok');
  input.value = '';

  // 加入后立刻展开详情：即使一场都没有，也要能看到「已收录」这个事实
  const uid = Number(s.uid || data.uid);
  if (uid > 0) {
    $('#streamer-search').value = String(uid);
    await doSearch();
    await selectStreamer(uid);
    await init();
  }
}

$('#btn-add').addEventListener('click', addStreamer);
$('#add-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    addStreamer();
  }
});

$('#window-days').addEventListener('change', (e) => {
  state.days = Number(e.target.value);
  loadDetail();
});

// 直播日切分点：只影响趋势的归日口径（日历仍按自然日展示）
const dayCutSelect = $('#day-cut');
if (dayCutSelect) {
  dayCutSelect.addEventListener('change', (e) => {
    state.dayCut = Number(e.target.value);
    renderTrend();
  });
}

// 趋势范围切换：只重画趋势，不重新请求接口（数据已经在 state.calendar 里）
const trendRange = $('#trend-range');
if (trendRange) {
  trendRange.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-trend-days]');
    if (!btn) return;
    state.trendDays = Number(btn.dataset.trendDays);
    for (const el of trendRange.querySelectorAll('button')) {
      el.classList.toggle('active', el === btn);
    }
    renderTrend();
  });
}

// 日历格子是每次重绘生成的，所以用委托绑在容器上，而不是逐个加监听。
$('#calendar').addEventListener('click', (e) => {
  // 翻页按钮优先判断：它和格子是不同元素，但都在 #calendar 里
  const nav = e.target.closest('[data-cal-nav]');
  if (nav) {
    const months = state.calMonths || [];
    const cur = months.indexOf(state.calMonth);
    if (nav.dataset.calNav === 'prev' && cur > 0) gotoMonth(months[cur - 1]);
    else if (nav.dataset.calNav === 'next' && cur < months.length - 1) gotoMonth(months[cur + 1]);
    else if (nav.dataset.calNav === 'today') gotoMonth(monthOf(state.calendar.days[state.calendar.days.length - 1].day));
    return;
  }
  const cell = e.target.closest('.cal-cell[data-day]');
  if (cell) selectDay(cell.dataset.day);
});

$('#btn-export-sessions').addEventListener('click', exportSessions);

init();