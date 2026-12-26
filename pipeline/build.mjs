/**
 * AI日報の毎日の処理：ニュースを集め、Gemini で見出し・採点・分類・要約をして public/data/ai.json に保存する
 *
 * 守備範囲は AI・IT・科学技術。経済・政治・国際情勢は日経と国際深掘りが担当する。
 * 3系統の関係は editorial/README.md にある。
 *
 *   npm run news            … 本番（.env または環境変数の GEMINI_API_KEY が必要。GROQ_API_KEY は任意の予備）
 *   npm run news -- --dry-run … AI を呼ばずに流れだけ確認（見出し・要約は仮のもの）
 */

import { limitState } from './limit.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { SOURCES } from './sources.js';
import { collectCandidates } from './collect.js';
import { fetchArticleBody, htmlFragmentToText } from './fetchArticle.js';
import { initGemini, generateJson, usedModels, lastUsedModel } from './gemini.js';
import { initGroq, groqAvailable, groqJson, groqUsed, GROQ_BODY_CHARS } from './groq.js';
import {
  COLLECT, EDITORIAL_VERSION, CATEGORIES, tierOfRank,
  SCORING_MODELS, SUMMARY_MODELS, FALLBACK_MODEL, GROQ_TOP_ARTICLES,
  DEDUPE_PROMPT, DEDUPE_SCHEMA,
  SCORING_PROMPT, SCORING_SCHEMA, SUMMARY_PROMPT, SUMMARY_SCHEMA, HEADLINE_PROMPT, HEADLINE_SCHEMA,
  MISTRANSLATIONS, TRANSLITERATION_WARNINGS,
} from './editorial.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT_DIR = path.join(ROOT, 'public', 'data');
const SEEN_FILE = path.join(ROOT, 'data', 'seen.json');
const SUMMARY_BATCH = 3;           // 1回の要約呼び出しに含める記事数
const BODY_CHARS_FOR_SUMMARY = 12000;

const dryRun = process.argv.includes('--dry-run');

/**
 * 先に走った国際深掘りの当日分を読み、そこで扱われた話題を取り出す。
 * AI日報は最後に走るので、ここに出ている出来事は落とす（editorial/README.md の実行順）。
 * ファイルが無い・日付が違う場合は空で返す（国際深掘りが動かなかった日でも AI日報は動く）。
 */
function readEarlierStreams(today) {
  const headlines = [];
  const urls = new Set();
  const data = readJson(path.join(OUT_DIR, 'intl.json'), null);
  if (data?.date === today) {
    for (const a of data.articles || []) {
      if (a.headline) headlines.push(a.headline);
      if (a.url) urls.add(normalizeUrl(a.url));
      for (const src of a.sources || []) if (src.url) urls.add(normalizeUrl(src.url));
    }
    console.log(`[build] intl.json の ${(data.articles || []).length}件を除外対象として読み込み`);
  }
  // 同じ日の短信も除外対象にする（12/23 は SpaceX のスターシップ回収が短信とテックの両方に載った）
  const briefs = readJson(path.join(OUT_DIR, 'attention', 'briefs-latest.json'), null);
  if (briefs?.date === today) {
    for (const a of briefs.articles || []) {
      if (a.headline) headlines.push(a.headline);
      if (a.url) urls.add(normalizeUrl(a.url));
      for (const src of a.sources || []) if (src.url) urls.add(normalizeUrl(src.url));
    }
    console.log(`[build] 短信の ${(briefs.articles || []).length}件を除外対象として読み込み`);
  }
  return { headlines, urls };
}

/** 直近の AI日報に載せた見出し（今日より前の COLLECT.recentDays 日分）。再掲を避けるために使う */
function readRecentHeadlines(today) {
  const dir = path.join(OUT_DIR, 'archive');
  let files = [];
  try { files = fs.readdirSync(dir); } catch { return []; }
  return files
    .filter(f => f.endsWith('-ai.json') && f.slice(0, 10) < today)
    .sort()
    .slice(-COLLECT.recentDays)
    .flatMap(f => (readJson(path.join(dir, f), { articles: [] }).articles || []).map(a => a.headline).filter(Boolean));
}

