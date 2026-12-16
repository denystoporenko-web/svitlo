// Asks the DTEK Kyiv site about each address and writes schedule.json for the tracker page.
//
// ADDRESSES (a repository secret) holds one address per line: «Назва | вулиця | будинок».
// The output holds the names, the DTEK groups and schedules, and DTEK's outage notices,
// but never the streets or house numbers, because the repository is public.
//
// Usage: ADDRESSES="..." node scripts/update.mjs schedule.json
import fs from 'node:fs/promises';
import { chromium } from 'playwright';

const URL = process.env.DTEK_URL || 'https://www.dtek-kem.com.ua/ua/shutdowns';
const OUT = process.argv[2] || 'schedule.json';
const CODE = { yes: 'y', no: 'n', first: 'f', second: 's', maybe: 'm', mfirst: 'F', msecond: 'S' };

const addresses = (process.env.ADDRESSES || '')
  .split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'))
  .map(l => l.split('|').map(s => s.trim()))
  .filter(p => p.length >= 3)
  .map(([name, street, house]) => ({ name, street, house }));
if (!addresses.length) { console.error('ADDRESSES is empty: add the secret first'); process.exit(1); }

// Street names without their kind, for a forgiving comparison
const KINDS = /^(вул\.?|вулиця|просп\.?|проспект|пров\.?|провулок|бульв\.?|бульвар|б-р|пл\.?|площа|наб\.?|набережна|шосе|узвіз|туп\.?|тупик|проїзд|алея|майдан|дорога|линия|лінія)\s*/i;
const core = s => s.toLowerCase().replace(/[’'`ʼ]/g, '').replace(KINDS, '').replace(/[.,]/g, ' ').replace(/\s+/g, ' ').trim();
// Yasno and DTEK write house letters in Cyrillic; people often type Latin look-alikes
const LAT = { a: 'а', b: 'б', c: 'с', e: 'е', h: 'н', i: 'і', k: 'к', m: 'м', o: 'о', p: 'р', t: 'т', x: 'х', y: 'у' };
const houseKey = s => s.toLowerCase().replace(/[\s/\\-]+/g, '').replace(/[abcehikmoptxy]/g, c => LAT[c]).replace(/корпус|корп\.?/g, 'к');

const day = h => Array.from({ length: 24 }, (_, i) => CODE[h?.[String(i + 1)]] || 'y').join('');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const READY = "!!(window.jQuery && typeof DisconSchedule !== 'undefined' && DisconSchedule.fact)";
const READ = `({
  fact: DisconSchedule.fact,
  preset: DisconSchedule.preset || {},
  ajaxUrl: (document.querySelector('meta[name=ajaxUrl]') || {}).content || '/ua/ajax',
  csrf: (document.querySelector('meta[name=csrf-token]') || {}).content || '',
})`;
const POST = async ({ url, csrf, method, fields }) => {
  const body = new URLSearchParams();
  body.append('method', method);
  fields.forEach(([n, v], i) => { body.append(`data[${i}][name]`, n); body.append(`data[${i}][value]`, v); });
  const r = await fetch(url, { method: 'POST', body, credentials: 'same-origin',
    headers: { 'X-CSRF-Token': csrf, 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json, text/javascript, */*; q=0.01' } });
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} HTTP ${r.status}: ${t.slice(0, 120)}`);
  return JSON.parse(t);
};

async function openSite(browser) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    const ctx = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
      locale: 'uk-UA', timezoneId: 'Europe/Kyiv',
    });
    const page = await ctx.newPage();
    try {
      await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 90_000 });
      await page.waitForFunction(READY, null, { timeout: 60_000 });
      const info = await page.evaluate(READ);
      if (!info.csrf) throw new Error('no CSRF token on the page');
      return { page, info };
    } catch (e) {
      console.warn(`attempt ${attempt}: ${e.message}`);
      await ctx.close();
      await sleep(4000 * attempt);
    }
  }
  throw new Error('the DTEK site did not open');
}

const browser = await chromium.launch({ headless: true });
try {
  const { page, info } = await openSite(browser);
  const call = (method, fields = []) => page.evaluate(POST, { url: info.ajaxUrl, csrf: info.csrf, method, fields });

  // The full street list, to turn «Хрещатик» into DTEK's own «вул. Хрещатик»
  let streets = [];
  try {
    const raw = await call('getStreets');
    const list = raw.streets ?? raw.data ?? [];
    streets = Array.isArray(list) ? list.map(String) : Object.values(list).flat().map(String);
  } catch (e) { console.warn('getStreets failed, using the streets as typed:', e.message); }

  function matchStreet(typed) {
    if (!streets.length || streets.includes(typed)) return typed;
    const c = core(typed);
    const same = streets.filter(s => core(s) === c);
    if (same.length === 1) return same[0];
    if (same.length > 1) {
      const kind = (typed.match(KINDS) || [''])[0].trim().toLowerCase().slice(0, 3);
      return same.find(s => s.toLowerCase().startsWith(kind)) || same[0];
    }
    const part = streets.filter(s => core(s).includes(c));
    return part.length === 1 ? part[0] : null;
  }

  let fact = info.fact, preset = info.preset, updated = '';
  const byStreet = new Map();
  const result = [];
  for (const a of addresses) {
    const street = matchStreet(a.street);
    if (!street) { result.push({ name: a.name, status: 'street_not_found' }); console.warn(`${a.name}: street not found`); continue; }
    if (!byStreet.has(street)) {
      const ans = await call('getHomeNum', [['street', street], ['updateFact', String(fact?.update || '')]]);
      if (ans.result !== true) throw new Error(`getHomeNum result=${ans.result}`);
      if (ans.fact && typeof ans.fact === 'object') fact = ans.fact;
      if (ans.preset && typeof ans.preset === 'object') preset = ans.preset;
      updated = ans.updateTimestamp || updated;
      byStreet.set(street, ans.data || {});
      await sleep(800);
    }
    const houses = byStreet.get(street);
    const key = houses[a.house] ? a.house : Object.keys(houses).find(h => houseKey(h) === houseKey(a.house));
    const e = key && houses[key];
    if (!e) { result.push({ name: a.name, status: 'house_not_found' }); console.warn(`${a.name}: house not found`); continue; }
    const groups = (e.sub_type_reason || []).filter(g => typeof g === 'string' && g);
    const outage = (e.sub_type || e.start_date || e.end_date)
      ? { type: String(e.type || ''), reason: String(e.sub_type || ''), start: String(e.start_date || ''), end: String(e.end_date || '') }
      : null;
    const status = e.cek ? 'other_operator' : e.voluntarily ? 'building_managed' : groups.length ? 'ok' : 'no_group';
    result.push({ name: a.name, status, groups: groups.map(g => g.replace('GPV', '')), outage });
    console.log(`${a.name}: ${status} ${groups.join(',')}${outage ? ' + notice' : ''}`);
  }

  const wanted = new Set(result.flatMap(r => r.groups || []));
  const out = {
    source: 'dtek-kem',
    scheduleUpdate: fact?.update || '',
    notesUpdate: updated,
    fact: Object.fromEntries(Object.entries(fact?.data || {}).map(([ts, groups]) => [ts,
      Object.fromEntries(Object.entries(groups).filter(([g]) => wanted.has(g.replace('GPV', ''))).map(([g, h]) => [g.replace('GPV', ''), day(h)]))])),
    week: Object.fromEntries(Object.entries(preset?.data || {}).filter(([g]) => wanted.has(g.replace('GPV', '')))
      .map(([g, days]) => [g.replace('GPV', ''), Object.fromEntries(Object.entries(days).map(([d, h]) => [d, day(h)]))])),
    names: Object.fromEntries(Object.entries(preset?.sch_names || {}).filter(([g]) => wanted.has(g.replace('GPV', '')))
      .map(([g, n]) => [g.replace('GPV', ''), String(n)])),
    addresses: result,
  };
  await fs.writeFile(OUT, JSON.stringify(out, null, 1) + '\n');
  console.log(`wrote ${OUT}: ${result.length} addresses, ${wanted.size} groups, schedule ${out.scheduleUpdate}`);
} finally {
  await browser.close();
}
