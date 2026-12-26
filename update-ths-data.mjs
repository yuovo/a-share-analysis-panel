#!/usr/bin/env node
/**
 * 同花顺金融数据（Fuyao API）快照生成脚本
 * ------------------------------------------------------------
 * 数据来源：https://fuyao.aicubes.cn （同花顺金融数据开放接口）
 * 鉴权：环境变量 HITHINK_FINANCE_API_KEY（GitHub Actions Secrets 注入）
 * 输出：ths-data.json
 *
 * 运行：node update-ths-data.mjs [输出目录]
 * 可选环境变量：THS_DATE=2026-12-25 指定交易日（默认自动取最近交易日）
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

  const settled = await Promise.allSettled(tasks);
  const values = settled.map((r) => (r.status === 'fulfilled' ? r.value : null));
  const [
    limitUp, limitDown, limitBreak, statistics, ladder, dragonTiger,
    hot, skyrocket, monitor, opportunities, news, ipo,
  ] = values;

  const succeeded = values.filter((v) => v !== null).length;
  if (!succeeded) {
    console.error('[ths] 所有同花顺数据接口均失败：' + JSON.stringify(errors));
    process.exit(1);
  }

  const payload = {
    source: '同花顺',
    sourceUrl: 'https://fuyao.aicubes.cn',
    version: 1,
    generatedAt: bj.clock,
    generatedAtMs: bj.ms,
    today: bj.dash,
    tradeDate: tradeDate,
    calendar,
    errors,
    limitUp, limitDown, limitBreak, statistics, ladder, dragonTiger,
    hot, skyrocket, monitor, opportunities, news, ipo,
  };

  await fs.mkdir(OUT_DIR, { recursive: true });
  const jsonText = JSON.stringify(payload, null, 1);
  const jsonPath = path.join(OUT_DIR, 'ths-data.json');
  await fs.writeFile(jsonPath, jsonText + '\n', 'utf8');
  console.log(`[ths] 已写入 ${jsonPath} (${(jsonText.length / 1024).toFixed(1)} KB)，成功 ${succeeded}/12，失败 ${errors.length}`);
  if (errors.length) console.log('[ths] 失败项：' + errors.map((e) => `${e.key}: ${e.message}`).join(' | '));
}

main().catch((err) => {
  console.error('[ths] 脚本异常：' + (err && err.stack || err));
  process.exit(1);
});
