// 国際深掘りの書式を機械的に確かめる（Sonnet が書き終えた後に1回だけ実行する）
// - 60字を超える文
// - 5文以上あるのに段落が1つしかない節
// - JSON の形（date・アーカイブの有無）
// 使い方: node pipeline/check-intl.mjs
// 問題がなければ「問題なし」とだけ出し、終了コード0。問題があれば一覧を出して終了コード1。
import fs from 'node:fs';

const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date());
const d = JSON.parse(fs.readFileSync('public/data/intl.json', 'utf8'));
const problems = [];

if (d.date !== today) problems.push(`intl.json の date が本日（${today}）でない: ${d.date}`);
if (!fs.existsSync(`public/data/archive/${today}-intl.json`)) problems.push(`public/data/archive/${today}-intl.json がない`);

// 文の区切り。かぎ括弧の中の句点では切らない
function sentences(text) {
  const out = [];
  let buf = '', depth = 0;
  for (const ch of text) {
    buf += ch;
    if ('「『（('.includes(ch)) depth++;
    if ('」』）)'.includes(ch)) depth = Math.max(0, depth - 1);
    if (depth === 0 && '。！？'.includes(ch)) { out.push(buf.trim()); buf = ''; }
  }
  if (buf.trim()) out.push(buf.trim());
  return out.filter(Boolean);
}

for (const a of d.articles || []) {
  for (const sec of a.body || []) {
    const text = sec.text || '';
    const paras = text.split(/\n\s*\n/).filter((p) => p.trim());
    const sents = sentences(text.replace(/\n/g, ''));
    if (sents.length >= 5 && paras.length < 2) problems.push(`［${a.headline}］「${sec.label}」: ${sents.length}文が1段落`);
    for (const s of sents) {
      const len = [...s].length;
      if (len > 60) problems.push(`［${a.headline}］「${sec.label}」: ${len}字 → ${s.slice(0, 40)}…`);
    }
  }
}

if (problems.length) {
  console.log(`直す箇所 ${problems.length}件`);
  for (const p of problems) console.log('- ' + p);
  process.exit(1);
}
console.log('問題なし');
