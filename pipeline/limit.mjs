// Claude の使用上限（5時間・週の上限）に当たったときの扱い（2026-12-26）
//
// 上限に当たると claude -p は、次のような文言を返す。
//   You've hit your 5-hour limit · resets 12:30am (UTC)
// これは認証の失敗ではなく、待てば直る。解除の時刻が「その日の紙面に間に合う時刻」（日本時間 12:00）
// より前なら、解除まで待ってからやり直す。公開リポジトリの GitHub Actions は待ち時間に費用がかからない。
//
// 12/24 は 10:45 の予備が「resets 2:50am (UTC)」（日本時間 11:50）で止まり、号が丸ごと欠けた。
// 12/25 は 6:24 の起動が途中で上限に当たり（解除 9:30）、テックが要約なしで載った。
//
// 使い方（ワークフローから）:
//   node pipeline/limit.mjs is-limit "<エラー文>"   上限の文言なら終了コード0
//   node pipeline/limit.mjs wait "<エラー文>"       解除が締め切り前なら解除の1分後まで待って0、間に合わなければ1
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const LIMIT_RE = /hit your .*limit|usage limit|rate limit reached|limit reached/i;
// 紙面に間に合う最後の時刻（日本時間）。ここを過ぎて解除されるなら待たない
const DEADLINE_JST_HOUR = Number(process.env.LIMIT_DEADLINE_JST_HOUR || 12);

export const isLimitError = (text) => LIMIT_RE.test(String(text || ''));

/** 「resets 12:30am (UTC)」「resets 9am (Asia/Tokyo)」から、次に来る解除の時刻を返す。読めなければ null */
export function parseReset(text, now = new Date()) {
  const m = String(text || '').match(/resets\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:\(([^)]+)\))?/i);
  if (!m) return null;
  let h = Number(m[1]) % 12;
  if (!m[3]) h = Number(m[1]);            // 24時間表記
  else if (m[3].toLowerCase() === 'pm') h += 12;
  const min = Number(m[2] || 0);
  const tz = m[4] || 'UTC';
  let offsetMin;
  try {
    // その時間帯の UTC からのずれ（分）
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' }).formatToParts(now);
    const off = parts.find((p) => p.type === 'timeZoneName')?.value || 'GMT';
    const om = off.match(/GMT([+-])(\d{2}):?(\d{2})?/);
    offsetMin = om ? (om[1] === '-' ? -1 : 1) * (Number(om[2]) * 60 + Number(om[3] || 0)) : 0;
  } catch { offsetMin = 0; }
  // その時間帯での「今日」の日付に時刻を置き、過ぎていれば翌日
  const local = new Date(now.getTime() + offsetMin * 60000);
  let t = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), h, min) - offsetMin * 60000;
  if (t <= now.getTime()) t += 24 * 3600 * 1000;
  return new Date(t);
}

/** 解除が日本時間の締め切り前なら、その時刻（＋1分）を返す。間に合わない・読めないなら null */
export function waitUntil(text, now = new Date()) {
  if (!isLimitError(text)) return null;
  const reset = parseReset(text, now);
  if (!reset) return null;
  const jst = new Date(now.getTime() + 9 * 3600 * 1000);
  const deadline = Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate(), DEADLINE_JST_HOUR) - 9 * 3600 * 1000;
  return reset.getTime() <= deadline ? new Date(reset.getTime() + 60 * 1000) : null;
}

/** 上限の解除を待った合計（ミリ秒）。処理ごとの時間制限から差し引くために使う */
export const limitState = { waitedMs: 0 };

const fmtJst = (d) => new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit' }).format(d);

/** 上限なら解除まで待つ。待ったら true、待てない（上限でない・間に合わない）なら false */
export async function waitForReset(text, label = '') {
  const until = waitUntil(text);
  if (!until) {
    if (isLimitError(text)) console.log(`[limit] ${label}使用上限。解除が日本時間 ${DEADLINE_JST_HOUR}:00 に間に合わないので待たない（${String(text).slice(0, 80)}）`);
    return false;
  }
  const ms = until.getTime() - Date.now();
  console.log(`::warning::${label}Claude の使用上限に当たった。日本時間 ${fmtJst(until)} まで約${Math.round(ms / 60000)}分待ってやり直す`);
  await sleep(Math.max(0, ms));
  limitState.waitedMs += Math.max(0, ms);
  return true;
}

// ---- コマンドとして使うとき ----
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const [cmd, text = ''] = process.argv.slice(2);
  if (cmd === 'is-limit') process.exit(isLimitError(text) ? 0 : 1);
  if (cmd === 'wait') process.exit((await waitForReset(text)) ? 0 : 1);
  if (cmd === 'test') {
    // 12/24・12/25 の実例で確かめる
    const cases = [
      ['2026-12-24T01:45:00Z', "You've hit your 5-hour limit · resets 2:50am (UTC)"],   // 10:45 → 11:50 解除：待つ
      ['2026-12-24T21:30:00Z', "You've hit your 5-hour limit · resets 12:30am (UTC)"],  // 06:30 → 09:30 解除：待つ
      ['2026-12-24T22:00:00Z', "You've hit your 5-hour limit · resets 4am (UTC)"],      // 07:00 → 13:00 解除：間に合わない
      ['2026-12-24T22:00:00Z', 'Invalid API key'],                                        // 上限ではない
    ];
    for (const [now, t] of cases) {
      const u = waitUntil(t, new Date(now));
      console.log(now, '|', t.slice(0, 50), '→', u ? `待つ（JST ${fmtJst(u)} まで）` : '待たない');
    }
  }
}
