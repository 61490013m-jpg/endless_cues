/** What is kept beside a show: timed backups, templates and settings files, and the playback log. */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as show from '../core/show/show';
import * as backups from '../core/show/backups';
import * as templates from '../core/show/show-templates';
import { applyOps } from '../core/show/ops';
import { ShowDocument } from '../core/show/document';
import { PlayLog, toCsv, CSV_HEAD } from '../core/engine/playlog';
import type { PlayEntry } from '../core/engine/playlog';
import { createHub } from '../core/net/hub';
import { build } from './helpers';

const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `ec-${name}-`));
const sample = () => build([
  { op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', name: 'Rain', file: 'media/rain.wav' } },
  { op: 'cue.add', cue: { type: 'fade', number: '2', target: '@a' } },
]).doc;

test('a backup is the working document at a moment; an unchanged show makes no second one', () => {
  const dir = tmp('backups');
  const doc = sample();
  const t0 = new Date(2026, 2, 14, 19, 5, 9).getTime();
  const first = backups.write(dir, doc, { now: t0 })!;
  assert.equal(first.name, '2026-03-14 19.05.09.json');
  assert.equal(backups.write(dir, doc, { now: t0 + 300000 }), null, 'nothing changed: nothing written');
  const changed = applyOps(doc, [{ op: 'cue.set', id: '#1', props: { gainDb: -6 } }]).doc;
  const second = backups.write(dir, changed, { now: t0 + 600000 })!;
  assert.deepEqual(backups.list(dir).map((b) => b.name), [second.name, first.name], 'newest first');
  assert.equal(backups.read(dir, first.name).lists[0].cues[0].gainDb, undefined);
  assert.equal(backups.read(dir, second.name).lists[0].cues[0].gainDb, -6);
  assert.throws(() => backups.read(dir, '../show.json'), /no backup/);
});

test('backups are pruned: the newest are kept, then the last of each day', () => {
  const dir = tmp('prune');
  let doc = sample();
  const day = 86400000, t0 = new Date(2026, 0, 1, 12, 0, 0).getTime();
  // four a day for five days, keeping only the newest three
  for (let d = 0; d < 5; d++) for (let k = 0; k < 4; k++) {
    doc = applyOps(doc, [{ op: 'cue.set', id: '#1', props: { gainDb: -(d * 4 + k + 1) } }]).doc;
    backups.write(dir, doc, { now: t0 + d * day + k * 60000, keep: 3 });
  }
  const names = backups.list(dir).map((b) => b.name);
  assert.deepEqual(names, ['2026-01-05 12.03.00.json', '2026-01-05 12.02.00.json', '2026-01-05 12.01.00.json',
    '2026-01-05 12.00.00.json', '2026-01-04 12.03.00.json', '2026-01-03 12.03.00.json', '2026-01-02 12.03.00.json', '2026-01-01 12.03.00.json']);
  assert.equal(backups.surplus(backups.list(dir), { keep: 3, days: 2 }).length, 3, 'and only for so many days');
});

test('going back to a backup is an edit: undoable, and not kept until saved', () => {
  const dir = path.join(tmp('restore'), 'T.ecshow');
  const d = ShowDocument.open(dir);
  d.edit([{ op: 'cue.add', cue: { type: 'memo', number: '1', name: 'Before' } }]); d.save();
  const b = backups.write(backups.dirOf(dir), d.doc)!;
  d.edit([{ op: 'cue.set', id: '#1', props: { name: 'After' } }]); d.save();
  assert.equal(d.replace(backups.read(backups.dirOf(dir), b.name), { label: 'backup' }), true);
  assert.equal(d.doc.lists[0].cues[0].name, 'Before');
  assert.equal(d.dirty, true, 'the show file still says After until it is saved');
  assert.equal(ShowDocument.open(dir).saved.lists[0].cues[0].name, 'After');
  d.undo();
  assert.equal(d.doc.lists[0].cues[0].name, 'After');
  assert.equal(d.replace(d.doc), false, 'the same document is no edit');
});

test('a template starts a new show: the same cues and settings, a new id, its sounds found, no secrets', () => {
  const dir = tmp('templates');
  let doc = sample();
  doc = applyOps(doc, [{ op: 'show.set', path: 'modules.osc-control.passcode', value: '4321' }, { op: 'show.set', path: 'modules.backup-link.passcode', value: 'abcd1234' },
    { op: 'show.set', path: 'settings.go.panicFade', value: 2.5 }]).doc;
  const t = templates.templateOf(doc, { name: 'Our: usual/rig', showDir: path.join(dir, 'Old.ecshow') });
  assert.equal(JSON.stringify(t).includes('4321') || JSON.stringify(t).includes('abcd1234'), false, 'no passcode or key leaves the show');
  const saved = templates.save(dir, t);
  assert.equal(saved.name, 'Our usual rig');
  assert.deepEqual(templates.list(dir).map((x) => x.name), ['Our usual rig']);
  const made = templates.showFrom(templates.read(saved.file), 'New one');
  assert.notEqual(made.id, doc.id);
  assert.equal(made.title, 'New one');
  assert.equal(made.settings.go.panicFade, 2.5);
  assert.equal(made.lists[0].cues[0].file, path.join(dir, 'Old.ecshow', 'media/rain.wav'), 'a sound is named by where it is, so the new show plays it');
  assert.equal(made.lists[0].cues[1].target, made.lists[0].cues[0].id, 'targets still point at their cues');
  assert.equal(doc.lists[0].cues[0].file, 'media/rain.wav', 'the show it was made from is untouched');
  assert.throws(() => templates.showFrom({ format: 'something else' }), /not an Endless Cues template/);
});

test('settings travel as a file: imported as one checked edit, and the show keeps its own passcodes', () => {
  let from = sample();
  from = applyOps(from, [
    { op: 'show.set', path: 'settings.audio.buses', value: [{ id: 'music', name: 'Band', db: -3, out: 3 }, { id: 'effects', name: 'FX', db: 0 }] },
    { op: 'show.set', path: 'settings.network.patches', value: [{ id: 'desk', name: 'Desk', host: '10.0.0.9', port: 8000 }] },
    { op: 'show.set', path: 'modules.osc-control', value: { enabled: true, passcodes: [{ code: '1111', view: true, edit: true, control: true }] } },
  ]).doc;
  const file = JSON.parse(JSON.stringify(templates.settingsOf(from)));
  assert.equal(file.modules['osc-control'].passcodes, '');
  const mine = applyOps(sample(), [{ op: 'show.set', path: 'modules.osc-control.passcodes', value: [{ code: '9999', view: true, edit: true, control: true }] }]).doc;
  const r = applyOps(mine, templates.settingsOps(file, mine));
  assert.deepEqual(r.doc.settings.audio.buses.map((b) => [b.id, b.name, b.out]), [['music', 'Band', 3], ['effects', 'FX', undefined]]);
  assert.equal(r.doc.settings.network.patches[0].host, '10.0.0.9');
  assert.deepEqual([r.doc.modules['osc-control'].enabled, (r.doc.modules['osc-control'].passcodes || [])[0].code], [true, '9999']);
  assert.equal(r.doc.lists[0].cues.length, 2, 'the cues are not touched');
  assert.throws(() => templates.settingsOps({ format: 'endless-cues-show' }, mine), /not an Endless Cues settings file/);
  // a file with a setting this app cannot hold is refused whole
  const bad = JSON.parse(JSON.stringify(file)); bad.settings.network.patches[0].port = 'eight thousand';
  assert.throws(() => applyOps(mine, templates.settingsOps(bad, mine)), /a patch needs a "port"/);
});

test('the playback log: what played, when, and for how long it was heard', () => {
  let t = new Date(2026, 2, 14, 19, 30, 0).getTime();
  const written: PlayEntry[] = [];
  const log = new PlayLog({ now: () => t, onEntry: (e) => written.push(e) });
  log.started('a', { file: 'media/rain.wav', number: '1', name: 'Rain, "heavy"', mode: 'show' });
  t += 10000; log.paused('a');
  t += 5000; log.resumed('a');          // five seconds paused are not five seconds played
  t += 2500;
  log.started('b', { file: 'media/bell.wav', number: '2', name: 'Bell', mode: 'show' });
  t += 1000;
  assert.equal(log.ended('a')!.secs, 13.5);
  assert.equal(log.ended('a'), null, 'ended once');
  log.started('b', { file: 'media/bell.wav', number: '2', name: 'Bell', mode: 'show' });       // fired again while it plays: two plays
  t += 61000; log.endAll();
  assert.deepEqual(written.map((e) => [e.number, e.secs]), [['1', 13.5], ['2', 1], ['2', 61]]);
  assert.equal(toCsv(log.entries()), `${CSV_HEAD}\n2026-03-14,19:30:00,1,"Rain, ""heavy""",media/rain.wav,13.5,0:14,show\n2026-03-14,19:30:17,2,Bell,media/bell.wav,1.0,0:01,show\n2026-03-14,19:30:18,2,Bell,media/bell.wav,61.0,1:01,show\n`);
});

test('an output held back sends nothing and says so in the monitor', () => {
  const hub = createHub({ dryRun: true });
  hub.configure({ patches: [{ id: 'desk', name: 'Desk', host: '10.0.0.9', port: 8000 }] });
  assert.equal(hub.send('desk', '/cue/1/fire').ok, true);
  hub.hold('held back: OSC out is switched off for rehearsal');
  const e = hub.send('desk', '/cue/2/fire');
  assert.deepEqual([e.ok, e.held, e.why], [false, true, 'held back: OSC out is switched off for rehearsal']);
  assert.equal((hub.status().patches.desk as { error?: string }).error || '', '', 'it is not the patch that is at fault');
  hub.hold('');
  assert.equal(hub.send('desk', '/cue/3/fire').ok, true);
  assert.deepEqual(hub.monitor().filter((x) => x.dir === 'out').map((x) => [x.text, x.ok]), [['/cue/1/fire', true], ['/cue/2/fire', false], ['/cue/3/fire', true]]);
  hub.close();
});

// ── what a crash, a full disk or a power cut must not take ────────────────────

test('a show with no folder is journalled whole while it has a cue, and the journal goes when it is left on purpose', () => {
  const file = path.join(tmp('untitled'), 'settings', 'untitled.unsaved.json');
  const d = new ShowDocument({ journalFile: file });
  d.journal();
  assert.equal(fs.existsSync(file), false, 'an empty new show is not worth a file');
  assert.equal(d.unkept, false);
  d.edit([{ op: 'cue.add', cue: { type: 'memo', number: '1', name: 'Places' } }]);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).lists[0].cues[0].name, 'Places', 'the whole show, as it is now');
  assert.equal(d.unkept, true, 'a show with a cue and no folder would be lost by closing it');
  d.edit([{ op: 'cue.set', id: '#1', props: { name: 'Beginners' } }]);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).lists[0].cues[0].name, 'Beginners');
  // read back after a crash: the same show
  const back = new ShowDocument({ doc: JSON.parse(fs.readFileSync(file, 'utf8')), journalFile: file });
  assert.equal(show.stringify(back.doc), show.stringify(d.doc));
  assert.equal(back.unkept, true, 'not dirty (nothing was changed since), and still in no folder');
  d.dropJournal();
  assert.equal(fs.existsSync(file), false);
  d.dropJournal();
  // not left after all (the quit did not happen), and worked on again: journalled again from that edit
  d.edit([{ op: 'cue.set', id: '#1', props: { name: 'Again' } }]);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).lists[0].cues[0].name, 'Again');
});

