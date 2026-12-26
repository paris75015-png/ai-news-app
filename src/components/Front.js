/**
 * 一面（2026-12-04 新設）。朝刊の一面とマーケット端末の折衷。
 *   上段：昨夜の米国市場（数値は fetch.mjs が取った値をそのまま。AI は数値を書かない）
 *   中段：本日のセクター（Sonnet の特集）と、11業種の騰落の一覧
 *   下段：国際深掘りの見出し、世界の短信、テック（10本）
 * v5（2026-12-19）：最上段に「今朝の3本」、市場の下に「今後の予定」（答え合わせつき）を足す。
 *   国際深掘りは「解説」に改め、短信には「なぜ重要」の1行を添える。v5 のデータが無い日は従来どおりに出す。
 * 記事を押すと、各系統と同じ本文モーダルが開く。
 */

import { escapeHtml, splitParagraphs } from '../utils.js';

const SIGN = { up: '▲', down: '▼', flat: '―' };
const dir = (x) => (x > 0 ? 'up' : x < 0 ? 'down' : 'flat');
const fmtNum = (x, digits = 2) => (typeof x === 'number' ? x.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits }) : '—');
const fmtPct = (x) => (typeof x === 'number' ? `${x > 0 ? '+' : x < 0 ? '−' : ''}${Math.abs(x).toFixed(2)}%` : '—');

