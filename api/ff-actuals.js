// FF calendar actuals relay for forexfactoryiran.ir.
// GET /api/ff-actuals?day=today|YYYY-MM-DD  → JSON { day, count, with_actual, events, upstream }
// Auth: X-Relay-Key (or ?key=) must match RELAY_SECRET.
'use strict';
const crypto = require('crypto');
const { GhostClient } = require('ghostfetch');

const CACHE_TTL_MS = 45 * 1000;
const FRESH_TTL_MS = 8 * 1000;
const UPSTREAM_TIMEOUT_MS = 12 * 1000;
const cache = new Map();

function eq(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

function parseDayParam(raw) {
  const s = String(raw || 'today').trim().toLowerCase();
  if (s === 'today' || s === '') return { kind: 'today' };
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [Y, M, D] = s.split('-').map(Number);
    const months = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
    return { kind: 'ymd', ymd: s, ff: months[M - 1] + D + '.' + Y };
  }
  if (/^[a-z]{3}\d{1,2}\.\d{4}$/.test(s)) return { kind: 'ff', ff: s };
  return null;
}

function ffUrl(dayInfo) {
  if (dayInfo.kind === 'today') return 'https://www.forexfactory.com/calendar?day=today';
  return 'https://www.forexfactory.com/calendar?day=' + dayInfo.ff;
}

function ymdFromDateline(ts) {
  const d = new Date(Number(ts) * 1000);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

function ymdFromFfDate(dateStr) {
  const m = String(dateStr || '').match(/([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})/);
  if (!m) return null;
  const months = { jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11 };
  const mi = months[m[1].slice(0, 3).toLowerCase()];
  if (mi == null) return null;
  return m[3] + '-' + String(mi + 1).padStart(2, '0') + '-' + String(Number(m[2])).padStart(2, '0');
}

function todayYmdNY() {
  const ny = new Date().toLocaleString('en-US', { timeZone: 'America/New_York' });
  const nd = new Date(ny);
  return nd.getFullYear() + '-' + String(nd.getMonth() + 1).padStart(2, '0') + '-' + String(nd.getDate()).padStart(2, '0');
}

function extractEventsFromHtml(html) {
  const out = [];
  const re = /\{"id":\d+,"ebaseId":\d+,"name":/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const start = m.index;
    let depth = 0;
    let end = -1;
    for (let j = start; j < html.length && j < start + 8000; j++) {
      const c = html[j];
      if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) { end = j + 1; break; }
      }
    }
    if (end < 0) continue;
    try {
      const o = JSON.parse(html.slice(start, end));
      if (o && typeof o.name === 'string') out.push(o);
    } catch (_) {}
  }
  return out;
}

function toRow(o) {
  const iso = ymdFromDateline(o.dateline) || ymdFromFfDate(o.date) || null;
  return {
    name: o.name,
    currency: o.currency || '',
    country: o.country || '',
    date: o.date || '',
    iso,
    dateline: o.dateline || null,
    actual: o.actual == null ? '' : String(o.actual),
    forecast: o.forecast == null ? '' : String(o.forecast),
    previous: (o.revision != null && String(o.revision).trim() !== '') ? String(o.revision) : (o.previous == null ? '' : String(o.previous)),
    previous_original: (o.revision != null && String(o.revision).trim() !== '') ? (o.previous == null ? '' : String(o.previous)) : '',
    impact: o.impactName || '',
    revision_bw: bw01(o.revisionBetterWorse),
    actual_bw: bw01(o.actualBetterWorse),
    time_label: o.timeLabel == null ? '' : String(o.timeLabel),
    time_masked: !!o.timeMasked,
    all_day: /^all\s*day$/i.test(String(o.timeLabel || '').trim()),
    tentative: /^tentative$/i.test(String(o.timeLabel || '').trim()),
    ff_id: o.id == null ? null : Number(o.id),
  };
}

function bw01(v) { const n = Number(v); return n === 1 || n === 2 ? n : 0; }