/**
 * 上位の候補を、専用の1回の呼び出しで「出来事ごと」にまとめ、次を落とす。
 *   ・同じ出来事の2件目以降（順位の高い1件を残す）
 *   ・直近の紙面に載せた出来事の再掲（新しい展開がないもの）
 *   ・同じテーマが COLLECT.perThemeMax 件を超えた分
 * 判定の呼び出しが失敗したときは、落とさずそのまま返す（紙面は出す）。
 */
async function dropDuplicateEvents(ranked, recentHeadlines) {
  const window = ranked.slice(0, COLLECT.dedupeWindow);
  const rest = ranked.slice(COLLECT.dedupeWindow);
  const prompt = `# 直近の掲載済みの見出し（${recentHeadlines.length}件）\n${recentHeadlines.map(h => `- ${h}`).join('\n') || '（なし）'}\n\n`
    + `# 記事候補（${window.length}件・重要度順）\n`
    + window.map(a => JSON.stringify({ id: a.id, title: a.title, outlet: a.outlet, snippet: (a.snippet || '').slice(0, 120) })).join('\n');

  let items = [];
  for (let attempt = 0; attempt < 2 && items.length < window.length * 0.8; attempt++) {
    try {
      const result = await generateJson({ models: SCORING_MODELS, system: DEDUPE_PROMPT, prompt, schema: DEDUPE_SCHEMA });
      items = result.items || [];
    } catch (e) {
      console.warn(`[dedupe] 判定に失敗 (${e.status || e.message})`);
    }
  }
  if (items.length === 0) {
    console.warn('[dedupe] 判定が得られなかったため、重複の除去なしで進める');
    return ranked;
  }

  const info = new Map(items.map(r => [r.id, r]));
  const eventSeen = new Set();
  const themeCount = {};
  const kept = [];
  for (const a of window) {
    const r = info.get(a.id);
    if (!r) { kept.push(a); continue; }
    const event = r.event.trim();
    if (event && eventSeen.has(event)) { console.log(`[dedupe] 同じ出来事: ${a.title.slice(0, 40)}（${event}）`); continue; }
    if (r.repeatOfRecent) { console.log(`[dedupe] 直近の再掲: ${a.title.slice(0, 40)}（${event}）`); continue; }
    const theme = r.theme.trim();
    if (theme && (themeCount[theme] || 0) >= COLLECT.perThemeMax) { console.log(`[dedupe] テーマ上限: ${a.title.slice(0, 40)}（${theme}）`); continue; }
    if (event) eventSeen.add(event);
    if (theme) themeCount[theme] = (themeCount[theme] || 0) + 1;
    kept.push(a);
  }
  console.log(`[dedupe] ${window.length}件 → ${kept.length}件`);
  return [...kept, ...rest];
}

/** 比較用に URL を正規化する（末尾スラッシュ・クエリ・スキームの違いを吸収） */
function normalizeUrl(u) {
  try {
    const x = new URL(u);
    return (x.hostname.replace(/^www\./, '') + x.pathname.replace(/\/$/, '')).toLowerCase();
  } catch {
    return String(u).toLowerCase();
  }
}

