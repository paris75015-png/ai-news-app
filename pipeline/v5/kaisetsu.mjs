/**
 * v5：解説を書く。資料1件につき Sonnet を1回だけ呼ぶ（道具は渡さない）。
 *   CLAUDE_MODEL=claude-sonnet-5-5 LLM_PROVIDER=claude node pipeline/v5/kaisetsu.mjs
 *
 * version 4 までは、Claude Code に道具（Read・Write・Bash）を持たせて資料を読ませ、JSON を書かせていた。
 * 1日2本で 18〜26往復・キャッシュ読込 50万〜90万トークンを使っていた（data/usage.csv の 12/14〜12/18）。
 * ここでは資料を指示文にそのまま入れて1回で書かせ、書式の確認は機械的に行う（直すときだけもう1回呼ぶ）。
 *
 * 入力  data/dossiers/{date}-*.json（dossier.mjs の出力。PICKS_FILE で選んだ話題）
 *       editorial/v5/解説.md（方針。そのまま指示文に入れる）
 *       public/data/attention/*-briefs.json（直近の短信。同じ話題なら差分を書くため）
 * 出力  public/data/intl.json と public/data/archive/{date}-intl.json（形は src/article.js の Article）
 */
import fs from 'node:fs';
import path from 'node:path';
import { initGemini, generateJson, lastUsedModel } from '../gemini.js';
import { lint } from './lint.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const DOSSIERS = path.join(ROOT, 'data', 'dossiers');
const POLICY_FILE = path.join(ROOT, 'editorial', 'v5', '解説.md');
const ATTN = path.join(ROOT, 'public', 'data', 'attention');
const OUT = path.join(ROOT, 'public', 'data', 'intl.json');
const ARCHIVE = path.join(ROOT, 'public', 'data', 'archive');


if (fs.existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));
initGemini(process.env.GEMINI_API_KEY || 'unused');

const date = process.env.NEWS_DATE || new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const policy = fs.readFileSync(POLICY_FILE, 'utf8');
const editorialVersion = Number(policy.match(/editorialVersion:\s*(\d+)/)?.[1] || 5);

const files = fs.existsSync(DOSSIERS) ? fs.readdirSync(DOSSIERS).filter((f) => f.startsWith(`${date}-`)).sort() : [];
if (!files.length) {
  console.log('本日は資料なし。解説は書かない（intl.json は前回分のままだが、画面は日付が違う解説を出さず短信だけにする）');
  process.exit(0);
}

// 直近5号の短信（id → [日付｜見出し｜要約]）
const prevBriefs = {};
for (const f of fs.readdirSync(ATTN).filter((f) => /^\d{4}-\d\d-\d\d-briefs\.json$/.test(f) && f.slice(0, 10) < date).sort().slice(-5)) {
  for (const a of JSON.parse(fs.readFileSync(path.join(ATTN, f), 'utf8')).articles || []) {
    const id = a.id.replace(/^intl-brief-\d{4}-\d\d-\d\d-/, '');
    (prevBriefs[id] ||= []).push(`${f.slice(0, 10)}｜${a.headline}｜${a.summary}`);
  }
}

const schema = {
  type: 'object',
  properties: {
    headline: { type: 'string' },
    body: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, text: { type: 'string' } }, required: ['label', 'text'] } },
    watch: { type: 'array', items: { type: 'object', properties: { date: { type: 'string' }, what: { type: 'string' }, ifThen: { type: 'string' } }, required: ['date', 'what', 'ifThen'] } },
    japanLink: { type: 'string', enum: ['direct', 'indirect', 'none'], description: 'direct＝資料に日本への言及がある、indirect＝経路の推測だけ、none＝経路も弱い' },
    productionNote: { type: 'string' },
  },
  required: ['headline', 'body', 'watch', 'japanLink', 'productionNote'],
};

