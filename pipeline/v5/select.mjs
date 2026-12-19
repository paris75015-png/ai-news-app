/**
 * v5：解説で扱う話題を「編集の判断」で選ぶ（version 4 までの「2〜3日続いた話題」という機械的な条件を置き換える）。
 *   node pipeline/v5/select.mjs
 *
 * なぜ変えたか（2026-12-19 の振り返り）
 *   version 4 までは、見出しに2〜3日続けて出た話題だけを深掘りにしていた。その結果、
 *   - 続きやすいスキャンダルが何度も選ばれた（エヌビディアCEOの件は 11/10〜12/18 に11本）
 *   - 見出しに出続けるだけの話題が選ばれた（ドレスの落札、グリズリーの殺処分、スペイン2部の選手の死亡など）
 *   - 1日で決まる構造的な出来事（ECBの利上げ、英国の上院改革案、日本を含む新関税の提案）は短信止まりだった
 *   ここでは、注目度の上位から候補を出し、Haiku に「日本の読者にとっての重み」で選ばせる。点数は判断の材料の1つにとどめる。
 *
 * 入力  public/data/attention/latest.json（rank.mjs の出力）、data/attention/stories.json（話題の台帳）
 *       public/data/archive/*-intl.json（直近の解説。同じ話題を続けて選ばないため）
 * 出力  data/v5/selection/YYYY-MM-DD.json  { date, picks: [{ id, title, reason, angle }] }
 *       dossier.mjs は環境変数 PICKS_FILE にこのファイルを渡すと、この順に資料を作る
 */
import fs from 'node:fs';
import path from 'node:path';
import { initGemini, generateJson } from '../gemini.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const LATEST = path.join(ROOT, 'public', 'data', 'attention', 'latest.json');
const STORIES_FILE = path.join(ROOT, 'data', 'attention', 'stories.json');
const ARCHIVE = path.join(ROOT, 'public', 'data', 'archive');
const OUT = path.join(ROOT, 'data', 'v5', 'selection');

const CANDIDATES = 30;     // 注目度の上位からこの数を候補にする
const MIN_WORLD = 2;       // 海外で2媒体以上が扱った話題だけ（1媒体では資料にならない）
const MAX_PICKS = 2;       // 解説は1日2本まで（読む時間は5〜10分を想定）
const COOLDOWN_DAYS = 7;   // 同じ話題は、この日数のあいだ解説にしない（大きな決定があった日を除く）
const RECENT_HEADLINE_DAYS = 10;

if (fs.existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));
initGemini(process.env.GEMINI_API_KEY || 'unused');

const latest = JSON.parse(fs.readFileSync(LATEST, 'utf8'));
const registry = JSON.parse(fs.readFileSync(STORIES_FILE, 'utf8'));
const { date } = latest;
const cov = (s) => Number(String(s || '0').split('/')[0]);
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400e3);

// 直近の解説（version 4 までの深掘りも含む）の見出し。同じ出来事を別の id で選び直さないために渡す
const recent = fs.readdirSync(ARCHIVE)
  .filter((f) => f.endsWith('-intl.json') && f.slice(0, 10) < date && daysBetween(f.slice(0, 10), date) <= RECENT_HEADLINE_DAYS)
  .sort()
  .flatMap((f) => (JSON.parse(fs.readFileSync(path.join(ARCHIVE, f), 'utf8')).articles || [])
    .filter((a) => a.depth === 'deep')
    .map((a) => `${f.slice(0, 10)}｜${a.headline}`));

const candidates = latest.ranking
  .filter((r) => cov(r.worldCoverage) >= MIN_WORLD)
  .slice(0, CANDIDATES)
  .map((r) => {
    const s = registry.stories[r.id] || {};
    const lastDossier = s.dossier || null;
    return { ...r, lastDossier, cooling: !!lastDossier && daysBetween(lastDossier, date) < COOLDOWN_DAYS };
  });