async function main() {
  if (fs.existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));
  if (!dryRun) {
    if (process.env.LLM_PROVIDER !== 'claude' && !process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY が設定されていません');
    initGemini(process.env.GEMINI_API_KEY || 'unused');
    initGroq(process.env.GROQ_API_KEY);
    console.log(`[build] Groq: ${groqAvailable() ? '有効' : '未設定（Gemini のみで要約）'}`);
  }

  const seen = readJson(SEEN_FILE, {});
  const today = jstDate(new Date());
  const all = await collectCandidates(SOURCES);
  // 前日までに掲載した記事は除く（同じ日の再実行では、今日の記事を消さないよう除外しない）
  const earlier = readEarlierStreams(today);
  const excludedNote = earlier.headlines.length
    ? [{ topic: `国際深掘りが当日に扱った${earlier.headlines.length}件`, reason: '実行順により先発の系統を優先' }]
    : [];
  const notSeen = all.filter(c => !seen[c.id] || jstDate(new Date(seen[c.id])) === today);
  // 国際深掘りが同じ記事を既に扱っていれば落とす（URL 一致ぶんはここで確実に消える）
  const candidates = notSeen.filter(c => !earlier.urls.has(normalizeUrl(c.url)));
  console.log(`[build] 候補 ${all.length}件（既出 ${all.length - notSeen.length}件、深掘りと重複 ${notSeen.length - candidates.length}件を除外）`);
  if (candidates.length === 0) throw new Error('候補がありません');

  const scored = dryRun ? fakeScores(candidates) : await scoreCandidates(candidates, earlier.headlines);
  // 本文が取れない記事を差し替えられるよう、多めに選んでから本文を取得する
  const ranked = scored
    .filter(a => !a.duplicateOf)
    .sort((a, b) => b.score - a.score || a.order - b.order);
  // 同じ出来事・直近の再掲・同じテーマの並びを落としてから選ぶ（採点時の duplicateOf だけでは取りこぼす）
  const distinct = dryRun ? ranked : await dropDuplicateEvents(ranked, readRecentHeadlines(today));
  const shortlist = selectBalanced(distinct, COLLECT.maxPublished + COLLECT.selectionBuffer);
  await attachBodies(shortlist);
  if (!dryRun) await substituteFromDuplicates(shortlist, scored);

  // 本文が取れた記事だけで、カテゴリーの配分をやり直して最終決定する
  const selected = selectBalanced(shortlist.filter(a => a.bodyAvailable), COLLECT.maxPublished);
  const dropped = shortlist.filter(a => !a.bodyAvailable).length;
  const perCategory = CATEGORIES.map(c => `${c.label}${selected.filter(a => a.category === c.id).length}`).join(' ');
  console.log(`[build] 掲載 ${selected.length}件（${perCategory}）／本文が取れず不採用 ${dropped}件`);
  if (selected.length === 0) throw new Error('掲載できる記事がありません');

  if (dryRun) selected.forEach(a => (a.summary = `（dry-run）${a.snippet}`));
  else {
    await summarize(selected);
    await fillHeadlines(selected);
    fixMistranslations(selected);
    await verifyHeadlines(selected);
  }

  // 要約か日本語の見出しが作れなかった記事は載せない（12/25 は使用上限で8本すべてが要約なし・5本が英語の見出しのまま載った）
  // 残りが3本未満なら、その日のテックは出さない（画面は「本日は作れなかった」と表示する）
  const isJa = (t) => /[ぁ-んァ-ヶ一-龠]/.test(t || '');
  const unusable = dryRun ? [] : selected.filter(a => !a.summary || !isJa(a.headline));
  if (unusable.length) {
    console.warn(`[build] 要約か日本語の見出しがない ${unusable.length}件を載せない: ${unusable.map(a => (a.headline || a.title).slice(0, 30)).join(' / ')}`);
    for (const a of unusable) selected.splice(selected.indexOf(a), 1);
  }
  const failedToday = !dryRun && selected.length < 3;
  if (failedToday) {
    console.error(`::error::テックは要約を作れた記事が ${selected.length}本しかなく、本日は載せない`);
    selected.length = 0;
  }

  const now = new Date();
  const model = dryRun ? 'dry-run' : [...usedModels, ...(groqUsed ? [FALLBACK_MODEL] : [])].join(' / ');
  const output = {
    date: jstDate(now),
    stream: 'ai',
    title: 'AI日報',
    generatedAt: now.toISOString(),
    model,
    editorialVersion: EDITORIAL_VERSION,
    categories: CATEGORIES,
    articles: selected.map((a, rank) => ({
      id: a.id,
      stream: 'ai',
      depth: 'brief',
      section: a.category,
      url: a.url,
      headline: a.headline || a.title,
      originalTitle: a.title,
      outlet: a.outlet,
      region: a.region,
      category: a.category,
      score: a.score,
      tier: tierOfRank(rank),
      pubDate: a.pubDate,
      body: null,
      summary: a.summary || null,
      sources: [{
        outlet: a.outlet,
        url: a.url,
        date: (a.pubDate || '').slice(0, 10),
        access: a.bodyAvailable ? 'body' : 'headline',
        via: null,
        note: null,
      }],
      continuity: null,
      bodyAvailable: a.bodyAvailable,
      discussionUrl: a.discussionUrl || null,
      summarizedBy: a.summarizedBy || null,
    })),
    essays: [],
    productionNote: {
      reachedOutlets: [...new Set(selected.map(a => a.outlet))],
      unreachedOutlets: [],
      excluded: excludedNote,
      counts: { deep: 0, brief: selected.length, essays: 0, chars: selected.reduce((n, a) => n + (a.summary || '').replace(/\s/g, '').length, 0) },
      text: failedToday ? '本日は記事の要約を作れなかったため、テックを載せていない（Claude の使用上限など）。' : `候補${all.length}件から${selected.length}件を掲載。本文が取れず不採用${dropped}件。${unusable.length ? `要約・見出しが作れず不採用${unusable.length}件。` : ''}`,
    },
  };

  writeJson(path.join(OUT_DIR, 'ai.json'), output);
  if (!dryRun) {
    writeJson(path.join(OUT_DIR, 'archive', `${jstDate(now)}-ai.json`), output);
    for (const a of selected) seen[a.id] = now.toISOString();
    writeJson(SEEN_FILE, pruneSeen(seen, now));
  }
  console.log(`[build] 完了: ${path.relative(ROOT, path.join(OUT_DIR, 'ai.json'))}`);
  if (failedToday) process.exitCode = 1; // 結果の確認で通知メールが届くように
}

