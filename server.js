// Earnings Intel API — zero-dependency Node service.
// Proxies keyless Yahoo Finance endpoints for ANY ticker: search, quote, chart, stats, earnings.
// CORS open so the Claude artifact frontend can call it directly.

const http = require('http');
const fs = require('fs');
const PORT = process.env.PORT || 10000;
let FRONTEND = '<h1>Earnings Intel API</h1><p>See /api/health</p>';
try { FRONTEND = fs.readFileSync(__dirname + '/public/index.html', 'utf8'); } catch (e) { /* api-only */ }
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36';

// ---- Yahoo crumb/cookie cache (needed for quote/quoteSummary) ----
let CRUMB = null, COOKIE = null, crumbAt = 0;
async function ensureCrumb() {
  if (CRUMB && COOKIE && (Date.now() - crumbAt) < 20 * 60 * 1000) return;
  try {
    const r1 = await fetch('https://fc.yahoo.com/', { headers: { 'User-Agent': UA } });
    const sc = r1.headers.get('set-cookie');
    COOKIE = sc ? sc.split(';')[0] : null;
    if (!COOKIE) {
      const r2 = await fetch('https://finance.yahoo.com/', { headers: { 'User-Agent': UA } });
      const sc2 = r2.headers.get('set-cookie');
      COOKIE = sc2 ? sc2.split(';')[0] : null;
    }
    const rc = await fetch('https://query2.finance.yahoo.com/v1/test/getcrumb', {
      headers: { 'User-Agent': UA, 'Cookie': COOKIE || '' }
    });
    const txt = await rc.text();
    if (txt && txt.length < 40 && !txt.includes('<')) { CRUMB = txt; crumbAt = Date.now(); }
  } catch (e) { /* leave CRUMB null; endpoints degrade */ }
}

async function yget(url, useCrumb) {
  const headers = { 'User-Agent': UA };
  if (useCrumb) { await ensureCrumb(); if (COOKIE) headers['Cookie'] = COOKIE; }
  const r = await fetch(url, { headers });
  if (!r.ok) throw new Error('yahoo ' + r.status);
  return r.json();
}

// ---- Handlers ----
async function search(q) {
  const j = await yget('https://query2.finance.yahoo.com/v1/finance/search?q=' + encodeURIComponent(q) + '&quotesCount=10&newsCount=0');
  const quotes = (j.quotes || []).filter(x => x.symbol).map(x => ({
    symbol: x.symbol, name: x.shortname || x.longname || '', exch: x.exchDisp || x.exchange || '', type: x.quoteType || ''
  }));
  return { quotes };
}

async function chart(symbol, range, interval) {
  const u = 'https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(symbol) +
    '?range=' + (range || '6mo') + '&interval=' + (interval || '1d') + '&includePrePost=false';
  const j = await yget(u);
  const res = j.chart && j.chart.result && j.chart.result[0];
  if (!res) throw new Error('no chart');
  const ts = res.timestamp || [];
  const q = (res.indicators && res.indicators.quote && res.indicators.quote[0]) || {};
  const closes = q.close || [];
  const series = ts.map((t, i) => ({ t: t * 1000, c: closes[i] })).filter(p => p.c != null);
  const m = res.meta || {};
  return {
    symbol: m.symbol || symbol,
    meta: {
      price: m.regularMarketPrice, prevClose: m.chartPreviousClose || m.previousClose,
      currency: m.currency, exch: m.fullExchangeName || m.exchangeName,
      dayHigh: m.regularMarketDayHigh, dayLow: m.regularMarketDayLow,
      hi52: m.fiftyTwoWeekHigh, lo52: m.fiftyTwoWeekLow, vol: m.regularMarketVolume
    },
    series
  };
}

