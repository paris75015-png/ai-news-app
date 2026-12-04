// 米国マーケットで扱う銘柄の一覧（fetch.mjs と feature.mjs が使う）

export const GROUPS = [
  { id: 'index', label: '主要指数', items: [
    { sym: '^GSPC', stooq: '^spx', name: 'S&P 500' },
    { sym: '^IXIC', stooq: '^ndq', name: 'ナスダック総合' },
    { sym: '^DJI', stooq: '^dji', name: 'ダウ平均' },
    { sym: '^RUT', stooq: null, name: 'ラッセル2000' },
    { sym: '^SOX', stooq: null, name: 'フィラデルフィア半導体' },
  ] },
  { id: 'rates', label: '金利・為替', items: [
    { sym: '^TNX', stooq: '10usy.b', name: '米10年債利回り', unit: '%', diffInPoints: true },
    { sym: 'JPY=X', stooq: 'usdjpy', name: 'ドル円', unit: '円' },
  ] },
  { id: 'commodity', label: '商品', items: [
    { sym: 'CL=F', stooq: 'cl.f', name: 'WTI原油', unit: 'ドル' },
    { sym: 'GC=F', stooq: 'gc.f', name: '金', unit: 'ドル' },
  ] },
];

// 11業種。defensive はディフェンシブ（大きく動いた日か、静かな日の埋め草にだけ特集する）
export const SECTORS = [
  { sym: 'XLK', name: '情報技術' },
  { sym: 'XLC', name: '通信サービス' },
  { sym: 'XLY', name: '一般消費財' },
  { sym: 'XLF', name: '金融' },
  { sym: 'XLI', name: '資本財' },
  { sym: 'XLE', name: 'エネルギー' },
  { sym: 'XLB', name: '素材' },
  { sym: 'XLV', name: 'ヘルスケア', defensive: true },
  { sym: 'XLP', name: '生活必需品', defensive: true },
  { sym: 'XLU', name: '公益', defensive: true },
  { sym: 'XLRE', name: '不動産', defensive: true },
];
