// AI日報（テック）の記事に、出てくる上場企業の株価の札を付ける（AI は使わない）
// 対応表は pipeline/market/tickers.json、数値は public/data/market.json（fetch.mjs が取ったもの）。
// 照合は見出しと元の見出しだけ（要約まで見ると、脇で触れただけの企業にも札が付く）。
// 英字の別名は単語の区切りで照合する（"Meta" が "metadata" に当たらないように）。
import fs from 'node:fs';

const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date());
const AI = 'public/data/ai.json';
if (!fs.existsSync(AI) || !fs.existsSync('public/data/market.json')) process.exit(0);

const dict = JSON.parse(fs.readFileSync('pipeline/market/tickers.json', 'utf8'));
const market = JSON.parse(fs.readFileSync('public/data/market.json', 'utf8'));
const quote = Object.fromEntries((market.tickers || []).filter((t) => !t.error).map((t) => [t.sym, t]));
const ai = JSON.parse(fs.readFileSync(AI, 'utf8'));
if (ai.date !== today) { console.log('[tag] AI日報が本日分でない。札は付けない'); process.exit(0); }

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const matchers = dict.map((d) => ({
  ...d,
  re: d.aliases.map((a) => (/^[\x00-\x7F]+$/.test(a) ? new RegExp(`(^|[^A-Za-z])${escape(a)}([^A-Za-z]|$)`) : new RegExp(escape(a)))),
}));

let tagged = 0;
for (const a of ai.articles) {
  const text = [a.headline, a.originalTitle].filter(Boolean).join(' ');
  const found = matchers.filter((m) => m.re.some((r) => r.test(text)) && quote[m.sym]).slice(0, 3);
  a.tickers = found.map((m) => ({ sym: m.sym, name: m.name, close: quote[m.sym].close, pct: quote[m.sym].pct, date: quote[m.sym].date }));
  if (found.length) tagged++;
}
const json = JSON.stringify(ai, null, 2) + '\n';
fs.writeFileSync(AI, json);
if (fs.existsSync(`public/data/archive/${today}-ai.json`)) fs.writeFileSync(`public/data/archive/${today}-ai.json`, json);
console.log(`[tag] 札を付けた記事 ${tagged}/${ai.articles.length}`);
