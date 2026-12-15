// What a QLab workspace's Audio and Fade cues bring across of rate and the integrated fade, and of a musical's tracks,
// clicks and slices; what the import flags, and the report the show keeps.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { importQlab, envelopeOf } from '../core/import/qlab';
import * as show from '../core/show/show';
import * as showCheck from '../core/show/check';
import { DESKS } from './users/materials';
import type { Cue, ShowDoc } from '../core/show/types';

test('an Audio cue’s rate comes across, with a note to check its pitch', () => {
  const file = path.join(__dirname, 'fixtures/small.qlab5');
  const { doc, report } = importQlab(fs.readFileSync(file), { file });
  let walk = null as Cue | null;
  show.walk(doc, (c) => { if (c.name === 'Walk-in 1') walk = c; });
  assert.equal(walk!.rate, 1.1);
  assert.ok(report.issues.some((i) => i.cue.includes('Walk-in 1') && /plays at rate 1\.1/.test(i.why)));
  assert.equal(show.normalise(doc).warnings.length, 0, 'and the show it makes is a clean one');
});

test('an integrated fade is read as a level envelope over the stretch the cue plays, when it is written as points', () => {
  // (the shape guessed at: see envelopeOf; no real workspace has confirmed it)
  assert.deepEqual(envelopeOf({ integratedFade: { points: ['{0, 0}', '{0.25, 1}', '{1, 0.5}'] } }, 2, 10), [[2, -60], [4, 0], [10, -6]]);
  assert.deepEqual(envelopeOf({ integratedFadePoints: [{ x: 0, y: 1 }, { x: 1, y: 0 }] }, 0, 4), [[0, 0], [4, -60]]);
  assert.equal(envelopeOf({ integratedFade: { points: ['{0, 0}', 'nonsense'] } }, 0, 4), null);
  assert.equal(envelopeOf({ doFade: true }, 0, 4), null, 'nothing recognised: the report says to draw it again');
  assert.equal(envelopeOf({ integratedFade: [[0, 0], [1, 1]] }, 0, 0), null, 'a cue of unknown length cannot place it');
});

test('an integrated fade as QLab 5.6 saves it: the main level along a custom curve, flat (no change) as it comes', () => {
  // (the shape read back from a workspace QLab 5.6.3 made with the fade switched on: see envelopeOf)
  const fade = (down: [number, number][], more: object = {}) => ({ doFade: true, lockFadeToCue: true, ...more, fade: { duration: 4, fadeMode: 3,
    entries: { 0: { row: 0, column: 0, startValue: 1, endValue: 0, live: true } },
    shapes: { upShape: { type: 3, shapeEntries: [{ t: 0, v: 0 }, { t: 1, v: 1 }] }, downShape: { type: 3, shapeEntries: down.map(([t, v]) => ({ t, v })) }, domain: { mode: 1 }, mirrorShape: false } } });
  assert.deepEqual(envelopeOf(fade([[0, 1], [1, 1]]), 0, 10), [], 'as it comes: a flat line, nothing to draw');
  // a dip to half-way down the fader in the middle of the cue, and back
  const dip = envelopeOf(fade([[0, 1], [0.5, 0.5], [1, 1]]), 2, 12)!;
  assert.deepEqual([dip[0], dip[dip.length - 1]], [[2, 0], [12, 0]], 'at its level at both ends of the stretch it plays');
  const mid = dip.find((p) => p[0] === 7)!;
  assert.ok(Math.abs(mid[1] - -14.8) < 0.2, `half-way down a fader is about −15 dB (${mid[1]})`);
  assert.ok(dip.length > 3 && dip.every((p, i) => !i || p[0] > dip[i - 1][0]), 'in time order, with points between the drawn ones so the line follows a fader');
  // down to silence at the end: a fade out drawn into the cue
  const out = envelopeOf(fade([[0, 1], [0.75, 1], [1, 0]]), 0, 8)!;
  assert.deepEqual([out[0], out[out.length - 1]], [[0, 0], [8, -60]]);
  assert.ok(out.filter((p) => p[0] <= 6).every((p) => p[1] === 0), 'untouched until the fade begins');
  // not locked to the cue: over the fade's own time from the cue's start
  const free = envelopeOf(fade([[0, 1], [1, 0]], { lockFadeToCue: false }), 1, 20)!;
  assert.deepEqual([free[0][0], free[free.length - 1]], [1, [5, -60]]);
});

