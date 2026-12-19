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

// The last good answer for each address. DTEK's site sometimes blocks a burst of questions
// (HTTP 403), so an address it did not answer this time keeps its last known group and notice,
// and the run still succeeds: a failed run would only send GitHub e-mails, not better data.
let prev = {};
try { prev = JSON.parse(await fs.readFile(OUT, 'utf8')); } catch {}
const prevBy = new Map((prev.addresses || []).map(a => [a.name, a]));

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
  let site;
  try { site = await openSite(browser); }
  catch (e) {
    console.log(`::warning::${e.message}; keeping the last schedule.json`);
    process.exitCode = 0;
    throw Object.assign(new Error('skip'), { skip: true });
  }
  let { page, info } = site;
  const call0 = (method, fields = []) => page.evaluate(POST, { url: info.ajaxUrl, csrf: info.csrf, method, fields });
  // On a block, wait, open the page afresh (new cookies and token) and ask once more
  async function call(method, fields = []) {
    try { return await call0(method, fields); }
    catch (e) {
      if (!/HTTP (403|429|5\d\d)/.test(e.message)) throw e;
      console.warn(`${method}: ${e.message.slice(0, 40)}…, retrying in a moment`);
      await sleep(15_000 + Math.random() * 10_000);
      await page.context().close();
      ({ page, info } = await openSite(browser));
      return call0(method, fields);
    }
  }

  // The full street list, to turn «Хрещатик» into DTEK's own «вул. Хрещатик»
  // (asked only when a street as typed gets no houses, to save questions)
  let streets = null;
  async function loadStreets() {
    if (streets) return;
    streets = [];
    try {
      const raw = await call('getStreets');
      const list = raw.streets ?? raw.data ?? [];
      streets = Array.isArray(list) ? list.map(String) : Object.values(list).flat().map(String);
    } catch (e) { console.warn('getStreets failed, using the streets as typed:', e.message); }
  }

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
  let blocked = false, asked = 0, reused = 0;
  async function houses(street) {
    if (!byStreet.has(street)) {
      if (asked) await sleep(4000 + Math.random() * 4000);
      asked++;
      const ans = await call('getHomeNum', [['street', street], ['updateFact', String(fact?.update || '')]]);
      if (ans.result !== true) throw new Error(`getHomeNum result=${ans.result}`);
      if (ans.fact && typeof ans.fact === 'object') fact = ans.fact;
      if (ans.preset && typeof ans.preset === 'object') preset = ans.preset;
      updated = ans.updateTimestamp || updated;
      byStreet.set(street, ans.data || {});
    }
    return byStreet.get(street);
  }
  function keep(a, why) {
    const p = prevBy.get(a.name);
    console.warn(`${a.name}: ${why}${p ? ', keeping the last answer' : ''}`);
    reused++;
    return p ? { ...p, stale: true } : { name: a.name, status: 'no_answer' };
  }

  // Start at a different address each run, so a block late in the list never starves the same ones
  const start = Math.floor(Date.now() / 900_000) % addresses.length;
  const order = addresses.map((_, i) => (i + start) % addresses.length);
  const result = new Array(addresses.length);
  for (const i of order) {
    const a = addresses[i];
    if (blocked) { result[i] = keep(a, 'not asked, DTEK is blocking'); continue; }
    let found;
    try {
      let street = a.street, list = await houses(street);
      if (!Object.keys(list).length) {
        await loadStreets();
        street = matchStreet(a.street);
        if (!street) { result[i] = { name: a.name, status: 'street_not_found' }; console.warn(`${a.name}: street not found`); continue; }
        list = await houses(street);
      }
      const key = list[a.house] ? a.house : Object.keys(list).find(h => houseKey(h) === houseKey(a.house));
      found = key && list[key];
    } catch (e) {
      if (/HTTP (403|429|5\d\d)|did not open/.test(e.message)) blocked = true;
      result[i] = keep(a, e.message.slice(0, 60));
      continue;
    }
    const e = found;
    if (!e) { result[i] = { name: a.name, status: 'house_not_found' }; console.warn(`${a.name}: house not found`); continue; }
    const groups = (e.sub_type_reason || []).filter(g => typeof g === 'string' && g);
    const outage = (e.sub_type || e.start_date || e.end_date)
      ? { type: String(e.type || ''), reason: String(e.sub_type || ''), start: String(e.start_date || ''), end: String(e.end_date || '') }
      : null;
    const status = e.cek ? 'other_operator' : e.voluntarily ? 'building_managed' : groups.length ? 'ok' : 'no_group';
    result[i] = { name: a.name, status, groups: groups.map(g => g.replace('GPV', '')), outage };
    console.log(`${a.name}: ${status} ${groups.join(',')}${outage ? ' + notice' : ''}`);
  }
  if (!updated) updated = prev.notesUpdate || '';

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
  console.log(`wrote ${OUT}: ${result.length} addresses (${reused} from the last run), ${wanted.size} groups, schedule ${out.scheduleUpdate}`);
  if (reused) console.log(`::notice::DTEK did not answer for ${reused} address(es); their last known data was kept`);
} catch (e) {
  if (!e.skip) { console.log(`::warning::${e.message.slice(0, 200)}; keeping the last schedule.json`); }
} finally {
  await browser.close();
}
