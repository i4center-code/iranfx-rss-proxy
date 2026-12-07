// Minimal relay. Forwards only to (a) api.bls.gov/publicAPI/v2/timeseries/data/ and (b) GET ?url= for a strict host allowlist
// (official sites that block the Iranian host). Secret header required for everything.
const crypto = require('crypto');
const BASE = 'https://api.bls.gov/publicAPI/v2/timeseries/data/';
const ALLOW = new Set(['www.rba.gov.au', 'www.rbnz.govt.nz', 'www.stats.govt.nz',
  'www.pmi.spglobal.com', 'www.prnewswire.com', 'www.conference-board.org', 'www.sca.isr.umich.edu', 'iveypmi.uwo.ca', 'www.zew.de',
  'www.nationwidehousepriceindex.co.uk', 'www.nationwide.co.uk', 'www.challengergray.com', 'www.stat.go.jp', 'www.forexfactory.com']);
const UA = 'Mozilla/5.0 (compatible; ForexFactoryIran-Actuals/1.0; +https://forexfactoryiran.ir)';
function okUrl(s) { let u; try { u = new URL(s); } catch (e) { return null; } return (u.protocol === 'https:' && ALLOW.has(u.hostname) && !u.port && !u.username && !u.password && s.length < 400) ? u : null; }
async function fetchAllowed(s) {
  let u = okUrl(s);
  for (let hop = 0; u && hop < 4; hop++) {
    const r = await fetch(u.href, { redirect: 'manual', headers: { 'User-Agent': UA, 'Accept': 'text/html,application/json,text/csv,*/*' } });
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) { u = okUrl(new URL(r.headers.get('location'), u).href); continue; }
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 4 * 1024 * 1024) return { status: 502, type: 'application/json', body: '{"error":"too large"}' };
    return { status: r.status, type: r.headers.get('content-type') || 'application/octet-stream', body: buf };
  }
  return { status: 400, type: 'application/json', body: '{"error":"url not allowed"}' };
}
function eq(a, b) { const x = Buffer.from(String(a||'')), y = Buffer.from(String(b||'')); return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y); }
module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const secret = process.env.RELAY_SECRET || '';
  if (!secret || !eq(req.headers['x-relay-key'], secret)) { res.statusCode = 401; return res.end('{"error":"unauthorized"}'); }
  try {
    let target;
    if (req.method === 'GET' && new URL(req.url, 'http://x').searchParams.has('url')) {
      const r = await fetchAllowed(new URL(req.url, 'http://x').searchParams.get('url'));
      res.statusCode = r.status; res.setHeader('Content-Type', r.type);
      return res.end(r.body);
    }
    if (req.method === 'GET') {
      const u = new URL(req.url, 'http://x');
      const s = u.searchParams.get('series') || '';
      if (!/^[A-Za-z0-9_]{3,40}$/.test(s)) { res.statusCode = 400; return res.end('{"error":"bad series"}'); }
      const q = new URLSearchParams();
      for (const k of ['startyear', 'endyear', 'registrationkey', 'latest', 'catalog', 'calculations', 'annualaverage', 'aspects'])
        if (u.searchParams.has(k)) q.set(k, u.searchParams.get(k));
      target = BASE + encodeURIComponent(s) + (q.toString() ? '?' + q : '');
      const r = await fetch(target, { headers: { 'User-Agent': 'ffwiki-bls-relay/1.0' } });
      res.statusCode = r.status; res.setHeader('Content-Type', 'application/json');
      return res.end(await r.text());
    } else if (req.method === 'POST') {
      let body = req.body;
      if (typeof body !== 'string') body = body ? JSON.stringify(body) : '';
      if (!body) { const ch = []; for await (const c of req) ch.push(c); body = Buffer.concat(ch).toString('utf8'); }
      if (body.length > 20000) { res.statusCode = 413; return res.end('{"error":"too large"}'); }
      let j; try { j = JSON.parse(body); } catch (e) { res.statusCode = 400; return res.end('{"error":"bad json"}'); }
      if (!j || !Array.isArray(j.seriesid) || j.seriesid.length < 1 || j.seriesid.length > 50 || !j.seriesid.every(s => /^[A-Za-z0-9_]{3,40}$/.test(s))) { res.statusCode = 400; return res.end('{"error":"bad seriesid"}'); }
      const r = await fetch(BASE, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'ffwiki-bls-relay/1.0' }, body: JSON.stringify(j) });
      res.statusCode = r.status; res.setHeader('Content-Type', 'application/json');
      return res.end(await r.text());
    }
    res.statusCode = 405; return res.end('{"error":"method"}');
  } catch (e) { res.statusCode = 502; return res.end('{"error":"upstream"}'); }
};
