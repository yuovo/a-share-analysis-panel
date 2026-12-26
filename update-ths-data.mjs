#!/usr/bin/env node
/**
 * 同花顺金融数据（Fuyao API）快照生成脚本
 * ------------------------------------------------------------
 * 数据来源：https://fuyao.aicubes.cn （同花顺金融数据开放接口）
 * 鉴权：环境变量 HITHINK_FINANCE_API_KEY（GitHub Actions Secrets 注入）
 * 输出：ths-data.json（含 热门板块 top1d/top5d、估值财务、涨停池、龙虎榜、热榜、快讯、新股等）
 *
 * 运行：node update-ths-data.mjs [输出目录]
 * 可选环境变量：THS_DATE=2026-12-25 指定交易日（默认自动取最近交易日）
 * 可选推送（GitHub Actions Secrets，未配置则跳过）：WECOM_WEBHOOK / PUSHPLUS_TOKEN /
 *   SERVERCHAN_KEY / BARK_URL / FEISHU_WEBHOOK / DINGTALK_WEBHOOK（见 notify.mjs）
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const API_BASE = process.env.HITHINK_FINANCE_FUYAO_BASE_URL || 'https://fuyao.aicubes.cn';
const API_KEY = process.env.HITHINK_FINANCE_API_KEY || '';
const OUT_DIR = path.resolve(process.argv[2] || '.');
const FORCE_DATE = (process.env.THS_DATE || '').trim();

if (!API_KEY) {
  console.error('[ths] 缺少环境变量 HITHINK_FINANCE_API_KEY（请配置到 GitHub Actions Secrets）。');
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 东八区时间分解 */
function beijingNow() {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  const y = Number(parts.year), mo = Number(parts.month), d = Number(parts.day);
  return {
    ms: now.getTime(),
    y, mo, d,
    ymd: `${y}${String(mo).padStart(2, '0')}${String(d).padStart(2, '0')}`,
    dash: `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
    hms: `${parts.hour === '24' ? '00' : parts.hour}:${parts.minute}:${parts.second}`,
    minutes: (Number(parts.hour === '24' ? '00' : parts.hour)) * 60 + Number(parts.minute),
    clock: `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')} ${parts.hour}:${parts.minute}:${parts.second}`,
  };
}

const ymdToDash = (s) => (s && s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : s);
const dashToYmd = (s) => String(s || '').replace(/-/g, '');
/** YYYY-MM-DD or YYYYMMDD → 该日 00:00 Asia/Shanghai 的毫秒时间戳 */
const dayMs = (s) => {
  const key = dashToYmd(s);
  return Date.UTC(Number(key.slice(0, 4)), Number(key.slice(4, 6)) - 1, Number(key.slice(6, 8))) - 8 * 3600 * 1000;
};

