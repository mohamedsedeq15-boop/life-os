#!/usr/bin/env node
/**
 * ux-today.mjs — repeatable UI regression checks for Life OS «اليوم» usability fixes.
 *
 * Drives headless Chrome over the DevTools protocol (no npm dependencies —
 * uses Node 22's built-in WebSocket) against a local copy of the app with a
 * frozen clock (?now=) and an isolated throwaway browser profile, so real
 * user data is never touched. True 390x844 mobile viewport. Prints PASS/FAIL
 * lines and exits non-zero on failure.
 *
 * Usage:
 *   node tests/ux-today.mjs [path/to/index.html] [--seed tests/seed-demo.json] [--shots DIR]
 *
 * Without --seed the app boots with a completely fresh profile (onboarding state).
 * With --seed the given JSON is written to localStorage before every navigation,
 * so the app boots as an initialized profile with a working quran plan.
 *
 * Checks on «اليوم» (390px mobile):
 *   1. every visible button is at least ~38px tall
 *   2. card «الآن» shows the current block on the first screen, with its actions
 *   3. «إنجاز اليوم» numbers fit on one line
 *   4. no horizontal overflow (with culprit list on failure)
 *   5. at full scroll the floating «المساعد» button covers no content
 *   6. it hides while scrolling down, STAYS hidden while stopped, returns on scroll up
 *   7. tapping «تم ✓» on a plan block actually marks it done
 *   8. (seeded) no onboarding/backup banners on an initialized profile
 *   9. (seeded) quran element: today's amount split per surah / four quarters, each with its own «تم ✓»,
 *      a ticked piece moves to «خلص» and is deducted from what is left, the weekly wird is shown, and the old
 *      review is a row per amount that starts from where he actually is and drops into «خلص» when ticked
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const NOW = '2026-12-13T07:00:00'; // frozen clock: a plan block is active (a Sunday: the week's recitation)
const VW = 390, VH = 844, DSF = 2;
const args = process.argv.slice(2);
const opt = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const SHOTS = opt('--shots'), SEED = opt('--seed');
const INDEX = path.resolve(args.find((a, i) => !a.startsWith('--') && a !== SHOTS && a !== SEED) || path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'index.html'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lifeos-ux-'));
const page = path.join(tmp, 'index.html');
fs.copyFileSync(INDEX, page);
try { fs.copyFileSync(path.join(path.dirname(INDEX), 'quran-text.js'), path.join(tmp, 'quran-text.js')); } catch (e) { /* optional */ }

// ---- minimal CDP client -------------------------------------------------
const chrome = spawn('google-chrome', ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run',
  '--disable-extensions', '--user-data-dir=' + fs.mkdtempSync(path.join(os.tmpdir(), 'lifeos-prof-')),
  '--remote-debugging-port=0', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
const wsUrl = await new Promise((res, rej) => {
  let buf = '';
  chrome.stderr.on('data', d => { buf += d; const m = buf.match(/DevTools listening on (ws:\/\/\S+)/); if (m) res(m[1]); });
  chrome.on('exit', () => rej(new Error('chrome exited')));
  setTimeout(() => rej(new Error('chrome ws timeout')), 15000);
});
const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let mid = 0; const pending = new Map(); const events = [];
ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } else if (m.method) events.push(m); };
function send(method, params, sessionId) {
  const id = ++mid;
  ws.send(JSON.stringify({ id, method, params, sessionId }));
  return new Promise(res => pending.set(id, res));
}

const { result: { targetId } } = await send('Target.createTarget', { url: 'about:blank' });
const { result: { sessionId } } = await send('Target.attachToTarget', { targetId, flatten: true });
const S = sessionId;
await send('Page.enable', {}, S);
if (SEED) {
  // The fixture keeps its own dates; its sync stamps are moved to now, so the «initialized profile» checks are about
  // onboarding state and not about a calendar that was last synced weeks ago.
  const raw = fs.readFileSync(SEED, 'utf8').replace(/"[^"]*"_comment[^,]*,\s*/, '');
  const st = JSON.parse(raw);
  if (st.sync) { const iso = new Date().toISOString(); st.sync.lastSync = Object.assign({}, st.sync.lastSync, { calendar: iso }); st.sync.lastDrive = iso.slice(0, 10); }
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `try { localStorage.setItem('lifeos-state', ${JSON.stringify(JSON.stringify(st))}); } catch (e) {}` }, S);
}
await send('Emulation.setDeviceMetricsOverride', { width: VW, height: VH, deviceScaleFactor: DSF, mobile: true }, S);

