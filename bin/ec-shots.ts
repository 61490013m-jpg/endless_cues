#!/usr/bin/env node
/*!
 * The website's pictures of the app (endlesscues.com), taken again in any of its languages, with nothing on the screen.
 *
 *   ec-shots [--langs en,de,…] [--pics show,import,versions,sound,rig] [--jobs N] [--site [--site-dir DIR]] [--out DIR] [--keep]
 *
 *   --langs     default: all nine
 *   --pics      default: all five (the assistant's four, app-ask-*, are taken by hand: the site's README)
 *   --jobs N    pictures taken at once (default 4); the rig's, which opens network ports, always one at a time
 *   --site      also copy them into the site: images/app-*.webp (en) and images/<dir>/app-*.webp (bin/site-dir.ts)
 *   --out DIR   where they go first (default .scratch/shots/out/<lang>/app-*.webp)
 *   --keep      keep the session folders (.scratch/shots/<lang>-<picture>/, every frame taken)
 *
 * Each picture is a fresh session of the virtual users' rig (bin/ec-user.ts, test/users/README.md) started with
 * --hidden: the window is drawn offscreen at twice its size, as on a Retina display, and never appears. EC_LANG is set
 * per language. Cues are found by number, never by name (the demo show is made in the app's language); buttons by
 * the language's catalogue (core/i18n/locales); everything else by key or by place, so a layout change that moves a
 * control is a change here too. Build first (npm run build).
 *
 * The rig picture opens a copy of test/users/materials/rig-show (its show.json and versions; its six sounds are
 * written by `ec sounds` into the copy). It was built once by hand in English, in a --net session, as the site's
 * README says: Start from a Folder on `ec sounds`, the built-in helper's cues accepted; Look for props ▸ Add it
 * (Lantern); Add a device ▸ From a model ▸ Prop switch named Doorbell at 127.0.0.1:53101, +cue on Pulse; then
 * Lantern's +cue on Effect (breathe) (in that order, so Lantern is listed first and its cue is 1.1); checklist lines
 * "Fresh batteries in the lantern" and "Doorbell taped under the table"; saved. Its words are the show's own, so they
 * are English in every language. The tick is not kept in the show, so it is ticked here. The two stand-in props
 * it talks to are started here when they are not running, and stopped after.
 *
 * Crops are in the 2960×1880 picture; the sizes are the ones the site's pages give each picture.
 */
import * as fs from 'fs';
import * as path from 'path';
import { execFile, execFileSync, spawn, type ChildProcess } from 'child_process';
import { siteDir } from './site-dir';

const ROOT = path.join(__dirname, '..');
const SCRATCH = path.join(ROOT, '.scratch', 'shots');
const RIG_SHOW = path.join(ROOT, 'test', 'users', 'materials', 'rig-show');
const DIRS: Record<string, string> = { en: '', es: 'es', fr: 'fr', de: 'de', it: 'it', 'pt-BR': 'pt-br', ja: 'ja', 'zh-Hans': 'zh-hans', ko: 'ko' };
type Pic = 'show' | 'import' | 'versions' | 'sound' | 'rig';
const CROPS: Record<Pic, string[]> = {
  show: ['-q', '80', '-crop', '0', '0', '2960', '1826', '-resize', '2000', '0'],   // the footer ("output muted (test run)") left out
  import: ['-q', '82', '-crop', '464', '700', '1360', '765', '-resize', '1200', '0'],
  versions: ['-q', '84', '-crop', '2162', '306', '798', '1060'],
  sound: ['-q', '84', '-crop', '0', '1204', '1823', '604', '-resize', '1200', '0'],
  rig: ['-q', '82', '-crop', '0', '85', '2320', '1340', '-resize', '1400', '0'],
};

