// 米国マーケット「本日のセクター」を1本書く（Claude Sonnet 1回）。方針は editorial/米国マーケット.md
//
// 1. public/data/market.json（fetch.mjs が取った数値）から、業種ごとの「速報の価値」を点数にする
//      価値 = |z|（普段の動きの何倍動いたか） + 0.3 × その業種の見出しの数（最大6）
//    ディフェンシブ（ヘルスケア・生活必需品・公益・不動産）は、普段の2倍以上動いた日か、
//    ほかの業種がどれも静かな日（ネタがない日の埋め草）だけ候補にする。順番に回す決まりは置かない
// 2. 選んだ業種の記事を市場ニュースの RSS から集め、本文を読めたものだけを材料にする（2本未満なら書かない）
// 3. Sonnet が 800〜1,200字で書く。騰落率・株価・指数の数値は書かせない（画面がデータから表示する）
//
// 月曜（日本時間）は金曜の米国市場を読むことになるので「週間まとめ」として、1週間の変化で選ぶ。
// 米国が休場で日足が進んでいない日は書かない。
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { XMLParser } from 'fast-xml-parser';
import { fetchArticleBody } from '../fetchArticle.js';
import { SECTORS } from './symbols.mjs';
import { waitForReset } from '../limit.mjs';

const FILE = 'public/data/market.json';
const DICT = JSON.parse(fs.readFileSync('pipeline/market/tickers.json', 'utf8'));
const MODEL = 'claude-sonnet-5-5';
const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date());
const weekday = new Date(`${today}T12:00:00+09:00`).getUTCDay(); // 0=日 1=月
const WEEKLY = weekday === 1 || process.env.MARKET_WEEKLY === '1';

// 業種ごとの見出しの手がかり（英語の見出しを数えるため。大文字小文字は区別しない）
const KEYWORDS = {
  XLK: ['tech stock', 'chip', 'semiconductor', 'software stock', 'nvidia', 'apple', 'microsoft', 'broadcom', 'amd', 'intel', 'oracle', 'salesforce', 'ai stock', 'cybersecurity', 'crowdstrike', 'palo alto', 'ibm'],
  XLC: ['alphabet', 'google', 'meta platforms', 'netflix', 'disney', 'comcast', 'verizon', 'at&t', 't-mobile', 'telecom stock', 'media stock'],
  XLY: ['retail', 'amazon', 'tesla', 'nike', 'starbucks', 'mcdonald', 'home depot', 'consumer spending', 'holiday sales', 'black friday', 'cyber monday', 'automaker', 'restaurant'],
  XLF: ['bank', 'jpmorgan', 'goldman', 'morgan stanley', 'wells fargo', 'citigroup', 'insurer', 'lender', 'credit', 'visa', 'mastercard', 'berkshire', 'private credit', 'fintech'],
  XLI: ['boeing', 'industrial', 'defense', 'airline', 'railroad', 'caterpillar', 'honeywell', 'lockheed', 'ge aerospace', 'manufacturing', 'tariff', 'freight'],
  XLE: ['oil', 'crude', 'opec', 'exxon', 'chevron', 'natural gas', 'energy stock', 'refiner', 'drilling', 'brent'],
  XLB: ['mining', 'copper', 'steel', 'chemical', 'gold miner', 'lithium', 'aluminum', 'materials'],
  XLV: ['pharma', 'drugmaker', 'biotech', 'health insurer', 'unitedhealth', 'eli lilly', 'pfizer', 'merck', 'fda', 'medicare', 'obesity drug', 'hospital'],
  XLP: ['walmart', 'costco', 'procter', 'coca-cola', 'pepsi', 'grocery', 'consumer staples', 'tobacco', 'food maker'],
  XLU: ['utility', 'utilities', 'power grid', 'electricity', 'nuclear power', 'power demand'],
  XLRE: ['reit', 'real estate', 'mortgage rate', 'housing', 'home sales', 'office property', 'data center reit'],
};