function dossierText(d) {
  const src = d.sources.map((s, i) => [
    `### 資料${i + 1}：${s.outlet}（access: ${s.access}${s.wire ? `／通信社 ${s.wire} の配信` : ''}${s.via ? `／${s.via} 経由` : ''}${s.japanDesk ? '／日本を英語で報じる媒体。日本への影響の手がかり' : ''}）`,
    `日付：${s.date}　見出し：${s.headline}`,
    s.text ? s.text : '（見出しのみ）',
  ].join('\n')).join('\n\n');
  return `話題：${d.title}（初出 ${d.firstSeen}・${d.daysSeen}日目・海外 ${d.coverage.world}媒体・日本の主要見出し ${d.coverage.jp}媒体）
選んだ理由：${d.reason || '（記録なし）'}
この解説が答えるべき問い：${d.angle || '（記録なし。何が起き、なぜ重要で、次に何が決まるか）'}

直近の短信でのこの話題（あれば、そこから進んだ差分を中心に書く）
${(prevBriefs[d.id] || []).map((x) => `- ${x}`).join('\n') || '（なし）'}

${src}`;
}

const articles = [];
const notes = [];
for (const f of files) {
  const d = JSON.parse(fs.readFileSync(path.join(DOSSIERS, f), 'utf8'));
  const prompt = `${policy}\n\n---\n\n本日は ${date}（日本時間）です。次の資料だけを材料に、解説を1本書いてください。\n\n${dossierText(d)}`;
  let a = await generateJson({ models: ['gemini-3.8-flash'], system: '資料だけを材料に、日本の読者に向けて海外ニュースの解説を書く記者。', prompt, schema, maxOutputTokens: 16000 });
  let problems = lint(a);
  if (problems.length) {
    console.log(`  ${d.title}：確認で指摘 ${problems.length}件 → 1回だけ直させる`);
    a = await generateJson({
      models: ['gemini-3.8-flash'],
      system: '資料だけを材料に、日本の読者に向けて海外ニュースの解説を書く記者。',
      prompt: `${prompt}\n\n---\n\n次の下書きには、方針に合わない点がある。内容は変えずに、指摘だけを直した全文を返す。\n\n指摘\n${problems.map((p) => `- ${p}`).join('\n')}\n\n下書き\n${JSON.stringify(a)}`,
      schema,
      maxOutputTokens: 16000,
    });
    problems = lint(a);
  }
  const lead = d.sources.find((s) => s.access === 'body') || d.sources[0];
  articles.push({
    id: `intl-${date}-${d.id}`,
    stream: 'intl',
    depth: 'deep',
    section: 'kaisetsu',
    headline: a.headline,
    originalTitle: lead.headline,
    outlet: lead.outlet,
    url: lead.url,
    region: 'overseas',
    category: null,
    score: Number(String(d.coverage.world).split('/')[0]) || 0,
    tier: 'must',
    pubDate: `${date}T07:00:00+09:00`,
    summary: null,
    body: a.body.map((s) => ({ label: s.label, text: s.text })),
    watch: (a.watch || []).filter((w) => /^\d{4}-\d\d-\d\d$/.test(w.date) && w.date >= date).slice(0, 3),
    japanLink: a.japanLink,
    sources: d.sources.map((s) => ({ outlet: s.outlet, url: s.url, date: s.date, access: s.access, via: s.via || null, note: s.headline })),
    continuity: d.daysSeen > 1 ? { previousDate: d.firstSeen, previousScore: null, note: `${d.daysSeen}日連続で報じられている` } : null,
    coverage: { world: d.coverage.world, jp: d.coverage.jp, daysSeen: d.daysSeen },
    selection: { reason: d.reason, angle: d.angle },
    lint: problems,
    productionNote: a.productionNote,
  });
  notes.push(`${a.headline}：本文 ${d.bodyCount}媒体。${a.productionNote}${problems.length ? `（確認の指摘が残った：${problems.join('／')}）` : ''}`);
  console.log(`  ${a.headline}：${a.body.map((s) => s.text).join('').length}字・日本との関わり ${a.japanLink}・予定 ${(a.watch || []).length}件・指摘 ${problems.length}件`);
}

const edition = {
  date,
  stream: 'intl',
  title: '解説',
  generatedAt: new Date().toISOString(),
  model: lastUsedModel(),
  editorialVersion,
  articles,
  productionNote: { counts: { deep: articles.length, brief: 0 }, text: notes.join('\n') },
};
fs.writeFileSync(OUT, JSON.stringify(edition, null, 1));
fs.mkdirSync(ARCHIVE, { recursive: true });
fs.writeFileSync(path.join(ARCHIVE, `${date}-intl.json`), JSON.stringify(edition, null, 1));
console.log(`解説 ${articles.length}本 → public/data/intl.json`);