/** 全候補を1回の呼び出しで採点する（同じ基準で相対評価させ、重複も判定させるため） */
async function scoreCandidates(candidates, earlierHeadlines = []) {
  const items = await scoreList(candidates, earlierHeadlines);
  console.log(`[score] ${items.length}/${candidates.length}件の採点が返った`);

  // 採点が返らなかった候補があれば、その分だけもう一度採点する（混雑時の軽量モデルは途中で出力を打ち切ることがある）
  const returned = new Set(items.map(r => r.id));
  const missing = candidates.filter(c => !returned.has(c.id));
  if (missing.length > candidates.length * 0.1) {
    const more = await scoreList(missing, earlierHeadlines).catch(e => {
      console.warn(`[score] 追加採点に失敗 (${e.status || e.message})`);
      return [];
    });
    console.log(`[score] 追加採点 ${more.length}/${missing.length}件`);
    items.push(...more);
  }

  // order はモデルが付けた順位（items の並び順）。同点のときの並びに使う
  const byId = new Map(items.map((r, order) => [r.id, { ...r, order }]));
  const validCategories = new Set(CATEGORIES.map(c => c.id));
  return candidates
    .filter(c => byId.has(c.id))
    .map(c => {
      const r = byId.get(c.id);
      return {
        ...c,
        score: Math.max(0, Math.min(100, Math.round(r.score))),
        category: validCategories.has(r.category) ? r.category : 'it',
        duplicateOf: r.duplicateOf && byId.has(r.duplicateOf) && r.duplicateOf !== c.id ? r.duplicateOf : null,
        order: r.order,
      };
    });
}