async function stats(symbol) {
  const mods = 'summaryDetail,defaultKeyStatistics,financialData,price,calendarEvents,earningsHistory,earningsTrend';
  const u = 'https://query2.finance.yahoo.com/v10/finance/quoteSummary/' + encodeURIComponent(symbol) +
    '?modules=' + mods + (CRUMB ? '&crumb=' + encodeURIComponent(CRUMB) : '');
  let j;
  try { j = await yget(u, true); }
  catch (e) { return { partial: true, reason: 'stats unavailable' }; }
  const r = j.quoteSummary && j.quoteSummary.result && j.quoteSummary.result[0];
  if (!r) return { partial: true, reason: 'no summary' };
  const sd = r.summaryDetail || {}, ks = r.defaultKeyStatistics || {}, fd = r.financialData || {},
        pr = r.price || {}, ce = r.calendarEvents || {}, eh = r.earningsHistory || {}, et = r.earningsTrend || {};
  const v = o => (o && typeof o.raw === 'number') ? o.raw : null;
  const trend0 = (et.trend || []).find(t => t.period === '0q') || (et.trend || [])[0] || {};
  const rev = trend0.epsRevisions || {};
  const earnings = (eh.history || []).map(h => ({
    date: h.quarter && h.quarter.fmt, estimate: v(h.epsEstimate), actual: v(h.epsActual),
    surprisePct: v(h.surprisePercent) != null ? +(v(h.surprisePercent) * 100).toFixed(2) : null
  })).filter(x => x.actual != null);
  let nextEarnings = null;
  if (ce.earnings && ce.earnings.earningsDate && ce.earnings.earningsDate[0]) nextEarnings = ce.earnings.earningsDate[0].fmt;
  return {
    name: pr.longName || pr.shortName || symbol,
    marketCap: v(pr.marketCap) || v(sd.marketCap),
    pe: v(sd.trailingPE), fwdPe: v(sd.forwardPE),
    revGrowth: v(fd.revenueGrowth) != null ? +(v(fd.revenueGrowth) * 100).toFixed(1) : null,
    earningsGrowth: v(fd.earningsGrowth) != null ? +(v(fd.earningsGrowth) * 100).toFixed(1) : null,
    grossMargin: v(fd.grossMargins) != null ? +(v(fd.grossMargins) * 100).toFixed(1) : null,
    profitMargin: v(sd.profitMargins) != null ? +(v(sd.profitMargins) * 100).toFixed(1) : null,
    recommendation: fd.recommendationKey || null, targetMean: v(fd.targetMeanPrice),
    analystCount: v(fd.numberOfAnalystOpinions),
    shortPct: v(ks.shortPercentOfFloat) != null ? +(v(ks.shortPercentOfFloat) * 100).toFixed(1) : null,
    beta: v(sd.beta) || v(ks.beta), hi52: v(sd.fiftyTwoWeekHigh), lo52: v(sd.fiftyTwoWeekLow),
    freeCashflow: v(fd.freeCashflow), totalCash: v(fd.totalCash), totalDebt: v(fd.totalDebt),
    revUp: v(rev.upLast30days), revDown: v(rev.downLast30days),
    nextEarnings, earnings
  };
}

// ---- Router ----
const send = (res, code, obj) => {
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Cache-Control': 'public, max-age=30'
  });
  res.end(JSON.stringify(obj));
};

http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS' }); return res.end(); }
  const u = new URL(req.url, 'http://x');
  const p = u.pathname, qp = u.searchParams;
  try {
    if (p === '/' || p === '/index.html' || p === '/app') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      return res.end(FRONTEND);
    }
    if (p === '/api/health') return send(res, 200, { ok: true, service: 'earnings-intel-api', time: new Date().toISOString() });
    if (p === '/api/search') { const q = qp.get('q'); if (!q) return send(res, 400, { error: 'q required' }); return send(res, 200, await search(q)); }
    if (p === '/api/chart') { const s = qp.get('symbol'); if (!s) return send(res, 400, { error: 'symbol required' }); return send(res, 200, await chart(s, qp.get('range'), qp.get('interval'))); }
    if (p === '/api/stats') { const s = qp.get('symbol'); if (!s) return send(res, 400, { error: 'symbol required' }); return send(res, 200, await stats(s)); }
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    return send(res, 502, { error: 'upstream', detail: String(e && e.message || e) });
  }
}).listen(PORT, () => console.log('earnings-intel-api on :' + PORT));
