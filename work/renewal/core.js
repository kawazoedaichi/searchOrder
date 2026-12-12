// searchOrder renewal prototype core logic (browser + Node shared)
(function (root) {
  'use strict';
  const R = 6371;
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
  const validWage = v => v >= 800 && v <= 6000;
  // Improved hourly wage extraction. Returns {min,max,src} or null. Never converts monthly salary.
  function extractWage(notes, cleanNotes) {
    const texts = [normalizeText(notes), normalizeText(cleanNotes)].filter(Boolean);
    const patterns = [
      // 時給1,500円~1,800円 / 時給:1500円 / 派遣時給 1,600円 / 時給換算1,450円
      { re: /時給(?:換算)?\s*:?\s*([0-9][0-9,]{2,5})\s*円?(?:\s*(?:~|-|から)\s*([0-9][0-9,]{2,5})\s*円)?/g, src: '時給明記' },
      { re: /([0-9][0-9,]{2,5})\s*円\s*(?:\/|／|・)?\s*時(?:間)?/g, src: '円/時' },
      { re: /時給\s*:?\s*([0-9][0-9,]{2,5})(?![0-9,])/g, src: '時給明記' },
      // 給与セクション内の単独金額 (給与/賃金 の近傍40字以内、月給・年収・日給を除外)
      { re: /(?:給与|賃金|報酬)[^。\n]{0,40}?([0-9][0-9,]{2,5})\s*円(?:\s*(?:~|-|から)\s*([0-9][0-9,]{2,5})\s*円)?/g, src: '給与欄' },
    ];
    for (const t of texts) {
      for (const p of patterns) {
        p.re.lastIndex = 0;
        let m;
        while ((m = p.re.exec(t))) {
          const before = t.slice(Math.max(0, m.index - 12), m.index);
          if (/請求\s*$/.test(t.slice(Math.max(0, m.index - 4), m.index))) continue; // 請求時給=請求単価は時給ではない
          if (/月給|年収|日給|月収|賞与|交通費|手当/.test(before) && p.src === '給与欄') continue;
          let a = num(m[1]); if (!validWage(a)) continue;
          let b = m[2] ? num(m[2]) : null;
          if (b && !validWage(b)) b = null;
          if (b && b < a) [a, b] = [b, a];
          return { min: a, max: b, src: p.src };
        }
      }
    }
    // Fallback: 時給の後30字以内の最初の妥当な金額 (時給:パート1500円 / 時給 初任者研修:2,150円 等)
    for (const t of texts) {
      const re = /(?<!請求)時給/g; let m;
      while ((m = re.exec(t))) {
        const seg = t.slice(m.index + 2, m.index + 34);
        const am = seg.match(/([0-9][0-9,]{2,5})\s*円/) || seg.match(/[:：\s]([0-9]{3,4})(?![0-9:])/);
        if (am) { const a = num(am[1]); if (validWage(a)) return { min: a, max: null, src: '時給近傍' }; }
      }
    }
    return null;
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
    return {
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
  // Dijkstra over (station,line) states; keeps transfer count per state.
  // adj: array per station of {to,min,line} line='__walk' for walking transfer.
  // starts: [{i, cost}]  opts: {maxMin, baseLat,baseLng, stations, maxKm}
  function dijkstra(adj, starts, opts = {}) {
    const n = adj.length, maxMin = opts.maxMin ?? 240;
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
      for (const l of (opts.stationLines ? opts.stationLines[s.i] || [] : [])) relax(s.i, l, s.cost, 0, null, s.i);
    }
    while (heap.length) {
      const cur = pop();
      const best = dist.get(cur.key);
      if (!best || best.cost < cur.cost - 1e-9) continue;
      for (const e of adj[cur.node] || []) {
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
    const pts = [];
    for (const s of states) if (!pts.length || pts[pts.length - 1] !== s.node) pts.push(s.node);
    // compress consecutive same-line intermediate stations is complex; show endpoints + transfer stations
    const show = [pts[0]];
    for (let i = 1; i < states.length; i++) {
      if (states[i].line !== states[i - 1].line && states[i].line !== '__walk') {
        const node = states[i - 1].node; if (show[show.length - 1] !== node) show.push(node);
      }
    }
    const last = pts[pts.length - 1]; if (show[show.length - 1] !== last) show.push(last);
    return { text: show.map(i => stations[i].name + '駅').join('→'), transfers: e.transfers };
  }
  // Bus warning classification: unrecorded vs low frequency
  function busStatus(bus) {
    if (!bus || bus.distM == null) return { kind: 'unrecorded', label: 'バスデータ未収録（1km内に収録停留所なし）', warn: false };
    if (bus.count9 == null) return { kind: 'unrecorded', label: 'バス本数データなし', warn: false };
    if (bus.count9 < 3) return { kind: 'low', label: `⚠ 9時台${bus.count9}本（3本未満）`, warn: true };
    return { kind: 'ok', label: `9時台${bus.count9}本`, warn: false };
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
      const min = walkMinutes(bs.distM / 1000) + wait + rideKm * 1.3 / 18 * 60 + walkMinutes(job.bus.distM / 1000);
      if (!best || min < best.min) best = { min, route: shared[0], wait };
    }
    return best;
  }
  // Reachability decision per mode. arrival: {car,train,bus} each null or {min,...}
  function reachable(arrival, mode, maxMin, maxTransfers) {
    const trainOk = arrival.train && arrival.train.min <= maxMin && (maxTransfers == null || arrival.train.transfers <= maxTransfers);
    const carOk = arrival.car && arrival.car.min <= maxMin;
    const busOk = arrival.bus && arrival.bus.min <= maxMin;
    if (mode === 'train') return !!trainOk;
    if (mode === 'car') return !!carOk;
    return !!(carOk || trainOk || busOk); // integrated
  }
  function fastest(arrival, mode) {
    const cands = [];
    if (mode !== 'train' && arrival.car) cands.push({ kind: 'car', min: arrival.car.min });
    if (mode !== 'car' && arrival.train) cands.push({ kind: 'train', min: arrival.train.min });
    if (mode === 'integrated' && arrival.bus) cands.push({ kind: 'bus', min: arrival.bus.min });
    if (!cands.length) return null;
    return cands.sort((a, b) => a.min - b.min)[0];
  }
  function sortJobs(list, sortKey) {
    const arr = [...list];
    const inf = 1e18;
    if (sortKey === 'wage') arr.sort((a, b) => ((b.wage?.min ?? -1) - (a.wage?.min ?? -1)) || (b.ts - a.ts));
    else if (sortKey === 'station') arr.sort((a, b) => ((a.nearM ?? inf) - (b.nearM ?? inf)) || (b.ts - a.ts));
    else if (sortKey === 'arrival') arr.sort((a, b) => ((a._fast?.min ?? inf) - (b._fast?.min ?? inf)) || (b.ts - a.ts));
    else arr.sort((a, b) => b.ts - a.ts);
    return arr;
  }
  const api = { haversineKm, walkMinutes, carEstimate, normalizeText, extractWage, parseWeekDays, chipInfo, dijkstra, routeText, busStatus, busEstimate, reachable, fastest, sortJobs };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.SOCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