test('an imported show is journalled from the start, and a show somebody else left in that file is never deleted by an empty one', () => {
  const file = path.join(tmp('untitled2'), 'untitled.unsaved.json');
  const imported = new ShowDocument({ doc: sample(), journalFile: file });
  imported.journal();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).lists[0].cues.length, 2);
  // the next start of the app: a new, empty show does not own that file
  const empty = new ShowDocument({ journalFile: file });
  empty.journal(); empty.dropJournal();
  assert.equal(fs.existsSync(file), true, 'still there to be offered back');
});

test('a show in a folder: unkept is its pending changes, and its journal is beside it as before', () => {
  const dir = path.join(tmp('kept'), 'A.ecshow');
  const d = ShowDocument.open(dir);
  assert.equal(d.unkept, false);
  d.edit([{ op: 'cue.add', cue: { type: 'memo', number: '1' } }]);
  assert.equal(d.unkept, true);
  assert.ok(fs.existsSync(path.join(dir, 'show.unsaved.json')));
  d.save();
  assert.equal(d.unkept, false);
  assert.equal(fs.existsSync(path.join(dir, 'show.unsaved.json')), false);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), [], 'no half-written file is left behind');
});

test('a save that cannot be written throws, leaves the old show file whole and the changes still pending', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const dir = path.join(tmp('full'), 'A.ecshow');
  const d = ShowDocument.open(dir);
  d.edit([{ op: 'cue.add', cue: { type: 'memo', number: '1', name: 'One' } }]);
  d.save();
  const before = fs.readFileSync(path.join(dir, 'show.json'), 'utf8');
  d.edit([{ op: 'cue.set', id: '#1', props: { name: 'Two' } }]);
  fs.chmodSync(dir, 0o555);                                  // (a folder nothing can be written into: a drive gone read-only)
  try {
    assert.throws(() => d.save());
    assert.equal(d.dirty, true, 'still pending: nothing claims to be saved');
    assert.equal(fs.readFileSync(path.join(dir, 'show.json'), 'utf8'), before);
  } finally { fs.chmodSync(dir, 0o755); }
  d.save();
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'show.json'), 'utf8')).lists[0].cues[0].name, 'Two');
});

