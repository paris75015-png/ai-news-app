/**
 * FilterBar Component — 日付の移動・制作記録・キーワード検索
 * （系統・セクション・深掘り／短信のタブは常に見えるよう Header 側にある）
 */

import { escapeHtml, formatEditionDate } from '../utils.js';

export function renderFilterBar(state) {
  // 2026-12-22：制作記録はページの末尾へ。検索は一面では出さない（一面は全体を見渡す場所）
  const search = state.currentStream === 'front' && !state.isBookmarkMode ? '' : `
      <div class="search-wrapper">
        <i data-lucide="search" class="search-icon"></i>
        <input
          type="search"
          id="search-input"
          class="search-input"
          placeholder="キーワードで探す"
          enterkeyhint="search"
          value="${escapeHtml(state.searchQuery)}"
        />
      </div>`;
  return `
    <div class="filter-bar">
      ${renderDateNav(state)}
      ${search}
    </div>
  `;
}

/**
 * 日付の移動。左が過去、右が未来。いちばん新しい日にいるときは右を押せない。
 * 前日・前々日と見比べたいときのための機能なので、1日ずつ動かす形にしている。
 */
function renderDateNav(state) {
  const dates = state.archiveDates.map(d => d.date);      // 新しい順
  const current = state.currentDate || dates[0] || null;
  const i = dates.indexOf(current);

  const older = i >= 0 && i < dates.length - 1 ? dates[i + 1] : null;
  const newer = i > 0 ? dates[i - 1] : null;
  const isLatest = state.currentDate === null;

  return `
    <div class="date-nav">
      <button class="date-btn" data-date="${older || ''}" ${older ? '' : 'disabled'} aria-label="前の日">
        <i data-lucide="chevron-left"></i>
      </button>
      <span class="date-label">${current ? escapeHtml(formatEditionDate(current)) : '—'}${isLatest ? '' : ' <span class="date-past">過去</span>'}</span>
      <button class="date-btn" data-date="${newer || ''}" ${newer ? '' : 'disabled'} aria-label="次の日">
        <i data-lucide="chevron-right"></i>
      </button>
      ${isLatest ? '' : '<button class="date-btn date-latest" data-date="latest">最新へ</button>'}
    </div>
  `;
}
