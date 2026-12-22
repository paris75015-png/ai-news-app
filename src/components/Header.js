/**
 * Header Component
 * 上は題字と日付の細い帯（＋絞り込みのタブ）、系統の切り替えは画面下のタブバー。
 * 2026-12-22：スマホ（9割）に合わせて刷新。親指の届く下端にタブを置く。
 */

import { escapeHtml } from '../utils.js';
import { STREAMS, SECTIONS, DEPTHS } from '../article.js';

export function renderHeader(state) {
  const front = state.currentStream === 'front';
  const edition = front ? (state.editions.ai || state.editions.intl) : state.editions[state.currentStream];
  const updated = edition?.generatedAt
    ? new Date(edition.generatedAt).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : '';
  // 紙面の日付が、いま表示している日付より古いとき（その系統だけ当日分が出ていない）
  const shownDate = state.currentDate || state.archiveDates?.[0]?.date || null;
  const stale = edition?.date && shownDate && edition.date < shownDate ? edition.date : null;
  const title = front ? '毎朝のニュース' : (STREAMS.find(s => s.id === state.currentStream)?.title || 'ニュース');
  const usLine = front && state.market?.asOf ? `米国 ${state.market.asOf.slice(5).replace('-', '/').replace(/^0/, '')}引けまで・` : '';

  const day = shownDate ? new Date(`${shownDate}T12:00:00+09:00`) : null;
  const dayLabel = day ? `${day.getMonth() + 1}月${day.getDate()}日（${'日月火水木金土'[day.getDay()]}）` : '';

  // 2026-12-22 スマホ向けに刷新：上は題字と日付だけの細い帯。系統の切り替えは画面下のタブバー（親指の届く位置）へ移した
  return `
    <header class="app-header">
      <div class="masthead">
        <a href="#" class="logo-group" id="logo-btn">
          <span class="logo-title">${escapeHtml(title)}</span>
          <span class="logo-subtitle">${stale ? `<span class="stale">${escapeHtml(stale.slice(5).replace('-', '/'))} の紙面（本日分は未更新）</span>` : updated ? `${escapeHtml(usLine)}${updated} 更新` : escapeHtml(dayLabel)}</span>
        </a>
        <button id="refresh-btn" class="icon-btn header-refresh" aria-label="再読み込み">
          <i data-lucide="rotate-cw"></i>
        </button>
      </div>
      ${state.isBookmarkMode || front ? '' : `<nav class="category-nav" aria-label="絞り込み">${renderSectionTabs(state)}</nav>`}
    </header>
    <nav class="tabbar" aria-label="系統">${renderStreamTabs(state)}
      <button id="bookmarks-toggle-btn" class="tab ${state.isBookmarkMode ? 'active' : ''}" aria-label="保存した記事">
        <i data-lucide="bookmark"></i><span class="tab-label">保存${state.bookmarks.length ? `<span class="tab-badge">${state.bookmarks.length}</span>` : ''}</span>
      </button>
    </nav>
  `;
}

const TAB_ICONS = { front: 'newspaper', intl: 'globe', ai: 'cpu', domestic: 'landmark' };

/** 系統のタブ（画面下のタブバー）。3系統はスコアの尺度が違うため、必ずどれか1つだけを表示する */
function renderStreamTabs(state) {
  return STREAMS.filter(s => !s.archiveOnly || state.editions[s.id]).map(s => {
    const active = state.currentStream === s.id && !state.isBookmarkMode;
    const missing = !s.virtual && state.editions[s.id] == null;
    return `
      <button class="tab stream-pill ${active ? 'active' : ''} ${missing ? 'missing' : ''}" data-stream="${escapeHtml(s.id)}"
              ${missing ? 'title="本日分はまだありません"' : ''}>
        <i data-lucide="${TAB_ICONS[s.id] || 'circle'}"></i><span class="tab-label">${escapeHtml(s.title)}</span>
      </button>`;
  }).join('');
}

/** セクションのタブと、深掘り／短信の切り替え */
function renderSectionTabs(state) {
  const list = state.editions[state.currentStream]?.articles ?? [];
  const sections = (SECTIONS[state.currentStream] || []).filter(sec => list.some(a => a.section === sec.id));
  const countOf = id => list.filter(a => a.section === id).length;

  const tabs = [{ id: 'all', label: 'すべて' }, ...sections].map(c => `
    <button class="cat-pill ${state.currentSection === c.id ? 'active' : ''}" data-section="${escapeHtml(c.id)}">
      ${escapeHtml(c.label)}<span class="cat-count">${c.id === 'all' ? list.length : countOf(c.id)}</span>
    </button>`).join('');

  // AI日報は全件が短信なので、深掘り／短信の切り替えは出さない
  // v5 の解説はセクション（解説／短信）で分かれているので、深掘り／短信の切り替えは重ねて出さない
  const hasDeep = list.some(a => a.depth === 'deep') && !list.some(a => a.section === 'kaisetsu');
  const depth = !hasDeep ? '' : `
    <div class="depth-toggle">
      ${DEPTHS.map(d => {
        const n = d.id === 'all' ? list.length : list.filter(a => a.depth === d.id).length;
        return `<button class="depth-btn ${state.currentDepth === d.id ? 'active' : ''}" data-depth="${d.id}">${d.label}<span class="cat-count">${n}</span></button>`;
      }).join('')}
    </div>`;

  return `<div class="category-tabs">${tabs}</div>${depth}`;
}
