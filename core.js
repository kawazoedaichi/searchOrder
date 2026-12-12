// searchOrder renewal prototype core logic (browser + Node shared)
(function (root) {
  'use strict';
  const R = 6371;
  // 河添フィードバック(2026-12-12 15:36): 保存は複数保存ではなく
  // 「開いたときのデフォルト表示」1つ。初期デフォルトは30分・乗り換え1回・
  // 駅から徒歩1km以内・BO取得日時1年以内。移動手段は車＋公共、雇用形態は
  // 派遣＋紹介予定派遣、バス使う、並び替えは新しい順(現行デフォルト維持)。
  const DEFAULTS = { mode: 'integrated', maxMin: 30, doorToDoor: true, maxTransfers: 1, walkMax: 1000,
    empTypes: ['派遣', '紹介予定派遣'], boPeriod: '1y', useBus: true, sort: 'new' };
  // 河添フィードバック(2026-12-12 15:36): 初期デフォルトは職種=介護、シフト=日勤
  const QUICK_DEFAULTS = { job: '介護', shift: '日勤' };
  // デフォルト表示条件の保存キー(試作専用。本番searchOrderの設定キーと衝突させない)
  const DEFAULT_KEY = 'searchorder_renewal_proto_default_v1';
  // 旧・名前付き複数保存のキー。移行(最初の1件をデフォルトにする)にだけ読む
  const PRESET_KEY = 'searchorder_renewal_proto_presets_v1';
  // デフォルトにできる対象: 移動手段・移動時間・乗り換え回数・駅から徒歩・
  // 雇用形態・BO取得日時(期間)・バスの使用有無・並び替え。
  // 職種・シフト・住所・こだわり・キーワード・都道府県・路線オン/オフ・乗る駅の選択は入れない
  // (路線は2026-12-12に河添が「保存しちゃダメ」と確定。乗る駅は住所に紐づくため対象外)。
  // 移動手段・バスの使用有無は毎回入れる条件(河添指示 2026-12-12 15:40)で対象外
  const COND_FIELDS = ['maxMin', 'doorToDoor', 'maxTransfers', 'walkMax',
    'empTypes', 'boPeriod', 'sort'];
  // 移動手段: integrated=車＋公共 / public=公共(電車＋バス) / car=車。
  // 旧保存データの 'train'(電車のみ)は 'public' に読み替える。
  const MODE_VALUES = ['integrated', 'public', 'car'];
  // BO取得日時の期間選択(今日から自動計算)。'none'=指定なし
  const BO_PERIOD_VALUES = ['3d', '1m', '1y', 'none'];
  const BO_PERIOD_LABELS = { '3d': '3日以内', '1m': '1ヶ月以内', '1y': '1年以内', 'none': '指定なし' };
  // 並び替えの選択肢(画面のセレクトと一致)。旧保存データ・不正値はデフォルトの新しい順。
  const SORT_VALUES = ['new', 'distance', 'billing'];
  const SORT_DEFAULT = 'new';
  const EMP_DEFAULT = ['派遣', '紹介予定派遣'];
  const EMP_ORDER = ['派遣', '紹介予定派遣', '紹介'];
  // BO取得日時の期間 → 開始時刻(その日の0時)。今日基準で自動計算する。
  function boPeriodStartTs(period, now) {
    if (!BO_PERIOD_VALUES.includes(period) || period === 'none') return null;
    const d = new Date(now == null ? Date.now() : now);
    d.setHours(0, 0, 0, 0);
    if (period === '3d') d.setDate(d.getDate() - 2); // 今日を含む3日間
    else if (period === '1m') d.setMonth(d.getMonth() - 1);
    else if (period === '1y') d.setFullYear(d.getFullYear() - 1);
    return d.getTime();
  }
  function haversineKm(aLat, aLng, bLat, bLng) {
    if ([aLat, aLng, bLat, bLng].some(v => v == null || !isFinite(v))) return null;
    const dLat = (bLat - aLat) * Math.PI / 180, dLng = (bLng - aLng) * Math.PI / 180;
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * Math.PI / 180) * Math.cos(bLat * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  }
  function walkMinutes(km) { return km == null ? null : km * 1.35 * 1000 / 80; }
  // Car estimate fallback (when OSRM unavailable): road factor 1.35, speed by distance
  function carEstimate(straightKm) {
    if (straightKm == null || !isFinite(straightKm)) return null;
    const roadKm = straightKm * 1.35;
    const speed = roadKm < 3 ? 22 : roadKm < 10 ? 28 : roadKm < 30 ? 38 : 52;
    return { min: roadKm / speed * 60 + 3, roadKm, estimated: true };
  }
  function normalizeText(s) {
    if (!s) return '';
    return String(s)
      .replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
      .replace(/，/g, ',').replace(/～|〜|~|−|－/g, '~').replace(/：/g, ':')
      .replace(/\s+/g, ' ');
  }
  const num = s => parseInt(String(s).replace(/,/g, ''), 10);
  // --- Max請求 (河添指示 2026-12-12: 時給記載は消し、請求はデータから抽出) ---
  // 事前計算リストは作らず、読み込み時に求人テキスト(billingText/notes/clean)から
  // 請求単価を抽出し、同一施設(施設名+住所)の最大値を Max請求 とする。
  // 給与時給との取り違え防止: 「請求」キーワード以降の同一セグメント内の金額だけを拾う。
  const validBilling = v => v >= 800 && v <= 6000;
  function extractBilling(text) {
    // 改行はセグメント境界として保持する(normalizeTextは空白に潰すため行ごとに適用)
    const t = String(text || '').split('\n').map(l => normalizeText(l)).join('\n').replace(/[¥￥]/g, '');
    if (!t || !t.includes('請求')) return null;
    const kwRe = /請求(単価|時給|金額|額)?/g;
    const values = [], srcs = [];
    let m;
    while ((m = kwRe.exec(t))) {
      // キーワード以降60字をセグメントとし、改行・句点・支払/交通費欄で切る
      let seg = t.slice(m.index + m[0].length, m.index + m[0].length + 60);
      seg = seg.split(/[\n。]|\/\s*支払|支払\s*:|交通費\s*:/)[0];
      const numRe = /([0-9][0-9,]{2,5})\s*円?/g;
      let nm;
      while ((nm = numRe.exec(seg))) {
        if (nm.start > 34) break; // 請求から離れた金額は別項目とみなす
        const before = seg.slice(Math.max(0, nm.start - 8), nm.start);
        if (/万$/.test(before)) continue; // 基本給16万4600円 等の万表記の一部
        if (/基本給|月給|年収|月収/.test(before)) continue;
        const v = num(nm[1]);
        if (validBilling(v)) { values.push(v); srcs.push('請求' + (m[1] || '')); }
      }
    }
    if (!values.length) return null;
    return { values, max: Math.max(...values), srcs: [...new Set(srcs)] };
  }
  // jobs: {facility, fullAddr, billingText|notes|clean}。
  // 各jobに maxBilling(施設内最大値 or null) を付与し、集計を返す。
  function buildMaxBilling(jobs) {
    const byFacility = new Map();
    let jobsExtracted = 0;
    const patternJobs = {};
    for (const j of jobs || []) {
      const b = extractBilling(j.billingText || j.notes || j.clean || '');
      j._billing = b ? b.max : null;
      if (b) {
        jobsExtracted++;
        for (const s of b.srcs) patternJobs[s] = (patternJobs[s] || 0) + 1;
        const key = (j.facility || '') + '|' + (j.fullAddr || '');
        if (!byFacility.has(key) || byFacility.get(key) < b.max) byFacility.set(key, b.max);
      }
    }
    const facilities = new Set((jobs || []).map(j => (j.facility || '') + '|' + (j.fullAddr || '')));
    for (const j of jobs || []) {
      const key = (j.facility || '') + '|' + (j.fullAddr || '');
      j.maxBilling = byFacility.has(key) ? byFacility.get(key) : null;
    }
    const vals = [...byFacility.values()].sort((a, b) => a - b);
    const q = p => vals.length ? vals[Math.min(vals.length - 1, Math.floor(vals.length * p))] : null;
    return {
      jobsExtracted, jobsTotal: (jobs || []).length,
      jobsWithMaxBilling: (jobs || []).filter(j => j.maxBilling != null).length,
      facilitiesExtracted: byFacility.size, facilitiesTotal: facilities.size,
      patternJobs,
      dist: vals.length ? { min: vals[0], p25: q(0.25), median: q(0.5), p75: q(0.75), p95: q(0.95), max: vals[vals.length - 1] } : null,
    };
  }
  function evidence(text, re) {
    const t = normalizeText(text); const m = t.match(re);
    if (!m) return null;
    const i = m.index; return t.slice(Math.max(0, i - 6), i + m[0].length + 10).trim();
  }
  function parseWeekDays(notes, cleanNotes) {
    const t = normalizeText((notes || '') + ' ' + (cleanNotes || ''));
    let m;
    if ((m = t.match(/週\s*([1-7])\s*[~\-]\s*([1-7])\s*日/))) return { lo: +m[1], hi: +m[2], ev: m[0] };
    if ((m = t.match(/週\s*([1-7])\s*日\s*以上/))) return { lo: +m[1], hi: 7, ev: m[0] };
    if ((m = t.match(/週\s*([1-7])\s*日\s*(?:以内|まで)/))) return { lo: 1, hi: +m[1], ev: m[0] };
    if ((m = t.match(/週\s*([1-7])\s*日/))) return { lo: +m[1], hi: +m[1], ev: m[0] };
    if ((m = t.match(/([1-7])\s*日\s*\/\s*週/))) return { lo: +m[1], hi: +m[1], ev: m[0] };
    return null;
  }
  function chipInfo(job) {
    const notes = job.notes || '', clean = job._cleanNotes || '';
    const all = notes + ' ' + clean;
    const shifts = job.shifts || [];
    const carRe = /(?<!自転)(車通勤|マイカー通勤|自家用車通勤)\s*:?\s*(可能|可|OK|ok)|(?<!自転)車\s*OK|駐車場\s*(あり|有|無料|完備)/;
    const carNg = /(?<!自転)(車通勤|マイカー通勤)\s*:?\s*(不可|NG|禁止)/.test(normalizeText(all));
    const week = parseWeekDays(notes, clean);
    const unexpStrict = /未経験\s*(可|可能|OK|ok|歓迎|相談可|でも|者歓迎)|経験不問|無資格\s*(可|OK)/;
    const unexpTemplate = /未経験者も丁寧に指導|未経験の方も丁寧に指導/;
    const unexpNg = /未経験\s*(不可|NG)|経験必須|経験者優遇のみ/.test(normalizeText(all));
    // 准看完全NG(河添 2026-12-12 15:43「准看が完全にNGを省きたい」)。
    // 明示表記がある案件だけを除外対象にする。可能表記・准看請求・看護枠金額は裏付け。
    const junkanNgRe = /正看(護師)?のみ|准看(護師)?(は|が)?(不可|NG|ng|ダメ|だめ|×|✕)|正看(護師)?限定/;
    const junkanOkRe = /准看(護師)?(も)?(可能|可|OK|ok|受け入れ|受入)|准看(護師)?[^0-9]{0,12}[0-9,]{3,5}\s*円|看護枠[^0-9]{0,8}[0-9,]{3,5}\s*円/;
    const junkanNg = junkanNgRe.test(normalizeText(all));
    // 基礎研修受け入れ不可(河添 2026-12-12 15:44)。実務者以上・介護福祉士のみ等の明示だけ除外。
    const kisoNgRe = /実務者(研修)?以上|介護福祉士のみ|初任者(研修)?(は|が)?(不可|NG|ダメ)|基礎研修(は|が)?(不可|NG|ダメ)/;
    const kisoNg = kisoNgRe.test(normalizeText(all));
    return {
      junkan: !junkanNg, junkanNg, junkanEv: evidence(all, junkanNgRe),
      junkanSupport: junkanOkRe.test(normalizeText(all)), junkanSupportEv: evidence(all, junkanOkRe),
      kiso: !kisoNg, kisoNg, kisoEv: evidence(all, kisoNgRe),
      night: shifts.includes('夜勤'),
      dayOnly: shifts.length === 1 && shifts[0] === '日勤',
      car: !carNg && carRe.test(normalizeText(all)),
      carEv: carNg ? null : evidence(all, carRe),
      // 週3日〜 = 週3日以上働ける明記 (hi>=3)。定義はUIに明示。
      week3: !!(week && week.hi >= 3),
      weekEv: week ? week.ev : null, weekLo: week ? week.lo : null, weekHi: week ? week.hi : null,
      unexp: !unexpNg && (unexpStrict.test(normalizeText(all)) || unexpTemplate.test(normalizeText(all))),
      unexpEv: evidence(all, unexpStrict) || evidence(all, unexpTemplate),
      unexpKind: unexpStrict.test(normalizeText(all)) ? '明記' : (unexpTemplate.test(normalizeText(all)) ? '定型文' : null),
    };
  }
  // 路線名の表示・分離(河添指示 2026-12-12 15:40。SUUMO式に事業者名付きで分かる名前)。
  // 同名で別都市の路線が合体している8路線は、駅の都道府県で分ける。
  // station: {pref, lng}。分からない場合は元の名前のまま。
  const LINE_SPLIT = {
    '東西線': { '東京都': '東京メトロ東西線', '千葉県': '東京メトロ東西線', '北海道': '札幌市営地下鉄東西線', '京都府': '京都市営地下鉄東西線', '宮城県': '仙台市地下鉄東西線' },
    '南北線': { '東京都': '東京メトロ南北線', '宮城県': '仙台市地下鉄南北線', '北海道': '札幌市営地下鉄南北線', '大阪府': '北大阪急行南北線' },
    '三田線': { '東京都': '都営三田線', '兵庫県': '神戸電鉄三田線' },
    '長野線': { '長野県': '長野電鉄長野線', '大阪府': '近鉄長野線' },
    '山口線': { '山口県': 'JR山口線', '島根県': 'JR山口線', '埼玉県': '西武山口線', '東京都': '西武山口線' },
    '山田線': { '岩手県': 'JR山田線', '三重県': '近鉄山田線' },
    '城北線': { '愛媛県': '伊予鉄道城北線', '愛知県': '東海交通事業城北線' },
  };
  // 事業者名がないと、どこの線か分からないもの
  const LINE_PREFIX = {
    '神戸線': '阪急神戸線', '宝塚線': '阪急宝塚線', '空港線': '福岡市地下鉄空港線',
    '大阪線': '近鉄大阪線', '名古屋線': '近鉄名古屋線', '橿原線': '近鉄橿原線',
    '南大阪線': '近鉄南大阪線', '粟生線': '神戸電鉄粟生線', '有馬線': '神戸電鉄有馬線',
    '第一期線': '鹿児島市電第一期線', '第二期線': '鹿児島市電第二期線',
    '小田原線': '小田急小田原線', '池袋線': '西武池袋線', '東上本線': '東武東上本線',
    '伊勢崎線': '東武伊勢崎線', '浅草線': '都営浅草線', '大江戸線': '都営大江戸線',
    '丸ノ内線': '東京メトロ丸ノ内線', '有楽町線': '東京メトロ有楽町線',
    '副都心線': '東京メトロ副都心線', '半蔵門線': '東京メトロ半蔵門線',
    '千代田線': '東京メトロ千代田線', '日比谷線': '東京メトロ日比谷線',
    '銀座線': '東京メトロ銀座線', '御堂筋線': '大阪メトロ御堂筋線',
    '谷町線': '大阪メトロ谷町線', '四つ橋線': '大阪メトロ四つ橋線',
    '千日前線': '大阪メトロ千日前線', '堺筋線': '大阪メトロ堺筋線',
    '長堀鶴見緑地線': '大阪メトロ長堀鶴見緑地線', '今里筋線': '大阪メトロ今里筋線',
  };
  function lineDisplayName(line, station) {
    if (!line || line === '__walk') return line;
    if (line === '中央線') {
      const pref = station && station.pref;
      if (pref === '大阪府') return '大阪メトロ中央線';
      if (pref === '岐阜県' || pref === '愛知県') return 'JR中央本線';
      if (pref === '長野県' && station.lng != null && station.lng < 137.9) return 'JR中央本線';
      return 'JR中央線';
    }
    const split = LINE_SPLIT[line];
    if (split && station && split[station.pref]) return split[station.pref];
    return LINE_PREFIX[line] || line;
  }
  // stations.json + rail_graph.json から、表示名で分離したグラフを作る。
  // 合体路線の別都市どうしを結ぶ誤った辺は、両端の表示名が違うため落とす。
  function buildLineGraph(stations, graph) {
    const stationLines = (stations || []).map(st =>
      [...new Set((st.lines || []).map(l => lineDisplayName(l, st)))]);
    const adj = (stations || []).map(() => []);
    const lineSet = new Set();
    for (const [a, b, li, min] of (graph && graph.edges) || []) {
      if (li < 0) { adj[a].push({ to: b, min, line: '__walk' }); adj[b].push({ to: a, min, line: '__walk' }); continue; }
      const raw = graph.lines[li];
      const la = lineDisplayName(raw, stations[a]), lb = lineDisplayName(raw, stations[b]);
      if (la !== lb) continue; // 別都市の同名路線どうしの誤接続
      lineSet.add(la);
      adj[a].push({ to: b, min, line: la }); adj[b].push({ to: a, min, line: la });
    }
    return { adj, stationLines, lines: [...lineSet].sort((x, y) => x.localeCompare(y, 'ja')) };
  }
  // Dijkstra over (station,line) states; keeps transfer count per state.
  // adj: array per station of {to,min,line} line='__walk' for walking transfer.
  // starts: [{i, cost}]  opts: {maxMin, baseLat,baseLng, stations, maxKm}
  function dijkstra(adj, starts, opts = {}) {
    const n = adj.length, maxMin = opts.maxMin ?? 240;
    const disabled = opts.disabledLines ? new Set(opts.disabledLines) : null;
    const dist = new Map(); // key -> {cost, transfers, parent, node, line, origin}
    const heap = [];
    const push = e => { heap.push(e); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (heap[p].cost <= heap[i].cost) break;[heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
    const pop = () => { const t = heap[0], l = heap.pop(); if (heap.length) { heap[0] = l; let i = 0; for (;;) { let m = i; const a = 2 * i + 1, b = a + 1; if (a < heap.length && heap[a].cost < heap[m].cost) m = a; if (b < heap.length && heap[b].cost < heap[m].cost) m = b; if (m === i) break;[heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return t; };
    const relax = (node, line, cost, transfers, parent, origin) => {
      if (cost > maxMin) return;
      const k = node + '|' + line, cur = dist.get(k);
      if (cur && (cur.cost < cost - 1e-9 || (Math.abs(cur.cost - cost) <= 1e-9 && cur.transfers <= transfers))) return;
      const e = { node, line, cost, transfers, parent, origin, key: k };
      dist.set(k, e); push(e);
    };
    for (const s of starts) {
      // start on foot state; boarding first line is not a transfer
      relax(s.i, '__walk', s.cost, 0, null, s.i);
      for (const l of (opts.stationLines ? opts.stationLines[s.i] || [] : [])) if (!disabled || !disabled.has(l)) relax(s.i, l, s.cost, 0, null, s.i);
    }
    while (heap.length) {
      const cur = pop();
      const best = dist.get(cur.key);
      if (!best || best.cost < cur.cost - 1e-9) continue;
      for (const e of adj[cur.node] || []) {
        if (disabled && e.line !== '__walk' && disabled.has(e.line)) continue; // 使わない路線は乗らない
        if (opts.stations && opts.baseLat != null && (opts.maxKm ?? 200) > 0) {
          const d = haversineKm(opts.baseLat, opts.baseLng, opts.stations[e.to].lat, opts.stations[e.to].lng);
          if (d != null && d > (opts.maxKm ?? 200)) continue;
        }
        let nc, nl, nt = cur.transfers;
        if (e.line === '__walk') { nc = cur.cost + e.min; nl = '__walk'; }
        else if (cur.line === '__walk') {
          // boarding after walking: transfer only if we already rode (parent chain had rail) -> track via transfers flag on state
          nc = cur.cost + e.min; nl = e.line; nt = cur.transfers + (cur.rode ? 1 : 0);
        } else if (cur.line === e.line) { nc = cur.cost + e.min; nl = e.line; }
        else { nc = cur.cost + 5 + e.min; nl = e.line; nt = cur.transfers + 1; }
        const k = e.to + '|' + nl, ex = dist.get(k);
        const rode = cur.rode || e.line !== '__walk';
        if (!ex || nc < ex.cost - 1e-9 || (Math.abs(nc - ex.cost) <= 1e-9 && nt < ex.transfers)) {
          const ne = { node: e.to, line: nl, cost: nc, transfers: nt, parent: cur.key, origin: cur.origin, key: k, rode };
          if (nc <= maxMin) { dist.set(k, ne); push(ne); }
        }
      }
      // same-station line change
      if (cur.line !== '__walk' && opts.stationLines) {
        for (const l2 of opts.stationLines[cur.node] || []) {
          if (l2 === cur.line) continue;
          if (disabled && disabled.has(l2)) continue;
          const nc = cur.cost + 5, nt = cur.transfers + 1, k = cur.node + '|' + l2, ex = dist.get(k);
          if (nc <= maxMin && (!ex || nc < ex.cost - 1e-9 || (Math.abs(nc - ex.cost) <= 1e-9 && nt < ex.transfers))) {
            const ne = { node: cur.node, line: l2, cost: nc, transfers: nt, parent: cur.key, origin: cur.origin, key: k, rode: true };
            dist.set(k, ne); push(ne);
          }
        }
      }
    }
    // best per station
    const ride = new Array(n).fill(null);
    for (const e of dist.values()) {
      if (!ride[e.node] || e.cost < ride[e.node].cost - 1e-9 || (Math.abs(e.cost - ride[e.node].cost) <= 1e-9 && e.transfers < ride[e.node].transfers)) ride[e.node] = e;
    }
    return { ride, dist };
  }
  function routeText(result, stationIdx, stations) {
    const e = result.ride[stationIdx]; if (!e) return null;
    const states = []; let k = e.key, guard = 0;
    while (k && guard++ < 500) { const s = result.dist.get(k); if (!s) break; states.push(s); k = s.parent; }
    states.reverse();
    // 路線ごとの区間に分けて「路線名 始点駅→終点駅」で出す(河添指示 2026-12-12 15:40)
    const segs = [];
    let cur = null, prevNode = null;
    for (const st of states) {
      if (!cur || cur.line !== st.line) {
        if (cur) segs.push(cur);
        // 乗り換え・乗車の始点は直前の駅(状態が次の駅から始まるため)
        cur = { line: st.line, from: prevNode == null ? st.node : prevNode, to: st.node };
      } else cur.to = st.node;
      prevNode = st.node;
    }
    if (cur) segs.push(cur);
    const parts = segs
      .filter(sg => sg.line !== '__walk' || sg.from !== sg.to)
      .map(sg => {
        const from = stations[sg.from].name + '駅', to = stations[sg.to].name + '駅';
        if (sg.line === '__walk') return from === to ? from : `${from}→${to} 徒歩`;
        return from === to ? `${sg.line} ${from}` : `${sg.line} ${from}→${to}`;
      });
    return { text: parts.join('、'), transfers: e.transfers };
  }
  // Bus warning classification: unrecorded vs low frequency
  function busStatus(bus) {
    if (!bus || bus.distM == null) return { kind: 'unrecorded', label: 'バスデータ未収録（1km内に収録停留所なし）', warn: false, danger: false };
    if (bus.count9 == null) return { kind: 'unrecorded', label: 'バス本数データなし', warn: false, danger: false };
    if (bus.count9 < 3) return { kind: 'low', label: `⚠ 要確認：9時台${bus.count9}本（3本未満）`, warn: true, danger: true };
    return { kind: 'ok', label: `9時台${bus.count9}本`, warn: false, danger: false };
  }
  // Bus arrival estimate: only when base stop and facility stop share a route key.
  function busEstimate(baseStops, job) {
    if (!job.bus || job.bus.distM == null || !baseStops || !baseStops.length) return null;
    const jobRoutes = new Set(job.bus.routes || []);
    let best = null;
    for (const bs of baseStops) {
      const shared = (bs.routes || []).filter(r => jobRoutes.has(r));
      if (!shared.length) continue;
      const rideKm = haversineKm(bs.lat, bs.lng, job.lat, job.lng);
      if (rideKm == null) continue;
      const wait = job.bus.count9 > 0 ? Math.min(30, 60 / job.bus.count9 / 2) : 30;
      const homeWalkMin = walkMinutes(bs.distM / 1000);
      const facilityWalkMin = walkMinutes(job.bus.distM / 1000);
      const rideMin = wait + rideKm * 1.3 / 18 * 60; // 待ち＋乗車(徒歩を除く)
      const min = homeWalkMin + rideMin + facilityWalkMin;
      if (!best || min < best.min) best = { min, rideMin, homeWalkMin, facilityWalkMin, route: shared[0], wait };
    }
    return best;
  }
  // Reachability decision per mode. arrival: {car,train,bus} each null or {min,...}
  // 公共(public)=電車＋バス、車＋公共(integrated)=車＋電車＋バス(河添指示 2026-12-12 15:36)。
  // useBus=false の時はバスを到達手段に入れない。旧モード名 'train' は public 扱い。
  // ドアドア計測(河添指示 2026-12-12 17:03): ON=自宅から施設まで全部
  // (徒歩＋乗車＋乗り換え＋徒歩)。現行判定はもともとこの合計だったため初期値はON。
  // OFF=駅から駅(乗車＋乗り換えのみ。両端の徒歩を除く)。車はそのままドアドア。
  function effectiveMinutes(x, doorToDoor = true) {
    if (!x) return null;
    return doorToDoor ? x.min : (x.rideMin ?? x.min);
  }
  function reachable(arrival, mode, maxMin, maxTransfers, useBus = true, doorToDoor = true) {
    const trainOk = arrival.train && effectiveMinutes(arrival.train, doorToDoor) <= maxMin && (maxTransfers == null || arrival.train.transfers <= maxTransfers);
    const carOk = arrival.car && arrival.car.min <= maxMin;
    const busOk = useBus && arrival.bus && effectiveMinutes(arrival.bus, doorToDoor) <= maxMin;
    if (mode === 'public' || mode === 'train') return !!(trainOk || busOk);
    if (mode === 'car') return !!carOk;
    return !!(carOk || trainOk || busOk); // integrated = 車＋公共
  }
  function fastest(arrival, mode, useBus = true, doorToDoor = true) {
    const cands = [];
    if (mode !== 'public' && mode !== 'train' && arrival.car) cands.push({ kind: 'car', min: arrival.car.min });
    if (mode !== 'car' && arrival.train) cands.push({ kind: 'train', min: effectiveMinutes(arrival.train, doorToDoor) });
    if (mode !== 'car' && useBus && arrival.bus) cands.push({ kind: 'bus', min: effectiveMinutes(arrival.bus, doorToDoor) });
    if (!cands.length) return null;
    return cands.sort((a, b) => a.min - b.min)[0];
  }
  function sortJobs(list, sortKey) {
    const arr = [...list];
    const inf = 1e18;
    if (sortKey === 'billing') arr.sort((a, b) => ((b.maxBilling ?? -1) - (a.maxBilling ?? -1)) || (b.ts - a.ts));
    else if (sortKey === 'station') arr.sort((a, b) => ((a.nearM ?? inf) - (b.nearM ?? inf)) || (b.ts - a.ts));
    else if (sortKey === 'arrival') arr.sort((a, b) => ((a._fast?.min ?? inf) - (b._fast?.min ?? inf)) || (b.ts - a.ts));
    else arr.sort((a, b) => b.ts - a.ts);
    return arr;
  }
  // 詳細検索で適用中の条件数（閉じていても分かる表示用）。
  // デフォルトの乗り換え1回までも「適用中」として数える。
  function countDetailApplied(c) {
    let n = 0;
    if (c.maxTransfers != null) n++;
    if (c.walkMax != null) n++;
    n += (c.kodawari ? c.kodawari.size : 0) + (c.shifts ? c.shifts.size : 0);
    if (c.pref) n++; if (c.job) n++; if (c.emp) n++; if (c.kw) n++;
    n += c.disabledLines ? c.disabledLines.size : 0;
    return n;
  }
  // --- サジェスト ---
  // 駅名サジェスト: 前方一致優先→部分一致、短い名前優先。stations.json(9,048駅)対象。
  function suggestStations(stations, query, limit = 6) {
    const q = String(query || '').trim().replace(/駅$/, '').replace(/\s+/g, '');
    if (!q) return [];
    const pre = [], part = [];
    stations.forEach((s, i) => {
      if (s.name.startsWith(q)) pre.push({ index: i, name: s.name, pref: s.pref, lines: s.lines || [], match: 'prefix' });
      else if (s.name.includes(q)) part.push({ index: i, name: s.name, pref: s.pref, lines: s.lines || [], match: 'partial' });
    });
    const byLen = (a, b) => a.name.length - b.name.length || a.index - b.index;
    // 同名・同都道府県の駅(事業者違いで複数レコード)を1件にまとめ、路線を合算
    const merged = [], seen = new Map();
    for (const s of [...pre.sort(byLen), ...part.sort(byLen)]) {
      const k = s.name + '|' + s.pref, cur = seen.get(k);
      if (cur) { for (const l of s.lines) if (!cur.lines.includes(l)) cur.lines.push(l); }
      else { const c = { ...s, lines: [...s.lines] }; seen.set(k, c); merged.push(c); }
    }
    return merged.slice(0, limit);
  }
  // 住所サジェスト用インデックス: 求人の勤務地住所を都道府県+市区町村+町名で集約し、
  // 座標は該当求人の重心。GSI APIは実測約1.9秒でサジェストには遅く、オフラインでも
  // 動くローカル方式を採用(候補なし時のみGSIへフォールバック)。
  function buildAddressIndex(jobs) {
    const map = new Map();
    for (const j of jobs) {
      if (!j.pref || !j.city || j.lat == null || j.lng == null) continue;
      let rest = (j.fullAddr || '').startsWith(j.pref + j.city) ? j.fullAddr.slice(j.pref.length + j.city.length) : '';
      const town = rest.replace(/[0-9０-９].*$/, '').replace(/[-－ー][0-9０-９].*$/, '').trim();
      const label = j.pref + j.city + town;
      const cur = map.get(label);
      if (cur) { cur.latSum += j.lat; cur.lngSum += j.lng; cur.count++; }
      else map.set(label, { label, pref: j.pref, city: j.city, town, latSum: j.lat, lngSum: j.lng, count: 1 });
    }
    return [...map.values()].map(e => ({ label: e.label, pref: e.pref, city: e.city, town: e.town,
      lat: e.latSum / e.count, lng: e.lngSum / e.count, count: e.count }));
  }
  function suggestAddresses(index, query, limit = 4) {
    const q = String(query || '').trim().replace(/\s+/g, '');
    if (!q) return [];
    const pre = [], part = [];
    for (const e of index) {
      const bare = e.city + e.town; // 都道府県を省いた入力でも当たるように
      // 県名だけの前方一致(例:「千葉」で千葉県全域)は誤候補になるため除く
      if (bare.startsWith(q) || (e.label.startsWith(q) && q.length > e.pref.length)) pre.push(e);
      else if (e.label.includes(q)) part.push(e);
    }
    const byCount = (a, b) => b.count - a.count;
    return [...pre.sort(byCount), ...part.sort(byCount)].slice(0, limit)
      .map(e => ({ ...e, match: pre.includes(e) ? 'prefix' : 'partial' }));
  }
  // --- デフォルト表示条件(1つだけ。河添指示 2026-12-12 15:36) ---
  // 旧保存データ(名前付き複数保存・日付範囲・電車のみ等)も読めるよう読み替える。
  // 雇用形態は「全部OFF(空)」も有効な値なので、未設定(undefined)と区別する。
  function condSnapshot(cond, now) {
    cond = cond || {};
    const emp = cond.empTypes == null ? EMP_DEFAULT : [...cond.empTypes];
    let boPeriod = cond.boPeriod;
    if (!BO_PERIOD_VALUES.includes(boPeriod)) {
      // 旧データの日付範囲から期間へ読み替え(意味を大きく変えない近似)
      const date = v => (/^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : '');
      const ds = date(cond.dateStart);
      if (!ds) boPeriod = 'none';
      else {
        const ageDays = ((now == null ? Date.now() : now) - new Date(ds + 'T00:00:00').getTime()) / 86400000;
        boPeriod = ageDays <= 3 ? '3d' : ageDays <= 31 ? '1m' : ageDays <= 366 ? '1y' : 'none';
      }
    }
    return {
      maxMin: cond.maxMin == null ? DEFAULTS.maxMin : cond.maxMin,
      doorToDoor: cond.doorToDoor == null ? true : !!cond.doorToDoor, // 旧保存データは現行判定=ドアドア
      maxTransfers: cond.maxTransfers ?? null, walkMax: cond.walkMax ?? null,
      empTypes: EMP_ORDER.filter(e => emp.includes(e)),
      boPeriod,
      sort: SORT_VALUES.includes(cond.sort) ? cond.sort : SORT_DEFAULT,
    };
  }
  function condEquals(a, b) {
    if (!a || !b) return false;
    const sa = condSnapshot(a), sb = condSnapshot(b);
    return COND_FIELDS.every(f => JSON.stringify(sa[f]) === JSON.stringify(sb[f]));
  }
  // storage: localStorage互換 {getItem,setItem}。テストではモックを渡す。
  // 戻り値 {cond, source} source: 'saved'|'migrated'|'factory'
  function loadDefaultCond(storage) {
    try {
      const raw = storage.getItem(DEFAULT_KEY);
      if (raw) return { cond: condSnapshot(JSON.parse(raw)), source: 'saved' };
    } catch (e) { /* 壊れていたら移行・初期値へ */ }
    try {
      const arr = JSON.parse(storage.getItem(PRESET_KEY) || '[]');
      if (Array.isArray(arr) && arr.length && arr[0] && arr[0].cond) {
        const cond = condSnapshot(arr[0].cond); // 最初の1件をデフォルトとして引き継ぐ
        storage.setItem(DEFAULT_KEY, JSON.stringify(cond));
        return { cond, source: 'migrated' };
      }
    } catch (e) { /* 移行できなければ初期値 */ }
    return { cond: condSnapshot(DEFAULTS), source: 'factory' };
  }
  function saveDefaultCond(storage, cond) {
    const snap = condSnapshot(cond);
    storage.setItem(DEFAULT_KEY, JSON.stringify(snap));
    return snap;
  }
  // デフォルトを初期化する(河添指示 2026-12-12 16:56): 保存済みデフォルトを消去し
  // 工場出荷時の初期値に戻す。旧・複数保存キーも消さないと次回読み込みで
  // 移行が再発するため、両キーを消す。戻り値は初期値の条件。
  function resetDefaultCond(storage) {
    if (storage && storage.removeItem) {
      storage.removeItem(DEFAULT_KEY);
      storage.removeItem(PRESET_KEY);
    }
    return condSnapshot(DEFAULTS);
  }

  // --- コピー出力: 本番searchOrderの形式に合わせる(河添指示 2026-12-12) ---
  // 本番形式を土台に、河添指示(2026-12-12)で施設形態の行は載せない。
  // ヘッダー「📋 案件候補のご案内」→ ■ N. 施設名 / エリア：住所
  //       / 勤務時間：シフト (時間) / 備考：(・アクセス + 求職者向け条件) / ――― → 返信テンプレート。
  // 試作の追加要素の置き場所: 乗り換え回数=アクセス行内、バス要確認とMax請求=備考の先頭側。
  // 時給に関する行・注記は入れない(本番の時給相場注記も試作では出さない)。
  const FMT_KEY = 'searchorder_renewal_proto_fmt_v1';
  const FMT_PROD_KEY = 'so_fmt_settings'; // 本番searchOrderのコピー文設定。既存設定を引き継ぐ
  const FMT_DEFAULTS = { access: true, workTime: true, notes: true, template: true };
  function loadFmtSettings(storage) {
    const s = { ...FMT_DEFAULTS };
    try { Object.assign(s, JSON.parse(storage.getItem(FMT_KEY) || storage.getItem(FMT_PROD_KEY) || '{}')); } catch (e) {}
    for (const k of Object.keys(FMT_DEFAULTS)) s[k] = !!s[k];
    return s;
  }
  function saveFmtSettings(storage, settings) {
    const s = {};
    for (const k of Object.keys(FMT_DEFAULTS)) s[k] = !!settings[k];
    storage.setItem(FMT_KEY, JSON.stringify(s));
    try { const prod = JSON.parse(storage.getItem(FMT_PROD_KEY) || '{}'); storage.setItem(FMT_PROD_KEY, JSON.stringify({ ...prod, ...s })); } catch (e) {}
    return s;
  }
  // 以下3関数は本番searchOrderから移植(形式を本番に合わせるため)
  function formatCompactTimeStr(str) {
    return String(str).replace(/\b(\d{1,2})(\d{2})\s*[-－〜～]\s*(\d{1,2})(\d{2})\b/g, '$1:$2〜$3:$4');
  }
  function sanitizeCandidatePhrase(text) {
    if (!text) return '';
    let s = String(text)
      .replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
      .replace(/ＯＫ|ｏｋ/gi, 'OK');
    const internalNgPattern = /(単価|請求|マージン|紹介料|手数料|粗利|担当者|営業|年齢制限|\d{2}歳(?:まで|以下|以上|前後)|平均介護度|介護度\s*\d|顔合わせ|職場見学|面接|書類選考|履歴書|職務経歴書|競合|他社|成約|決定|派遣先|指揮命令|抵触日|掛け率|キックバック|クレーム|退職|離職|穴埋め|欠員|増員|急募)/;
    if (internalNgPattern.test(s)) return '';
    s = s
      .replace(/正看\s*OK/g, '正看護師').replace(/准看\s*OK/g, '准看護師')
      .replace(/初任者\s*OK/g, '初任者研修').replace(/実務者\s*OK/g, '実務者研修')
      .replace(/介福\s*OK/g, '介護福祉士').replace(/無資格\s*OK/g, '無資格相談可')
      .replace(/未経験\s*OK/g, '未経験相談可').replace(/ブランク\s*OK/g, 'ブランク相談可')
      .replace(/扶養内\s*OK/g, '扶養内相談可')
      .replace(/Wワーク\s*OK|ダブルワーク\s*OK/gi, 'Wワーク相談可')
      .replace(/車通勤\s*OK|車\s*OK/g, '車通勤可').replace(/バイク\s*OK/g, 'バイク通勤可')
      .replace(/自転車\s*OK/g, '自転車通勤可').replace(/固定\s*OK/g, '固定相談可')
      .replace(/相談\s*OK/g, '相談可')
      .replace(/OK[！!。、・\s]*/g, '')
      .replace(/[（(]\s*[)）]/g, '')
      .trim();
    s = formatCompactTimeStr(s);
    if (!s || /^[-・、。:：\s/／]+$/.test(s)) return '';
    return s;
  }
  function extractCandidateNotes(rawNotes) {
    if (!rawNotes) return '';
    // 時給に関する行はコピー文に入れない(河添指示)。請求行も備考からは除く(Max請求は別行)。
    const raw = String(rawNotes).split(/[\n\r]+/)
      .filter(l => !/時給|請求/.test(l)).join('\n').trim();
    if (!raw) return '';
    const allowedHeaders = ['必要な資格', '経験要件', '就業日数', '就業曜日', 'シフト詳細', '曜日固定可否', '勤務時間', 'その他備考'];
    const headerMap = new Map();
    if (raw.includes('【')) {
      for (const part of raw.split(/(?=【[^】]+】)/)) {
        const m = part.match(/^【([^】]+)】\s*([\s\S]*)$/);
        if (!m) continue;
        const header = m[1].trim();
        const body = m[2].replace(/\n---\n/g, '\n').trim();
        if (!body || !allowedHeaders.includes(header)) continue;
        const lines = body.split(/[\n\r]+/).map(l => sanitizeCandidatePhrase(l)).filter(Boolean);
        if (!lines.length) continue;
        if (!headerMap.has(header)) headerMap.set(header, new Set());
        lines.forEach(l => headerMap.get(header).add(l));
      }
    }
    const extractedItems = [];
    for (const h of allowedHeaders) {
      if (headerMap.has(h) && headerMap.get(h).size > 0)
        extractedItems.push(`・${h}：${Array.from(headerMap.get(h)).join(' / ')}`);
    }
    const freeLines = raw.replace(/【[^】]+】[\s\S]*?(?=【|$)/g, '').split(/[\n\r]+/);
    const candidateKeywordPattern = /(資格|初任者|実務者|介護福祉士|介福|正看護|准看護|正看|准看|ヘルパー|無資格|経験|未経験|ブランク|週\s*[1-7１-７]|シフト|曜日|固定|土日|休日|休み|勤務時間|\d{1,2}[:：]\d{2}|\d{3,4}\s*[-－〜～]\s*\d{3,4}|早番|早出|日勤|遅番|遅出|夜勤|休憩|残業|交通費|車通勤|マイカー|駐車場|バイク|自転車|駅|徒歩|制服|食事|扶養|ユニット|従来|フロア)/;
    const seenFree = new Set();
    for (const line of freeLines) {
      const trimmed = line.replace(/^[・•●■◆\-*\s]+/, '').trim();
      if (!trimmed || !candidateKeywordPattern.test(trimmed)) continue;
      const cleaned = sanitizeCandidatePhrase(trimmed);
      if (cleaned && !seenFree.has(cleaned)) { seenFree.add(cleaned); extractedItems.push(`・${cleaned}`); }
    }
    return extractedItems.join('\n');
  }
  const FACILITY_TYPE_CATEGORIES = [
    '介護老人福祉施設', '介護老人保健施設', '有料老人ホーム', '認知症対応型共同生活介護',
    'サービス付き高齢者向け住宅', '通所介護・通所リハビリテーション',
    '短期入所生活介護・短期入所療養介護', '訪問看護・訪問介護', '病院・介護医療院',
    '小規模多機能型居宅介護', '保育園', 'その他'
  ];
  // 詳細検索チップ用。略称を使わず正式名で分類する。
  // 河添指示(2026-12-12 14:01): 複数の施設形態に当てはまる案件は全部タグ付けする。
  // 例:「特定施設入居者生活介護 有料老人ホーム：サービス付き高齢者向け住宅」
  //     → ['有料老人ホーム', 'サービス付き高齢者向け住宅'](種別名に出てくる順)
  // 河添指示(2026-12-12): 訪問看護と訪問介護は1つのチップに混ぜてよい。
  const FACILITY_TYPE_MATCHERS = [
    ['介護老人福祉施設', ['介護老人福祉施設', '特養']],
    ['介護老人保健施設', ['介護老人保健施設', '老健']],
    ['有料老人ホーム', ['有料老人ホーム']],
    ['認知症対応型共同生活介護', ['認知症対応型共同生活介護', 'グループホーム']],
    ['サービス付き高齢者向け住宅', ['サービス付き高齢者', 'サ高住']],
    ['通所介護・通所リハビリテーション', ['通所介護', '通所リハビリ']],
    ['短期入所生活介護・短期入所療養介護', ['短期入所']],
    ['訪問看護・訪問介護', ['訪問介護', '訪問看護']],
    ['病院・介護医療院', ['一般', '病院', '介護医療院']],
    ['小規模多機能型居宅介護', ['小規模多機能']],
    ['保育園', [/保育/, /認定こども園/, /幼稚園/, /ベビーホテル/]]
  ];
  function facilityTypeCategories(rawType) {
    const t = String(rawType || '');
    const hits = [];
    FACILITY_TYPE_MATCHERS.forEach(([cat, patterns], order) => {
      let at = -1;
      for (const pat of patterns) {
        const i = pat instanceof RegExp ? t.search(pat) : t.indexOf(pat);
        if (i >= 0 && (at < 0 || i < at)) at = i;
      }
      if (at >= 0) hits.push({ cat, at, order });
    });
    if (!hits.length) return ['その他'];
    hits.sort((a, b) => a.at - b.at || a.order - b.order);
    return hits.map(h => h.cat);
  }
  // 互換用: 先頭のカテゴリだけ返す。新規コードは facilityTypeCategories を使う。
  function facilityTypeCategory(rawType) {
    return facilityTypeCategories(rawType)[0];
  }
  // 絞り込み判定: 含む条件は「どれか1つでも一致すれば対象」、
  // 除く条件は「そのカテゴリを含むものを除く」。
  function matchesFacilityTypes(rawTypeOrCats, included, excluded) {
    const cats = Array.isArray(rawTypeOrCats) ? rawTypeOrCats : facilityTypeCategories(rawTypeOrCats);
    const inc = included instanceof Set ? included : new Set(included || []);
    const exc = excluded instanceof Set ? excluded : new Set(excluded || []);
    if (inc.size && !cats.some(c => inc.has(c))) return false;
    if (exc.size && cats.some(c => exc.has(c))) return false;
    return true;
  }
  // カテゴリ別件数(延べ)。複数タグの案件は当てはまる全部のカテゴリで数えるため、
  // 合計(totalTags)は案件数(jobCount)を超えることがある。
  function facilityTypeCounts(jobs) {
    const counts = {};
    let totalTags = 0, multiCount = 0;
    for (const j of jobs || []) {
      const cats = facilityTypeCategories(j && j.ftype);
      if (cats.length > 1) multiCount++;
      for (const c of cats) { counts[c] = (counts[c] || 0) + 1; totalTags++; }
    }
    return { counts, totalTags, jobCount: (jobs || []).length, multiCount };
  }
  function extractWorkHoursSummary(notes, shifts) {
    const shiftStr = (shifts && shifts.length > 0) ? shifts.join('・') : '日勤';
    const clean = String(notes || '').split(/[\n\r]+/).filter(l => !/時給|請求/.test(l)).join('\n');
    if (!clean) return `${shiftStr} (${shiftStr})`;
    const normNotes = formatCompactTimeStr(clean.replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0)));
    const timeMatches = normNotes.match(/(?:早番|早出|日勤|遅番|遅出|夜勤)?[：:・\s]*\d{1,2}[:：時]\d{0,2}\s*[〜～\-－ー]\s*(?:翌)?\d{1,2}[:：時]\d{0,2}/g);
    if (timeMatches && timeMatches.length > 0) {
      const cleaned = Array.from(new Set(timeMatches.map(s => s.trim()))).slice(0, 3).join(' / ');
      return `${shiftStr} (${cleaned})`;
    }
    return `${shiftStr} (${shiftStr})`;
  }
  // items: [{job, accessLine, busLine}] accessLine/busLine は画面側で到達計算から作る。
  // fmt: {access, workTime, notes, template}(本番の要素設定。時給相場の注記は試作では出さない)
  function buildCopyText(items, fmt) {
    const f = { ...FMT_DEFAULTS, ...(fmt || {}) };
    const header = '📋 案件候補のご案内\n\n';
    const body = (items || []).map(({ job: j, accessLine, busLine }, idx) => {
      const pref = j.pref || '', city = j.city || '';
      let addr = j.address || '';
      if (!addr && j.fullAddr) { // fullAddrしか無い場合は都道府県・市区町村を剥がす(本番と同じ手順)
        addr = j.fullAddr;
        if (pref && addr.startsWith(pref)) addr = addr.slice(pref.length);
        if (city && addr.startsWith(city)) addr = addr.slice(city.length);
        const normCity = city.replace(/ヶ/g, 'ケ'), normAddr = addr.replace(/ヶ/g, 'ケ');
        if (normCity && normAddr.startsWith(normCity)) addr = addr.slice(normCity.length);
      }
      const area = `${pref}${city}${addr}`;
      const workTime = extractWorkHoursSummary(j.clean, j.shifts);
      const cleanNotes = f.notes ? extractCandidateNotes(j.clean) : '';
      const notesParts = [];
      if (f.access) {
        if (accessLine) notesParts.push('・' + accessLine);
        if (busLine) notesParts.push('・' + busLine);
        if (j.maxBilling) notesParts.push(`・Max請求：${j.maxBilling.toLocaleString()}円（可能性あり）`);
      }
      if (cleanNotes) notesParts.push(cleanNotes);
      const notesLine = notesParts.length ? `\n備考：\n${notesParts.join('\n')}` : '';
      const workLine = f.workTime ? `\n勤務時間：${workTime}` : '';
      return `■ ${idx + 1}. ${j.facility || '施設名未設定'}\nエリア：${area || '住所未設定'}${workLine}${notesLine}\n―――`;
    }).join('\n\n');
    const templatePart = f.template ? '※勤務時間やシフトは直近のオーダー内容です。ご状況に合わせて相談・調整も可能ですのでお気軽にどうぞ！\n\n気になる案件がございましたら下記をご返信ください📩\n\n【ご返信テンプレート】\n気になる案件番号：\n提案NGの案件番号：\n見学希望日：\n\n※応募者多数のため、2〜3件以上エントリーがおすすめです！' : '';
    const footer = templatePart ? '\n\n' + templatePart : '';
    return header + body + footer;
  }

  // --- 本番データ変換(案A: jobs_p0〜p7を直接読んでブラウザ内で変換) ---
  // build_data.js / build_bus.py の施設側処理を移植したもの。
  // raw: 本番jobs_p*.jsonの結合配列。opts: {stations, facilityStations, addressFix, busStops}
  //   addressFix: {"施設名|住所": [lat,lng]} 住所自動修正350件分
  //   busStops: data/bus_stops.json {routeKeys, stops:[[lat,lng,count9,routeIds,name?],...]}
  function billingTextOf(job) {
    const src = [job.notes, job._cleanNotes].filter(Boolean).join('\n');
    const parts = [];
    for (let bi = src.indexOf('請求'); bi >= 0; bi = src.indexOf('請求', bi + 2))
      parts.push(src.slice(Math.max(0, bi - 6), bi + 70));
    return parts.join('\n').slice(0, 600) || undefined;
  }
  function gridIndex(points, cell) {
    const grid = new Map();
    points.forEach((p, i) => {
      const k = Math.floor(p.lat / cell) + ',' + Math.floor(p.lng / cell);
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(i);
    });
    return grid;
  }
  function convertJobs(raw, opts) {
    opts = opts || {};
    const stations = opts.stations || [];
    const facByAddr = (opts.facilityStations && opts.facilityStations.byAddr) || {};
    const fix = opts.addressFix || {};
    const stops = (opts.busStops && opts.busStops.stops) || [];
    const chipCounts = { night: 0, dayOnly: 0, car: 0, week3: 0, unexp: 0, unexpStrict: 0, junkanNg: 0, kisoNg: 0 };
    let fixed = 0;
    const jobs = (raw || []).map(j => {
      let lat = j.lat, lng = j.lng, addrFixed = false;
      const f = fix[(j.facility || '') + '|' + (j._fullAddr || '')];
      if (f) { lat = f[0]; lng = f[1]; addrFixed = true; fixed++; }
      const chips = chipInfo(j);
      if (chips.night) chipCounts.night++;
      if (chips.dayOnly) chipCounts.dayOnly++;
      if (chips.car) chipCounts.car++;
      if (chips.week3) chipCounts.week3++;
      if (chips.unexp) chipCounts.unexp++;
      if (chips.unexpKind === '明記') chipCounts.unexpStrict++;
      if (chips.junkanNg) chipCounts.junkanNg++;
      if (chips.kisoNg) chipCounts.kisoNg++;
      let near = null;
      const entry = facByAddr[j._fullAddr];
      if (entry && entry.st && entry.st.length && !addrFixed) near = entry.st.map(([i, m]) => [i, m]);
      return {
        id: j.id, facility: j.facility, pref: j.pref, city: j.city, address: j.address,
        fullAddr: j._fullAddr, emp: j.empType, job: j.jobType, ftype: j.facilityType,
        shifts: j.shifts, ts: j.timestamp, date: j._boDateText || j.date,
        lat, lng, addrFixed: addrFixed || undefined,
        billingText: billingTextOf(j), chips, near, bus: null,
        clean: (j._cleanNotes || '').slice(0, 600),
      };
    });
    // 最寄り駅: facility_stationsに無い/住所修正済みは座標グリッドで補完(build_data.jsと同じ)
    const stGrid = gridIndex(stations, 0.05);
    let nearFilled = 0;
    for (const j of jobs) {
      if (!j.near && j.lat != null) {
        const cLat = Math.floor(j.lat / 0.05), cLng = Math.floor(j.lng / 0.05), cand = [];
        for (let a = cLat - 1; a <= cLat + 1; a++) for (let b = cLng - 1; b <= cLng + 1; b++)
          for (const i of stGrid.get(a + ',' + b) || []) {
            const d = haversineKm(j.lat, j.lng, stations[i].lat, stations[i].lng);
            if (d != null && d <= 5) cand.push([i, Math.round(d * 1000)]);
          }
        cand.sort((x, y) => x[1] - y[1]);
        j.near = cand.slice(0, 3);
        if (j.near.length) nearFilled++;
      }
      j.nearM = j.near && j.near.length ? j.near[0][1] : null;
    }
    // バス最寄り停留所(1km以内): bus_stops.jsonから読み込み時計算(build_bus.pyと同じ判定)
    const busStats = { within500: 0, within1000: 0, unrecorded: 0, warnLow: 0, ok: 0 };
    const prefStats = {};
    if (stops.length) {
      const stopPts = stops.map(s => ({ lat: s[0], lng: s[1] }));
      const busGrid = gridIndex(stopPts, 0.01);
      for (const j of jobs) {
        const pref = j.pref || '';
        if (!prefStats[pref]) prefStats[pref] = { n: 0, w500: 0, w1000: 0 };
        prefStats[pref].n++;
        let best = -1, bestM = Infinity;
        if (j.lat != null) {
          const cLat = Math.floor(j.lat / 0.01), cLng = Math.floor(j.lng / 0.01);
          for (let a = cLat - 2; a <= cLat + 2; a++) for (let b = cLng - 2; b <= cLng + 2; b++)
            for (const i of busGrid.get(a + ',' + b) || []) {
              const d = haversineKm(j.lat, j.lng, stops[i][0], stops[i][1]);
              if (d != null && d * 1000 < bestM) { bestM = d * 1000; best = i; }
            }
        }
        if (best < 0 || bestM > 1000) { busStats.unrecorded++; continue; }
        const s = stops[best], distM = Math.round(bestM);
        j.bus = { stop: s[4] || '最寄り停留所', distM, count9: s[2], routeIds: s[3] || [] };
        busStats.within1000++; prefStats[pref].w1000++;
        if (distM <= 500) { busStats.within500++; prefStats[pref].w500++; }
        if (s[2] < 3) busStats.warnLow++; else busStats.ok++;
      }
    } else {
      for (const j of jobs) {
        const pref = j.pref || '';
        if (!prefStats[pref]) prefStats[pref] = { n: 0, w500: 0, w1000: 0 };
        prefStats[pref].n++; busStats.unrecorded++;
      }
    }
    const kantoPrefs = ['東京都', '神奈川県', '埼玉県', '千葉県'];
    const kanto = { n: 0, within500: 0, within1000: 0 };
    for (const p of kantoPrefs) {
      const v = prefStats[p]; if (!v) continue;
      kanto.n += v.n; kanto.within500 += v.w500; kanto.within1000 += v.w1000;
    }
    kanto.rate500 = kanto.n ? +(kanto.within500 / kanto.n * 100).toFixed(1) : 0;
    kanto.rate1000 = kanto.n ? +(kanto.within1000 / kanto.n * 100).toFixed(1) : 0;
    return {
      jobs,
      stats: {
        jobs: jobs.length, chips: chipCounts, addressFixed: fixed,
        bus: { ...busStats, kanto, prefStats },
        nearFilledByCoords: nearFilled,
        stationNear500: jobs.filter(j => j.nearM != null && j.nearM <= 500).length,
        stationNear1000: jobs.filter(j => j.nearM != null && j.nearM <= 1000).length,
      },
    };
  }

  const api = { lineDisplayName, buildLineGraph, convertJobs, billingTextOf, DEFAULTS, QUICK_DEFAULTS, DEFAULT_KEY, PRESET_KEY, COND_FIELDS, MODE_VALUES, BO_PERIOD_VALUES, BO_PERIOD_LABELS, boPeriodStartTs, EMP_DEFAULT, SORT_VALUES, SORT_DEFAULT, FMT_KEY, FMT_PROD_KEY, FMT_DEFAULTS, loadFmtSettings, saveFmtSettings, FACILITY_TYPE_CATEGORIES, facilityTypeCategories, facilityTypeCategory, matchesFacilityTypes, facilityTypeCounts, extractCandidateNotes, extractWorkHoursSummary, buildCopyText, countDetailApplied, haversineKm, walkMinutes, carEstimate, normalizeText, extractBilling, buildMaxBilling, parseWeekDays, chipInfo, dijkstra, routeText, busStatus, busEstimate, effectiveMinutes, reachable, fastest, sortJobs, suggestStations, buildAddressIndex, suggestAddresses, condSnapshot, condEquals, loadDefaultCond, saveDefaultCond, resetDefaultCond };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.SOCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