// The workspace a virtual user brings (test/users/materials/songbook.qlab5), with its sounds beside it.
function songbook() {
  const desk = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-songbook-'));
  DESKS.marcus(desk);
  const file = path.join(desk, 'Songbook', 'Songbook.qlab5');
  return importQlab(fs.readFileSync(file), { file });
}
const named = (doc: ShowDoc, name: string) => { let hit = null as Cue | null; show.walk(doc, (c) => { if (c.name === name) hit = c; }); return hit!; };

test('a click QLab sent to outputs 3 and 4 alone comes across on them, at its level, and flagged to check', () => {
  const { doc } = songbook();
  const click = named(doc, 'Opening click');
  assert.deepEqual(click.outputs, [{ 3: 0 }, { 4: 0 }], 'its left on 3, its right on 4, nothing on 1–2');
  assert.equal(click.gainDb, 0, 'at 0 dB: not silent');
  assert.equal(click.flagged, true);
  assert.match(String(click.notes), /^From QLab: had its own output routing: it came across as outputs 3–4/);
  // the tracks stay on their bus, at their level
  const track = named(doc, 'Opening track');
  assert.equal(track.outputs, undefined);
  assert.equal(track.gainDb, -6);
});

test('the Finale’s slices: a stretch four times, then the bows vamp 0:30–0:38 until it is devamped', () => {
  const finale = named(songbook().doc, 'Finale track');
  assert.deepEqual(finale.loops!.map((l) => [l.start, l.end, l.count ?? null, !!l.hold]), [[20, 30, 4, false], [30, 38, null, true]]);
});

test('an imported Mic cue waits, disarmed, for its input to be chosen; every cue the report names is flagged with its line', () => {
  const { doc, report } = songbook();
  const mic = named(doc, 'Reverb return up');
  assert.equal(mic.armed, false);
  assert.equal(mic.input, undefined);
  assert.ok(report.issues.some((i) => i.id === mic.id && /disarmed until you choose its input/.test(i.why)));
  const tc = named(doc, 'Timecode to the lighting desk');
  assert.equal(tc.flagged, true);
  assert.match(String(tc.notes), /^From QLab: was a Timecode cue.*Check it/);
  for (const i of report.issues) if (i.id && !i.info) { let c = null as Cue | null; show.walk(doc, (x) => { if (x.id === i.id) c = x; }); assert.ok(!c || c.flagged, `${i.cue} is flagged`); }
  // the user's own notes stay, after the import's line
  const opening = named(doc, 'Opening');
  assert.equal(opening.notes, 'Vamp bars 9-12 until the scene change is done.', 'a cue the report does not name is left as it was');
  assert.ok(!opening.flagged);
});

test('the import report is kept in the show (through a save) with what came across, and Check counts the flagged cues', () => {
  const { doc, report } = songbook();
  const back = show.normalise(JSON.parse(show.stringify(doc))).doc;
  assert.deepEqual(back.imported!.summary, report.summary);
  assert.equal(back.imported!.counts.cues, report.counts.cues);
  assert.equal(back.imported!.made.audio, 6, 'six Audio cues came across');
  assert.equal(back.imported!.made.group, 3, 'and the three numbers’ groups');
  assert.equal(show.normalise({ format: 'endless-cues-show', version: 1, lists: [] }).doc.imported, undefined, 'a show that was not imported has none');
  let flagged = 0; show.walk(back, (c) => { if (c.flagged) flagged++; });
  assert.ok(flagged >= 5);
  assert.match(showCheck.summary(showCheck.checkShow(back), flagged), new RegExp(`· ${flagged} flagged$`));
  assert.equal(showCheck.summary([], 2), 'Nothing wrong · 2 flagged');
});