async function scoreList(candidates, earlierHeadlines = []) {
  const list = candidates.map(c => ({
    id: c.id, title: c.title, outlet: c.outlet, region: c.region, snippet: c.snippet,
  }));
  // 同じ日の国際深掘りが既に扱った話題は、URL が違っても落とす
  const exclusion = earlierHeadlines.length
    ? `\n\n# 本日すでに別の紙面で扱った出来事（${earlierHeadlines.length}件）\n`
      + `次の見出しと同じ出来事を報じた候補は、記事のURLが違っていても score を 0 にして末尾に並べてください。\n`
      + earlierHeadlines.map(h => `- ${h}`).join('\n')
    : '';
  const result = await generateJson({
    models: SCORING_MODELS,
    system: SCORING_PROMPT + exclusion,
    prompt: `記事候補（${list.length}件）:\n${list.map(x => JSON.stringify(x)).join('\n')}`,
    schema: SCORING_SCHEMA,
    retryWaitsMs: COLLECT.scoringRetryWaitsSec.map(s => s * 1000),
  });
  return result.items || [];
}

/**
 * 重要度順の記事から limit 件を選ぶ。まず各カテゴリー（小分類ごと）の上位を最低件数ずつ確保し、
 * 残りを重要度順に埋める。1カテゴリーの上限も設け、特定の分野だけで紙面が埋まらないようにする。
 */
function selectBalanced(ranked, limit) {
  const picked = new Set();
  const count = {};
  const take = a => {
    picked.add(a);
    count[a.category] = (count[a.category] || 0) + 1;
  };
  const fill = (minScore, maxPerCategory) => {
    for (const a of ranked) {
      if (picked.size >= limit) return;
      if (!picked.has(a) && a.score >= minScore && (count[a.category] || 0) < maxPerCategory) take(a);
    }
  };

  // 1) 各カテゴリーの上位を最低件数ずつ（点数が低めでも、その分野の最上位なら載せる）
  for (const c of CATEGORIES) {
    ranked.filter(a => a.category === c.id && a.score >= COLLECT.floorScore)
      .slice(0, COLLECT.perCategoryMin).forEach(take);
  }
  // 2) 残りを重要度順に、カテゴリー上限を守って埋める
  fill(COLLECT.minScore, COLLECT.perCategoryMax);
  // 3) それでも件数が足りない日は、上限と点数の条件を緩めて規定の件数にそろえる
  fill(COLLECT.minScore, Infinity);
  fill(COLLECT.floorScore, Infinity);

  return ranked.filter(a => picked.has(a));
}

/**
 * 本文が取れなかった記事は、同じ出来事を報じた別の媒体の記事（採点時に重複と判定されたもの）に差し替える。
 * 点数・カテゴリーはそのまま引き継ぐ。
 */
async function substituteFromDuplicates(shortlist, scored) {
  for (const a of shortlist.filter(x => !x.bodyAvailable)) {
    const alternatives = scored.filter(d => d.duplicateOf === a.id);
    for (const d of alternatives) {
      const body = d.bodyHtml ? { text: htmlFragmentToText(d.bodyHtml) || null } : await fetchArticleBody(d.url);
      if (!body.text) continue;
      console.log(`[body] 差し替え: ${a.outlet} → ${d.outlet}（${d.title.slice(0, 40)}）`);
      Object.assign(a, {
        id: d.id, url: d.url, title: d.title, snippet: d.snippet, outlet: d.outlet, region: d.region,
        sourceId: d.sourceId, discussionUrl: d.discussionUrl, body: body.text, bodyAvailable: true,
      });
      break;
    }
  }
}

async function attachBodies(articles) {
  const queue = [...articles];
  const worker = async () => {
    for (let a; (a = queue.shift()); ) {
      const body = a.bodyHtml
        ? { text: htmlFragmentToText(a.bodyHtml) || null }
        : await fetchArticleBody(a.url);
      a.body = body.text;
      a.bodyAvailable = Boolean(body.text);
      if (!a.bodyAvailable) console.log(`[body] 取得不可 (${body.reason}): ${a.url}`);
    }
  };
  await Promise.all(Array.from({ length: 5 }, worker));
}