const args = process.argv.slice(2);
if (args.includes('--help')) { console.log(fs.readFileSync(__filename, 'utf8').split('/*!')[1].split('*/')[0].split('\n').slice(1).map((l) => l.replace(/^ \* ?/, '')).join('\n')); process.exit(0); }
const opt = (name: string, dflt: string) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : dflt; };
const LANGS = opt('--langs', Object.keys(DIRS).join(',')).split(',');
const PICS = opt('--pics', 'show,import,versions,sound,rig').split(',') as Pic[];
const JOBS = Math.max(1, Number(opt('--jobs', '4')) || 1);
const OUT = path.resolve(opt('--out', path.join(SCRATCH, 'out')));
const SITE = args.includes('--site') ? siteDir(args) : null;
for (const l of LANGS) if (!(l in DIRS)) { console.error(`No language "${l}". These: ${Object.keys(DIRS).join(', ')}`); process.exit(1); }
for (const p of PICS) if (!(p in CROPS)) { console.error(`No picture "${p}". These: ${Object.keys(CROPS).join(', ')}`); process.exit(1); }
if (SITE && !fs.existsSync(path.join(SITE, 'index.html'))) { console.error(`There is no site at ${SITE} (--site-dir or EC_SITE_DIR).`); process.exit(1); }

const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));

// ---- the app's own words, per language ----
const catalogues: Record<string, Record<string, unknown>> = {};
function t(lang: string, english: string) {
  if (lang === 'en') return english;
  catalogues[lang] ??= JSON.parse(fs.readFileSync(path.join(ROOT, 'core', 'i18n', 'locales', `${lang}.json`), 'utf8'));
  const v = catalogues[lang][english];
  if (typeof v !== 'string') throw new Error(`no ${lang} for "${english}"`);
  return v;
}

