/** Sounds whose file is missing or cannot be read (core/audio/lost-files.ts), and the engine telling of one at its GO. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLostFiles } from '../core/audio/lost-files';
import { CueEngine } from '../core/engine/cue-engine';

function rig() {
  const disk = new Map<string, string>(), back: string[] = [];
  let due: (() => void) | null = null;
  const lost = createLostFiles({ resolve: (f) => `/show/${f}`, look: async (abs) => disk.get(abs) ?? null, back: (f) => back.push(f),
    setTimer: (fn) => { due = fn; return 1; }, clearTimer: () => { due = null; } });
  const tick = async () => { const fn = due; due = null; if (fn) fn(); await new Promise((r) => setImmediate(r)); };
  return { disk, back, lost, tick, waiting: () => !!due };
}

test('the disk says whether a sound that could not play is missing or cannot be read', async () => {
  const { disk, lost } = rig();
  disk.set('/show/bad.wav', 'v1');
  assert.equal(await lost.failed('gone.wav'), 'missing');
  assert.equal(await lost.failed('bad.wav'), 'unreadable');
  assert.equal(lost.why('gone.wav'), 'missing');
  assert.equal(lost.why('bad.wav'), 'unreadable');
  assert.equal(lost.why('fine.wav'), null);
  assert.equal(lost.why(undefined), null);
});

test('a missing file put back, and an unreadable one that changes, are good again; the disk is then left alone', async () => {
  const { disk, back, lost, tick, waiting } = rig();
  assert.equal(waiting(), false, 'nothing lost: the disk is not asked');
  disk.set('/show/bad.wav', 'v1');
  lost.gone('gone.wav');
  await lost.failed('bad.wav');
  await tick();
  assert.deepEqual(back, [], 'nothing has changed');
  disk.set('/show/gone.wav', 'v1');
  await tick();
  assert.deepEqual(back, ['gone.wav']);
  disk.set('/show/bad.wav', 'v2');
  await tick();
  assert.deepEqual(back, ['gone.wav', 'bad.wav']);
  assert.equal(lost.why('bad.wav'), null);
  assert.equal(waiting(), false);
});

test('an unreadable file that is then deleted is missing; one that has since played is forgotten', async () => {
  const { disk, back, lost, tick } = rig();
  disk.set('/show/a.wav', 'v1');
  await lost.failed('a.wav');
  disk.delete('/show/a.wav');
  await tick();
  assert.equal(lost.why('a.wav'), 'missing');
  lost.fine('a.wav');
  await tick();
  assert.equal(lost.why('a.wav'), null);
  assert.deepEqual(back, []);
});

test('a GO on a sound known to be missing tells of it, plays nothing, and moves on; found again, it plays', () => {
  const played: string[] = [], told: string[] = [];
  const e = new CueEngine({ audio: { play: (k: string) => { played.push(k); }, stop() {}, fade() {} } as unknown as ConstructorParameters<typeof CueEngine>[0]['audio'], lost: (c) => told.push(c.id) });
  e.load({ format: 'ec-cuelist', lists: [{ name: 'Main', cues: [{ id: 'a', type: 'audio', file: 'a.wav' }, { id: 'b', type: 'audio', file: 'b.wav' }] }] } as unknown as Parameters<CueEngine['load']>[0]);
  e.setMissing('a.wav');
  e.go();
  assert.deepEqual([told, played, e.playhead], [['a'], [], 'b']);
  e.setFound('a.wav');
  e.fire('a');
  assert.deepEqual([told, played], [['a'], ['a']]);
  e.reset();
});