/**
 * 要約：重要度上位の記事は Groq（情報量が多い）、残りは Gemini が同時に担当する。
 * どちらかで失敗した記事は、もう一方で要約し直す。
 */
async function summarize(articles) {
  const deadline = Date.now() + COLLECT.summaryTimeLimitMin * 60 * 1000;
  const useGroq = groqAvailable();
  const groqPart = useGroq ? articles.slice(0, GROQ_TOP_ARTICLES) : [];
  const geminiPart = useGroq ? articles.slice(GROQ_TOP_ARTICLES) : articles;

  await Promise.all([summarizeWithGroq(groqPart, deadline), summarizeWithGemini(geminiPart, deadline)]);

  // 取りこぼしを、もう一方のAIで補う
  const leftover = articles.filter(a => !a.summary);
  if (leftover.length) {
    console.log(`[summary] 取りこぼし ${leftover.length}件を補完`);
    await summarizeWithGemini(leftover.filter(a => groqPart.includes(a)), deadline);
    await summarizeWithGroq(articles.filter(a => !a.summary), deadline);
  }

  await rewriteShortSummaries(articles, deadline);

  const missing = articles.filter(a => !a.summary).length;
  if (missing) console.warn(`[summary] 要約が作れなかった: ${missing}件`);
  // 字数の記録（目安300〜550字。週ごとの検証で見る）
  const lens = articles.filter(a => a.summary).map(summaryChars);
  if (lens.length) console.log(`[summary] 字数 平均${Math.round(lens.reduce((x, y) => x + y, 0) / lens.length)}字・最長${Math.max(...lens)}字・550字超 ${lens.filter(n => n > 550).length}件`);
}

/** 要約の字数（空白を除く） */
const summaryChars = a => (a.summary || '').replace(/\s/g, '').length;

/**
 * 本文があるのに短すぎる要約は、書いたのとは別のモデルでもう一度書かせ、長い方を残す。
 * AI日報は短信ではない（editorial/AI日報.md）。混雑時の軽量モデルは削りすぎることがある。
 */
async function rewriteShortSummaries(articles, deadline) {
  const short = articles.filter(a => a.bodyAvailable && a.summary && summaryChars(a) < COLLECT.minSummaryChars);
  if (short.length === 0) return;
  console.log(`[summary] 短すぎる要約 ${short.length}件を書き直す`);
  const before = new Map(short.map(a => [a, { summary: a.summary, headline: a.headline, summarizedBy: a.summarizedBy }]));
  const byGroq = short.filter(a => a.summarizedBy !== FALLBACK_MODEL && groqAvailable());
  await summarizeWithGroq(byGroq, deadline);
  await summarizeWithGemini(short.filter(a => !byGroq.includes(a)), deadline);
  for (const [a, old] of before) {
    if (summaryChars(a) < old.summary.replace(/\s/g, '').length) Object.assign(a, old);
  }
}

async function summarizeWithGemini(articles, deadline) {
  for (let i = 0; i < articles.length; i += SUMMARY_BATCH) {
    if (Date.now() - limitState.waitedMs > deadline) return; // 上限の解除を待った時間は数えない
    const batch = articles.slice(i, i + SUMMARY_BATCH);
    try {
      const result = await generateJson({
        models: SUMMARY_MODELS,
        system: SUMMARY_PROMPT,
        prompt: summaryPrompt(batch, BODY_CHARS_FOR_SUMMARY),
        schema: SUMMARY_SCHEMA,
      });
      applySummaries(batch, result, lastUsedModel());
      console.log(`[gemini] 要約 ${batch.filter(a => a.summary).length}/${batch.length}件`);
    } catch (e) {
      console.error(`[gemini] 要約できず (${e.status || e.message}): ${batch.length}件`);
    }
  }
}

async function summarizeWithGroq(articles, deadline) {
  for (const a of articles) {
    if (!groqAvailable() || Date.now() - limitState.waitedMs > deadline) return;
    const result = await groqJson({ system: SUMMARY_PROMPT, prompt: summaryPrompt([a], GROQ_BODY_CHARS), schema: SUMMARY_SCHEMA });
    if (result) applySummaries([a], result, FALLBACK_MODEL);
    console.log(`[groq] 要約 ${a.summary ? '成功' : '失敗'} ${a.id}`);
  }
}