test('a show file that cannot be read is not a dead end: its last version opens in its place, and the changes since come back', () => {
  const dir = path.join(tmp('broken'), 'A.ecshow');
  const d = ShowDocument.open(dir);
  d.edit([{ op: 'cue.add', cue: { type: 'memo', number: '1', name: 'Saved' } }]);
  d.save();
  d.edit([{ op: 'cue.add', cue: { type: 'memo', number: '2', name: 'Pending' } }]);       // journalled, not saved
  const file = path.join(dir, 'show.json');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').slice(0, 40));                   // cut short, as a full disk leaves it
  let err: unknown;
  try { ShowDocument.open(dir); } catch (e) { err = e; }
  assert.equal((err as Error).name, 'ShowUnreadable');
  assert.match((err as Error).message, /cut short or damaged/);
  assert.match((err as { rescue: { label: string } }).rescue.label, /^the version saved .* \(v1\)$/);
  assert.equal(fs.readFileSync(file, 'utf8').length, 40, 'nothing is touched until somebody says so');
  const back = ShowDocument.open(dir, { rescue: true });
  assert.match(back.rescued!, /^the version saved/);
  assert.deepEqual(back.doc.lists[0].cues.map((c) => c.name), ['Saved', 'Pending']);
  assert.equal(back.recovered, true, 'the changes since that version are back, still unsaved');
  assert.deepEqual(back.saved.lists[0].cues.map((c) => c.name), ['Saved']);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).lists[0].cues.length, 1, 'the show file is a show again');
  const kept = fs.readdirSync(dir).filter((n) => n.startsWith('show.json.unreadable-'));
  assert.equal(kept.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, kept[0]), 'utf8').length, 40, 'the unreadable file is kept, not written over');
});