// ---- the rig ----
interface Item { x: number; y: number; kind: string; label: string; value?: string; raw: string }
class Session {
  dir: string;
  constructor(public lang: string, name: string) { this.dir = path.join(SCRATCH, `${lang}-${name}`); }
  run(...a: (string | number)[]) {
    return new Promise<string>((resolve, reject) => execFile(process.execPath, [path.join(ROOT, 'bin', 'ec-user.js'), this.dir, ...a.map(String)],
      { cwd: ROOT, encoding: 'utf8', env: { ...process.env, EC_LANG: this.lang } },
      (err, out, errOut) => (err ? reject(new Error(`${a[0]}: ${(errOut || err.message).trim()}`)) : resolve(out))));
  }
  async start(...a: string[]) { fs.rmSync(this.dir, { recursive: true, force: true }); await this.run('start', '--hidden', ...a); await sleep(1.5); }
  async stop() { try { await this.run('stop'); } catch { /* closed */ } }
  click(x: number, y: number) { return this.run('click', x, y); }
  clickText(s: string) { return this.run('click', s); }
  key(k: string) { return this.run('key', k); }
  type(s: string) { return this.run('type', s); }
  drag(a: number, b: number, c: number, d: number) { return this.run('drag', a, b, c, d); }
  scroll(x: number, y: number, by: number) { return this.run('scroll', x, y, by); }
  /** the window as a list of things, and the picture's path */
  async look() {
    const text = await this.run('look');
    const shot = (text.match(/^picture: (.*)$/m) || [])[1];
    const items = text.split('\n').flatMap((raw): Item[] => {
      const m = raw.match(/^\((\d+),(\d+)\) (\w+)(?: "([^"]*)")?/);
      return m ? [{ x: +m[1], y: +m[2], kind: m[3], label: m[4] || '', value: (raw.match(/ value "([^"]*)"/) || [])[1], raw }] : [];
    });
    return { shot, items, text };
  }
  async find(pred: (i: Item) => boolean, what: string) {
    const it = (await this.look()).items.find(pred);
    if (!it) throw new Error(`cannot find ${what}`);
    return it;
  }
  /** the row of cue number n, or the row `after` rows below it (its children) */
  async cue(n: number, after = 0) {
    const rows = (await this.look()).items.filter((i) => i.kind === 'row').sort((a, b) => a.y - b.y);
    const k = rows.findIndex((r) => r.label.split(' | ')[2]?.trim() === String(n));
    if (k < 0 || !rows[k + after]) throw new Error(`cannot find cue ${n}${after ? ` + ${after}` : ''} on the screen`);
    return rows[k + after];
  }
  /** the inspector's tabs, left to right */
  async tab(n: number) {
    const tabs = (await this.look()).items.filter((i) => i.kind === 'button' && i.y >= 650 && i.y <= 675 && i.x < 700).sort((a, b) => a.x - b.x);
    if (!tabs[n]) throw new Error(`no inspector tab ${n}`);
    await this.click(tabs[n].x, tabs[n].y);
  }
  async setField(f: Item, text: string) { await this.click(f.x, f.y); await this.key('Cmd+A'); await this.type(text); await this.key('Enter'); }
}

function crop(pic: Pic, lang: string, shot: string) {
  const file = path.join(OUT, lang, `app-${pic}.webp`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  execFileSync('cwebp', ['-quiet', ...CROPS[pic], shot, '-o', file]);
  return file;
}

// ---- the five pictures ----
const PICTURES: Record<Pic, (s: Session, lang: string) => Promise<string>> = {
  /** the demo show in Show mode, live: cue 1 and cue 2 a second apart; cue 8 GOne and its next section held */
  async show(s, lang) {
    await s.start();
    await s.clickText(t(lang, 'Open the demo show')); await sleep(1);
    await s.key('Shift+Cmd+M'); await sleep(1);   // Edit → Show
    await s.key('Space'); await sleep(1); await s.key('Space');
    await sleep(6);                                // cue 2 fades the others over 4 s
    await s.click(300, (await s.cue(8)).y); await s.key('Space'); await sleep(1);
    await s.key('L');                              // hold the next loop
    await sleep(5);                                // the notice goes
    return crop('show', lang, (await s.look()).shot);
  },
  /** the report a QLab workspace opens with */
  async import(s, lang) {
    await s.start(path.join(ROOT, 'test', 'users', 'materials', 'glass-orchard.qlab5'));
    await sleep(1.5);
    return crop('import', lang, (await s.look()).shot);
  },
  /** two saved versions, two unsaved changes, the Versions drawer */
  async versions(s, lang) {
    await s.start();
    await s.clickText(t(lang, 'Open the demo show')); await sleep(1);
    await s.click(300, (await s.cue(3, 2)).y); await s.tab(1);
    await s.setField(await s.find((i) => i.kind === 'field' && i.value === '-10', 'Rain dips: to level'), '-14'); await s.key('Cmd+S'); await sleep(1);
    await s.click(300, (await s.cue(3, 3)).y); await s.tab(1);
    await s.setField(await s.find((i) => i.kind === 'field' && i.value === '0:02.50', 'Rain returns: duration'), '6'); await s.key('Cmd+S'); await sleep(1);
    await s.click(300, (await s.cue(3, 1)).y); await s.tab(1); await sleep(0.5);
    await s.scroll(575, 800, 400); await sleep(0.5);
    await s.setField(await s.find((i) => i.kind === 'field' && i.label === '0' && i.value === '0' && i.x < 300 && i.y > 690, 'Thunder: level'), '-3');
    await s.click(300, (await s.cue(6)).y); await s.tab(1);
    await s.setField(await s.find((i) => i.kind === 'field' && i.value === '0:06.00', 'Rain out: duration'), '8');
    await s.key('Shift+Cmd+V'); await sleep(1.5);
    const l = await s.look();
    if (!/v2/.test(l.text) || !/v1/.test(l.text)) throw new Error('the drawer does not show v1 and v2');
    return crop('versions', lang, l.shot);
  },
  /** cue 8's Volume line drawn with seven points on the Time & Loops tab */
  async sound(s, lang) {
    await s.start();
    await s.clickText(t(lang, 'Open the demo show')); await sleep(1);
    await s.scroll(575, 400, 30); await sleep(0.5);
    await s.click(300, (await s.cue(8)).y); await s.tab(2); await sleep(1);
    // a click on the line adds a point on it, and dragging it from there sets its level: left to right, each
    // starting where the line now is (the last point's level, carried flat to the end)
    let y = 815;                                   // the flat line at 0 dB
    for (const [x, to] of [[41, 859], [161, 819], [290, 790], [561, 790], [701, 795], [851, 844], [1000, 880]]) { await s.drag(x, y, x, to); y = to; await sleep(0.4); }
    await s.click(600, 885); await sleep(0.5);     // off the line: nothing selected
    return crop('sound', lang, (await s.look()).shot);
  },
  /** the Rig page of a saved show with two stand-in props, the checklist's first line ticked */
  async rig(s, lang) {
    const copy = `${s.dir}-show`;
    fs.rmSync(copy, { recursive: true, force: true });
    execFileSync(process.execPath, [path.join(ROOT, 'bin', 'ec.js'), 'sounds', copy], { stdio: 'ignore' });   // (into an empty folder)
    fs.cpSync(RIG_SHOW, copy, { recursive: true });
    try {
      await s.start('--net', path.join(copy, 'show.json'));
      await s.key('Shift+Cmd+R'); await sleep(5);  // the props answer
      const tick = await s.find((i) => i.kind === 'button' && i.label === '☐' && i.x < 60, 'the first checklist box');
      await s.click(tick.x, tick.y); await sleep(1);
      return crop('rig', lang, (await s.look()).shot);
    } finally { fs.rmSync(copy, { recursive: true, force: true }); }
  },
};

async function take(lang: string, pic: Pic) {
  const s = new Session(lang, pic);
  try {
    const file = await PICTURES[pic](s, lang);
    if (SITE) {
      const dest = path.join(SITE, 'images', DIRS[lang], `app-${pic}.webp`);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(file, dest);
    }
    console.log(`${lang} ${pic}: ${file}`);
    return null;
  } catch (e) { console.log(`${lang} ${pic}: FAILED ${(e as Error).message}`); return `${lang} ${pic}: ${(e as Error).message}`; }
  finally { await s.stop(); }
}

async function main() {
  const running = execFileSync('sh', ['-c', 'pgrep -fl "Endless Cues.app/Contents/MacOS" || true'], { encoding: 'utf8' }).trim();
  if (running) { console.error(`The show's app is running:\n${running}\nNot taking pictures beside it.`); process.exit(1); }
  const jobs = LANGS.flatMap((lang) => PICS.filter((p) => p !== 'rig').map((pic) => [lang, pic] as const));
  const failed: string[] = [];
  const t0 = Date.now();
  // the pictures that open no port, several at once; then the rig's, one at a time (its sessions open the app's ports)
  await Promise.all(Array.from({ length: Math.min(JOBS, jobs.length) }, async () => {
    for (let j = jobs.shift(); j; j = jobs.shift()) { const f = await take(j[0], j[1]); if (f) failed.push(f); }
  }));
  if (PICS.includes('rig')) {
    const started: ChildProcess[] = [];
    const have = execFileSync('sh', ['-c', 'pgrep -fl "ec.js fake-prop" || true'], { encoding: 'utf8' });
    for (const [name, extra] of [['lantern', []], ['doorbell', ['--kind', 'switch', '--port', '53101']]] as const) {
      if (!have.includes(`--name ${name}`)) started.push(spawn(process.execPath, [path.join(ROOT, 'bin', 'ec.js'), 'fake-prop', '--name', name, ...extra], { cwd: ROOT, stdio: 'ignore', detached: true }));
    }
    if (started.length) await sleep(1);
    try { for (const lang of LANGS) { const f = await take(lang, 'rig'); if (f) failed.push(f); } }
    finally { for (const p of started) { try { process.kill(-p.pid!); } catch { p.kill(); } } }
  }
  await sleep(4);                                  // the last app is still writing its settings as it quits
  if (!args.includes('--keep')) for (const f of fs.readdirSync(SCRATCH)) if (f !== 'out') fs.rmSync(path.join(SCRATCH, f), { recursive: true, force: true });
  console.log(`${LANGS.length * PICS.length - failed.length} pictures in ${Math.round((Date.now() - t0) / 1000)} s${SITE ? `, copied into ${SITE}` : ''}`);
  if (failed.length) { console.error(`\n${failed.length} failed:\n${failed.join('\n')}`); process.exit(1); }
}
main();