export function usDateLabel(market) {
  if (!market?.asOf) return '';
  const d = new Date(`${market.asOf}T12:00:00Z`);
  const wd = '日月火水木金土'[d.getUTCDay()];
  return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日（${wd}）`;
}

/** 株価の札（テックの記事・特集で使う） */
export function tickerChip(t, small = false) {
  if (!t || typeof t.pct !== 'number') return '';
  const d = dir(t.pct);
  return `<span class="ticker-chip ticker-${d} ${small ? 'small' : ''}" title="${escapeHtml(`${t.name}（${t.date} の終値 ${fmtNum(t.close)}）`)}">${escapeHtml(t.sym)} ${SIGN[d]} ${escapeHtml(fmtPct(t.pct))}</span>`;
}

function quoteCell(item) {
  if (item.error) {
    return `<div class="quote-cell"><span class="quote-name">${escapeHtml(item.name)}</span><span class="quote-value quote-missing">取得できず</span><span class="quote-change"></span></div>`;
  }
  const rate = item.unit === '%';
  const d = dir(rate ? item.change : item.pct);
  const value = rate ? `${item.close.toFixed(3)}%` : fmtNum(item.close, item.sym === 'GC=F' ? 1 : 2);
  const change = rate
    ? `${SIGN[d]} ${item.change > 0 ? '+' : item.change < 0 ? '−' : ''}${Math.abs(item.change * 100).toFixed(1)}bp`
    : item.unit === '円'
      ? `${SIGN[d]} ${item.change > 0 ? '+' : item.change < 0 ? '−' : ''}${Math.abs(item.change).toFixed(2)}円`
      : `${SIGN[d]} ${fmtPct(item.pct)}`;
  return `<div class="quote-cell"><span class="quote-name">${escapeHtml(item.name)}</span><span class="quote-value">${escapeHtml(value)}</span><span class="quote-change ticker-${d}">${escapeHtml(change)}</span></div>`;
}

function marketBand(market) {
  if (!market) return '<section class="front-market"><p class="front-note">米国市場の数値はまだありません。</p></section>';
  const items = market.groups.flatMap((g) => g.items);
  return `
    <section class="front-market" aria-label="昨夜の米国市場">
      <div class="front-section-head">
        <h2 class="front-kicker">${market.weekly ? '先週の米国市場' : '昨夜の米国市場'}</h2>
        <span class="front-note">${market.holiday ? '<span class="holiday-badge">休場</span> 前営業日の値です' : `${escapeHtml(usDateLabel(market))}の終値`}</span>
      </div>
      <div class="quote-grid">${items.map(quoteCell).join('')}</div>
    </section>`;
}

/** 業種の濃淡（2026-12-22 明るい地に合わせ、色面ではなく左の色帯の濃さで示す）。普段の値動きの何倍か（z）で3段階 */
function heatClass(s) {
  if (s.error || typeof s.pct !== 'number') return '';
  const z = Math.abs(s.z ?? 0);
  if (z < 0.2 || s.pct === 0) return '';
  const lv = z >= 1.5 ? 3 : z >= 0.7 ? 2 : 1;
  return `${s.pct > 0 ? 'up' : 'down'}-${lv}`;
}

function sectorGrid(market) {
  const featured = market.feature?.sym;
  const cells = market.sectors.map((s) => `
    <div class="sector-cell ${heatClass(s)} ${s.defensive ? 'defensive' : ''} ${s.sym === featured ? 'featured' : ''}" title="${escapeHtml(s.error ? '取得できず' : `普段の動きの ${Math.abs(s.z ?? 0)} 倍`)}">
      <span>${escapeHtml(s.name)}</span><span class="mono">${s.error ? '—' : escapeHtml(fmtPct(s.pct))}</span>
    </div>`).join('');
  return `
    <aside class="front-sectors" aria-label="業種別の騰落">
      <h2 class="front-kicker">業種別の騰落（S&amp;P 500 の11業種）</h2>
      <div class="sector-grid">${cells}</div>
      <p class="front-note">青＝上昇　橙＝下落　左の帯の濃さ＝普段の値動きに比べた大きさ。点線の枠＝ディフェンシブ（大きく動いた日か、静かな日にだけ特集する）</p>
    </aside>`;
}

/** 特集を、他の記事と同じ本文モーダルで開ける形にする */
export function featureArticle(market, date) {
  const f = market?.feature;
  if (!f || f.status !== 'ok') return null;
  return {
    id: `market-${date || market.asOf}`,
    stream: 'market',
    depth: 'deep',
    section: null,
    url: f.sources?.[0]?.url || '',
    headline: f.headline,
    originalTitle: '',
    outlet: '米国マーケット',
    region: 'overseas',
    category: null,
    score: null,
    tier: 'must',
    pubDate: market.generatedAt,
    body: [{ label: 'リード', text: f.lead }, ...(f.body || [])],
    summary: null,
    sources: (f.sources || []).map((s) => ({ ...s, date: (market.generatedAt || '').slice(0, 10) })),
    continuity: null,
    bodyAvailable: true,
    discussionUrl: null,
    summarizedBy: f.model,
    coverage: null,
    tickers: [],
  };
}

function featureCard(market, article, techArticles) {
  const f = market.feature;
  if (!f || f.status !== 'ok') {
    const msg = market.holiday ? '米国市場は休場でした。本日のセクターはお休みです。'
      : f?.status === 'thin' ? `${escapeHtml(f.name)}が最も動きましたが、本文を読める記事が足りず、特集は見送りました。`
        : f?.status === 'unexplained' ? `${escapeHtml(f.name)}が最も動きましたが、値動きを説明する記事が見つからず、特集は見送りました。`
        : '本日のセクターはまだありません。';
    return `<article class="front-feature empty"><span class="feature-badge">本日のセクター</span><p class="front-note">${msg}</p></article>`;
  }
  const s = market.sectors.find((x) => x.sym === f.sym) || {};
  const d = dir(s.pct);
  // 特集の業種で普段の2倍以上動いた銘柄の札（なければ、テックの記事に出た同じ業種の銘柄）
  const quotes = Object.fromEntries((market.tickers || []).filter((t) => !t.error).map((t) => [t.sym, t]));
  let chips = (f.movers || []).map((m) => quotes[m.sym]).filter(Boolean);
  if (!chips.length) chips = [...new Map(techArticles.flatMap((a) => a.tickers || []).filter((t) => (f.memberSyms || []).includes(t.sym)).map((t) => [t.sym, t])).values()];
  chips = chips.slice(0, 6);
  return `
    <article class="front-feature open-modal-btn" data-article-id="${escapeHtml(article.id)}" tabindex="0" role="button">
      <div class="feature-meta">
        <span class="feature-badge">${market.weekly ? '今週のセクター' : '本日のセクター'}</span>
        <span class="feature-sector">${escapeHtml(f.name)}</span>
        <span class="mono ticker-${d}">${SIGN[d]} ${escapeHtml(fmtPct(s.pct))}</span>
        ${f.continued ? '<span class="feature-cont">続報</span>' : ''}
      </div>
      <h2 class="feature-title">${escapeHtml(f.headline)}</h2>
      <p class="feature-lead">${escapeHtml(f.lead || '')}</p>
      <p class="front-note">選んだ理由：${escapeHtml(f.why)}（普段の値動きの ${escapeHtml(String(Math.abs(f.z ?? 0)))} 倍）</p>
      ${chips.length ? `<div class="chip-row">${chips.map((t) => tickerChip(t)).join('')}</div>` : ''}
      <span class="feature-more">続きを読む（約${Math.round((f.body || []).reduce((n, b) => n + (b.text || '').length, 0) / 100) * 100}字）</span>
    </article>`;
}

function intlList(edition, below = '') {
  const briefs = (edition?.articles || []).filter((a) => a.depth !== 'deep');
  // 解説を書かなかった日は intl.json が前回分のまま残る。短信と日付が違う解説は出さない（v5）
  const briefDate = briefs[0]?.id?.match(/\d{4}-\d\d-\d\d/)?.[0];
  const deep = (edition?.articles || []).filter((a) => a.depth === 'deep' && (!briefDate || !/\d{4}-\d\d-\d\d/.test(a.id) || a.id.includes(briefDate)));
  const deepHtml = deep.map((a) => `
    <a class="front-intl-item open-modal-btn" data-article-id="${escapeHtml(a.id)}" tabindex="0" role="button">
      <span class="front-intl-title">${escapeHtml(a.headline)}</span>
      <span class="front-intl-lead">${escapeHtml(splitParagraphs(a.body?.[0]?.text || '')[0]?.split('。')[0] || '')}${a.body ? '。' : ''}</span>
    </a>`).join('') || '<p class="front-note">本日の解説はありません（選ぶに値する話題がないか、資料が足りなかった日）。</p>';
  const briefHtml = briefs.slice(0, 12).map((a) => `
    <a class="front-brief-item open-modal-btn" data-article-id="${escapeHtml(a.id)}" tabindex="0" role="button">${escapeHtml(a.headline)}${a.why ? `<span class="front-brief-why">${escapeHtml(a.why)}</span>` : ''}</a>`).join('');
  return `
    <div class="front-row">
      <div class="front-left">
        <section class="front-intl" aria-label="解説">
          <h2 class="front-kicker ruled">${deep.some((a) => a.section !== 'kaisetsu') ? '国際深掘り　各社の見え方の違い' : '解説　何が起き、日本にどう効くか'}</h2>${deepHtml}
        </section>
        ${below}
      </div>
      <section class="front-briefs" aria-label="世界の短信">
        <h2 class="front-kicker ruled">世界の短信</h2>${briefHtml || '<p class="front-note">—</p>'}
      </section>
    </div>`;
}

function techList(edition) {
  const list = [...(edition?.articles || [])].sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, 10);
  if (!list.length) {
    // 要約を作れなかった日（使用上限など）は、空のまま黙って消さずに知らせる
    return edition ? `<section class="front-tech" aria-label="テック"><div class="front-section-head ruled"><h2 class="front-kicker">テック</h2></div><p class="front-note">本日のテックは、記事の要約を作れなかったため載せていません。</p></section>` : '';
  }
  const tierLabel = { must: '必読', should: '読むべき' };
  return `
    <section class="front-tech" aria-label="テック">
      <div class="front-section-head ruled"><h2 class="front-kicker">テック　厳選${list.length}本</h2><span class="front-note">上場企業の札は前日の騰落</span></div>
      <div class="front-tech-grid">${list.map((a) => `
        <a class="front-tech-item open-modal-btn" data-article-id="${escapeHtml(a.id)}" tabindex="0" role="button">
          <span class="front-tech-meta"><span class="ft-${escapeHtml(a.tier)}">${escapeHtml(tierLabel[a.tier] || '')}</span><span>${escapeHtml((a.category || '').toUpperCase() === 'SCIENCE' ? '科学' : (a.category || '').toUpperCase())}</span></span>
          <span class="front-tech-title">${escapeHtml(a.headline)}</span>
          ${(a.tickers || []).length ? `<span class="chip-row">${a.tickers.map((t) => tickerChip(t, true)).join('')}</span>` : ''}
        </a>`).join('')}
      </div>
    </section>`;
}

/** v5：今朝の3本。ref の記事を本文モーダルで開く */
function topThree(front) {
  if (!front?.top?.length) return '';
  return `
    <section class="front-top3" aria-label="今朝の3本">
      <h2 class="front-kicker ruled">今朝の3本</h2>
      <ol class="top3-list">${front.top.map((t) => `
        <li class="top3-item open-modal-btn" data-article-id="${escapeHtml(t.ref)}" tabindex="0" role="button">
          <span class="top3-title">${escapeHtml(t.headline)}</span>
          <span class="top3-text">${escapeHtml(t.text)}</span>
        </li>`).join('')}
      </ol>
    </section>`;
}

const mdLabel = (d) => {
  const x = new Date(`${d}T12:00:00Z`);
  return `${x.getUTCMonth() + 1}/${x.getUTCDate()}（${'日月火水木金土'[x.getUTCDay()]}）`;
};

/** v5：今後の予定と答え合わせ */
function watchList(w) {
  if (!w || (!w.upcoming?.length && !w.reviewed?.length && !w.later?.length)) return '';
  const up = (w.upcoming || []).slice(0, 10).map((x) => `
    <li class="watch-item ${x.ref ? 'open-modal-btn' : ''}" ${x.ref ? `data-article-id="${escapeHtml(x.ref)}" tabindex="0" role="button"` : ''}>
      <span class="watch-date mono">${escapeHtml(mdLabel(x.date))}</span>
      <span class="watch-what">${escapeHtml(x.what)}${x.ifThen ? `<span class="watch-if">${escapeHtml(x.ifThen)}</span>` : ''}${x.story ? `<span class="watch-story">${escapeHtml(x.story)}</span>` : ''}</span>
    </li>`).join('');
  const rv = (w.reviewed || []).slice(0, 5).map((x) => `
    <li class="watch-item reviewed">
      <span class="watch-date mono">${escapeHtml(mdLabel(x.date))}</span>
      <span class="watch-what">${escapeHtml(x.what)}<span class="watch-result">${escapeHtml(x.review.result)}${x.review.note ? `：${escapeHtml(x.review.note)}` : ''}</span></span>
    </li>`).join('');
  return `
    <section class="front-watch" aria-label="今後の予定">
      <h2 class="front-kicker ruled">今後の予定　何がいつ決まるか</h2>
      ${up ? `<ul class="watch-list">${up}</ul>` : '<p class="front-note">3週間以内の予定はまだありません。</p>'}
      ${(w.later || []).length ? `<p class="watch-later"><span>その先</span>${w.later.slice(0, 6).map((x) => `<span class="watch-later-item">${escapeHtml(mdLabel(x.date))}　${escapeHtml(x.what)}${x.story ? `（${escapeHtml(x.story.length > 22 ? x.story.slice(0, 21) + '…' : x.story)}）` : ''}</span>`).join('')}</p>` : ''}
      ${rv ? `<h3 class="front-kicker">答え合わせ</h3><ul class="watch-list">${rv}</ul>` : ''}
    </section>`;
}

export function renderFront(state) {
  const market = state.market;
  const feature = state.marketArticle;
  return `
    <div class="front">
      ${topThree(state.v5?.front)}
      ${marketBand(market)}
      ${market ? `<div class="front-row">${featureCard(market, feature, state.editions.ai?.articles || [])}${sectorGrid(market)}</div>` : ''}
      ${intlList(state.editions.intl, watchList(state.v5?.watchlist))}
      ${techList(state.editions.ai)}
      <footer class="front-footer">
        <span>相場の数値は取得元（${escapeHtml(market?.groups?.[0]?.items?.[0]?.source || 'Yahoo Finance')}）の終値をそのまま表示（AI は数値を書かない）</span>
        <span>投資の助言ではありません</span>
      </footer>
    </div>`;
}
