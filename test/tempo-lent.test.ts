// A sound with no beat of its own: Find the tempo says so, and a click started beside it lends it its bars.
import test from 'node:test';
import assert from 'node:assert';
import { tempoMap, lentTempo, MIN_CONFIDENCE } from '../core/audio/tempo';
import type { TempoCue } from '../core/audio/tempo';
import * as show from '../core/show/show';
import { rig, build } from './helpers';

const RATE = 11025, TAU = Math.PI * 2;
const near = (a: number, b: number, by: number) => Math.abs(a - b) <= by;
/** A stand-in for a musical's track (two notes held, swelling every 7 s: no beat at all) and, with `beat`, its
 *  click (the same, with a blip every `beat` seconds), made as the virtual users' are (test/users/materials.ts). */
const sound = (secs: number, seed: number, beat = 0) => {
  const x = new Float32Array(Math.round(secs * RATE)), f = 110 * 2 ** ((seed % 12) / 12);
  for (let i = 0; i < x.length; i++) {
    const t = i / RATE, edge = Math.min(1, t / 0.05, (secs - t) / 0.05);
    const pulse = beat ? Math.exp(-((t % beat) / 0.08)) * Math.sin(TAU * 880 * t) * 0.3 : 0;
    const pad = (Math.sin(TAU * f * t) + 0.5 * Math.sin(TAU * f * 1.5 * t + seed)) * 0.18 * (0.75 + 0.25 * Math.sin(TAU * t / 7));
    x[i] = (pad * 0.95 + pulse) * edge;
  }
  return x;
};

test('a held pad has no steady beat, though its loudness ripples at a steady rate; its click is 120', () => {
  // (seed 3's two notes ripple the onset envelope evenly enough to read as 130.68 bpm, at a grid that holds nowhere)
  for (const seed of [3, 5, 7]) {
    const r = tempoMap(sound(48, seed), RATE);
    assert.ok(!r || r.confidence < MIN_CONFIDENCE, `pad ${seed}: ${JSON.stringify(r && { bpm: r.bpm, confidence: r.confidence, covers: r.covers })}`);
  }
  for (const seed of [4, 8]) {
    const c = tempoMap(sound(48, seed, 0.5), RATE)!;
    assert.ok(c && c.confidence >= MIN_CONFIDENCE && near(c.bpm, 120, 0.02) && c.covers > 0.9, JSON.stringify(c));
  }
});

test('a track with no tempo takes its bars from the click started with it', () => {
  const track: TempoCue = { id: 't', type: 'audio', name: 'Opening track' };
  const click: TempoCue = { id: 'c', type: 'audio', name: 'Opening click', tempo: { bpm: 120, first: 0.25, bar: 4 } };
  const group = (kids: TempoCue[], mode?: string): TempoCue => ({ id: 'g', type: 'group', ...(mode ? { mode } : {}), children: kids });
  const lent = lentTempo(track, group([track, click]))!;
  assert.deepStrictEqual(lent.tempo, { bpm: 120, first: 0.25, bar: 4 });
  assert.strictEqual(lent.from.name, 'Opening click');
  // each one's Start and pre-wait: the click's bar line lands where the track is when the click is on it
  const late = lentTempo({ ...track, from: 10 }, group([{ ...track, from: 10 }, { ...click, preWait: 0.5 }]))!;
  assert.strictEqual(late.tempo.first, Math.round((0.25 + 10 + 0.5) % 2 * 1000) / 1000);
  // a click started 20 s into its file whose tempo changes: the sections move with it, and the one the track
  // starts in is its first
  const changes = lentTempo(track, group([track, { ...click, from: 20, tempo: { bpm: 120, first: 0, bar: 4, sections: [{ from: 16, bpm: 90, first: 16, bar: 4 }, { from: 32, bpm: 140, first: 32, bar: 3 }] } }]))!;
  assert.strictEqual(changes.tempo.bpm, 90);
  assert.deepStrictEqual(changes.tempo.sections, [{ from: 12, bpm: 140, first: 12, bar: 3 }]);
  // not lent: a track with its own tempo, a group that does not start them together, another rate, a disarmed click
  assert.strictEqual(lentTempo({ ...track, tempo: { bpm: 100 } }, group([track, click])), null);
  assert.strictEqual(lentTempo(track, group([track, click], 'playlist')), null);
  assert.strictEqual(lentTempo(track, group([track, { ...click, rate: 1.1 }])), null);
  assert.strictEqual(lentTempo(track, group([track, { ...click, armed: false }])), null);
  assert.strictEqual(lentTempo(track, null), null);
});

test('the engine plays the track to the click’s bars: a skip on the bar waits for the click’s bar line', () => {
  const { doc } = build([
    { op: 'cue.add', cue: { type: 'group', name: 'Opening', children: [
      { type: 'audio', name: 'Opening track', file: 'media/track.wav' },
      { type: 'audio', name: 'Opening click', file: 'media/click.wav', tempo: { bpm: 120, first: 0, bar: 4 } },
    ] } },
  ]);
  let trackId = '';
  show.walk(doc, (c) => { if (c.name === 'Opening track') trackId = c.id; });
  const r = rig(doc);
  r.engine.setDuration('media/track.wav', 48);
  r.engine.setDuration('media/click.wav', 48);
  assert.deepStrictEqual(r.engine.byId.get(trackId)!.downbeats!.slice(0, 4), [0, 2, 4, 6]);
  r.engine.go();
  r.advance(2.7);
  const went = r.engine.moveOnGrid(trackId, 16)!;
  assert.ok(near(went.wait, 1.3, 0.02), `to the click’s next bar line: ${went.wait}`);
});
