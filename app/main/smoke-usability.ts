/**
 * The first minute, and a sound that goes missing, run by smoke.ts near its end. Checked here: the demo's first GOs
 * each start a sound; the empty list's keys; a sound opening on its Audio tab and the tab chosen staying; a sound
 * named in place in the list; the mixer folded to its heading, still saying what is turned down, in both modes; a sound
 * deleted while the show is open said at its GO, with the way to find it, marked, not offered as a problem to report,
 * in Show mode words alone; and the marks gone when the file is back.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Smoke, Snap } from './smoke';

async function run({ host, win, check, until, page, sleep, shot }: Pick<Smoke, 'host' | 'win' | 'check' | 'until' | 'page' | 'sleep' | 'shot'>) {
  const snap = () => host.snapshot() as Snap;
  const has = (sel: string) => page<boolean>(`!!document.querySelector(${JSON.stringify(sel)})`);
  const click = (sel: string) => page<boolean>(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);
  const text = (sel: string) => page<string>(`(document.querySelector(${JSON.stringify(sel)}) || {}).textContent || ''`);
  host.cmd({ op: 'panic', hard: true });
  host.cmd({ op: 'mode', mode: 'edit' });
  win.setContentSize(1480, 940);

  // ── an empty list says its two keys ──
  host.openUntitled();
  check('an empty list says which keys are GO and Panic', await until(async () => /Space.*GO.*Esc.*Panic/.test(await text('[data-keys-hint]')), 3000), await text('[data-keys-hint]'));

  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ec-smoke-usability-')), 'Demo.ecshow'), bell = path.join(dir, 'media', 'bell.wav');
  (require('../../examples/make-demo') as typeof import('../../examples/make-demo')).makeDemo(dir);
  host.open(dir);
  await until(() => snap().rows.length >= 10 && snap().mixer.audioReady, 6000);
  await until(() => page('document.querySelectorAll(".list tbody tr").length >= 10'), 3000);
  await until(() => Object.keys(snap().engine.durations).length >= 4, 6000);
  const top = () => host.document.doc.lists[0].cues;
  const pick = (id: string) => page<boolean>(`(() => { const r = document.querySelector('.list tr[data-cue="${id}"] td.c-name'); if (!r) return false; r.click(); return true; })()`);

  // ── the demo: a sound from each of the first three GOs ──
  for (let i = 0; i < 3; i++) {
    const was = new Set(snap().engine.active.map((a) => a.id));
    host.cmd({ op: 'go' });
    check(`the demo’s GO ${i + 1} starts a sound`, await until(() => snap().engine.active.some((a) => a.kind === 'audio' && !was.has(a.id)), 2000), snap().engine.active.map((a) => a.name));
    await sleep(400);
  }
  host.cmd({ op: 'panic', hard: true });

  // ── the inspector's tabs ──
  const sounds = top().filter((c) => c.type === 'audio'), memo = top().find((c) => c.type === 'memo')!;
  const on = (tab: string) => until(() => has(`[data-insp-tab="${tab}"].on`), 2000);
  await pick(memo.id); await click('[data-insp-tab="basics"]'); await pick(sounds[0].id);
  // (the tab was used by parts of the run before this one: what is held is that a choice stays for its type)
  await until(() => has('[data-insp-tab="time"]'), 2000);          // (the memo's inspector has no such tab: the sound's is drawn a moment after it is picked)
  await click('[data-insp-tab="time"]'); await pick(sounds[1].id);
  check('a tab chosen on one sound stays on the next', await on('time'));
  await pick(memo.id);
  check('…and is not carried to another type of cue', await on('basics'));
  await click('[data-insp-tab="triggers"]'); await pick(sounds[0].id);
  check('…but Triggers is', await on('triggers'));
  await click('[data-insp-tab="type"]');

  // ── the mixer, folded ──
  host.cmd({ op: 'master', db: -12, commit: true });
  if (await has('[data-mixer-fold][aria-expanded="false"]')) await click('[data-mixer-fold]');
  await click('[data-mixer-fold]');
  check('the mixer folds to its heading', await until(async () => !(await has('[data-mixer] .knobs')) && !(await has('[data-mixer] .strip.master')), 2000));
  check('…which still says the Master is down', await until(async () => /12/.test(await text('[data-mixer-said="master"]')), 2000), await text('[data-mixer]'));
  check('…and keeps LIMIT', await has('[data-mixer] .limit'));
  await shot('usability-mixer-folded');
  host.cmd({ op: 'mode', mode: 'show' });
  await until(() => has('[data-mixer-locked]'), 2000);
  await click('[data-mixer-fold]');
  check('…and opens again, in Show mode too', await until(() => has('[data-mixer] .strip.master'), 2000));
  host.cmd({ op: 'mode', mode: 'edit' });
  host.cmd({ op: 'undo' });
  host.cmd({ op: 'master', db: 0 });

  // ── a sound deleted while the show is open ──
  const five = top().find((c) => c.number === '5')!, kept = fs.readFileSync(bell);
  const broken = () => snap().problems.filter((p) => p.level === 'error').length;
  await page('document.activeElement && document.activeElement.blur()');
  // (a problem an earlier part of the run made on purpose may still be offered: in Show mode as a mark, with no button to
  // put it away until Edit is drawn)
  await until(async () => { if (await has('[data-issue-dismiss]')) await click('[data-issue-dismiss]'); return !(await has('[data-issue], [data-issue-mark]')); }, 3000);
  fs.rmSync(bell);
  host.cmd({ op: 'jump', number: '5' });
  await sleep(400);
  host.cmd({ op: 'go' });
  check('a sound deleted while the show is open is said at its GO: which cue, which file', await until(async () => /Cue 5: bell\.wav is missing/.test(await text('[data-file-trouble="missing"]')), 3000), await text('.toast'));
  check('…with Find…, and nothing offered to report', await has('[data-file-find]') && !(await has('[data-issue]')), await text('[data-issue]'));
  check('…its row is marked and the footer counts it', snap().problems.some((p) => p.id === five.id && /missing/.test(p.why)) && await until(async () => /3 broken/.test(await text('.footer .bads')), 2000), await text('.footer'));
  await shot('usability-missing');
  host.cmd({ op: 'mode', mode: 'show' });
  host.cmd({ op: 'file-seen' });
  await until(async () => !(await has('[data-file-trouble]')), 2000);
  host.cmd({ op: 'jump', number: '5' });
  await sleep(400);
  host.cmd({ op: 'go' });
  check('…in Show mode, a GO on it known to be missing says so in words alone, and takes no focus', await until(() => has('[data-file-trouble="missing"]'), 3000) && !(await has('[data-file-trouble] button')) && await page('document.activeElement === document.body'));
  await shot('usability-missing-show');
  fs.writeFileSync(bell, kept);
  check('…the file back, the marks go by themselves', await until(async () => broken() === 0 && !(await has('[data-file-trouble]')) && !(await has('.footer .bads')), 5000), snap().problems);
  host.cmd({ op: 'fire', id: five.id });
  check('…and it plays', await until(() => snap().engine.active.some((a) => a.id === five.id), 2000));
  host.cmd({ op: 'panic', hard: true });
  host.cmd({ op: 'mode', mode: 'edit' });

  // ── a file that is there and cannot be read ──
  fs.writeFileSync(bell, 'not a sound');
  await sleep(400);
  host.cmd({ op: 'fire', id: five.id });
  check('a file that is there but is not a sound “cannot be read”, and leads to its cue', await until(async () => /cannot be read/.test(await text('[data-file-trouble="unreadable"]')), 3000) && await has('[data-file-show]') && !(await has('[data-issue]')), await text('.toast'));
  check('…its row says so', snap().problems.some((p) => p.id === five.id && /cannot be read/.test(p.why)), snap().problems);
  fs.writeFileSync(bell, kept);
  check('…and mended, it is good again', await until(() => broken() === 0, 5000), snap().problems);
  host.cmd({ op: 'file-seen' });

  // ── a sound's name, with its Audio tab in front (a sound added comes named after its file) ──
  await pick(five.id);
  await page(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`);
  check('Enter names the sound selected, in the list, whichever tab is in front', await until(() => page('(() => { const i = document.querySelector(".list td.c-name input.inline"); return !!i && document.activeElement === i; })()'), 3000));
  await page('document.activeElement.blur()');
}

export { run };
