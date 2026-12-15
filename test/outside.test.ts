import test from 'node:test';
import assert from 'node:assert/strict';
import * as show from '../core/show/show';
import { applyOps } from '../core/show/ops';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { outsideChange, clashes } from '../core/show/outside';
import { ShowDocument } from '../core/show/document';
import * as versions from '../core/show/versions';
import { build } from './helpers';
import type { Op } from '../core/show/ops';
import type { ShowDoc } from '../core/show/types';

const base = () => build([
  { op: 'cue.add', cue: { type: 'audio', number: '1', name: 'Rain', file: 'rain.wav' } },
  { op: 'cue.add', cue: { type: 'audio', number: '2', name: 'Wind', file: 'wind.wav' } },
  { op: 'cue.add', cue: { type: 'memo', number: '3', name: 'Interval' } },
]).doc;
const edit = (d: ShowDoc, ops: Op[]) => applyOps(d, ops).doc;
const cue = (d: ShowDoc, n: string) => show.findByNumber(d, n)!;

test('a rename made outside comes in; a level changed in the window, not yet saved, stays', () => {
  const seen = base();
  const current = edit(seen, [{ op: 'cue.set', id: '#2', props: { gainDb: -12 } }]);
  const disk = edit(seen, [{ op: 'cue.set', id: '#1', props: { name: 'Heavy rain' } }]);
  const r = outsideChange(seen, disk, current)!;
  assert.equal(r.whole, false);
  assert.equal(cue(r.doc, '1').name, 'Heavy rain');
  assert.equal(cue(r.doc, '2').gainDb, -12, 'the window’s own change is kept');
  assert.deepEqual(r.changes.map((c) => c.kind), ['changed']);
});

test('cues added outside keep their ids and place', () => {
  const seen = base();
  const disk = edit(seen, [{ op: 'cue.add', after: '#1', cue: { type: 'memo', number: '1.5', name: 'Breath' } }]);
  const r = outsideChange(seen, disk, seen)!;
  assert.deepEqual(r.doc.lists[0].cues.map((c) => c.number), ['1', '1.5', '2', '3']);
  assert.equal(cue(r.doc, '1.5').id, cue(disk, '1.5').id);
});

test('nothing changed outside (the app’s own save read back): nothing to offer', () => {
  const seen = base();
  assert.equal(outsideChange(seen, seen, edit(seen, [{ op: 'cue.set', id: '#3', props: { name: 'x' } }])), null);
});

test('the same change made in both places is not offered again', () => {
  const seen = base();
  const both = edit(seen, [{ op: 'cue.set', id: '#1', props: { name: 'Heavy rain' } }]);
  assert.equal(outsideChange(seen, both, both), null);
});

test('a list added outside is offered with the file whole, and says so', () => {
  const seen = base();
  const disk = edit(seen, [{ op: 'list.add', name: 'Cart' }]);
  const r = outsideChange(seen, disk, seen)!;
  assert.equal(r.whole, true);
  assert.ok(r.doc.lists.some((l) => l.name === 'Cart'));
});

test('a cue renamed outside and given notes in the window keeps both', () => {
  const seen = base();
  const current = edit(seen, [{ op: 'cue.set', id: '#1', props: { notes: 'mine' } }]);
  const disk = edit(seen, [{ op: 'cue.set', id: '#1', props: { name: 'Heavy rain' } }]);
  const r = outsideChange(seen, disk, current)!;
  assert.deepEqual([cue(r.doc, '1').name, cue(r.doc, '1').notes], ['Heavy rain', 'mine']);
  assert.deepEqual(clashes(seen, disk, current), []);
});

test('where the file and the window changed the same thing two ways, it is said', () => {
  const seen = base();
  const current = edit(seen, [{ op: 'cue.set', id: '#1', props: { name: 'Drizzle' } }]);
  const disk = edit(seen, [{ op: 'cue.set', id: '#1', props: { name: 'Heavy rain' } }, { op: 'cue.set', id: '#2', props: { gainDb: -3 } }]);
  assert.deepEqual(clashes(seen, disk, current), ['1 Heavy rain']);
  assert.deepEqual(clashes(seen, edit(seen, [{ op: 'cue.remove', id: '#1' }]), current).length, 1, 'a cue removed in one and changed in the other');
});