// 市場ニュースの取得元。本文を読めたものだけを材料にする
// The Guardian は GitHub から 403、MarketWatch は本文が 401（見出しの数には使う）。2026-12-04 確認
const FEEDS = [
  { name: 'CNBC', url: 'https://www.cnbc.com/id/100003114/device/rss/rss.html' },
  { name: 'CNBC', url: 'https://www.cnbc.com/id/15839069/device/rss/rss.html' },
  { name: 'CNBC', url: 'https://www.cnbc.com/id/10001147/device/rss/rss.html' },
  { name: 'MarketWatch', url: 'https://feeds.content.dowjones.io/public/rss/mw_topstories' },
  { name: 'MarketWatch', url: 'https://feeds.content.dowjones.io/public/rss/mw_marketpulse' },
  { name: 'BBC', url: 'https://feeds.bbci.co.uk/news/business/rss.xml' },
];
// 相場の記事らしさ（見出しの数・材料の両方で、これを含むものだけを使う。「social media」などの一般記事を拾わないため）
const MARKET_WORDS = /\b(stocks?|shares?|market|markets|investors?|s&p|nasdaq|dow|rall(y|ies)|slump|surge|tumble|soar|plunge|sell-?off|earnings|guidance|outlook|forecast|analysts?|wall street|sector|valuation|price target|downgrade|upgrade)\b/i;
const isMarket = (i) => MARKET_WORDS.test(`${i.title} ${i.snippet}`);

// 個別銘柄の業種（大きく動いた銘柄がある業種は、速報の価値を上乗せする）
const TICKER_SECTOR = {
  NVDA: 'XLK', MSFT: 'XLK', AAPL: 'XLK', AVGO: 'XLK', AMD: 'XLK', INTC: 'XLK', TSM: 'XLK', ASML: 'XLK', ARM: 'XLK', QCOM: 'XLK', MU: 'XLK',
  ORCL: 'XLK', CRM: 'XLK', ADBE: 'XLK', IBM: 'XLK', PLTR: 'XLK', CRWD: 'XLK', PANW: 'XLK', SNOW: 'XLK', NOW: 'XLK', SMCI: 'XLK', DELL: 'XLK', CSCO: 'XLK',
  GOOGL: 'XLC', META: 'XLC', NFLX: 'XLC', AMZN: 'XLY', TSLA: 'XLY', UBER: 'XLY', COIN: 'XLF',
};
const sectorFeed = (sym) => ({ name: 'Yahoo Finance', url: `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${sym}&region=US&lang=en-US` });

const UA = 'Mozilla/5.0 (compatible; ai-news-app/1.0)';
const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', textNodeName: '#text' });
const txt = (v) => (typeof v === 'object' && v ? v['#text'] ?? '' : v ?? '').toString().replace(/<[^>]+>/g, '').trim();