const material = (r) => [
  `id: ${r.id}`,
  `題: ${r.title}`,
  `海外 ${r.worldCoverage}媒体・日本の主要見出し ${r.jpCoverage}媒体・日本を英語で報じる媒体 ${r.jpenCoverage || '0/0'}・${r.daysSeen}日目${r.cooling ? `・${r.lastDossier} に解説済み` : ''}`,
  ...r.outlets.filter((o) => o.region !== 'jp').slice(0, 5).map((o) => `  - ${o.name}: ${o.title}${o.desc && o.desc !== o.title ? ` ／ ${String(o.desc).slice(0, 160)}` : ''}`),
].join('\n');

const prompt = `あなたは、日本経済新聞を毎朝読んでいる日本の会社員（製造業・物流の実務）のために、海外ニュースの「解説」を1日${MAX_PICKS}本だけ選ぶデスクです。
読者は国内の網羅を日経で済ませています。ここで求めるのは「日経だけでは見落とす、世界の構造の変化」と「それが日本の企業・家計・外交にどう効くか」です。

次の候補から、解説にする話題を最大${MAX_PICKS}件選んでください。良いものがなければ0件でかまいません（水増しはしない）。

選ぶ基準（重い順）
1. 影響の大きさと持続性：政策・制度・市場・安全保障・通商の構造が変わるか。数週間〜数か月効くか
2. 日本への波及：日本の企業（輸出・調達・物流・エネルギー）、為替・金利、日本の外交・安全保障に効くか
3. 先に決まる日程があるか：採決・期限・会談・判決など、この先「何が起きれば何が決まるか」を示せるか
4. 日本の主要見出しでの扱いが薄いか（同じ重さなら、薄い方を優先）

選ばないもの
- 有名人・事件・事故・災害・裁判で、政策や市場への波及がないもの（どれだけ多くの媒体が報じていても）
- スポーツ、芸能、天気、その国の中だけの話題
- 「${COOLDOWN_DAYS}日以内に解説済み」と書かれた話題、および下の「直近の解説」と同じ出来事の続き。ただし、その後に決定的な出来事（採決の結果、合意、辞任、制裁の発動など）があった日は選んでよい。そのときは reason に何が決まったかを書く
- 2件選ぶときは、同じ地域・同じ話題の2本にしない

各件について
- reason：選んだ理由を60字以内で（上の基準のどれに当たるか）
- angle：解説が答えるべき問いを1つ、40字以内で（例：「ECBの3回目の利上げは、円相場と日本の輸出にどう効くか」）

直近の解説（${RECENT_HEADLINE_DAYS}日分）
${recent.length ? recent.map((h) => `- ${h}`).join('\n') : '（なし）'}

候補
${candidates.map(material).join('\n\n')}`;

const schema = {
  type: 'object',
  properties: {
    picks: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'string' }, reason: { type: 'string' }, angle: { type: 'string' } },
        required: ['id', 'reason', 'angle'],
      },
    },
  },
  required: ['picks'],
};

console.log(`解説の候補 ${candidates.length}件（うち${COOLDOWN_DAYS}日以内に解説済み ${candidates.filter((c) => c.cooling).length}件）`);
const { picks } = await generateJson({ models: ['gemini-3.8-flash'], system: '日本の読者にとっての重みで、海外ニュースの解説の題材を選ぶデスク。', prompt, schema });

const byId = Object.fromEntries(candidates.map((c) => [c.id, c]));
const seen = new Set();
const out = [];
for (const p of picks || []) {
  const c = byId[p.id];
  if (!c || seen.has(p.id) || out.length >= MAX_PICKS) continue;
  seen.add(p.id);
  out.push({ id: p.id, title: c.title, reason: p.reason, angle: p.angle, cooling: c.cooling });
}

fs.mkdirSync(OUT, { recursive: true });
const file = path.join(OUT, `${date}.json`);
fs.writeFileSync(file, JSON.stringify({ date, generatedAt: new Date().toISOString(), picks: out }, null, 1));
console.log(`解説に選んだ話題 ${out.length}件 → ${path.relative(ROOT, file)}`);
out.forEach((p) => console.log(`  ${p.title}｜${p.reason}｜問い：${p.angle}`));