test('a show file whose format is no longer its own (one byte gone wrong) is unreadable like one cut short: its last version is offered', () => {
  const dir = path.join(tmp('broken4'), 'D.ecshow');
  const d = ShowDocument.open(dir);
  d.edit([{ op: 'cue.add', cue: { type: 'memo', number: '1', name: 'Saved' } }]);
  d.save();
  const file = path.join(dir, 'show.json');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('endless-cues-show', 'endless-c:es-show'));
  assert.throws(() => ShowDocument.open(dir), (e: Error & { rescue: { label: string } | null }) => e.name === 'ShowUnreadable' && /it is not a show/.test(e.message) && /\(v1\)$/.test(e.rescue!.label));
  assert.deepEqual(ShowDocument.open(dir, { rescue: true }).doc.lists[0].cues.map((c) => c.name), ['Saved']);
  fs.writeFileSync(file, '{}');
  assert.throws(() => ShowDocument.open(dir), (e: Error) => e.name === 'ShowUnreadable');
  // a show whose settings hold something of the wrong kind where others should be: damaged, not a crash
  const saved = JSON.parse(show.stringify(ShowDocument.open(dir, { rescue: true }).doc));
  for (const hurt of [(o: any) => { o.settings = 'x'; }, (o: any) => { o.settings.audio = 5; }, (o: any) => { o.settings.network = []; }]) {
    const o = JSON.parse(JSON.stringify(saved)); hurt(o);
    fs.writeFileSync(file, JSON.stringify(o));
    assert.throws(() => ShowDocument.open(dir), (e: Error & { rescue: unknown }) => e.name === 'ShowUnreadable' && /it is damaged/.test(e.message) && !!e.rescue);
  }
  // a show from a newer app is not offered an older version in its place: it says to update
  fs.writeFileSync(file, JSON.stringify({ ...saved, version: 99 }));
  assert.throws(() => ShowDocument.open(dir), /newer Endless Cues/);
});

