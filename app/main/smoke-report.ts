/**
 * Report a problem (app/main/report.ts, app/renderer/Report.ts), run by smoke.ts near its end. Checked here: a test
 * run has no endpoint until it is given one; Help ▸ Report a Problem… opens the form with the window's picture shown
 * small; Send sends one multipart report in the protocol's fields (a WebP within 2400 px and its thumbnail within
 * 480 px and 256 KB, this install's client id, the context with no home folder in it, the show's name only when its
 * box is ticked); with no connection the report is kept on disk and offered "Send later", and Send again sends the
 * same submission; a sent report's number stays until it is closed, and what became of it is asked once and said once;
 * a crash of the sitting before is offered in Edit only; Settings ▸ About's link closes Settings first; the form fits at 1024 × 700 and 1600 × 1000.
 *
 * Its reports go to a fake `fetch` in this process: no port is opened and the real service is never reached.
 */
import * as os from 'os';
import { webpInfo } from '../../core/report/report';
import type { Smoke } from './smoke';

/** A report as the stand-in service was sent it. */
interface Sent { url: string; headers?: Record<string, string>; fields: Record<string, string>; files: Record<string, Uint8Array> }

async function run({ host, win, check, until, page, sleep, shot: take }: Pick<Smoke, 'host' | 'win' | 'check' | 'until' | 'page' | 'sleep' | 'shot'>) {
  const shot = async (name: string) => { try { if (take) await take(name); } catch { /* no picture */ } };
  const reports = require('./report').current();
  const has = (sel: string) => page<boolean>(`!!document.querySelector(${JSON.stringify(sel)})`);
  const click = (sel: string) => page<boolean>(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);
  const type = (sel: string, text: string) => page<boolean>(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  const tick = (sel: string, on: boolean) => page<boolean>(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (el.checked !== ${on}) el.click(); return el.checked; })()`);
  const status = () => page<string | null>(`(() => { const el = document.querySelector('[data-report-status]'); return el ? el.dataset.reportStatus : null; })()`);
  const closeForm = async () => { await page(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`); await until(async () => !(await has('[data-report]')), 2000); };

  // (a resize first: a window nothing has redrawn for a while gives an empty picture in a test run, as in smoke.ts's own pictures)
  win.setContentSize(1480, 940); await sleep(350);
  const first = await page<{ sends: boolean; png: boolean }>(`window.ec.app({ op: 'report-capture' }).then((r) => ({ sends: r.sends, png: !!r.png }))`);
  check('a test run has nowhere to send a report until it is given one', first.sends === false && first.png, first);

  // a fake service in this process: what it was sent, and what it answers
  const got: Sent[] = [], asked: { client_id: string; submission_ids: string[] }[] = [];
  let answer = () => new Response(JSON.stringify({ id: 100 + got.length, status: 'open', created_at: new Date().toISOString(), created: true }), { status: 201, headers: { 'content-type': 'application/json' } });
  reports.testHooks({ url: 'https://reports.invalid/v1/reports', fetch: async (url: string, init: RequestInit) => {
    if (url.endsWith('/status')) { asked.push(JSON.parse(String(init.body))); return new Response(JSON.stringify({ reports: [{ submission_id: asked[0].submission_ids[0], id: 101, status: 'fixed', fixed_in: '9.9.9' }] })); }
    const form = await new Request(url, init).formData();
    const fields: Record<string, string> = {}, files: Record<string, Uint8Array> = {};
    for (const [k, v] of form.entries()) { if (typeof v === 'string') fields[k] = v; else files[k] = new Uint8Array(await v.arrayBuffer()); }
    got.push({ url, headers: init.headers as Record<string, string> | undefined, fields, files });
    return answer();
  } });

  win.setContentSize(1480, 940); await sleep(200);
  win.webContents.send('ec-menu', 'report');
  check('Help ▸ Report a Problem… opens the form', await until(() => has('[data-report]'), 4000));
  check('…with the picture of the window shown small, made into a WebP', await until(() => page(`(() => { const i = document.querySelector('[data-report-shot] img'); return !!i && i.complete && i.naturalWidth > 0 && i.src.startsWith('data:image/webp') && i.getBoundingClientRect().width <= 200; })()`), 6000));
  check('…the picture on, the show’s name off, and Bug chosen', (await page(`document.querySelector('[data-report-picture]').checked && !document.querySelector('[data-report-showname]').checked && document.querySelector('[data-report-kind].on').dataset.reportKind`)) === 'bug');
  check('…and a line saying what is sent and what never is', /Never: show files, sounds, paths with your name, keys/.test(await page(`document.querySelector('[data-report-what]').textContent`)));
  await tick('[data-report-picture]', false);
  check('Send waits for words or a picture', await until(() => page(`document.querySelector('[data-report-send]').disabled`), 2000));
  await tick('[data-report-picture]', true);
  await type('[data-report-text]', 'Smoke test: the fade did not finish.');
  check('…the owner’s note, and that the picture shows names', await page(`/Jeshua/.test(document.querySelector('[data-report-note]').textContent) && !!document.querySelector('[data-report-picture-shows]')`));
  check('…and the feature counts off', await page(`!document.querySelector('[data-report-features]').checked`));
  await shot('report-form');
  await tick('[data-report-features]', true);
  await tick('[data-report-showname]', true);
  await click('[data-report-details]');
  check('“Exactly what is sent” shows the context, with the show’s name once ticked', await until(() => page(`/"show_name"/.test(document.querySelector('[data-report-json]').textContent) && /"cue_count"/.test(document.querySelector('[data-report-json]').textContent)`), 2000));
  await shot('report-1480');
  await click('[data-report-send]');
  check('Send sends one report and says so', await until(async () => got.length === 1 && (await status()) === 'sent', 5000), [got.length, await status()]);
  const r: Omit<Sent, 'url'> = got[0] || { fields: {}, files: {}, headers: {} };
  const shotInfo = r.files.screenshot && webpInfo(r.files.screenshot), thumbInfo = r.files.thumbnail && webpInfo(r.files.thumbnail);
  check('…in the protocol’s fields', r.fields.category === 'bug' && r.fields.comment === 'Smoke test: the fade did not finish.' && /^[0-9a-f-]{36}$/.test(r.fields.client_id) && /^[0-9a-f-]{36}$/.test(r.fields.submission_id) && /^\d+\.\d+\.\d+/.test(r.fields.app_version) && !!r.fields.os && !!r.fields.captured_at && !r.fields.email, r.fields);
  check('…with a WebP within 2400 px and a thumbnail within 480 px and 256 KB', !!shotInfo && Math.max(shotInfo.width, shotInfo.height) <= 2400 && !shotInfo.animated && !!thumbInfo && Math.max(thumbInfo.width, thumbInfo.height) <= 480 && r.files.thumbnail.length <= 256 * 1024 && r.files.screenshot.length <= 8 * 1024 * 1024, [shotInfo, thumbInfo, r.files.thumbnail && r.files.thumbnail.length]);
  const ctx = (() => { try { return JSON.parse(r.fields.context); } catch { return {}; } })();
  check('…the context as the protocol lists it, with the show’s name because it was ticked', ['view', 'mode', 'cue_count', 'locale'].every((k) => k in ctx) && typeof ctx.show_name === 'string', ctx);
  check('…and which features the show uses, as counts, because that was ticked', !!ctx.features && ctx.features.engine === 'web' && typeof ctx.features.imported_qlab === 'boolean' && Object.values(ctx.features.cues).every((n) => typeof n === 'number') && Object.keys(ctx.features).length === 3, ctx.features);
  const everything = JSON.stringify(r.fields);
  check('…and no home folder or user name anywhere in it', !everything.includes(os.homedir()) && !(os.userInfo().username.length >= 3 && new RegExp(`(?<![A-Za-z0-9])${os.userInfo().username}(?![A-Za-z0-9])`, 'i').test(JSON.stringify(ctx))));
  check('…a User-Agent naming the app, and no token', /^EndlessCues\/\S+ \(.+\)$/.test((r.headers || {})['User-Agent'] || '') && !(r.headers || {}).Authorization, r.headers);
  await sleep(2200);
  check('…and the report’s number stays up until it is closed', /101/.test(await page(`(document.querySelector('[data-report-status="sent"]') || {}).textContent || ''`)));
  await shot('report-sent');
  await click('[data-report-close]');
  await until(async () => !(await has('[data-report]')), 2000);

  // what became of it: asked once, said once, and shown in Settings ▸ About
  const mode = (m: string) => host.cmd({ op: 'mode', mode: m } as never);
  mode('show'); await reports.look();
  check('Show mode asks nothing about reports', asked.length === 0, asked);
  mode('edit'); host.cmd({ op: 'panic' } as never); await until(async () => !host.isSounding(), 5000);
  await reports.look();
  check('in Edit mode the service is asked what became of it, by its ids alone', asked.length === 1 && Object.keys(asked[0]).sort().join() === 'client_id,submission_ids' && asked[0].submission_ids[0] === got[0].fields.submission_id, asked);
  check('…and a fix is said', await until(() => page(`/Report 101 is fixed in 9\\.9\\.9/.test(document.body.textContent)`), 3000));
  await reports.look();
  check('…and not asked again the same day', asked.length === 1);

  // no connection: kept, offered for later, and the same report when sent again
  answer = () => { throw new TypeError('fetch failed'); };
  win.webContents.send('ec-menu', 'report');
  await until(() => page(`(() => { const i = document.querySelector('[data-report-shot] img'); return !!i && i.complete && i.naturalWidth > 0; })()`), 6000);
  check('a sent report’s words are not there the next time', (await page(`document.querySelector('[data-report-text]').value`)) === '');
  await type('[data-report-text]', 'Smoke test: sent with no connection.');
  await click('[data-report-send]');
  check('with no connection the report is kept and “Send later” is offered', await until(async () => (await status()) === 'held' && (await has('[data-report-later]')), 5000) && reports.outbox.waiting() === 1, [await status(), reports.outbox.waiting()]);
  await shot('report-held');
  await click('[data-report-later]');
  win.webContents.send('ec-menu', 'report');
  await until(() => has('[data-report]'), 4000);
  check('…what was written is still there, and the waiting report is said', (await page(`document.querySelector('[data-report-text]').value`)) === 'Smoke test: sent with no connection.' && await until(() => has('[data-report-waiting]'), 2000));
  answer = () => new Response(JSON.stringify({ id: 200, status: 'open', created: true }), { status: 201 });
  const before = got.length;
  await click('[data-report-send]');
  check('Send again sends it, as the same submission, and nothing is left waiting', await until(async () => (await status()) === 'sent', 5000) && got.length >= before + 1 && got[got.length - 1].fields.submission_id === got[before - 1].fields.submission_id && got[got.length - 1].fields.client_id === got[0].fields.client_id && reports.outbox.waiting() === 0,
    [got.length, before, got.slice(-2).map((g) => g.fields.submission_id), reports.outbox.waiting()]);
  await click('[data-report-close]');
  await until(async () => !(await has('[data-report]')), 4000);

  // from Settings ▸ About: Settings closes before the picture is taken
  win.webContents.send('ec-menu', 'settings');
  await until(() => has('.modal [data-section="about"]'), 3000);
  await click('.modal [data-section="about"]');
  check('Settings ▸ About has a quiet link to Report a problem', await until(() => has('[data-about-report]'), 2000));
  check('…and says what became of the reports sent', await until(() => page(`/101.*9\\.9\\.9/.test((document.querySelector('[data-about-sent]') || {}).textContent || '')`), 2000));
  await shot('report-about');
  await click('[data-about-report]');
  check('…which closes Settings and opens the form', await until(async () => (await has('[data-report]')) && !(await has('.modal')), 4000));

  // the form at two sizes of window: all of it can be reached, and Send is on the screen
  for (const [w, h] of [[1024, 700], [1600, 1000]]) {
    win.setContentSize(w, h); await sleep(300);
    await click('[data-report-details]');
    await sleep(150);
    const fit = await page<{ fits: boolean }>(`(() => { const s = document.querySelector('[data-report]').getBoundingClientRect(), b = document.querySelector('[data-report-send]').getBoundingClientRect(); return { fits: s.left >= 0 && s.right <= innerWidth && s.top >= 0 && s.bottom <= innerHeight, send: b.bottom <= innerHeight && b.right <= innerWidth && b.width > 0 }; })()`);
    await shot(`report-${w}x${h}`);
    await click('[data-report-details]');
    check(`at ${w} × ${h} the form fits in the window`, fit.fits, fit);
  }
  await closeForm();
  check('Esc closes the form', !(await has('[data-report]')));

  // the last sitting closed unexpectedly: offered in Edit, never in Show, with its errors, and gone once sent
  check('a proper start offers no crash report', !(await has('[data-crash]')));
  reports.testHooks({ unended: { lines: ['10:00:00.000 [main] uncaught: TypeError at /Volumes/Smith Theatre/x.js:3'], version: '0.0.1', startedAt: '' } });
  win.webContents.reload(); await until(() => has('[data-report-open]'), 8000);
  win.setContentSize(1000, 700); await sleep(400);
  check('after a crash the footer offers a report', await until(() => has('[data-crash]'), 4000));
  const foot = await page<{ fits: boolean }>(`(() => { const f = document.querySelector('.footer'), r = f.getBoundingClientRect(); return { fits: f.scrollWidth <= f.clientWidth && [...f.children].every((c) => c.getBoundingClientRect().height <= r.height), w: f.scrollWidth, of: f.clientWidth }; })()`);
  check('at 1000 px the footer fits on one line with it', foot.fits, foot);
  await shot('report-crash-1000');
  mode('show');
  check('…not in Show mode', await until(async () => !(await has('[data-crash]')), 2000));
  mode('edit'); await until(() => has('[data-crash]'), 2000);
  await click('[data-crash-report]');
  check('…its earlier errors attached, with no folder in them', await until(() => has('[data-report-attach="earlier_errors"]'), 4000));
  await click('[data-report-attached-see]'); await click('[data-report-details]');
  check('…and shown before anything is sent', await until(() => page(`(() => { const j = document.querySelector('[data-report-json]').textContent; return /closed_unexpectedly/.test(j) && /…\\/x\\.js:3/.test(j) && !/Smith/.test(j); })()`), 2000));
  await shot('report-crash-form');
  await click('[data-report-details]');
  await until(() => page(`!document.querySelector('[data-report-send]').disabled`), 6000);
  await click('[data-report-send]');
  check('…sent only by Send, and then no longer offered', await until(async () => (await status()) === 'sent', 5000) && JSON.parse(got[got.length - 1].fields.context).earlier_errors.length === 1);
  await click('[data-report-close]'); await sleep(300);
  check('…and gone from the footer', !(await has('[data-crash]')));
  win.setContentSize(1480, 940);
}

export { run };