async function api(endpoint, query = {}, attempts = 3) {
  const url = new URL(endpoint, API_BASE);
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'X-api-key': API_KEY,
          'X-THS-Skill-Id': 'Hithink-Finance-CLI',
          'accept': 'application/json',
        },
        signal: AbortSignal.timeout(25000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const env = await res.json();
      if (env && typeof env.code !== 'undefined' && env.code !== 0) {
        throw new Error(`业务错误 ${env.code}: ${env.message || ''}`);
      }
      return env && typeof env.data !== 'undefined' ? env.data : env;
    } catch (err) {
      lastError = err;
      if (attempt < attempts) await sleep(600 * attempt);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function tryStep(errors, key, fn, fallback) {
  try {
    return await fn();
  } catch (err) {
    const msg = String((err && err.message) || err);
    console.warn(`[ths] ${key} 失败：${msg}`);
    if (fallback) {
      try {
        return await fallback();
      } catch (err2) {
        console.warn(`[ths] ${key} 回退仍失败：${String((err2 && err2.message) || err2)}`);
      }
    }
    errors.push({ key, message: msg.slice(0, 200) });
    return null;
  }
}

/** 精简一些对象，去掉页面用不到、体积大的字段 */
function pick(obj, map) {
  const out = {};
  for (const [outKey, src] of Object.entries(map)) {
    const v = typeof src === 'function' ? src(obj) : obj[src];
    if (v !== undefined) out[outKey] = v;
  }
  return out;
}

const numOrNull = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

async function mapPool(items, fn, limit = 8) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try { out[i] = await fn(items[i], i); } catch { out[i] = null; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** 最新已披露财报期（按披露截止时间滞后取季度） */
function latestReportPeriod(bj) {
  const y = bj.y, m = bj.mo;
  if (m >= 11) return `${y}-3`;
  if (m >= 9) return `${y}-2`;
  if (m >= 5) return `${y}-1`;
  return `${y - 1}-3`;
}

const boardMap = {
  one: { level: 1, label: '首板' },
  two: { level: 2, label: '2板' },
  three: { level: 3, label: '3板' },
  four: { level: 4, label: '4板' },
  five: { level: 5, label: '5板' },
  six: { level: 6, label: '6板' },
  seven_over: { level: 7, label: '7板+' },
};

function mapLadder(item) {
  const boards = [];
  for (const [key, meta] of Object.entries(boardMap)) {
    const list = (item.boards && item.boards[key]) || [];
    if (!list.length) continue;
    boards.push({
      level: meta.level,
      label: meta.label,
      count: list.length,
      items: list.map((x) => pick(x, {
        thscode: 'thscode', code: 'ticker', name: 'name',
        boardNum: 'board_num', sealNext: 'seal_nextday', signLevel: 'sign_level',
      })),
    });
  }
  return { date: item.date, boards };
}

async function main() {
  const bj = beijingNow();
  const errors = [];

  // ---- 0) 交易日历（同花顺） ----
  const cal = await api('/api/a-share/calendar/trading-days');
  const calDates = (cal && Array.isArray(cal.item) ? cal.item : [])
    .map((x) => String(x.date || x.date_ms || ''))
    .filter(Boolean)
    .sort();
  const todayYmd = bj.ymd;
  const isTodayTrading = calDates.includes(todayYmd);
  const pastDates = calDates.filter((d) => d <= todayYmd);
  const upcomingDates = calDates.filter((d) => d > todayYmd);
  const latestTradingYmd = isTodayTrading ? todayYmd : (pastDates[pastDates.length - 1] || todayYmd);
  const tradeDateYmd = FORCE_DATE ? dashToYmd(FORCE_DATE) : latestTradingYmd;
  const prevTradingYmd = pastDates.filter((d) => d < tradeDateYmd).pop() || tradeDateYmd;
  const tradeDate = ymdToDash(tradeDateYmd);
  const prevTrading = ymdToDash(prevTradingYmd);
  const calendar = {
    todayIsTrading: isTodayTrading,
    recent: pastDates.slice(-8).map(ymdToDash),
    upcoming: upcomingDates.slice(0, 8).map(ymdToDash),
  };

  const hm = bj.minutes;
  // 池 / 统计：交易日盘中用当日（09:25 前用上一交易日）；非交易日用最近交易日
  const poolDate = isTodayTrading ? (hm >= 9 * 60 + 25 ? tradeDate : prevTrading) : tradeDate;
  // 竞价机会：交易日 09:15 后用当日；非交易日用最近交易日
  const auctionDate = isTodayTrading ? (hm >= 9 * 60 + 14 ? tradeDate : prevTrading) : tradeDate;
  // 龙虎榜：交易日 18:00 后用当日；非交易日用最近交易日
  const lhbDate = isTodayTrading ? (hm >= 18 * 60 ? tradeDate : prevTrading) : tradeDate;

  console.log(`[ths] 北京时间 ${bj.clock}，交易日=${tradeDate}，池=${poolDate}，竞价=${auctionDate}，龙虎榜=${lhbDate}`);

  const tasks = [];

  // ---- 1) 涨停/跌停/炸板池 + 涨停统计 ----
  const poolMs = dayMs(poolDate);
  const prevMs = dayMs(prevTrading);

  const limitUpPromise = tryStep(errors, 'limitUp', async () => {
    let data = await api('/api/a-share/special-data/limit-up-pool', { date_ms: poolMs, page: 1, size: 200 });
    let usedDate = poolDate;
    if ((!data.item || !data.item.length) && poolDate !== prevTrading) {
      data = await api('/api/a-share/special-data/limit-up-pool', { date_ms: prevMs, page: 1, size: 200 });
      usedDate = prevTrading;
    }
    return {
      date: usedDate,
      count: Number((data.pagination && data.pagination.total) || (data.item || []).length),
      items: (data.item || []).map((x) => pick(x, {
        thscode: 'thscode', code: 'ticker', name: 'name',
        price: 'last_price', pct: 'price_change_ratio_pct',
        time: 'limit_up_time', reason: 'limit_up_reason',
        board: 'continue_day_cnt', boardText: 'continue_day_text',
        seal: 'seal_money', maxSeal: 'max_seal_money',
        openTimes: 'open_times', st: 'is_st', isNew: 'is_new',
      })),
    };
  });
  tasks.push(limitUpPromise);

  tasks.push(tryStep(errors, 'limitDown', async () => {
    let data = await api('/api/a-share/special-data/limit-down-pool', { date_ms: poolMs, page: 1, size: 100 });
    let usedDate = poolDate;
    if ((!data.item || !data.item.length) && poolDate !== prevTrading) {
      data = await api('/api/a-share/special-data/limit-down-pool', { date_ms: prevMs, page: 1, size: 100 });
      usedDate = prevTrading;
    }
    return {
      date: usedDate,
      count: Number((data.pagination && data.pagination.total) || (data.item || []).length),
      items: (data.item || []).map((x) => pick(x, {
        thscode: 'thscode', code: 'ticker', name: 'name',
        price: 'last_price', pct: 'price_change_ratio_pct',
        firstTime: 'first_limit_time', lastTime: 'last_limit_time',
        turnover: 'turnover_ratio_pct',
      })),
    };
  }));

  tasks.push(tryStep(errors, 'limitBreak', async () => {
    let data = await api('/api/a-share/special-data/limit-break-pool', { date_ms: poolMs, page: 1, size: 100 });
    let usedDate = poolDate;
    if ((!data.item || !data.item.length) && poolDate !== prevTrading) {
      data = await api('/api/a-share/special-data/limit-break-pool', { date_ms: prevMs, page: 1, size: 100 });
      usedDate = prevTrading;
    }
    return {
      date: usedDate,
      count: Number((data.pagination && data.pagination.total) || (data.item || []).length),
      items: (data.item || []).map((x) => pick(x, {
        thscode: 'thscode', code: 'ticker', name: 'name',
        price: 'last_price', pct: 'price_change_ratio_pct',
        openTimes: 'open_times', turnover: 'turnover_ratio_pct',
        amount: 'turnover', firstSeal: 'first_seal_time', lastSeal: 'last_seal_time',
      })),
    };
  }));

  tasks.push(tryStep(errors, 'statistics', async () => {
    const d = await api('/api/a-share/special-data/limit-up-statistics', { date: poolDate });
    return {
      date: d.trade_date || poolDate,
      sealRate: d.seal_rate,
      openCount: d.open_stock_count,
      limitUpCount: d.limit_up_stock_count,
      touchedCount: d.touched_limit_up_stock_count,
      boards: (d.page_boards || []).map((b) => pick(b, { level: 'board_level', count: 'stock_count', promote: 'promotion_rate' })),
      exact: (d.exact_boards || []).map((b) => pick(b, { level: 'board_num', count: 'stock_count' })),
    };
  }));

  // ---- 2) 连板天梯：由涨停池的连板数推导（同花顺 limit-up-ladder 接口近交易日为空） ----
  tasks.push(tryStep(errors, 'ladder', async () => {
    const limitUp = await limitUpPromise;
    const items = (limitUp && limitUp.items) || [];
    const groups = new Map();
    for (const x of items) {
      const n = Number(x.board || 1);
      if (!groups.has(n)) groups.set(n, []);
      groups.get(n).push(pick(x, {
        thscode: 'thscode', code: 'code', name: 'name',
        board: 'board', boardText: 'boardText',
        reason: 'reason', time: 'time',
        seal: 'seal', st: 'st',
      }));
    }
    const levels = [...new Set([...groups.keys()])].sort((a, b) => b - a);
    const boards = levels.map((n) => ({
      level: n,
      label: n <= 1 ? '首板' : (n >= 7 ? '7板+' : n + '板'),
      count: groups.get(n).length,
      items: groups.get(n),
    }));
    return { date: (limitUp && limitUp.date) || poolDate, boards };
  }));

  // ---- 3) 龙虎榜：全部 + 机构 ----
  tasks.push(tryStep(errors, 'dragonTiger', async () => {
    const mapItems = (data) => (data.stock_items || []).map((x) => pick(x, {
      thscode: 'thscode', code: 'ticker', name: 'name', change: 'change',
      net: 'net_value', netRate: 'net_rate', buy: 'buy_value', sell: 'sell_value',
      range: 'range_days', orgNet: 'org_net_value', hotMoney: 'hot_money_net_value',
      orgBuyNum: 'org_buy_num', orgSellNum: 'org_sell_num', heatRank: 'hot_rank',
      concepts: (o) => (o.concept_list || []).map((c) => c.name).filter(Boolean).slice(0, 6),
    }));
    const [all, org] = await Promise.all([
      api('/api/a-share/special-data/dragon-tiger-list', { board_type: 'all', date: lhbDate }),
      api('/api/a-share/special-data/dragon-tiger-list', { board_type: 'org', date: lhbDate }),
    ]);
    return {
      date: all.trade_date || lhbDate,
      count: all.count,
      stockCount: all.stock_count,
      items: mapItems(all),
      orgCount: org.count,
      orgStockCount: org.stock_count,
      orgItems: mapItems(org),
    };
  }));

  // ---- 4) 人气热榜 / 飙升榜 / 异动监控 ----
  tasks.push(tryStep(errors, 'hot', async () => {
    const d = await api('/api/a-share/special-data/hot-stock-list', { period: 'day', limit: 30 });
    return (d.item || []).map((x) => pick(x, {
      thscode: 'thscode', code: 'ticker', name: 'name', rank: 'rank',
      heat: 'heat', change: 'rank_change', trend: 'rank_trend',
    }));
  }));

  tasks.push(tryStep(errors, 'skyrocket', async () => {
    const d = await api('/api/a-share/special-data/skyrocket-list', { period: 'day', limit: 30 });
    return (d.item || []).map((x) => pick(x, {
      thscode: 'thscode', code: 'ticker', name: 'name', rank: 'rank',
      heat: 'heat', change: 'rank_change', trend: 'rank_trend',
    }));
  }));

  tasks.push(tryStep(errors, 'monitor', async () => {
    const d = await api('/api/a-share/special-data/abnormal-monitor-list', { state: 'current', page: 1, size: 30 });
    return {
      total: Number((d.pagination && d.pagination.total) || (d.item || []).length),
      items: (d.item || []).map((x) => pick(x, {
        thscode: 'thscode', code: (o) => String(o.thscode || '').split('.')[0], name: 'name',
        label: 'monitor_label', start: 'start_date_ms', end: 'end_date_ms',
      })),
    };
  }));

  // ---- 5) 集合竞价机会 ----
  tasks.push(tryStep(errors, 'opportunities', async () => {
    const allItems = [];
    let mode = '';
    let actualDate = auctionDate;
    let total = 0;
    for (let page = 1; page <= 4; page++) {
      const d = await api('/api/a-share/special-data/auction-stock-opportunities', { date: auctionDate, page, size: 20 });
      mode = d.mode || mode;
      actualDate = d.trade_date || actualDate;
      total = Number((d.pagination && d.pagination.total) || total);
      const rows = d.item || [];
      allItems.push(...rows);
      const hasNext = !!(d.pagination && d.pagination.has_next);
      if (!hasNext || !rows.length) break;
    }
    return {
      date: actualDate,
      mode,
      total: total || allItems.length,
      items: allItems.map((x) => pick(x, {
        thscode: 'thscode', code: 'ticker', name: 'name',
        type: 'warn_type', typeName: 'warn_name', time: 'warn_timestamp',
        price: 'bid_price', change: 'bid_change_ratio',
        amount: 'bid_amount', prevAmount: 'previous_amount',
        volume: 'bid_volume', prevVolume: 'previous_volume',
        explain: 'explain', grade: 'grade',
      })),
    };
  }));

  // ---- 6) 7×24 快讯（A股频道 21103，拉两页 40 条） ----
  tasks.push(tryStep(errors, 'news', async () => {
    const page1 = await api('/api/news/flash/list', { tag_id: 21103, seq: 0 });
    let items = Array.isArray(page1.items) ? page1.items.slice() : [];
    const lastSeq = items.length ? items[items.length - 1].seq : '';
    if (lastSeq) {
      try {
        const page2 = await api('/api/news/flash/list', { tag_id: 21103, seq: lastSeq });
        if (Array.isArray(page2.items)) items = items.concat(page2.items);
      } catch (err) {
        console.warn('[ths] news 第二页失败：' + String(err && err.message || err));
      }
    }
    return {
      tagId: 21103,
      items: items.slice(0, 40).map((x) => pick(x, {
        id: 'id', title: 'title', url: 'encoded_url',
        time: 'create_time_ms', summary: 'summary',
        tags: (o) => (o.tags || []).map((t) => t.name).filter(Boolean).slice(0, 4),
      })),
    };
  }));

  // ---- 7) 新股日历（沪深/北交所 × upcoming / subscribable / awaiting_listing） ----
  tasks.push(tryStep(errors, 'ipo', async () => {
    const combos = [
      ['sh_sz', 'upcoming'], ['sh_sz', 'subscribable'], ['sh_sz', 'awaiting_listing'],
      ['bj', 'upcoming'], ['bj', 'subscribable'], ['bj', 'awaiting_listing'],
    ];
    const rows = [];
    for (const [market, status] of combos) {
      try {
        const d = await api('/api/a-share/ipo/calendar-list', { market, status });
        const items = (d.item || []).map((x) => pick(x, {
          thscode: 'thscode', code: 'ticker', name: 'name',
          subscribeCode: 'subscription_code', subscribeDate: 'subscription_date',
          listDate: 'listing_date', price: 'issue_price',
        }));
        if (items.length) rows.push({ market, status, items });
      } catch (err) {
        console.warn(`[ths] ipo ${market}/${status} 失败：${String(err && err.message || err)}`);
      }
    }
    return rows;
  }));

  // ---- 8) 热门板块：行业 / 概念 1日涨幅 TOP10 + 板块成分股与龙头 + 5日热点轮动 ----
  tasks.push(tryStep(errors, 'sectors', async () => {
    const [hot100, limitUpData] = await Promise.all([
      api('/api/a-share/special-data/hot-stock-list', { period: 'day', limit: 100 })
        .then((d) => d.item || []).catch(() => []),
      limitUpPromise,
    ]);
    const hotBy = new Map();
    for (const h of hot100) hotBy.set(String(h.thscode || '').toUpperCase(), { rank: Number(h.rank || 0), heat: h.heat });
    const poolBy = new Map();
    for (const p of ((limitUpData && limitUpData.items) || [])) poolBy.set(String(p.thscode || '').toUpperCase(), p);
    const leadScore = (x) => (x.hotRank ? 130 - x.hotRank : 0) + (x.board ? 20 + Number(x.board) * 12 : 0) + (x.pct || 0);
    const histEnd = dayMs(tradeDate) + 24 * 3600 * 1000;
    const histStart = dayMs(tradeDate) - 40 * 24 * 3600 * 1000;
    const stripCode = (s) => String(s || '').split('.')[0];
    const dayFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit' });
    const mmdd = (ms) => {
      const parts = dayFmt.formatToParts(new Date(ms));
      const get = (t) => (parts.find((p) => p.type === t) || {}).value || '';
      return `${get('month')}-${get('day')}`;
    };

    const out = { date: tradeDate, updatedAt: bj.clock };
    for (const [key, tag] of [['industry', 'industry'], ['concept', 'cn_concept']]) {
      const cat = await api('/api/a-share-index/catalog/ths-index-list', { tag });
      const catalog = (cat.item || []).map((x) => ({ thscode: x.thscode, name: x.name })).filter((x) => x.thscode);
      const snap = new Map();
      for (const part of chunk(catalog, 100)) {
        const d = await api('/api/a-share-index/prices/snapshot', { thscodes: part.map((x) => x.thscode).join(',') });
        for (const it of (d.item || [])) snap.set(it.thscode, it);
      }
      const rows = catalog.map((c) => {
        const s = snap.get(c.thscode) || {};
        return {
          thscode: c.thscode, code: stripCode(c.thscode), name: c.name,
          pct: numOrNull(s.price_change_ratio_pct), turnover: numOrNull(s.turnover), change: numOrNull(s.price_change),
        };
      }).filter((r) => r.pct !== null);
      rows.sort((a, b) => (b.pct - a.pct) || ((b.turnover || 0) - (a.turnover || 0)));

      const top1d = [];
      for (const s of rows.slice(0, 10)) {
        let leaders = [], related = [];
        try {
          const c = await api('/api/a-share-index/constituents/ths-stock-list', { thscode: s.thscode });
          const cons = (c.item || []).slice(0, 80);
          const snapped = new Map();
          for (const part of chunk(cons, 100)) {
            if (!part.length) continue;
            const d = await api('/api/a-share/prices/snapshot', { thscodes: part.map((x) => x.thscode).join(',') });
            for (const it of (d.item || [])) snapped.set(it.thscode, it);
          }
          const stocks = cons.map((x) => {
            const q = snapped.get(x.thscode) || {};
            const p = poolBy.get(String(x.thscode).toUpperCase()) || null;
            const h = hotBy.get(String(x.thscode).toUpperCase()) || null;
            return {
              thscode: x.thscode, code: x.ticker, name: x.name,
              pct: numOrNull(q.price_change_ratio_pct), price: numOrNull(q.last_price), turnover: numOrNull(q.turnover),
              hotRank: h ? h.rank : null, heat: h ? h.heat : null,
              board: p ? p.board : null, boardText: p ? p.boardText : '', time: p ? p.time : '',
            };
          }).filter((x) => x.pct !== null);
          related = stocks.slice().sort((a, b) => b.pct - a.pct).slice(0, 6);
          leaders = stocks.slice().sort((a, b) => leadScore(b) - leadScore(a)).slice(0, 4);
        } catch (err) {
          console.warn(`[ths] 板块 ${s.name} 成分股失败：${String((err && err.message) || err)}`);
        }
        top1d.push({ ...s, leaders, related });
      }

      // 5日热点轮动：日线收盘价计算每日涨跌与5日累计涨幅
      const hist = await mapPool(rows, async (r) => {
        const d = await api('/api/a-share-index/prices/historical', {
          thscode: r.thscode, start: histStart, end: histEnd, interval: '1d',
        }, 3);
        return (d.item || []).slice(-6);
      }, 8);
      const histOk = hist.filter((x) => Array.isArray(x) && x.length >= 2).length;
      console.log(`[ths] 板块 ${key} 历史 ${histOk}/${rows.length}`);
      const fiveRows = [];
      rows.forEach((r, i) => {
        const bars = hist[i];
        if (!bars || bars.length < 2) return;
        const closes = bars.map((b) => numOrNull(b.close_price));
        if (closes.some((v) => v === null || v <= 0)) return;
        const days = [];
        for (let k = Math.max(1, bars.length - 5); k < bars.length; k++) {
          const pct = (closes[k] / closes[k - 1] - 1) * 100;
          days.push({ date: mmdd(bars[k].date_ms), pct: Number(pct.toFixed(2)) });
        }
        const base = closes[Math.max(0, closes.length - 6)];
        const ret5 = (closes[closes.length - 1] / base - 1) * 100;
        fiveRows.push({ thscode: r.thscode, code: r.code, name: r.name, pct: r.pct, ret5: Number(ret5.toFixed(2)), days });
      });
      fiveRows.sort((a, b) => b.ret5 - a.ret5);
      out[key] = { count: rows.length, top1d, top5d: fiveRows.slice(0, 10) };
    }
    return out;
  }));

  // ---- 9) 估值与财务指标（热榜 TOP30 + 涨停池高连板） ----
  tasks.push(tryStep(errors, 'financials', async () => {
    const [hot100, limitUpData] = await Promise.all([
      api('/api/a-share/special-data/hot-stock-list', { period: 'day', limit: 100 })
        .then((d) => d.item || []).catch(() => []),
      limitUpPromise,
    ]);
    const universe = [];
    const seen = new Set();
    for (const h of hot100.slice(0, 30)) {
      const code = String(h.thscode || '').toUpperCase();
      if (!code || seen.has(code)) continue;
      seen.add(code);
      universe.push({ thscode: code, code: h.ticker, name: h.name, hotRank: Number(h.rank || 0), heat: h.heat });
    }
    const ups = ((limitUpData && limitUpData.items) || []).slice()
      .sort((a, b) => (Number(b.board || 1) - Number(a.board || 1)) || String(a.time || '').localeCompare(String(b.time || '')));
    for (const p of ups) {
      const code = String(p.thscode || '').toUpperCase();
      if (!code || seen.has(code)) continue;
      seen.add(code);
      if (universe.length >= 50) break;
      universe.push({ thscode: code, code: p.code, name: p.name, board: p.board, boardText: p.boardText, time: p.time });
    }
    const valBy = new Map();
    for (const part of chunk(universe, 100)) {
      const d = await api('/api/a-share/valuations/snapshot', { thscodes: part.map((x) => x.thscode).join(',') });
      for (const it of (d.item || [])) valBy.set(String(it.thscode).toUpperCase(), it);
    }
    const report = latestReportPeriod(bj);
    const inds = await mapPool(universe, async (u) => {
      const d = await api('/api/a-share/financials/indicators', { thscode: u.thscode, report }, 3);
      const ab = new Map();
      for (const a of (d.abilities || [])) {
        ab.set(a.ability, new Map((a.indicators || []).map((x) => [x.index_id, x.value])));
      }
      return { report: d.report || report, ab };
    }, 5);
    console.log(`[ths] 财务指标 ${inds.filter(Boolean).length}/${universe.length}`);
    const items = universe.map((u, i) => {
      const v = valBy.get(u.thscode) || {};
      const ab = inds[i] ? inds[i].ab : null;
      const g = ab ? ab.get('growth') : null;
      const prof = ab ? ab.get('profitability') : null;
      const solv = ab ? ab.get('solvency') : null;
      return {
        thscode: u.thscode, code: u.code, name: u.name,
        hotRank: u.hotRank || null, heat: u.heat || null, board: u.board || null, boardText: u.boardText || '',
        pe_ttm: numOrNull(v.pe_ttm), pe_mrq: numOrNull(v.pe_mrq), pb_mrq: numOrNull(v.pb_mrq), ps_ttm: numOrNull(v.ps_ttm),
        revenueYoy: g ? numOrNull(g.get('calculate_operating_income_yoy_growth_ratio')) : null,
        netProfitYoy: g ? numOrNull(g.get('calculate_parent_holder_net_profit_yoy_growth_ratio')) : null,
        roe: prof ? numOrNull(prof.get('index_weighted_avg_roe')) : null,
        grossMargin: prof ? numOrNull(prof.get('sale_gross_margin')) : null,
        netMargin: prof ? numOrNull(prof.get('sale_net_interest_ratio')) : null,
        debtRatio: solv ? numOrNull(solv.get('assets_debt_ratio')) : null,
        report: inds[i] ? inds[i].report : report,
      };
    });
    return { report, date: tradeDate, items };
  }));

  const settled = await Promise.allSettled(tasks);
  const values = settled.map((r) => (r.status === 'fulfilled' ? r.value : null));
  const [
    limitUp, limitDown, limitBreak, statistics, ladder, dragonTiger,
    hot, skyrocket, monitor, opportunities, news, ipo, sectors, financials,
  ] = values;

  const succeeded = values.filter((v) => v !== null).length;
  if (!succeeded) {
    console.error('[ths] 所有同花顺数据接口均失败：' + JSON.stringify(errors));
    process.exit(1);
  }

  const payload = {
    source: '同花顺',
    sourceUrl: 'https://fuyao.aicubes.cn',
    version: 2,
    generatedAt: bj.clock,
    generatedAtMs: bj.ms,
    today: bj.dash,
    tradeDate: tradeDate,
    calendar,
    errors,
    limitUp, limitDown, limitBreak, statistics, ladder, dragonTiger,
    hot, skyrocket, monitor, opportunities, news, ipo, sectors, financials,
  };

  await fs.mkdir(OUT_DIR, { recursive: true });
  const jsonText = JSON.stringify(payload, null, 1);
  const jsonPath = path.join(OUT_DIR, 'ths-data.json');
  await fs.writeFile(jsonPath, jsonText + '\n', 'utf8');
  console.log(`[ths] 已写入 ${jsonPath} (${(jsonText.length / 1024).toFixed(1)} KB)，成功 ${succeeded}/${values.length}，失败 ${errors.length}`);
  if (errors.length) console.log('[ths] 失败项：' + errors.map((e) => `${e.key}: ${e.message}`).join(' | '));

  // 可选推送：在 Actions Secrets 配置任一推送通道后自动发送摘要；未配置时静默跳过。
  try {
    const { sendNotify, notifyEnabled } = await import('./notify.mjs');
    if (notifyEnabled()) {
      const fmt = (v) => (Number.isFinite(Number(v)) && v !== null ? `${Number(v) > 0 ? '+' : ''}${Number(v).toFixed(2)}%` : '--');
      const list = (arr, field) => (arr || []).slice(0, 3).map((x, i) => `${i + 1}. ${x.name} ${fmt(x[field])}`).join(' · ') || '--';
      const ind = (sectors && sectors.industry) || {};
      const con = (sectors && sectors.concept) || {};
      const md = [
        `**交易日**：${tradeDate}（${bj.clock} 更新）`,
        `**行业涨幅 TOP3**：${list(ind.top1d, 'pct')}`,
        `**概念涨幅 TOP3**：${list(con.top1d, 'pct')}`,
        `**行业5日轮动 TOP3**：${list(ind.top5d, 'ret5')}`,
        `**涨停池**：${(limitUp && limitUp.count) != null ? limitUp.count : '--'} 家 · **最高连板**：${ladder && ladder.boards && ladder.boards.length ? ladder.boards[0].label : '--'} · **竞价机会**：${(opportunities && opportunities.total) != null ? opportunities.total : '--'} 条`
      ].join('\n');
      await sendNotify({ title: `涨见 · 同花顺快照 ${tradeDate}`, markdown: md });
    }
  } catch (err) {
    console.warn('[notify] 跳过：' + (err && err.message || err));
  }
}

main().catch((err) => {
  console.error('[ths] 脚本异常：' + (err && err.stack || err));
  process.exit(1);
});