// ── show.json changed on disk while the show is open: never written over in silence ──
const folder = () => { const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ec-outside-')), 'S.ecshow'); const d = ShowDocument.open(dir); d.replace(base()); d.save(); return d; };
const writeOutside = (d: ShowDocument, ops: Op[]) => fs.writeFileSync(ShowDocument.filePath(d.showDir!), show.stringify(edit(d.saved, ops)));
const onDisk = (d: ShowDocument) => show.normalise(JSON.parse(fs.readFileSync(ShowDocument.filePath(d.showDir!), 'utf8'))).doc;

test('Save refuses to write over a change made to show.json outside that nobody has answered', () => {
  const d = folder();
  writeOutside(d, [{ op: 'cue.set', id: '#2', props: { name: 'Gale' } }]);
  d.edit([{ op: 'cue.set', id: '#1', props: { name: 'Drizzle' } }]);
  assert.throws(() => d.save(), (err: Error) => err.name === 'DiskChanged');
  assert.equal(cue(onDisk(d), '2').name, 'Gale', 'the file is as the outside left it');
  const c = d.diskChange()!;
  assert.equal(c.outside!.whole, false);
  assert.deepEqual([cue(c.outside!.doc, '1').name, cue(c.outside!.doc, '2').name], ['Drizzle', 'Gale'], 'both can be kept');
});

test('Keep mine and save: what the file held is kept as a version first', () => {
  const d = folder();
  writeOutside(d, [{ op: 'cue.set', id: '#2', props: { name: 'Gale' } }]);
  d.edit([{ op: 'cue.set', id: '#1', props: { name: 'Drizzle' } }]);
  d.save({ over: true });
  assert.equal(cue(onDisk(d), '2').name, 'Wind');
  const kept = d.listVersions().find((v) => v.author === 'outside')!;
  assert.ok(kept, 'a version holds the file as it was');
  assert.equal(cue(versions.read(d.showDir!, kept.id).doc, '2').name, 'Gale');
  assert.equal(d.diskChange(), null, 'written: nothing outside to answer now');
});

test('an outside change proposed and accepted, then a save: no question, the file has both', () => {
  const d = folder();
  writeOutside(d, [{ op: 'cue.set', id: '#2', props: { name: 'Gale' } }]);
  d.edit([{ op: 'cue.set', id: '#1', props: { name: 'Drizzle' } }]);
  const c = d.diskChange()!;
  const p = d.proposeDocument(c.outside!.doc, { author: 'outside', disk: c.disk });
  d.edit([{ op: 'cue.set', id: '#3', props: { name: 'Bows' } }]);      // made in the window while it waits: Accept brings it under it
  d.accept(p.id);
  d.save();
  assert.deepEqual(['1', '2', '3'].map((n) => cue(onDisk(d), n).name), ['Drizzle', 'Gale', 'Bows']);
});

test('an outside change turned down: the save goes ahead, and what the file held is still kept as a version', () => {
  const d = folder();
  writeOutside(d, [{ op: 'cue.set', id: '#2', props: { name: 'Gale' } }]);
  const c = d.diskChange()!;
  const p = d.proposeDocument(c.outside!.doc, { author: 'outside', disk: c.disk });
  d.reject(p.id);
  d.edit([{ op: 'cue.set', id: '#1', props: { name: 'Drizzle' } }]);
  d.save();
  assert.equal(cue(onDisk(d), '2').name, 'Wind');
  assert.ok(d.listVersions().some((v) => v.author === 'outside'));
});

test('an outside change accepted, then undone: there is something to save, and the save takes it out of the file', () => {
  const d = folder();
  writeOutside(d, [{ op: 'cue.set', id: '#2', props: { name: 'Gale' } }]);
  const c = d.diskChange()!;
  d.accept(d.proposeDocument(c.outside!.doc, { author: 'outside', disk: c.disk }).id);
  d.undo();
  assert.equal(cue(d.doc, '2').name, 'Wind');
  assert.equal(d.dirty, true, 'the file still holds the change the window no longer has');
  d.save();
  assert.equal(cue(onDisk(d), '2').name, 'Wind');
  assert.equal(d.dirty, false);
});