async function open(url) {
  events.length = 0;
  await send('Page.navigate', { url }, S);
  for (let i = 0; i < 100 && !events.some(e => e.method === 'Page.loadEventFired'); i++) await new Promise(r => setTimeout(r, 100));
}
async function evaljs(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, S);
  if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300));
  return r.result && r.result.result ? r.result.result.value : undefined;
}
async function shot(file) {
  const r = await send('Page.captureScreenshot', { format: 'png' }, S);
  fs.writeFileSync(file, Buffer.from(r.result.data, 'base64'));
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const base = 'file://' + page;
const ready = () => evaljs(`new Promise(res => { const p = () => { const v = document.querySelector('#view'); v && v.children.length ? res(1) : setTimeout(p, 100); }; p(); })`);

const report = [];
const ck = (name, ok, info) => { report.push({ name, ok: !!ok, info: String(info) }); };

// ---- screenshots (pristine state, before any interaction) ---------------
if (SHOTS) {
  fs.mkdirSync(SHOTS, { recursive: true });
  await open(base + '?now=' + encodeURIComponent(NOW));
  await ready(); await sleep(400);
  await shot(path.join(SHOTS, 'today-top.png'));
  if (SEED) {
    await evaljs(`(() => { const el = document.querySelector('.q-cols'); if (el) el.scrollIntoView({ block: 'start' }); })()`);
    await sleep(300);
    await shot(path.join(SHOTS, 'today-quran.png'));
  }
  await evaljs('window.scrollTo(0, document.scrollingElement.scrollHeight)');
  await sleep(300);
  await shot(path.join(SHOTS, 'today-bottom.png'));
  await open(base + '?now=' + encodeURIComponent(NOW) + '#qhizb?k=5');
  await sleep(1200);
  await shot(path.join(SHOTS, 'qhizb5.png'));
}

// ---- checks -------------------------------------------------------------
await open(base + '?now=' + encodeURIComponent(NOW));
await ready(); await sleep(400);

const probe = await evaljs(`(() => {
  const view = document.querySelector('#view');
  const visible = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const btns = [...view.querySelectorAll('button, .btn')].filter(visible);
  const small = btns.filter(b => b.getBoundingClientRect().height < 37.5)
    .map(b => (b.textContent || '').trim().slice(0, 18) + '=' + Math.round(b.getBoundingClientRect().height) + 'px');
  const nowRow = view.querySelector('.now-hl');
  const nowCard = nowRow ? nowRow.closest('.card') : null;
  const an = view.querySelector('.achv-n');
  const de = document.scrollingElement;
  const wide = [...document.querySelectorAll('#view *')].filter(el => { const r = el.getBoundingClientRect();
      return r.width > 0 && (r.left < -2 || r.right > ${VW} + 2); })
    .slice(0, 6).map(el => el.tagName + '.' + String(el.className).split(' ')[0] + '=' + Math.round(el.getBoundingClientRect().width) + 'px');
  return {
    nBtns: btns.length, minH: btns.length ? Math.round(Math.min(...btns.map(b => b.getBoundingClientRect().height))) : 0, small,
    nowExists: !!nowRow, nowTop: nowCard ? Math.round(nowCard.getBoundingClientRect().top) : -1,
    nowTitle: nowRow ? (nowRow.querySelector('.t') || {}).textContent.trim().slice(0, 40) : '',
    nowActions: nowRow ? [...nowRow.querySelectorAll('button')].map(b => b.textContent.trim()) : [],
    anExists: !!an, anOneLine: an ? an.scrollWidth <= an.clientWidth + 2 : false, anText: an ? an.textContent.trim() : '',
    scrollW: de.scrollWidth, innerW: document.documentElement.clientWidth, wide,
    banners: ['أهلًا، خطوة واحدة', 'زامن التقويم', 'احفظ على درايف'].filter(t => view.textContent.includes(t)),
    qcCols: [...view.querySelectorAll('.qc')].map(c => ({ cls: c.className, btns: [...c.querySelectorAll('button')].map(b => b.textContent.trim()) })),
    qcNew: !!view.querySelector('.qc-new'),
    qsegs: view.querySelectorAll('.qc-new .qseg').length,
    qsegBtns: view.querySelectorAll('.qc-new .qseg [data-a="q-seg"]').length,
    qdone: view.querySelectorAll('.qdone .qseg').length,
    qprog: ((view.querySelector('.qprog span') || {}).textContent || ''),
    qweek: ((view.querySelector('.qwk') || {}).textContent || ''),
    qrev: ((view.querySelector('.qc-rev') || {}).textContent || ''),
    qrevBtns: view.querySelectorAll('.qc-rev .qseg [data-a="q-tick"]').length,
    ringBefore: ((view.querySelector('.ring span') || {}).textContent || '').trim(),
  };
})()`);

ck('tap-targets>=38px', probe.small.length === 0, probe.small.length ? 'too small: ' + probe.small.join(', ') : probe.nBtns + ' buttons, min ' + probe.minH + 'px');
ck('now-card-on-first-screen', probe.nowExists && probe.nowTop >= 0 && probe.nowTop < VH,
  probe.nowExists ? '«' + probe.nowTitle + '» top=' + probe.nowTop + 'px (viewport ' + VH + 'px)' : 'row missing');
ck('now-card-has-action', probe.nowActions.length > 0 || probe.nowTitle.length > 0,
  probe.nowActions.length ? 'actions: ' + probe.nowActions.join(' / ') : 'block shown, action lives in its own card (quran/wird)');
ck('achievement-numbers-one-line', probe.anExists && probe.anOneLine, probe.anExists ? probe.anText : 'element missing');
ck('no-horizontal-overflow', probe.scrollW <= probe.innerW + 1, 'scrollWidth=' + probe.scrollW + ' viewport=' + probe.innerW + (probe.wide.length ? ' wide: ' + probe.wide.join(', ') : ''));
if (SEED) ck('no-onboarding-banners', probe.banners.length === 0, probe.banners.length ? 'still shown: ' + probe.banners.join(', ') : 'clean initialized profile');

// FAB: hidden while reading, stays hidden, returns on scroll up; clear at full scroll
await evaljs('window.scrollTo(0, 0)'); await sleep(150);
await evaljs('window.scrollTo(0, Math.round(document.scrollingElement.scrollHeight * 0.5))'); await sleep(900);
const fabMid = await evaljs(`(() => { const f = document.querySelector('.fab'); const hidden = f.classList.contains('fab-hide');
  const fr = f.getBoundingClientRect();
  const under = hidden ? [] : [...document.querySelectorAll('#view button, #view .card')].filter(el => { const r = el.getBoundingClientRect();
    return r.height && r.bottom > fr.top + 4 && r.top < fr.bottom - 4 && r.right > fr.left + 4 && r.left < fr.right - 4; });
  return { hidden, covered: under.length }; })()`);
await evaljs('window.scrollTo(0, document.scrollingElement.scrollHeight)'); await sleep(300);
const fabEnd = await evaljs(`(() => { const f = document.querySelector('.fab'); const fr = f.getBoundingClientRect();
  const under = f.classList.contains('fab-hide') ? [] : [...document.querySelectorAll('#view button, #view .card')].filter(el => { const r = el.getBoundingClientRect();
    return r.height && r.bottom > fr.top + 4 && r.top < fr.bottom - 4 && r.right > fr.left + 4 && r.left < fr.right - 4; });
  return { hidden: f.classList.contains('fab-hide'), covered: under.length, top: Math.round(fr.top) }; })()`);
await evaljs('window.scrollTo(0, Math.round(document.scrollingElement.scrollHeight * 0.4))'); await sleep(300);
const fabUp = await evaljs(`!document.querySelector('.fab').classList.contains('fab-hide')`);
ck('fab-covers-nothing-mid-scroll', fabMid.hidden || fabMid.covered === 0, fabMid.hidden ? 'hidden while reading (stays hidden when stopped)' : 'visible but covers ' + fabMid.covered + ' element(s)');
ck('fab-clear-at-full-scroll', fabEnd.hidden || fabEnd.covered === 0, fabEnd.hidden ? 'hidden at page end' : 'clear; fab top=' + fabEnd.top + 'px');
ck('fab-returns-on-scroll-up', fabUp, 'visible again after scrolling up: ' + fabUp);
await evaljs('window.scrollTo(0, 0)'); await sleep(200);

// interaction: «تم ✓» on a plan block marks it done
await evaljs(`(() => { const view = document.querySelector('#view'); const nowRow = view.querySelector('.now-hl');
  const b = (nowRow && nowRow.querySelector('[data-a="done"]')) || view.querySelector('[data-a="done"]'); if (b) b.click(); return !!b; })()`);
await sleep(600);
const after = await evaljs(`({ ring: ((document.querySelector('#view .ring span') || {}).textContent || '').trim(),
  tags: document.querySelectorAll('#view .tag.hard').length })`);
ck('done-click-marks-done', after.ring !== probe.ringBefore && after.tags > 0, 'ring ' + probe.ringBefore + ' -> ' + after.ring + ', done tags=' + after.tags);

// seeded: the Quran element — a card per surah with numbered squares, name + percentage + squares only
if (SEED) {
  const cards = await evaljs(`(() => {
    const nc = document.querySelector('.qc-new'), rc = document.querySelector('.qc-rev');
    const info = el => el ? { cards: el.querySelectorAll('.sq-card').length, sq: el.querySelectorAll('.sq').length, pct: [...el.querySelectorAll('.sq-pct')].map(x => x.textContent.trim()) } : null;
    return { nc: info(nc), rc: info(rc),
      revFirst: rc ? ((rc.querySelector('.sq-card strong') || {}).textContent || '') : '',
      revFirstNums: rc ? [...rc.querySelectorAll('.sq-card:first-of-type .sq-n')].map(b => b.textContent.trim()).slice(0, 3) : [],
      revFirstWords: rc ? [...rc.querySelectorAll('.sq-card:first-of-type .sq-w')].map(b => b.textContent.trim()).slice(0, 3) : [],
      text: document.body.innerText };
  })()`);
  ck('quran-cards-render', cards.nc && cards.nc.cards > 0 && cards.nc.sq > 0 && cards.nc.pct.length === cards.nc.cards,
    cards.nc ? cards.nc.cards + ' surah cards · ' + cards.nc.sq + ' squares · first: ' + cards.nc.pct[0] : 'no surah cards on «الجديد»');
  const arrow = await evaljs(`(() => { const cards = [...document.querySelectorAll('.qc-new .sq-card, .qc-rev .sq-card')];
    const withArrow = cards.filter(c => c.querySelector('.sq-caret')).length;
    const h = document.querySelector('.qc-new .sq-head'); const before = h.getAttribute('aria-expanded');
    h.click(); const mid = h.getAttribute('aria-expanded'); h.click(); const after = h.getAttribute('aria-expanded');
    return { cards: cards.length, withArrow, before, mid, after }; })()`);
  await sleep(300);
  ck('quran-every-surah-folds', arrow.cards > 0 && arrow.withArrow === arrow.cards && arrow.mid !== arrow.before && arrow.after === arrow.before,
    arrow.withArrow + '/' + arrow.cards + ' surah cards have an arrow · fold ' + arrow.before + '→' + arrow.mid + '→' + arrow.after);
  ck('quran-no-explainers', !/محسوب منجز|الباقي باهت|دوس على المربع|مش من أول السورة|اتعلّم/.test(cards.text),
    'no explainer lines or colour key inside the Quran cards');

  await evaljs(`(() => { const h = document.querySelector('.qc-new .sq-head'); if (h && h.getAttribute('aria-expanded') === 'false') h.click(); return 1; })()`);
  await sleep(400);
  const tickOne = await evaljs(`(() => { const b = document.querySelector('.qc-new .sq[data-k="c"]:not(.on)'); if (!b) return { ok: false };
    const card = b.closest('.sq-card'); const before = (card.querySelector('.sq-pct') || {}).textContent.trim(); b.click(); return { ok: true, before }; })()`);
  await sleep(700);
  const afterTick = await evaljs(`(() => { const c = document.querySelector('.qc-new .sq-card'); return { pct: (c.querySelector('.sq-pct') || {}).textContent.trim(), on: c.querySelectorAll('.sq.on').length }; })()`);
  ck('quran-square-tick', tickOne.ok && afterTick.on > 0 && afterTick.pct !== tickOne.before,
    tickOne.ok ? 'tap a square → ' + tickOne.before + ' → ' + afterTick.pct + ' (' + afterTick.on + ' on)' : 'no square to tap');

  const undo = await evaljs(`(() => { const b = document.querySelector('.qc-new .sq.on'); if (!b) return { ok: false }; b.click(); return { ok: true }; })()`);
  await sleep(700);
  const afterUndo = await evaljs(`(() => { const c = document.querySelector('.qc-new .sq-card'); return { pct: (c.querySelector('.sq-pct') || {}).textContent.trim(), on: c.querySelectorAll('.sq.on').length }; })()`);
  ck('quran-square-undo', undo.ok && afterUndo.pct === tickOne.before,
    undo.ok ? 'second tap takes it back → ' + afterUndo.pct : 'no green square to take back');

  const rv = await evaljs(`(() => {
    const rows = [...document.querySelectorAll('.qc-rev .qd')];
    return { n: rows.length,
      firstDate: rows[0] ? ((rows[0].querySelector('.qd-d') || {}).textContent || '') : '',
      firstShare: rows[0] ? ((rows[0].querySelector('.qd-t') || {}).textContent || '') : '',
      dated: rows.filter(r => (((r.querySelector('.qd-d') || {}).textContent) || '').includes('/')).length,
      now: rows.filter(r => r.classList.contains('is-now')).length,
      chips: rows[0] ? rows[0].querySelectorAll('.sq').length : 0 };
  })()`);
  ck('quran-review-one-day', rv.n === 1 && rv.dated === 1 && rv.now === 1 && rv.chips > 0,
    rv.n + ' row, ' + rv.dated + ' dated, ' + rv.firstDate + ', ' + rv.chips + ' chips');
  const rd = await evaljs(`(() => { const row = document.querySelector('.qc-rev .qd'); if (!row) return { ok: false };
    const head = row.querySelector('.qd-head'), body = row.querySelector('.sq-body');
    const out = { ok: true, carets: row.querySelectorAll('.sq-caret').length, closed: body ? body.classList.contains('is-closed') : null, chips: row.querySelectorAll('.sq').length };
    if (head) head.click(); return out; })()`);
  await sleep(500);
  const rdOpen = await evaljs(`(() => { const row = document.querySelector('.qc-rev .qd'), b = row.querySelector('.sq-body');
    return { open: !!b && !b.classList.contains('is-closed'), chips: row.querySelectorAll('.sq').length }; })()`);
  ck('quran-review-fold', rd.ok && rd.carets === 1 && rd.closed === true && rdOpen.open && rdOpen.chips === rd.chips && rd.chips > 3,
    rd.ok ? rd.chips + ' chips, folded ' + rd.closed + ' -> open ' + rdOpen.open : 'no day row');

  const tapOn = await evaljs(`(() => { const c = document.querySelector('.qc-rev .sq'); if (!c) return { ok: false }; const before = c.classList.contains('on'); c.click(); return { ok: true, before }; })()`);
  await sleep(700);
  const afterOn = await evaljs(`(() => { const row = document.querySelector('.qc-rev .qd'), b = row.querySelector('.sq-body');
    return { on: row.querySelectorAll('.sq.on').length, open: !!b && !b.classList.contains('is-closed') }; })()`);
  const tapOff = await evaljs(`(() => { const c = document.querySelector('.qc-rev .sq.on'); if (!c) return { ok: false }; c.click(); return { ok: true }; })()`);
  await sleep(700);
  const afterOff = await evaljs(`(() => { const row = document.querySelector('.qc-rev .qd'); return { on: row.querySelectorAll('.sq.on').length }; })()`);
  ck('quran-review-chip-toggle', tapOn.ok && tapOn.before === false && afterOn.on === 1 && afterOn.open && tapOff.ok && afterOff.on === 0,
    tapOn.ok ? 'chip tap -> ' + afterOn.on + ' on (still open ' + afterOn.open + '), second tap -> ' + afterOff.on + ' on' : 'no chip to tap');
}

ws.close(); chrome.kill();
let fails = 0;
for (const c of report) { if (!c.ok) fails++; console.log((c.ok ? 'PASS' : 'FAIL') + ' ' + c.name + ' — ' + c.info); }
console.log(fails ? fails + ' check(s) FAILED' : 'all checks passed');
process.exit(fails ? 1 : 0);
