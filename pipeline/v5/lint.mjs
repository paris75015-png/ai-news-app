/** v5：解説の書式を機械的に確かめる（kaisetsu.mjs と試験から使う） */
export const LABELS = ['要点', '何が起きたか', 'なぜ起きたか', '何が変わるか', '日本への影響', '次の注目点'];
const OPTIONAL = ['報道の割れ方'];
const MAX_SENTENCE = 60;
const CHARS = [800, 1600];   // 方針は 1,000〜1,400字。機械の確認は少し幅を持たせる

/** 機械的な確認。問題の一覧を返す（空なら合格） */
export function lint(a) {
  const problems = [];
  const labels = (a.body || []).map((s) => s.label);
  for (const l of LABELS) if (!labels.includes(l)) problems.push(`節「${l}」がない`);
  for (const l of labels) if (!LABELS.includes(l) && !OPTIONAL.includes(l)) problems.push(`決まっていない節「${l}」がある`);
  const order = labels.filter((l) => LABELS.includes(l));
  if (order.join() !== LABELS.filter((l) => order.includes(l)).join()) problems.push('節の順番が方針と違う');
  const text = (a.body || []).map((s) => s.text).join('');
  if (text.length < CHARS[0] || text.length > CHARS[1]) problems.push(`本文が ${text.length}字（${CHARS[0]}〜${CHARS[1]}字にする）`);
  const long = text.split(/(?<=[。！？])/).map((x) => x.trim()).filter((x) => x.length > MAX_SENTENCE);
  if (long.length) problems.push(`60字を超える文が${long.length}文：${long.slice(0, 3).map((x) => `「${x.slice(0, 30)}…」`).join('')}`);
  for (const s of a.body || []) {
    const sentences = s.text.split(/(?<=[。！？])/).filter((x) => x.trim()).length;
    const paras = s.text.split(/\n\n+/).filter((x) => x.trim()).length;
    if (sentences >= 5 && paras < 2) problems.push(`節「${s.label}」が${sentences}文で1段落（2段落以上に割る）`);
  }
  const yoten = (a.body || []).find((s) => s.label === '要点');
  if (yoten && yoten.text.split(/(?<=[。！？])/).filter((x) => x.trim()).length > 4) problems.push('要点は3文にする');
  if ((text.match(/資料からは断定できない/g) || []).length > 1) problems.push('「資料からは断定できない」が2回以上');
  if ((a.headline || '').length > 30) problems.push(`見出しが${a.headline.length}字（30字以内）`);
  if ((a.body || []).find((s) => s.label === '報道の割れ方')?.text.length > 260) problems.push('報道の割れ方が長い（200字以内）');
  return problems;
}