function summaryPrompt(batch, bodyChars) {
  const payload = batch.map(a => ({
    id: a.id,
    title: a.title,
    outlet: a.outlet,
    bodyAvailable: a.bodyAvailable,
    ...(a.bodyAvailable ? { body: a.body.slice(0, bodyChars) } : { snippet: a.snippet }),
  }));
  return `記事（${payload.length}件）:\n${JSON.stringify(payload)}`;
}

function applySummaries(batch, result, by) {
  for (const r of result?.items || []) {
    const a = batch.find(x => x.id === r.id);
    if (!a) continue;
    const paragraphs = (Array.isArray(r.paragraphs) ? r.paragraphs : [r.summary || ''])
      .map(p => String(p).trim())
      .filter(Boolean);
    if (paragraphs.length) {
      a.summary = paragraphs.join('\n\n');
      a.summarizedBy = by;
    }
    if (r.headline?.trim()) a.headline = r.headline.trim();
  }
}

/**
 * 見出しの固有名詞（カタカナ語・英字語）が、要約本文か元の見出しに出てくるかを機械的に確かめる。
 * 出てこない語がある見出しは取り違えの疑いがあるので、要約本文から作り直す。
 * それでも合わなければ、要約の最初の一文を見出しにする。
 */
/**
 * 既知の誤訳を直す。見出しと要約の突き合わせでは、同じ誤りが両方に入っていると検出できないため、
 * 指示文とは別に出力側でも機械的に直す（editorial.js の MISTRANSLATIONS）。
 */
function fixMistranslations(articles) {
  let fixed = 0;
  for (const a of articles) {
    for (const { from, to, note } of MISTRANSLATIONS) {
      for (const field of ['headline', 'summary']) {
        if (!a[field]) continue;
        const before = a[field];
        a[field] = before.replace(from, to);
        if (a[field] !== before) {
          console.warn(`[fix] ${a.id} の${field}を修正（${note}）: ${to}`);
          fixed++;
        }
      }
    }
    for (const re of TRANSLITERATION_WARNINGS) {
      const hit = `${a.headline || ''} ${a.summary || ''}`.match(re);
      if (hit) console.warn(`[fix] 音写訳の疑い（未修正）: ${a.id} 「${hit[0]}」— editorial.js の MISTRANSLATIONS に追加を検討`);
    }
  }
  if (fixed) console.log(`[fix] 既知の誤訳を${fixed}か所直した`);
}

async function verifyHeadlines(articles) {
  const suspicious = articles.filter(a => a.summary && headlineIssues(a).length);
  if (suspicious.length === 0) return;
  for (const a of suspicious) console.warn(`[headline] 要確認「${a.headline}」: ${headlineIssues(a).join('、')}`);

  try {
    const result = await generateJson({
      models: SUMMARY_MODELS,
      system: `${HEADLINE_PROMPT}\n要約（summary）に書かれている固有名詞・数値だけを使う。`,
      prompt: JSON.stringify(suspicious.map(a => ({ id: a.id, title: a.title, summary: a.summary }))),
      schema: HEADLINE_SCHEMA,
    });
    for (const r of result.items || []) {
      const a = suspicious.find(x => x.id === r.id);
      if (a && r.headline?.trim()) a.headline = r.headline.trim();
    }
  } catch (e) {
    console.warn(`[headline] 作り直しに失敗 (${e.status || e.message})`);
  }

  for (const a of suspicious) {
    if (headlineIssues(a).length === 0) continue;
    // 要約の冒頭を途中で切ると「AWSは、…年次イベント「…」のような崩れた見出しになる（12/3）。
    // 冒頭の一文が短ければそれを、長ければ元記事の見出しを使う
    const first = a.summary.split(/(?<=。)/)[0].replace(/。$/, '');
    if (first.length <= 45) {
      a.headline = first;
      console.warn(`[headline] 要約の冒頭を見出しに使用: ${a.id}`);
    } else if (a.title) {
      a.headline = a.title.length > 70 ? `${a.title.slice(0, 68)}…` : a.title;
      console.warn(`[headline] 元記事の見出しを使用: ${a.id}`);
    }
  }
}

