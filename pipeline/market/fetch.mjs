// 米国マーケット「昨夜の一枚」の数値を取る。AI は使わない（数値は取った値をそのまま載せる）。
//
// 取得元（上から順に試し、取れなかった銘柄だけ次へ回す）
//   1. Yahoo Finance の chart API（非公式・登録不要）
//   2. Stooq の日足 CSV（登録不要）
// どちらも無料・鍵なし。止まったときは「取れなかった」と表示し、推測の数字は出さない。
//
// 出力: public/data/market.json
//   asOf        米国の取引日（その銘柄群の最新の日足の日付）
//   holiday     米国が休場で前日から日足が進んでいないとき true
//   groups      指数・金利・為替・商品
//   sectors     11業種（SPDR のセクター ETF）。普段の動き（直近20日の変化率の標準偏差）に対する大きさ z を付ける
//   tickers     テックの記事に札を付けるための個別銘柄（pipeline/market/tickers.json）
//
// 使い方: node pipeline/market/fetch.mjs [--probe]
//   --probe  取得元ごとの成否を表示するだけ（保存しない）
import fs from 'node:fs';
import path from 'node:path';

const OUT = 'public/data/market.json';
const PROBE = process.argv.includes('--probe');
const UA = 'Mozilla/5.0 (compatible; ai-news-app/1.0; +https://github.com/paris75015-png/ai-news-app)';

export const GROUPS = [
  { id: 'index', label: '主要指数', items: [
    { sym: '^GSPC', stooq: '^spx', name: 'S&P 500' },
    { sym: '^IXIC', stooq: '^ndq', name: 'ナスダック総合' },
    { sym: '^DJI', stooq: '^dji', name: 'ダウ平均' },
    { sym: '^RUT', stooq: null, name: 'ラッセル2000' },
    { sym: '^SOX', stooq: null, name: 'フィラデルフィア半導体' },
  ] },
  { id: 'rates', label: '金利・為替', items: [
    { sym: '^TNX', stooq: '10usy.b', name: '米10年債利回り', unit: '%', diffInPoints: true },
    { sym: 'JPY=X', stooq: 'usdjpy', name: 'ドル円', unit: '円' },
  ] },
  { id: 'commodity', label: '商品', items: [
    { sym: 'CL=F', stooq: 'cl.f', name: 'WTI原油', unit: 'ドル' },
    { sym: 'GC=F', stooq: 'gc.f', name: '金', unit: 'ドル' },
  ] },
];

// 11業種。defensive はディフェンシブ（大きく動いた日か、静かな日の埋め草にだけ特集する）
export const SECTORS = [
  { sym: 'XLK', name: '情報技術' },
  { sym: 'XLC', name: '通信サービス' },
  { sym: 'XLY', name: '一般消費財' },
  { sym: 'XLF', name: '金融' },
  { sym: 'XLI', name: '資本財' },
  { sym: 'XLE', name: 'エネルギー' },
  { sym: 'XLB', name: '素材' },
  { sym: 'XLV', name: 'ヘルスケア', defensive: true },
  { sym: 'XLP', name: '生活必需品', defensive: true },
  { sym: 'XLU', name: '公益', defensive: true },
  { sym: 'XLRE', name: '不動産', defensive: true },
];

const TICKERS_FILE = 'pipeline/market/tickers.json';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url) {
  for (let i = 0; i < 2; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: '*/*' }, signal: AbortSignal.timeout(15000) });
      if (res.ok) return await res.text();
      if (res.status !== 429 && res.status < 500) throw new Error(`HTTP ${res.status}`);
      await sleep(2000);
    } catch (e) {
      if (i === 1) throw e;
      await sleep(1500);
    }
  }
  throw new Error('取得できない');
}

/** 日足の配列 [{date:'YYYY-MM-DD', close}] を古い順で返す */
async function fromYahoo(sym) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=3mo&interval=1d`;
  const j = JSON.parse(await get(url));
  const r = j?.chart?.result?.[0];
  if (!r) throw new Error(j?.chart?.error?.description || '結果なし');
  const tz = r.meta?.exchangeTimezoneName || 'America/New_York';
  const fmt = new Intl.DateTimeFormat('sv-SE', { timeZone: tz });
  const closes = r.indicators?.quote?.[0]?.close || [];
  const rows = (r.timestamp || []).map((t, i) => ({ date: fmt.format(new Date(t * 1000)), close: closes[i] }))
    .filter((x) => typeof x.close === 'number');
  // 当日の途中値（取引中）を除く: 市場が開いている時間帯の最後の行は確定していない
  const state = r.meta?.marketState;
  if (state && state !== 'CLOSED' && state !== 'POSTPOST' && state !== 'PREPRE' && rows.length) rows.pop();
  return rows;
}

async function fromStooq(stooqSym) {
  const text = await get(`https://stooq.com/q/d/l/?s=${encodeURIComponent(stooqSym)}&i=d`);
  const lines = text.trim().split('\n');
  if (!/^Date,/i.test(lines[0] || '')) throw new Error('CSV でない: ' + (lines[0] || '').slice(0, 60));
  return lines.slice(1).map((l) => l.split(',')).map(([date, , , , close]) => ({ date, close: Number(close) }))
    .filter((x) => Number.isFinite(x.close)).slice(-70);
}