function normVal(v) {
  return String(v == null ? '' : v).replace(/[\s\u2212]/g, (c) => (c === '\u2212' ? '-' : '')).toLowerCase();
}

function enrichFromHtml(best, candidates, ymd) {
  const html = candidates.find((c) => c.upstream === 'ff_direct' && c.events.length) ||
               candidates.find((c) => c.upstream === 'jina_html' && c.events.length);
  if (!html || best === html || best.upstream === 'ff_direct' || best.upstream === 'jina_html') return 0;
  const idx = new Map();
  for (const r of html.events) {
    if (ymd && ymdFromFfDate(r.date) !== ymd && r.iso !== ymd) continue;
    const k = r.name + '|' + r.currency;
    const prev = idx.get(k);
    if (prev && prev.ff_id !== r.ff_id) idx.set(k, null);
    else if (prev === undefined) idx.set(k, r);
  }
  let n = 0;
  best.events = best.events.map((e) => {
    const h = idx.get(e.name + '|' + e.currency);
    if (!h) return e;
    const o = Object.assign({}, e, {
      time_label: h.time_label, time_masked: h.time_masked, all_day: h.all_day, tentative: h.tentative, ff_id: h.ff_id,
    });
    if (h.previous_original !== '' && h.revision_bw && normVal(h.previous) === normVal(e.previous)) {
      o.previous_original = h.previous_original;
      o.revision_bw = h.revision_bw;
    }
    n++;
    return o;
  });
  return n;
}

function extractEventsFromMarkdown(md, dayYmd) {
  const blocks = String(md).split(/\n\* Date:/);
  const out = [];
  let curLabel = null;
  for (const block of blocks) {
    const lbl = block.split('\n')[0].trim();
    if (/^\d{1,2}:\d{2}\s?(am|pm)$/i.test(lbl) || /^(all\s*day|tentative|day\s+\d+)$/i.test(lbl)) curLabel = lbl;
    else if (/^[A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}$/.test(lbl)) curLabel = null;
    else if (lbl !== '') curLabel = null;
    const nameM = block.match(/\*\s*Impact:\s*([^\n*]+)/) || block.match(/\*\s{2,}([A-Za-z][^\n*]{2,}?)\s*$/m);
    const curM = block.match(/\*\s*\d{1,2}:\d{2}(?:am|pm):\s*([A-Z]{3})\b/i) || block.match(/\*\s*Currency:\s*([A-Z]{3})\b/);
    const detailM = block.match(/\*\s*Detail:\s*([^\n*]*)/);
    const actualM = block.match(/\*\s*Actual:\s*([^\n*]*)/);
    const forecastM = block.match(/\*\s*Forecast:\s*([^\n*]*)/);
    const name = nameM ? nameM[1].trim() : '';
    if (!name || name.length < 2) continue;
    if (/^(Actual|Detail|Alerts)$/i.test(name)) continue;
    const currency = curM ? curM[1].toUpperCase() : '';
    if (!currency) continue;
    const row = {
      name, currency, country: '',
      date: dayYmd || '', iso: dayYmd || null, dateline: null,
      actual: (detailM ? detailM[1] : '').trim(),
      forecast: (actualM ? actualM[1] : '').trim(),
      previous: (forecastM ? forecastM[1] : '').trim(),
      impact: '',
    };
    if (curLabel !== null) {
      row.time_label = curLabel;
      row.all_day = /^all\s*day$/i.test(curLabel);
      row.tentative = /^tentative$/i.test(curLabel);
    }
    out.push(row);
  }
  return out;
}

function isChallenge(text) {
  return /Just a moment|cf-challenge|challenge-platform/i.test(text) && !/"actual"\s*:/.test(text);
}