test('an unreadable show file with no version opens its newest backup; with neither, it says there is nothing', () => {
  const dir = path.join(tmp('broken2'), 'B.ecshow');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'show.json'), '');
  assert.throws(() => ShowDocument.open(dir), (e: Error & { rescue: unknown }) => e.name === 'ShowUnreadable' && e.rescue === null && /it is empty/.test(e.message));
  assert.throws(() => ShowDocument.open(dir, { rescue: true }), /cannot be read/, 'nothing to open in its place: still an error, and the file untouched');
  assert.equal(fs.readFileSync(path.join(dir, 'show.json'), 'utf8'), '');
  backups.write(backups.dirOf(dir), sample(), { now: new Date(2026, 2, 14, 19, 5, 9).getTime() });
  const back = ShowDocument.open(dir, { rescue: true });
  assert.equal(back.rescued, 'the backup taken 2026-03-14 19:05:09');
  assert.equal(back.doc.lists[0].cues.length, 2);
});

// ── Save As: the copy taken to the venue has every file ───────────────────────

import { collect, collectedText, reaim } from '../core/show/collect';

test('Save As brings every file along: a folder of sounds keeps its shape, files from elsewhere come into media/, MIDI files too', () => {
  const root = tmp('collect'), from = path.join(root, 'My sounds'), to = path.join(root, 'Tour.ecshow'), else_ = path.join(root, 'elsewhere');
  for (const [f, text] of Object.entries({ [path.join(from, 'rain.wav')]: 'rain', [path.join(from, 'act1', 'storm.wav')]: 'storm', [path.join(from, 'media', 'bell.wav')]: 'bell',
    [path.join(from, 'song.mid')]: 'midi', [path.join(else_, 'voice.wav')]: 'voice', [path.join(else_, 'other', 'voice.wav')]: 'another voice', [path.join(else_, 'clip.mp4')]: 'clip' })) {
    fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text);
  }
  const doc = build([
    { op: 'cue.add', cue: { type: 'audio', number: '1', file: 'rain.wav' } },
    { op: 'cue.add', cue: { type: 'audio', number: '2', file: 'act1/storm.wav' } },
    { op: 'cue.add', cue: { type: 'audio', number: '3', file: 'media/bell.wav' } },
    { op: 'cue.add', cue: { type: 'midifile', number: '4', file: 'song.mid' } },
    { op: 'cue.add', cue: { type: 'audio', number: '5', file: path.join(else_, 'voice.wav') } },
    { op: 'cue.add', cue: { type: 'audio', number: '6', file: path.join(else_, 'other', 'voice.wav') } },
    { op: 'cue.add', cue: { type: 'audio', number: '7', file: path.join(else_, 'voice.wav') } },
    { op: 'cue.add', cue: { type: 'video', number: '8', file: path.join(else_, 'clip.mp4') } },
    { op: 'cue.add', cue: { type: 'audio', number: '9', file: 'gone.wav' } },
    { op: 'cue.add', cue: { type: 'audio', number: '10', file: path.join(else_, 'lost.wav') } },
    { op: 'cue.add', cue: { type: 'audio', number: '11', file: '//server/share/far.wav' } },
  ]).doc;
  const r = collect(doc, { from, to, skip: (f) => f.startsWith('//') });
  const read = (f: string) => fs.readFileSync(path.join(to, f), 'utf8');
  assert.deepEqual([read('rain.wav'), read('act1/storm.wav'), read('media/bell.wav'), read('song.mid')], ['rain', 'storm', 'bell', 'midi'], 'what was inside the folder is in the same place');
  assert.deepEqual([read('media/voice.wav'), read('media/voice-2.wav'), read('media/clip.mp4')], ['voice', 'another voice', 'clip'], 'two files of one name are both kept');
  const after = applyOps(doc, r.ops).doc.lists[0].cues.map((c) => c.file);
  assert.deepEqual(after.slice(0, 8), ['rain.wav', 'act1/storm.wav', 'media/bell.wav', 'song.mid', 'media/voice.wav', 'media/voice-2.wav', 'media/voice.wav', 'media/clip.mp4']);
  assert.deepEqual(after.slice(8), ['gone.wav', path.join(else_, 'lost.wav'), '//server/share/far.wav'], 'a missing file and a skipped one are left as they were');
  assert.deepEqual(r.missing, ['gone.wav', path.join(else_, 'lost.wav')]);
  assert.equal(r.copied, 7);
  assert.equal(collectedText(r), '7 files, 1 MB, copied into the show folder. The originals are untouched. 2 files could not be found and did not come along: gone.wav, lost.wav.');
  assert.equal(fs.readFileSync(path.join(else_, 'voice.wav'), 'utf8'), 'voice', 'the originals are untouched');
  // again, onto what is already there: nothing is copied twice, and the answer is the same
  const again = collect(applyOps(doc, r.ops).doc, { from: to, to, skip: (f) => f.startsWith('//') });
  assert.deepEqual([again.copied, again.ops.length, again.missing], [0, 0, ['gone.wav', path.join(else_, 'lost.wav')]]);
});