async function series(item) {
  const errors = [];
  try {
    const rows = await fromYahoo(item.sym);
    if (rows.length >= 2) return { rows, source: 'Yahoo Finance' };
    errors.push('Yahoo: 行が足りない');
  } catch (e) { errors.push('Yahoo: ' + e.message); }
  const stooqSym = item.stooq === undefined ? `${item.sym.toLowerCase()}.us` : item.stooq;
  if (stooqSym) {
    try {
      const rows = await fromStooq(stooqSym);
      if (rows.length >= 2) return { rows, source: 'Stooq' };
      errors.push('Stooq: 行が足りない');
    } catch (e) { errors.push('Stooq: ' + e.message); }
  }
  return { rows: [], source: null, errors };
}

function stats(item, rows) {
  if (rows.length < 2) return null;
  const last = rows.at(-1), prev = rows.at(-2);
  const change = last.close - prev.close;
  const pct = (change / prev.close) * 100;
  // 普段の動き: 直近20日の日次変化率の標準偏差
  const rets = [];
  for (let i = Math.max(1, rows.length - 21); i < rows.length - 1; i++) rets.push((rows[i].close / rows[i - 1].close - 1) * 100);
  const mean = rets.reduce((s, x) => s + x, 0) / (rets.length || 1);
  const sd = Math.sqrt(rets.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, rets.length - 1));
  const r = (x, n = 2) => Math.round(x * 10 ** n) / 10 ** n;
  return {
    date: last.date,
    close: r(last.close, item.diffInPoints ? 3 : 2),
    change: r(change, item.diffInPoints ? 3 : 2),
    pct: r(pct),
    usualPct: sd ? r(sd) : null,
    z: sd ? r(pct / sd, 1) : null,
    spark: rows.slice(-20).map((x) => r(x.close, 2)),
  };
}

async function run(list) {
  const out = [];
  for (const item of list) {
    const s = await series(item);
    const st = stats(item, s.rows);
    out.push({ ...item, source: s.source, ...(st || { error: (s.errors || []).join(' / ') || '取得できない' }) });
    if (PROBE && ['^GSPC', '^TNX', 'XLK'].includes(item.sym)) console.log('rows', item.sym, JSON.stringify(s.rows.slice(-25)));
    if (PROBE) console.log(`${st ? 'OK ' : 'NG '} ${item.sym.padEnd(7)} ${s.source || '-'} ${st ? `${st.date} ${st.close} (${st.pct}%) z=${st.z}` : (s.errors || []).join(' / ')}`);
    await sleep(250);
  }
  return out;
}

const tickers = fs.existsSync(TICKERS_FILE) ? JSON.parse(fs.readFileSync(TICKERS_FILE, 'utf8')) : [];

const groups = [];
for (const g of GROUPS) groups.push({ id: g.id, label: g.label, items: await run(g.items) });
const sectors = await run(SECTORS);
const tickerRows = await run(tickers.map((t) => ({ sym: t.sym, name: t.name, stooq: `${t.sym.toLowerCase()}.us` })));

// 米国の取引日: S&P 500 の最新の日足
const spx = groups[0].items[0];
const asOf = spx.date || sectors.find((s) => s.date)?.date || null;

let holiday = false;
if (fs.existsSync(OUT)) {
  try { holiday = JSON.parse(fs.readFileSync(OUT, 'utf8')).asOf === asOf && !!asOf; } catch { /* 前回分が壊れていても続ける */ }
}

const data = {
  generatedAt: new Date().toISOString(),
  asOf,
  holiday,
  note: '数値は取得元の終値をそのまま表示（AI は数値を書かない）。z は普段の動き（直近20日の日次変化率の標準偏差）の何倍か',
  groups,
  sectors,
  tickers: tickerRows,
};

const ok = [...groups.flatMap((g) => g.items), ...sectors].filter((x) => !x.error).length;
const total = groups.reduce((s, g) => s + g.items.length, 0) + sectors.length;
console.log(`[market] 取得 ${ok}/${total}（米国の取引日 ${asOf}${holiday ? '・休場' : ''}）、個別銘柄 ${tickerRows.filter((x) => !x.error).length}/${tickerRows.length}`);

if (!PROBE) {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(data, null, 2) + '\n');
  fs.mkdirSync('public/data/archive', { recursive: true });
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date());
  fs.writeFileSync(`public/data/archive/${today}-market.json`, JSON.stringify(data, null, 2) + '\n');
}
if (ok < total / 2) { console.error('[market] 半分以上取れなかった'); process.exit(1); }