function dedupeRows(rows) {
  const seen = new Set();
  return rows.filter((e) => {
    const k = [e.name, e.currency, e.iso, e.dateline, e.actual, e.forecast, e.previous].join('\u0001');
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function countActuals(rows) {
  return rows.filter((e) => e.actual && String(e.actual).trim() !== '').length;
}

async function fetchText(url, headers, useGhost = false) {
  if (useGhost) {
    const client = new GhostClient({ browser: 'Chrome_131', timeout: UPSTREAM_TIMEOUT_MS });
    try {
      const res = await client.fetch(url);
      return { status: res.status, text: await res.text() };
    } finally {
      await client.destroy();
    }
  }
  const ac = new AbortController();
  const to = setTimeout(() => ac.abort(new Error('timeout ' + UPSTREAM_TIMEOUT_MS + 'ms')), UPSTREAM_TIMEOUT_MS);
  try {
    const r = await fetch(url, { redirect: 'follow', headers, signal: ac.signal });
    return { status: r.status, text: await r.text() };
  } finally {
    clearTimeout(to);
  }
}

async function loadEvents(dayInfo) {
  const target = ffUrl(dayInfo);
  const ymd = dayInfo.ymd || (dayInfo.kind === 'today' ? todayYmdNY() : null);
  const errors = [];
  const candidates = [];

  // 1) Direct FF HTML — با ghostfetch
  try {
    const { status, text } = await fetchText(target, {}, true);
    if (status === 200 && !isChallenge(text)) {
      const rows = dedupeRows(extractEventsFromHtml(text).map(toRow));
      candidates.push({ events: rows, upstream: 'ff_direct', n: countActuals(rows) });
      if (!rows.length) errors.push('ff_direct: no events');
    } else errors.push('ff_direct: ' + status + (isChallenge(text) ? ' challenge' : ''));
  } catch (e) {
    errors.push('ff_direct: ' + String(e.message || e).slice(0, 80));
  }

  // 2) Jina
  try {
    const { status, text } = await fetchText('https://r.jina.ai/' + target, {
      Accept: 'text/html', 'X-Return-Format': 'html', 'X-Timeout': '45', 'X-No-Cache': 'true',
    });
    if (status === 200 && !/"code"\s*:\s*401/.test(text.slice(0, 220))) {
      if (!isChallenge(text)) {
        const rows = dedupeRows(extractEventsFromHtml(text).map(toRow));
        if (rows.length) candidates.push({ events: rows, upstream: 'jina_html', n: countActuals(rows) });
      }
      const mdRows = extractEventsFromMarkdown(text, ymd);
      if (mdRows.length) candidates.push({ events: mdRows, upstream: 'jina_md', n: countActuals(mdRows) });
      if (!candidates.some((c) => c.upstream.startsWith('jina'))) errors.push('jina: no events');
    } else errors.push('jina: ' + status);
  } catch (e) { errors.push('jina: ' + String(e.message || e).slice(0, 80)); }

  // 3) urltomarkdown
  try {
    const mdUrl = 'https://urltomarkdown.herokuapp.com/?url=' + encodeURIComponent(target);
    const { status, text } = await fetchText(mdUrl, { Accept: 'text/markdown,*/*' });
    if (status === 200) {
      const rows = extractEventsFromMarkdown(text, ymd);
      if (rows.length) candidates.push({ events: rows, upstream: 'urltomarkdown', n: countActuals(rows) });
      else errors.push('urltomarkdown: no events');
    } else errors.push('urltomarkdown: ' + status);
  } catch (e) { errors.push('urltomarkdown: ' + String(e.message || e).slice(0, 80)); }

  // 4) md.dhr.wtf
  try {
    const mdUrl = 'https://md.dhr.wtf/?url=' + encodeURIComponent(target);
    const { status, text } = await fetchText(mdUrl, { Accept: 'text/markdown,*/*' });
    if (status === 200) {
      const rows = extractEventsFromMarkdown(text, ymd);
      if (rows.length) candidates.push({ events: rows, upstream: 'md_dhr', n: countActuals(rows) });
      else errors.push('md_dhr: no events');
    } else errors.push('md_dhr: ' + status);
  } catch (e) { errors.push('md_dhr: ' + String(e.message || e).slice(0, 80)); }

  if (!candidates.length) {
    const err = new Error('all upstreams failed: ' + errors.join('; '));
    err.status = 502; err.errors = errors;
    throw err;
  }

  const rank = { ff_direct: 3, jina_html: 2, jina_md: 1, urltomarkdown: 0, md_dhr: 0 };
  candidates.sort((a, b) => b.n - a.n || b.events.length - a.events.length || (rank[b.upstream] || 0) - (rank[a.upstream] || 0));
  const best = candidates[0];
  let enriched = 0;
  try { enriched = enrichFromHtml(best, candidates, ymd); } catch (_) { enriched = 0; }
  return { events: best.events, upstream: best.upstream, errors, enriched, candidates: candidates.map((c) => ({ u: c.upstream, n: c.n, c: c.events.length })) };
}

function filterForDay(events, dayInfo) {
  if (dayInfo.kind === 'today') {
    const ymd = todayYmdNY();
    const filtered = events.filter((e) => !e.iso || e.iso === ymd || ymdFromFfDate(e.date) === ymd || e.date === ymd);
    return { ymd, events: filtered.length ? filtered : events };
  }
  const ymd = dayInfo.ymd || null;
  if (!ymd) return { ymd: dayInfo.ff, events };
  const filtered = events.filter((e) => e.iso === ymd || ymdFromFfDate(e.date) === ymd);
  return { ymd, events: filtered.length ? filtered : events };
}

module.exports = async (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  const secret = process.env.RELAY_SECRET || '';
  const key = req.headers['x-relay-key'] || '';
  let qkey = '';
  try { qkey = new URL(req.url, 'http://x').searchParams.get('key') || ''; } catch (_) {}
  if (!secret || !(eq(key, secret) || eq(qkey, secret))) {
    res.statusCode = 401;
    return res.end(JSON.stringify({ error: 'unauthorized' }));
  }
  if (req.method !== 'GET') {
    res.statusCode = 405;
    return res.end(JSON.stringify({ error: 'method' }));
  }

  let dayRaw = 'today';
  try { dayRaw = new URL(req.url, 'http://x').searchParams.get('day') || 'today'; } catch (_) {}
  const dayInfo = parseDayParam(dayRaw);
  if (!dayInfo) { res.statusCode = 400; return res.end(JSON.stringify({ error: 'bad day' })); }

  let fresh = false;
  try { fresh = new URL(req.url, 'http://x').searchParams.get('fresh') === '1'; } catch (_) {}
  const cacheKey = dayInfo.kind === 'today' ? 'today' : dayInfo.ff || dayInfo.ymd;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < (fresh ? FRESH_TTL_MS : CACHE_TTL_MS)) {
    res.statusCode = hit.status;
    res.setHeader('X-Cache', 'HIT');
    return res.end(hit.body);
  }

  try {
    const loaded = await loadEvents(dayInfo);
    const { ymd, events } = filterForDay(loaded.events, dayInfo);
    const withActual = events.filter((e) => e.actual && String(e.actual).trim() !== '');
    const body = JSON.stringify({
      day: ymd || cacheKey,
      source: 'forexfactory.com/calendar',
      upstream: loaded.upstream,
      upstream_errors: loaded.errors || [],
      candidates: loaded.candidates || [],
      enriched: loaded.enriched || 0,
      relay_ver: 'ghostfetch-1',
      count: events.length,
      with_actual: withActual.length,
      events,
    });
    cache.set(cacheKey, { at: Date.now(), body, status: 200 });
    res.statusCode = 200;
    res.setHeader('X-Cache', 'MISS');
    return res.end(body);
  } catch (e) {
    const body = JSON.stringify({
      error: 'upstream',
      detail: String(e.message || 'fail').slice(0, 300),
      errors: e.errors || [],
    });
    cache.set(cacheKey, { at: Date.now() - Math.floor(CACHE_TTL_MS / 2), body, status: 502 });
    res.statusCode = 502;
    return res.end(body);
  }
};