async function readFeed(feed) {
  try {
    const res = await fetch(feed.url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const x = parser.parse(await res.text());
    const items = [].concat(x?.rss?.channel?.item || []);
    return items.map((i) => ({ outlet: feed.name, title: txt(i.title), snippet: txt(i.description).slice(0, 300), url: txt(i.link), pubDate: txt(i.pubDate) }))
      .filter((i) => i.url && i.title);
  } catch (e) {
    console.log(`[market] ${feed.name} ${feed.url.slice(0, 60)}: 取得失敗 ${e.message}`);
    return [];
  }
}

const fresh = (items, hours) => items.filter((i) => !i.pubDate || Date.now() - new Date(i.pubDate).getTime() < hours * 3600e3);
const hits = (item, sym) => isMarket(item) && KEYWORDS[sym].some((k) => `${item.title} ${item.snippet}`.toLowerCase().includes(k));

/** 週間まとめでは、5営業日の変化と、普段の動き×√5 で大きさを測る */
function move(s) {
  if (!WEEKLY) return { pct: s.pct, z: s.z };
  const sp = s.spark || [];
  if (sp.length < 6 || !s.usualPct) return { pct: s.pct, z: s.z };
  const pct = (sp.at(-1) / sp.at(-6) - 1) * 100;
  return { pct: Math.round(pct * 100) / 100, z: Math.round((pct / (s.usualPct * Math.sqrt(5))) * 10) / 10 };
}

function choose(sectors, headlines, previous, tickers) {
  const rows = sectors.filter((s) => !s.error).map((s) => {
    const meta = SECTORS.find((x) => x.sym === s.sym) || {};
    const m = move(s);
    const count = headlines.filter((h) => hits(h, s.sym)).length;
    // 普段の2倍以上動いた構成銘柄（指数は小さくても、中で大きく動いた銘柄があれば話題になる）
    const movers = WEEKLY ? [] : tickers.filter((t) => !t.error && TICKER_SECTOR[t.sym] === s.sym && Math.abs(t.z ?? 0) >= 2);
    return { sym: s.sym, name: s.name, defensive: !!meta.defensive, ...m, count, movers: movers.map((t) => ({ sym: t.sym, name: t.name, up: t.pct > 0 })),
      value: Math.abs(m.z ?? 0) + 0.3 * Math.min(count, 6) + 0.5 * Math.min(movers.length, 3) };
  });
  const cyclical = rows.filter((r) => !r.defensive);
  const quiet = cyclical.every((r) => Math.abs(r.z ?? 0) < 0.8 && r.count < 2);
  const eligible = rows.filter((r) => !r.defensive || Math.abs(r.z ?? 0) >= 2 || quiet);
  eligible.sort((a, b) => b.value - a.value);
  const pick = eligible[0];
  if (!pick) return null;
  const why = pick.defensive
    ? (Math.abs(pick.z) >= 2 ? 'ディフェンシブだが普段の2倍以上動いた' : 'ほかの業種がどれも静かな日のため')
    : '値動きの大きさと話題の量で最も高かった';
  return { ...pick, quiet, why, continued: previous?.sym === pick.sym, ranking: eligible.slice(0, 4).map((r) => ({ sym: r.sym, name: r.name, z: r.z, count: r.count, value: Math.round(r.value * 10) / 10 })) };
}

function runClaude(prompt) {
  return new Promise((resolve, reject) => {
    const args = ['-p', '--model', MODEL, '--tools', '', '--output-format', 'json', '--no-session-persistence',
      '--system-prompt', 'あなたは日本の経済紙の米国市場担当デスクです。与えられた資料だけを使い、指定された JSON だけを返します。'];
    const child = spawn(process.env.CLAUDE_BIN || 'claude', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 8 * 60 * 1000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', () => { clearTimeout(timer); out.trim().startsWith('{') ? resolve(JSON.parse(out)) : reject(new Error((err || out).slice(0, 200))); });
    child.stdin.end(prompt);
  });
}

function recordUsage(res, ms, note = '') {
  const u = res?.usage || {};
  const f = 'data/usage.csv';
  if (!fs.existsSync(f)) fs.writeFileSync(f, '日付,処理,モデル,呼び出し回数,入力,キャッシュ作成,キャッシュ読込,出力,秒,備考\n');
  fs.appendFileSync(f, [today, 'マーケット特集', MODEL, 1, u.input_tokens || 0, u.cache_creation_input_tokens || 0, u.cache_read_input_tokens || 0, u.output_tokens || 0, Math.round(ms / 1000), note].join(',') + '\n');
}

function extractJson(t) {
  const s = String(t).replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  try { return JSON.parse(s); } catch { return JSON.parse(s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1)); }
}

// ---- 本体 ----
const market = JSON.parse(fs.readFileSync(FILE, 'utf8'));
const prevFile = fs.readdirSync('public/data/archive').filter((f) => f.endsWith('-market.json') && f.slice(0, 10) < today).sort().at(-1);
const previous = prevFile ? JSON.parse(fs.readFileSync(`public/data/archive/${prevFile}`, 'utf8')).feature : null;

function save(feature) {
  market.feature = feature;
  market.weekly = WEEKLY;
  const json = JSON.stringify(market, null, 2) + '\n';
  fs.writeFileSync(FILE, json);
  fs.writeFileSync(`public/data/archive/${today}-market.json`, json);
}

if (market.holiday) {
  console.log('[market] 米国は休場（日足が進んでいない）。特集は書かない');
  save({ status: 'holiday' });
  process.exit(0);
}

const general = fresh((await Promise.all(FEEDS.map(readFeed))).flat(), WEEKLY ? 96 : 30);
console.log(`[market] 市場ニュースの見出し ${general.length}件`);
const first = choose(market.sectors, general, previous, market.tickers || []);
if (!first) { save({ status: 'nodata' }); process.exit(0); }

async function attempt(pick) {
  console.log(`[market] 本日のセクター: ${pick.name}（${pick.sym}）z=${pick.z} 見出し${pick.count}件 ${pick.why}${pick.continued ? '・続報' : ''}`);
  console.log('[market] 次点:', pick.ranking.map((r) => `${r.name} ${r.value}`).join(' / '));

  // 材料: 業種の見出し＋その業種の ETF のニュース。新しい順に本文を読み、読めたものを最大5本
  const sectorItems = fresh(await readFeed(sectorFeed(pick.sym)), WEEKLY ? 96 : 36);
  const seen = new Set();
  // 業種の ETF のニュース（相場の記事）を先に、次に業種の見出し、最後に大きく動いた銘柄の名前を含む相場の記事
  const moverWords = pick.movers.flatMap((t) => (DICT.find((d) => d.sym === t.sym)?.aliases || []).filter((a) => /^[\x00-\x7F]+$/.test(a)).map((a) => a.toLowerCase()));
  const byMover = general.filter((h) => isMarket(h) && moverWords.some((w) => `${h.title} ${h.snippet}`.toLowerCase().includes(w)));
  const candidates = [...sectorItems.filter(isMarket), ...general.filter((h) => hits(h, pick.sym)), ...byMover]
    .filter((h) => (seen.has(h.url) ? false : seen.add(h.url)))
    .slice(0, 12);
  const materials = [];
  for (const c of candidates) {
    if (materials.length >= 5) break;
    const body = await fetchArticleBody(c.url);
    console.log(`[market] 本文 ${body.text ? 'OK' : 'NG（' + body.reason + '）'} ${c.outlet}: ${c.title.slice(0, 60)}`);
    if (body.text) materials.push({ ...c, body: body.text.slice(0, 6000) });
  }

  if (materials.length < 2) {
    console.log(`[market] 本文を読めた記事が ${materials.length}本。2本未満なので特集は書かない（数値の一覧だけ出す）`);
    return { status: 'thin', sym: pick.sym, name: pick.name, why: pick.why, ranking: pick.ranking };
  }

  const editorial = fs.readFileSync('editorial/米国マーケット.md', 'utf8');
  const prompt = `${editorial}

  # 本日の指定
  - 取り上げる業種: ${pick.name}（${pick.sym}）
  - 区分: ${WEEKLY ? '月曜の週間まとめ（先週1週間の動き）' : '前日の米国市場'}
  - 選んだ理由（機械的な判定）: ${pick.why}${pick.continued ? '。前回も同じ業種なので「続報」として、前回からの変化を中心に書く' : ''}
  - 動きの向き: ${pick.pct > 0 ? '上昇' : pick.pct < 0 ? '下落' : '横ばい'}（大きさは普段の${Math.abs(pick.z ?? 0)}倍。数値は本文に書かない）
  ${pick.movers.length ? `- 普段の2倍以上動いた主な銘柄: ${pick.movers.map((t) => `${t.name}（${t.up ? '上昇' : '下落'}）`).join('、')}` : ''}
  - 業種全体の理由が資料になくても、大きく動いた銘柄や一部の銘柄群（例：サイバーセキュリティ株）の理由が書かれていれば、それを中心に書く。そのときは「業種全体の理由は資料から確認できない」と一文で断る
- 資料が、業種にも大きく動いた銘柄にも全く触れていないときだけ、"explains": false を返す（別の業種に切り替える）
  ${previous?.headline ? `- 前回の特集: ${previous.name}「${previous.headline}」` : ''}

  # 資料（本文を読めた記事。これ以外の事実を足さない）
  ${materials.map((m, i) => `## 資料${i + 1}（${m.outlet}・${m.pubDate}）\n見出し: ${m.title}\nURL: ${m.url}\n本文:\n${m.body}`).join('\n\n')}

  # 出力（JSON だけを返す）
  {"explains": true, "headline": "30字以内の見出し", "lead": "100字以内のリード", "body": [{"label": "何が動かしたか", "text": "..."}, {"label": "各社の見方", "text": "..."}, {"label": "次の注目点", "text": "..."}], "sources": [{"outlet": "媒体名", "url": "資料のURL", "note": "この資料から使った要点を一文で"}]}`;

  const started = Date.now();
  let res;
  try {
    res = await runClaude(prompt);
  } catch (e) {
    console.error('[market] Sonnet の呼び出しに失敗:', e.message);
    return { status: 'error', sym: pick.sym, name: pick.name, why: pick.why, ranking: pick.ranking };
  }
  recordUsage(res, Date.now() - started, res.is_error ? 'エラー' : '');
  // 使用上限なら、解除が紙面に間に合うときだけ待って1回やり直す（12/25 は上限で特集が欠けた）
  if (res.is_error && (await waitForReset(String(res.result), '[market] '))) {
    try { res = await runClaude(prompt); recordUsage(res, Date.now() - started, res.is_error ? 'エラー（上限の解除後）' : '上限の解除後にやり直し'); } catch { /* 下で扱う */ }
  }
  if (!res || res.is_error) { console.error('[market]', String(res?.result).slice(0, 200)); return { status: 'error', sym: pick.sym, name: pick.name }; }
  const article = extractJson(res.result);
  if (article.explains === false) {
    console.log(`[market] ${pick.name}: 資料が値動きを説明していないと判断（書かない）`);
    return { status: 'unexplained', sym: pick.sym, name: pick.name, why: pick.why, ranking: pick.ranking };
  }

  // 数値の混入を機械的に確かめる（騰落率・株価は画面のデータだけで出す）
  const bodyText = (article.body || []).map((b) => b.text).join('\n') + article.lead + article.headline;
  const pctLeak = bodyText.match(/[0-9０-９.．]+\s*[%％]/g);
  if (pctLeak) console.log(`::warning::特集の本文に%の数値がある（${pctLeak.slice(0, 3).join('、')}）。決算などの資料の数字か確認する`);

  const result = {
    status: 'ok',
    sym: pick.sym, name: pick.name, defensive: pick.defensive, pct: pick.pct, z: pick.z,
    why: pick.why, continued: pick.continued, ranking: pick.ranking,
    movers: pick.movers, memberSyms: Object.keys(TICKER_SECTOR).filter((k) => TICKER_SECTOR[k] === pick.sym),
    headline: article.headline, lead: article.lead, body: article.body,
    sources: (article.sources || []).map((s) => ({ ...s, access: 'body' })),
    model: MODEL,
  };
  console.log(`[market] 特集: ${article.headline}（資料${materials.length}本）`);
  return result;
}

// 1位の業種で書けなければ（本文が足りない・資料が値動きを説明しない）、2位の業種で1回だけやり直す
let result = await attempt(first);
if (result.status !== 'ok' && result.status !== 'error') {
  const second = first.ranking[1] && choose(market.sectors.filter((x) => x.sym !== first.sym), general, previous, market.tickers || []);
  if (second) {
    console.log(`[market] 次点の ${second.name} で書き直す`);
    const r2 = await attempt(second);
    if (r2.status === 'ok') result = r2;
  }
}
save(result);
if (result.status === 'error') process.exit(1);
