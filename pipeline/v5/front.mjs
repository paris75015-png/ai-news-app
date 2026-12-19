/**
 * v5：「今朝の3本」を作る。その日の紙面（解説・短信・テック・米国市場）から、読者が最初に知るべき3つを選ぶ。
 *   LLM_PROVIDER=claude node pipeline/v5/front.mjs
 *
 * 新しい事実は足さない。各紙面に載った見出し・要約・「なぜ重要か」だけを材料に、2文で言い直す。
 * 選んだ記事の id を ref に持たせ、画面ではそこから本文を開けるようにする。
 *
 * 出力  public/data/v5/front.json と public/data/archive/{date}-front.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { initGemini, generateJson } from '../gemini.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const DATA = path.join(ROOT, 'public', 'data');
const OUT_DIR = path.join(DATA, 'v5');
const ARCHIVE = path.join(DATA, 'archive');

if (fs.existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));
initGemini(process.env.GEMINI_API_KEY || 'unused');

const date = process.env.NEWS_DATE || new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const read = (p) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null);
const sameDay = (e) => (e && e.date === date ? e : null);

const intl = sameDay(read(path.join(DATA, 'intl.json')));
const briefs = sameDay(read(path.join(DATA, 'attention', 'briefs-latest.json')));
const ai = sameDay(read(path.join(DATA, 'ai.json')));
const market = read(path.join(DATA, 'market.json'));

const items = [];
for (const a of intl?.articles || []) items.push({ ref: a.id, kind: '解説', headline: a.headline, text: a.body?.[0]?.text || '' });
for (const a of briefs?.articles || []) items.push({ ref: a.id, kind: '世界', headline: a.headline, text: `${a.summary}${a.why ? `（なぜ重要：${a.why}）` : ''}` });
for (const a of (ai?.articles || []).slice(0, 5)) items.push({ ref: a.id, kind: 'テック', headline: a.headline, text: String(a.summary || '').split('\n\n')[0] });
if (!items.length) {
  console.log('本日の紙面がない。今朝の3本は作らない');
  process.exit(0);
}

const marketLine = market && !market.holiday
  ? market.groups.flatMap((g) => g.items).filter((x) => typeof x.pct === 'number').slice(0, 6).map((x) => `${x.name} ${x.pct > 0 ? '+' : ''}${x.pct}%`).join('、')
  : '';

const prompt = `日本の会社員が朝の通勤で最初に読む「今朝の3本」を選んでください。読者は日本経済新聞を読んでいます。
材料は、本日の紙面に載った記事だけです。新しい事実・数字・人名を足さないでください。

選び方
- 世界の構造（政策・通商・金融・安全保障・技術）を動かす出来事を優先する。事件・有名人の話は選ばない
- 日本の企業・家計・外交に効くものを優先する
- 3本は別々の話題・別々の分野にする（3本とも同じ地域・同じ分野にしない）
- 解説がある話題は、それを優先してよい

各件
- ref：材料の ref をそのまま
- headline：25字以内
- text：2文・合わせて100字以内。1文目に何が起きたか、2文目になぜ重要か（材料の「なぜ重要」や解説の要点から言える範囲で）
${marketLine ? `\n参考：昨夜の米国市場（数値は表示用。text に書かなくてよい）：${marketLine}\n` : ''}
材料
${items.map((x) => `- ref: ${x.ref}｜${x.kind}｜${x.headline}｜${x.text.slice(0, 300)}`).join('\n')}`;

const schema = {
  type: 'object',
  properties: {
    top: { type: 'array', items: { type: 'object', properties: { ref: { type: 'string' }, headline: { type: 'string' }, text: { type: 'string' } }, required: ['ref', 'headline', 'text'] } },
  },
  required: ['top'],
};

const { top } = await generateJson({ models: ['gemini-3.8-flash'], system: '紙面の記事から、朝最初に読むべき3本を選ぶデスク。材料にないことは書かない。', prompt, schema });
const refs = new Set(items.map((x) => x.ref));
const out = { date, generatedAt: new Date().toISOString(), top: (top || []).filter((t) => refs.has(t.ref)).slice(0, 3) };
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(path.join(OUT_DIR, 'front.json'), JSON.stringify(out, null, 1));
fs.writeFileSync(path.join(ARCHIVE, `${date}-front.json`), JSON.stringify(out, null, 1));
console.log(`今朝の3本：${out.top.map((t) => t.headline).join(' / ')}`);
