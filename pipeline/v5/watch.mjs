/**
 * v5：今後の予定（ウォッチリスト）と、その答え合わせ。
 *   node pipeline/v5/watch.mjs            当日の解説・短信から予定を集めて一覧を更新する（AI を使わない）
 *   LLM_PROVIDER=claude node pipeline/v5/watch.mjs --review
 *                                          日付が過ぎた予定の結果を、直近の紙面から確かめる（Haiku。金曜に実行）
 *
 * 予定は、解説の「次の注目点」（watch）と、短信の材料に日付が書かれていたもの（watch）から集める。
 * 一覧は data/v5/watchlist.json（台帳）に積み、画面用に public/data/v5/watchlist.json を書く。
 *   upcoming … 今日から21日先までの予定
 *   later    … それより先の予定（画面では小さく並べる）
 * 毎日、その日の紙面で予定が変わった・決着したかを Haiku で1回確かめる（--no-ai で省ける）
 *   reviewed … 答え合わせを済ませた予定（直近14日分）
 *   due      … 日付が過ぎて、答え合わせを待っている予定
 * 答え合わせは、紙面に載った記事だけを材料にする。確かめられなければ「紙面からは不明」とする。
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const DATA = path.join(ROOT, 'public', 'data');
const LEDGER = path.join(ROOT, 'data', 'v5', 'watchlist.json');
const PUBLIC = path.join(DATA, 'v5', 'watchlist.json');
const AHEAD_DAYS = 21;
const KEEP_REVIEWED_DAYS = 14;

const date = process.env.NEWS_DATE || new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const read = (p) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null);
const addDays = (d, n) => new Date(Date.parse(d) + n * 86400e3).toISOString().slice(0, 10);
const norm = (s) => String(s).replace(/[\s、。・「」（）()]/g, '').slice(0, 14);

const ledger = read(LEDGER) || { items: [] };
const key = (w) => `${w.date}|${norm(w.what)}`;
const known = new Set(ledger.items.map(key));

// 1. 当日の紙面から予定を集める
const sources = [
  ...((read(path.join(DATA, 'archive', `${date}-intl.json`))?.articles) || []),
  ...((read(path.join(DATA, 'attention', `${date}-briefs.json`))?.articles) || []),
];
let added = 0;
for (const a of sources) {
  for (const w of a.watch || []) {
    if (!/^\d{4}-\d\d-\d\d$/.test(w.date) || w.date < date) continue;
    const item = { date: w.date, what: w.what, ifThen: w.ifThen || null, story: a.headline, ref: a.id, addedOn: date, review: null };
    if (known.has(key(item))) continue;
    known.add(key(item));
    ledger.items.push(item);
    added++;
  }
}

// 1b. その日の紙面で、まだ来ていない予定が変わった・決着したかを確かめる（Haiku を1回。2026-12-26）
//     12/25 は米中の貿易休戦が7月10日まで延長され、「1/10 のレアアース禁輸停止の期限」は意味を失ったのに、一覧に残った
if (!process.argv.includes('--no-ai')) {
  const open = ledger.items.filter((w) => !w.review && w.date >= date && w.addedOn < date);
  if (open.length && sources.length) {
    try {
      const { initGemini, generateJson } = await import('../gemini.js');
      initGemini(process.env.GEMINI_API_KEY || 'unused');
      const prompt = `これまでの紙面で拾った「今後の予定」と、今日（${date}）の紙面の記事を渡します。
今日の記事によって、予定の日付が変わった・予定そのものが決着した・意味を失った（例：期限が延長された）ものだけを挙げてください。
今日の記事に書かれていないことは推測しないでください。該当がなければ空の配列を返してください。

- i：予定の番号
- change：「日付が変わった」「決着した」「意味を失った」のどれか
- note：今日の記事に書かれた事実を40字以内で（例：休戦を7月10日まで延長）
- newDate：日付が変わった場合だけ YYYY-MM-DD。それ以外は空文字

予定
${open.map((w, i) => `${i}｜${w.date}｜${w.what}｜話題：${w.story}`).join('\n')}

今日の紙面
${sources.map((a) => `- ${a.headline}｜${(a.summary || (a.body || []).slice(0, 2).map((x) => x.text).join(' ')).slice(0, 300)}`).join('\n')}`;
      const schema = {
        type: 'object',
        properties: { changes: { type: 'array', items: { type: 'object', properties: { i: { type: 'integer' }, change: { type: 'string' }, note: { type: 'string' }, newDate: { type: 'string' } }, required: ['i', 'change', 'note', 'newDate'] } } },
        required: ['changes'],
      };
      const { changes } = await generateJson({ models: ['gemini-3.8-flash'], system: '紙面の記録だけで、予定の変更を確かめる校閲者。', prompt, schema });
      for (const c of changes || []) {
        const w = open[c.i];
        if (!w) continue;
        if (c.change === '日付が変わった' && /^\d{4}-\d\d-\d\d$/.test(c.newDate)) {
          w.history = [...(w.history || []), { on: date, from: w.date, note: c.note }];
          w.date = c.newDate;
        } else {
          w.review = { on: date, result: c.change, note: c.note || null, hit: null };
        }
        console.log(`予定の更新：${w.what} → ${c.change}（${c.note}）`);
      }
    } catch (e) {
      console.warn(`予定の更新を確かめられなかった（${e.message.slice(0, 80)}）。一覧はそのまま`);
    }
  }
}

// 2. 答え合わせ（--review のときだけ。AI を使う）
if (process.argv.includes('--review')) {
  const due = ledger.items.filter((w) => !w.review && w.date < date);
  if (due.length) {
    const { initGemini, generateJson } = await import('../gemini.js');
    initGemini(process.env.GEMINI_API_KEY || 'unused');
    const from = addDays(due.map((w) => w.date).sort()[0], -1);
    const pages = [];
    for (const f of fs.readdirSync(path.join(DATA, 'attention')).filter((f) => /^\d{4}-\d\d-\d\d-briefs\.json$/.test(f) && f.slice(0, 10) >= from).sort()) {
      for (const a of read(path.join(DATA, 'attention', f)).articles || []) pages.push(`${f.slice(0, 10)}｜${a.headline}｜${a.summary}`);
    }
    for (const f of fs.readdirSync(path.join(DATA, 'archive')).filter((f) => f.endsWith('-intl.json') && f.slice(0, 10) >= from).sort()) {
      for (const a of read(path.join(DATA, 'archive', f)).articles || []) pages.push(`${f.slice(0, 10)}｜${a.headline}｜${(a.body || []).slice(0, 2).map((s) => s.text).join(' ').slice(0, 400)}`);
    }
    const prompt = `次の「予定」それぞれについて、その日に何が起きたかを、下の「紙面」だけを材料に確かめてください。紙面にないことは書かないでください。

- result：「予定どおり」「ずれた」「先送り」「紙面からは不明」のどれか
- note：何が起きたかを60字以内で。紙面から分からなければ空文字
- hit：予定に書いた分岐（ifThen）のどちらになったかを30字以内で。分からなければ空文字

予定
${due.map((w, i) => `${i}｜${w.date}｜${w.what}｜分岐：${w.ifThen || 'なし'}｜話題：${w.story}`).join('\n')}

紙面（${from} 以降）
${pages.join('\n').slice(0, 60000)}`;
    const schema = {
      type: 'object',
      properties: { results: { type: 'array', items: { type: 'object', properties: { i: { type: 'integer' }, result: { type: 'string' }, note: { type: 'string' }, hit: { type: 'string' } }, required: ['i', 'result', 'note', 'hit'] } } },
      required: ['results'],
    };
    const { results } = await generateJson({ models: ['gemini-3.8-flash'], system: '紙面の記録だけで、予定の結果を確かめる校閲者。', prompt, schema });
    for (const r of results || []) {
      const w = due[r.i];
      if (w) w.review = { on: date, result: r.result, note: r.note || null, hit: r.hit || null };
    }
    console.log(`答え合わせ ${results?.length || 0}件`);
  }
}

// 3. 古い記録を落とし、画面用を書く
ledger.items = ledger.items.filter((w) => !w.review || w.review.on >= addDays(date, -KEEP_REVIEWED_DAYS)).sort((a, b) => a.date.localeCompare(b.date));
fs.mkdirSync(path.dirname(LEDGER), { recursive: true });
fs.writeFileSync(LEDGER, JSON.stringify(ledger, null, 1));
const view = {
  date,
  upcoming: ledger.items.filter((w) => !w.review && w.date >= date && w.date <= addDays(date, AHEAD_DAYS)),
  // 3週間より先の予定も、小さく並べる（12/25 の7月10日の休戦期限などが一覧に出なかった）
  later: ledger.items.filter((w) => !w.review && w.date > addDays(date, AHEAD_DAYS)),
  due: ledger.items.filter((w) => w.date < date && !w.review),
  reviewed: ledger.items.filter((w) => w.review).sort((a, b) => b.date.localeCompare(a.date)),
};
fs.mkdirSync(path.dirname(PUBLIC), { recursive: true });
fs.writeFileSync(PUBLIC, JSON.stringify(view, null, 1));
console.log(`予定：新規 ${added}件・これから ${view.upcoming.length}件・答え合わせ待ち ${view.due.length}件・答え合わせ済み ${view.reviewed.length}件`);