test('Save As from a show with no folder: sounds named by where they are come into media/, and nothing to say is nothing said', () => {
  const root = tmp('collect2'), to = path.join(root, 'New.ecshow');
  fs.writeFileSync(path.join(root, 'a.wav'), 'a');
  const doc = build([{ op: 'cue.add', cue: { type: 'audio', number: '1', file: path.join(root, 'a.wav') } }, { op: 'cue.add', cue: { type: 'memo', number: '2' } }]).doc;
  const r = collect(doc, { from: null, to });
  assert.deepEqual(r.ops, [{ op: 'cue.set', id: doc.lists[0].cues[0].id, props: { file: 'media/a.wav' } }]);
  assert.deepEqual(r.names, { [path.join(root, 'a.wav')]: 'media/a.wav' }, 'how each name changed, for other copies of the show (its undo steps)');
  assert.equal(reaim(JSON.parse(JSON.stringify(doc)), r.names).lists[0].cues[0].file, 'media/a.wav');
  assert.equal(collectedText({ ops: [], copied: 0, bytes: 0, missing: [], names: {} }), '');
});

test('a rescue that cannot be written leaves the folder as it was: the unreadable file still there, and the changes journalled', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const dir = path.join(tmp('broken3'), 'C.ecshow');
  const d = ShowDocument.open(dir);
  d.edit([{ op: 'cue.add', cue: { type: 'memo', number: '1', name: 'Saved' } }]);
  d.save();
  d.edit([{ op: 'cue.add', cue: { type: 'memo', number: '2', name: 'Pending' } }]);
  const file = path.join(dir, 'show.json');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').slice(0, 40));
  fs.chmodSync(dir, 0o555);                                  // (the disk is still full: nothing can be written)
  try { assert.throws(() => ShowDocument.open(dir, { rescue: true })); } finally { fs.chmodSync(dir, 0o755); }
  assert.equal(fs.readFileSync(file, 'utf8').length, 40, 'the show file is where it was, not moved away');
  assert.ok(fs.existsSync(path.join(dir, 'show.unsaved.json')), 'and the journal with it');
  const back = ShowDocument.open(dir, { rescue: true });     // and once it can be written, the rescue goes through whole
  assert.deepEqual(back.doc.lists[0].cues.map((c) => c.name), ['Saved', 'Pending']);
});