/** 見出しの疑わしい点を挙げる（空なら問題なし） */
function headlineIssues(a) {
  const issues = unsupportedTerms(a);
  if (a.headline.length > 55) issues.push(`長すぎる見出し（${a.headline.length}字）`);
  if (!/[ぁ-ん]/.test(a.headline) && a.headline.length > 25) issues.push('文になっていない見出し');
  if (/[「『（(、]$/.test(a.headline) || /…$/.test(a.headline)) issues.push('途中で切れた見出し');
  // 本文に former / 前・元 が無いのに「前大統領」「元CEO」などと書いていないか
  const exPosition = a.headline.match(/[前元](大統領|首相|社長|会長|CEO|長官|知事|委員長|議長)/);
  const reference = `${a.summary || ''} ${a.body || ''} ${a.title || ''}`.toLowerCase();
  if (exPosition && !/former|ex-|前職|退任|辞任|元[^\s]{0,4}(だった|である)/.test(reference)) {
    issues.push(`${exPosition[0]}（本文に前職の記載なし）`);
  }
  return issues;
}

function unsupportedTerms(a) {
  const reference = `${a.summary || ''} ${a.title || ''}`.toLowerCase();
  const katakana = (a.headline.match(/[ァ-ヶー]{5,}/g) || [])  // システム・サーバーのような一般的な短い語は対象外
    // 「プライバシーリスク」のような複合語は、4文字のまとまりがどこかに出てくれば可とする
    .filter(t => ![...Array(t.length - 3).keys()].some(k => reference.includes(t.slice(k, k + 4))));
  const latin = (a.headline.match(/[A-Za-z][A-Za-z0-9.&'-]{2,}/g) || [])
    .filter(t => !/^[A-Z0-9]{2,4}$/.test(t)) // ATC などの短い略語は対象外
    .filter(t => !reference.includes(t.toLowerCase()));
  return [...katakana, ...latin];
}

/** 要約できず見出しも無い記事は、見出しだけまとめて日本語化する（英語の見出しのまま載せないため） */
async function fillHeadlines(articles) {
  const missing = articles.filter(a => !a.headline);
  if (missing.length === 0) return;
  try {
    const result = await generateJson({
      models: SUMMARY_MODELS,
      system: HEADLINE_PROMPT,
      prompt: JSON.stringify(missing.map(a => ({ id: a.id, title: a.title, snippet: a.snippet }))),
      schema: HEADLINE_SCHEMA,
    });
    for (const r of result.items || []) {
      const a = missing.find(x => x.id === r.id);
      if (a && r.headline?.trim()) a.headline = r.headline.trim();
    }
  } catch (e) {
    console.warn(`[headline] 見出しの日本語化に失敗 (${e.status || e.message})。元の見出しで掲載`);
  }
}

function fakeScores(candidates) {
  const ids = CATEGORIES.map(c => c.id);
  return candidates.map(c => {
    const n = parseInt(c.id.slice(0, 6), 16);
    return { ...c, headline: c.title, score: 30 + (n % 70), category: ids[n % ids.length], duplicateOf: null, order: 0 };
  });
}

function pruneSeen(seen, now) {
  const limit = now.getTime() - COLLECT.seenRetentionDays * 86400 * 1000;
  return Object.fromEntries(Object.entries(seen).filter(([, t]) => new Date(t).getTime() >= limit));
}

function jstDate(d) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(d); // YYYY-MM-DD
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

main().catch(e => {
  console.error('[build] エラー:', e.message);
  process.exit(1);
});
