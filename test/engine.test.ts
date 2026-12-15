import test from 'node:test';
import assert from 'node:assert/strict';
import { rig, build } from './helpers';
import * as show from '../core/show/show';
import { applyOps } from '../core/show/ops';
import type { Rig, Built, SoundLine } from './helpers';
import type { CueSpec } from '../core/show/ops';
import type { EngineOptions } from '../core/engine/cue-engine';

const basic = () => build([
  { op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', name: 'Preshow', file: 'media/pre.wav', bus: 'music', gainDb: -6 } },
  { op: 'cue.add', ref: 'f', cue: { type: 'fade', number: '2', target: '@a', db: -60, duration: 4, stopTarget: true } },
  { op: 'cue.add', ref: 'g', cue: { type: 'group', number: '3', name: 'Scene 1', fadeOthers: 2, children: [
    { type: 'audio', ref: 'm', name: 'Storm', file: 'media/storm.wav', bus: 'music' },
    { type: 'network', ref: 'n', message: '/eos/cue/1/5/fire', preWait: 1.5 },
  ] } },
  { op: 'cue.add', ref: 'w', cue: { type: 'wait', number: '4', duration: 2, continue: 'auto-follow' } },
  { op: 'cue.add', ref: 'lq', cue: { type: 'light', number: 'LQ7', lightCue: '7' } },
  { op: 'cue.add', ref: 'memo', cue: { type: 'memo', number: '5', name: 'End' } },
]);

test('GO fires the cue at the playhead and moves on', () => {
  const s = basic();
  const r = rig(s.doc);
  assert.equal(r.engine.playhead, s.id('a'));
  r.engine.go();
  assert.deepEqual(r.audio.calls[0].slice(0, 2), ['play', s.id('a')]);
  assert.equal(r.audio.calls[0][2].gainDb, -6);
  assert.equal(r.audio.calls[0][2].bus, 'music');
  assert.equal(r.engine.playhead, s.id('f'));
});

test('a fade with stop-target fades, then stops its target', () => {
  const s = basic();
  const r = rig(s.doc);
  r.engine.go(); r.engine.go();
  assert.deepEqual(r.audio.calls.at(-1), ['fade', s.id('a'), -60, 4, undefined]);
  r.advance(3.9);
  assert.ok(r.audio.playing.has(s.id('a')));
  r.advance(0.2);
  assert.ok(!r.audio.playing.has(s.id('a')));
});

test('the last fade on a sound has the last word: one it overtakes neither sets the level nor stops it', () => {
  const s = build([
    { op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', file: 'media/pre.wav', gainDb: -6 } },
    { op: 'cue.add', ref: 'out', cue: { type: 'fade', number: '2', target: '@a', db: -60, duration: 10, stopTarget: true } },
    { op: 'cue.add', ref: 'back', cue: { type: 'fade', number: '3', target: '@a', db: -3, duration: 2 } },
    { op: 'cue.add', ref: 'dip', cue: { type: 'fade', number: '4', target: '@a', db: -20, duration: 10 } },
    { op: 'cue.add', ref: 'up', cue: { type: 'fade', number: '5', target: '@a', db: 0, duration: 1 } },
  ]);
  const r = rig(s.doc);
  const level = () => (r.engine.active().find((x) => x.id === s.id('a')) as SoundLine | undefined)?.db;
  // out and stop over 10 s; 3 s in, brought back up: at 10 s it is still playing, where it was brought to
  r.engine.go(); r.engine.go(); r.advance(3); r.engine.go(); r.advance(8);
  assert.ok(r.audio.playing.has(s.id('a')), 'not stopped by the fade it was brought back from');
  assert.equal(r.audio.playing.get(s.id('a'))!.db, -3);
  assert.equal(level(), -3);
  // a long dip overtaken by a short move up: the dip ending later does not put the level back down
  r.engine.go(); r.advance(1); r.engine.go(); r.advance(12);
  assert.equal(level(), 0);
  assert.ok(!r.engine.isLive(s.id('dip')));
  // …and a panic still takes it out: a fade fired while it goes does not bring it back
  const p = rig(s.doc, { panicFade: 2 });
  p.engine.go(); p.engine.panic();
  p.engine.fire(s.id('back')); p.advance(2.1);
  assert.ok(!p.audio.playing.has(s.id('a')));
});

test('a group fires its children together, each after its own pre-wait, and fades the others', () => {
  const s = basic();
  const r = rig(s.doc);
  r.engine.go();                       // preshow
  r.engine.setPlayhead(s.id('g'));
  r.engine.go();
  assert.ok(r.audio.playing.has(s.id('m')));
  assert.deepEqual(r.sent, []);
  r.advance(1.6);
  assert.deepEqual(r.sent, ['/eos/cue/1/5/fire']);
  r.advance(1);                        // fadeOthers 2 s has landed
  assert.ok(!r.audio.playing.has(s.id('a')));
  assert.ok(r.audio.playing.has(s.id('m')));
});

test('auto-follow fires the next cue when a Wait finishes; a Light cue calls the desk hook', () => {
  const s = basic();
  const r = rig(s.doc);
  r.engine.setPlayhead(s.id('w'));
  r.engine.go();
  assert.equal(r.engine.playhead, s.id('memo'), 'the playhead passes the followed cue');
  assert.deepEqual(r.lights, []);
  r.advance(2.1);
  assert.deepEqual(r.lights, ['7']);
});

test('with light cues off they are not stops', () => {
  const s = basic();
  const r = rig(s.doc);
  r.engine.setSkipLights(true);
  r.engine.setPlayhead(s.id('lq'));
  assert.equal(r.engine.playhead, s.id('memo'));
});

test('panic fades over the show setting; a second panic stops dead', () => {
  const s = basic();
  const r = rig(s.doc, { panicFade: 2.5 });
  r.engine.go();
  r.engine.panic();
  assert.deepEqual(r.audio.calls.at(-1), ['fade', s.id('a'), -60, 2.5, undefined]);
  r.advance(0.5);
  r.engine.panic();
  assert.ok(!r.audio.playing.has(s.id('a')));
});

test('disarmed cues are skipped; Arm and Disarm cues flip a target', () => {
  const s = build([
    { op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', file: 'a.wav', armed: false } },
    { op: 'cue.add', ref: 'arm', cue: { type: 'arm', number: '2', target: '@a' } },
    { op: 'cue.add', ref: 'go', cue: { type: 'start', number: '3', target: '@a' } },
  ]);
  const r = rig(s.doc);
  r.engine.go();
  assert.equal(r.audio.calls.length, 0);
  r.engine.go(); r.engine.go();
  assert.deepEqual(r.audio.calls[0].slice(0, 2), ['play', s.id('a')]);
});

test('GO with a disarmed cue standing by goes past it, and past the disarmed cues after it, to the next armed cue', () => {
  const s = build([
    { op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '3', file: 'a.wav' } },
    { op: 'cue.add', ref: 'b', cue: { type: 'audio', number: '4', name: 'Phone rings', file: 'b.wav', armed: false } },
    { op: 'cue.add', ref: 'c', cue: { type: 'group', number: '5', armed: false, children: [{ type: 'audio', ref: 'k', file: 'k.wav' }] } },
    { op: 'cue.add', ref: 'd', cue: { type: 'audio', number: '6', name: 'Door slam', file: 'd.wav' } },
    { op: 'cue.add', ref: 'e', cue: { type: 'audio', number: '7', file: 'e.wav', armed: false } },
  ]);
  const r = rig(s.doc);
  r.engine.setPlayhead(s.id('b'));
  assert.deepEqual(r.engine.goSkips(), { to: s.id('d'), n: 2 }, 'what the standby line says GO does');
  assert.equal(r.engine.go(), s.id('d'), 'one GO: 4 and the group 5 are passed, 6 fires');
  assert.deepEqual(r.audio.calls.map((c) => c.slice(0, 2)), [['play', s.id('d')]]);
  assert.ok(r.logs.some((l) => /skipped \(disarmed\): 4 Phone rings/.test(l)) && r.logs.some((l) => /skipped \(disarmed\): 5/.test(l)));
  assert.equal(r.engine.playhead, s.id('e'));
  assert.deepEqual(r.engine.goSkips(), { to: null, n: 1 }, 'nothing armed after it: the end of the list');
  assert.equal(r.engine.go(), null);
  assert.equal(r.engine.playhead, null);
  assert.equal(r.audio.calls.length, 1);
  r.engine.setPlayhead(s.id('a'));
  assert.equal(r.engine.goSkips(), null, 'an armed cue standing by: GO fires it');
});

test('a disarmed cue that continues is not gone past: GO fires it (as nothing) and its continue passes on in time', () => {
  const s = build([
    { op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', file: 'a.wav', armed: false, continue: 'auto-follow' } },
    { op: 'cue.add', ref: 'b', cue: { type: 'audio', number: '2', file: 'b.wav' } },
    { op: 'cue.add', ref: 'c', cue: { type: 'audio', number: '3', file: 'c.wav' } },
  ]);
  const r = rig(s.doc);
  assert.equal(r.engine.goSkips(), null);
  r.engine.go();
  r.advance(0.1);
  assert.deepEqual(r.audio.calls.map((c) => c.slice(0, 2)), [['play', s.id('b')]], 'its follow fires 2 at once');
  assert.equal(r.engine.playhead, s.id('c'));
});

test('a disarmed cue skips its action, not its time: what continues from it comes when it would have', () => {
  const s = build([
    { op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', file: 'a.wav', armed: false, preWait: 3, postWait: 1, continue: 'auto-continue' } },
    { op: 'cue.add', ref: 'b', cue: { type: 'audio', number: '2', file: 'b.wav' } },
  ]);
  const r = rig(s.doc);
  r.engine.go();
  r.advance(3.9);
  assert.equal(r.audio.calls.length, 0, 'nothing yet: 1 is disarmed, and its pre-wait and post-wait still count');
  r.advance(0.2);
  assert.deepEqual(r.audio.calls.map((c) => c.slice(0, 2)), [['play', s.id('b')]]);
});

test('a disarmed cue is heard when auditioned, and stays disarmed for GO', () => {
  const s = build([
    { op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '4', file: 'a.wav', armed: false } },
    { op: 'cue.add', ref: 'b', cue: { type: 'audio', number: '5', file: 'b.wav' } },
  ]);
  const r = rig(s.doc);
  r.engine.audition(s.id('a'));
  assert.deepEqual(r.audio.calls.map((c) => c.slice(0, 2)), [['play', s.id('a')]]);
  assert.ok(r.engine.disarmed.has(s.id('a')));
  r.engine.endAudition(); r.engine.panic(); r.advance(2); r.audio.calls.length = 0;
  r.engine.go();
  assert.deepEqual(r.audio.calls.filter((c) => c[0] === 'play').map((c) => c[1]), [s.id('b')]);
});

test('an audition is only heard: what under it is not sound is held back', () => {
  const s = build([
    { op: 'cue.add', ref: 'z', cue: { type: 'memo', number: '9' } },
    { op: 'cue.add', ref: 'g', cue: { type: 'group', number: '1', children: [
      { type: 'audio', ref: 'a', file: 'a.wav' },
      { type: 'network', ref: 'n', message: '/eos/cue/1/5/fire' },
      { type: 'light', ref: 'l', lightCue: '5' },
      { type: 'fade', ref: 'f', target: '@a', db: -10, duration: 1, preWait: 1 },
      { type: 'goto', ref: 't', target: '@z' },
    ] } },
  ]);
  const r = rig(s.doc);
  r.engine.setPlayhead(s.id('g'));
  r.engine.audition(s.id('g'));
  r.advance(3);
  assert.deepEqual(r.audio.calls.filter((c) => c[0] === 'play').map((c) => c[1]), [s.id('a')]);
  assert.ok(r.audio.calls.some((c) => c[0] === 'fade' && c[2] === -10), 'a Fade of its own sound still moves it');
  assert.deepEqual([r.sent, r.lights], [[], []], 'no message and no lighting cue went out');
  assert.equal(r.engine.playhead, s.id('g'), 'and the playhead was not moved');
  // the same group from a GO does all of it
  r.engine.endAudition();
  r.engine.start(s.id('g'));
  assert.deepEqual([r.sent.length, r.lights.length], [1, 1]);
});

test('GoTo moves the playhead; Pause then Start resumes', () => {
  const s = build([
    { op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', file: 'a.wav' } },
    { op: 'cue.add', ref: 'p', cue: { type: 'pause', number: '2', target: '@a' } },
    { op: 'cue.add', ref: 's', cue: { type: 'start', number: '3', target: '@a' } },
    { op: 'cue.add', ref: 'j', cue: { type: 'goto', number: '4', target: '@a' } },
  ]);
  const r = rig(s.doc);
  r.engine.go(); r.advance(1);
  r.engine.go();
  assert.ok(r.engine.isPaused(s.id('a')));
  r.engine.go();
  assert.ok(!r.engine.isPaused(s.id('a')));
  assert.equal(r.audio.calls.filter((c) => c[0] === 'play').length, 1, 'resumed, not restarted');
  r.engine.go();
  assert.equal(r.engine.playhead, s.id('a'));
});

test('auto-continue chains after the post-wait', () => {
  const s = build([
    { op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', file: 'a.wav', continue: 'auto-continue', postWait: 3 } },
    { op: 'cue.add', ref: 'b', cue: { type: 'audio', number: '2', file: 'b.wav' } },
    { op: 'cue.add', ref: 'c', cue: { type: 'memo', number: '3' } },
  ]);
  const r = rig(s.doc);
  r.engine.go();
  assert.equal(r.engine.playhead, s.id('c'));
  r.advance(2.9);
  assert.ok(!r.audio.playing.has(s.id('b')));
  r.advance(0.2);
  assert.ok(r.audio.playing.has(s.id('b')));
});

test('a broken target does not stop the list loading; it is reported', () => {
  const s = build([
    { op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', file: 'a.wav' } },
    { op: 'cue.add', ref: 'f', cue: { type: 'fade', number: '2', target: '@a' } },
    { op: 'cue.remove', id: '#1' },
  ]);
  const r = rig(s.doc);
  assert.equal(r.engine.problems().length, 1);
  r.engine.go();                       // does nothing, throws nothing
});

test('a devamp lets a looping sound play out its pass', () => {
  const s = build([
    { op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', file: 'loop.wav', loop: true } },
    { op: 'cue.add', ref: 'd', cue: { type: 'devamp', number: '2', target: '@a' } },
  ]);
  const r = rig(s.doc);
  r.engine.go();
  assert.equal(r.audio.calls[0][2].loop, true);
  r.engine.go();
  assert.deepEqual(r.audio.calls.at(-1), ['setLoop', s.id('a'), false]);
});

test('Fade to crossfades inside the track where a skip jumps; paused, it only skips', () => {
  const s = build([{ op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', file: 'a.wav' } }]);
  const r = rig(s.doc);
  r.engine.setDuration('a.wav', 120);
  r.engine.go(); r.advance(10);
  r.engine.fadeTo(s.id('a'), 60, 1.5);
  const mv = r.audio.calls.at(-1)!;
  assert.equal(mv[0], 'move');
  assert.equal(mv[2].sync.xf, 1.5);
  assert.equal(mv[2].sync.blend, 'fade');
  assert.ok(Math.abs(mv[2].to - (60 - 0.75)) < 0.01, 'the crossfade is centred on the place asked for');
  r.advance(2);
  assert.ok(Math.abs(r.engine.active()[0].elapsed - 61.2) < 0.2);
  r.engine.pause(s.id('a'));
  r.engine.fadeTo(s.id('a'), 30);
  assert.deepEqual(r.audio.calls.at(-1)!.slice(0, 3), ['seek', s.id('a'), 30]);
});

test('reloading an edited list keeps the playhead and what is sounding', () => {
  const show = require('../core/show/show');
  const { applyOps } = require('../core/show/ops');
  const s = basic();
  const r = rig(s.doc);
  r.engine.go();
  const edited = applyOps(s.doc, [{ op: 'cue.set', id: '#2', props: { duration: 9 } }, { op: 'cue.add', cue: { type: 'memo', name: 'new' }, before: '#2' }]).doc;
  r.engine.load(show.toEngineDoc(edited));
  assert.equal(r.engine.playhead, s.id('f'));
  assert.ok(r.engine.running.has(s.id('a')));
});

test('auto-follow waits for a Fade cue to land; Load to Time reaches a top-level Audio cue', () => {
  const s = build([
    { op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', file: 'a.wav' } },
    { op: 'cue.add', ref: 'f', cue: { type: 'fade', number: '2', target: '@a', db: -20, duration: 3, continue: 'auto-follow' } },
    { op: 'cue.add', ref: 'b', cue: { type: 'audio', number: '3', file: 'b.wav' } },
  ]);
  const r = rig(s.doc);
  r.engine.loadToTime(12);
  r.engine.go();
  assert.equal(r.audio.calls[0][2].from, 12);
  r.engine.go();
  r.advance(2.9);
  assert.ok(!r.audio.playing.has(s.id('b')), 'not before the fade lands');
  r.advance(0.2);
  assert.ok(r.audio.playing.has(s.id('b')));
});

test('a cue started by a trigger or a Start cue runs its sequence, and the playhead stays', () => {
  const s = build([
    { op: 'cue.add', ref: 'm', cue: { type: 'memo', number: '1' } },
    { op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '2', file: 'a.wav', continue: 'auto-continue', postWait: 2 } },
    { op: 'cue.add', ref: 'b', cue: { type: 'audio', number: '3', file: 'b.wav' } },
    { op: 'cue.add', ref: 's', cue: { type: 'start', number: '4', target: '@a' } },
  ]);
  const r = rig(s.doc);
  assert.equal(r.engine.playhead, s.id('m'));
  r.engine.start(s.id('a'));                       // as an OSC trigger or /cue/2/start does
  assert.ok(r.audio.playing.has(s.id('a')));
  r.advance(2.1);
  assert.ok(r.audio.playing.has(s.id('b')), 'its auto-continue ran');
  assert.equal(r.engine.playhead, s.id('m'), 'the playhead did not move');
  r.engine.panic(); r.engine.panic();
  r.engine.jumpTo('4'); r.engine.go();             // the Start cue
  r.advance(2.1);
  assert.ok(r.audio.playing.has(s.id('b')), 'a Start cue runs the sequence too');
});

test('a Stop cue ends what was to follow the cue it stops', () => {
  const s = build([
    { op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', file: 'a.wav', continue: 'auto-follow' } },
    { op: 'cue.add', ref: 'b', cue: { type: 'audio', number: '2', file: 'b.wav' } },
    { op: 'cue.add', ref: 'x', cue: { type: 'stop', number: '3', target: '@a' } },
  ]);
  const r = rig(s.doc);
  r.engine.go();
  r.engine.jumpTo('3'); r.engine.go();
  r.advance(1);
  assert.ok(!r.audio.playing.has(s.id('a')));
  assert.ok(!r.audio.playing.has(s.id('b')), 'stopped is not finished: 2 does not follow');
});

test('Load to Time counts through a pre-wait, into a group, and back from the end', () => {
  const s = build([
    { op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', file: 'a.wav', preWait: 4, from: 10 } },
    { op: 'cue.add', ref: 'g', cue: { type: 'group', number: '2' } },
    { op: 'cue.add', ref: 'c1', cue: { type: 'audio', file: 'b.wav' }, parent: '@g' },
    { op: 'cue.add', ref: 'c2', cue: { type: 'audio', file: 'c.wav', preWait: 20 }, parent: '@g' },
    { op: 'cue.add', ref: 'c3', cue: { type: 'audio', file: 'a.wav', preWait: 50 }, parent: '@g' },
  ]);
  const r = rig(s.doc);
  r.engine.setDuration('a.wav', 100); r.engine.setDuration('b.wav', 60); r.engine.setDuration('c.wav', 60);
  const from = (ref: string) => r.audio.calls.filter((c) => c[0] === 'play' && c[1] === s.id(ref)).at(-1)![2].from;
  r.engine.loadToTime(6);
  r.engine.go();
  assert.equal(from('a'), 12, '6 s in: past the 4 s pre-wait, 2 s into the sound, which starts at 10');
  r.engine.loadToTime(30);
  r.engine.go();
  assert.equal(from('c1'), 30);
  assert.equal(from('c2'), 10, 'a child that began at 20 is 10 s in');
  assert.ok(!r.audio.playing.has(s.id('c3')), 'a child at 50 still waits');
  r.advance(20.1);
  assert.equal(from('c3'), 0);
  r.engine.reset();
  r.engine.loadToTime(-10);                        // ten seconds before cue 1 ends: 4 + (100 − 10) = 94 long
  assert.equal(r.engine.loaded!.at, 84);
});

test('a vamp: the click goes round with its track, and a Devamp lets both go', () => {
  const s = build([
    { op: 'cue.add', ref: 'g', cue: { type: 'group', number: '10', name: 'Opening' } },
    { op: 'cue.add', ref: 't', parent: '@g', cue: { type: 'audio', file: 'track.wav', loops: [{ start: 16, end: 24, name: 'Vamp' }] } },
    { op: 'cue.add', ref: 'c', parent: '@g', cue: { type: 'audio', file: 'click.wav' } },
    { op: 'cue.add', ref: 'd', cue: { type: 'devamp', number: '11', target: '@t' } },
  ]);
  const r = rig(s.doc);
  r.engine.setDuration('track.wav', 48); r.engine.setDuration('click.wav', 48);
  r.engine.go();
  r.engine.setExact(s.id('t'), true); r.engine.setExact(s.id('c'), true);
  r.advance(5);
  assert.equal(r.engine.holdOrLetGo(s.id('t')), 'armed');
  const regions = r.audio.calls.filter((c) => c[0] === 'setRegion' && c[2] === 16 && c[3] === 24).map((c) => c[1]).sort();
  assert.deepEqual(regions, [s.id('c'), s.id('t')].sort());
  r.advance(15);                                    // 0:20: inside the section, going round
  assert.ok((r.engine.active().find((a) => a.id === s.id('t')) as SoundLine).holding);
  r.engine.go();                                    // the Devamp
  for (const id of [s.id('t'), s.id('c')]) assert.equal((r.engine.active().find((a) => a.id === id) as SoundLine).holding, false);
  assert.deepEqual(r.audio.calls.filter((c) => c[0] === 'setRegion').slice(-2).map((c) => [c[2], c[3]]), [[null, null], [null, null]]);
});

test('a Fade on a Group takes every sound in it out, and what was still waiting does not start', () => {
  const s = build([
    { op: 'cue.add', ref: 'g', cue: { type: 'group', number: '1', name: 'Preshow' } },
    { op: 'cue.add', ref: 'a', parent: '@g', cue: { type: 'audio', file: 'a.wav' } },
    { op: 'cue.add', ref: 'b', parent: '@g', cue: { type: 'audio', file: 'b.wav', preWait: 40 } },
    { op: 'cue.add', ref: 'f', cue: { type: 'fade', number: '2', target: '@g', duration: 6, stopTarget: true } },
  ]);
  const r = rig(s.doc);
  r.engine.setDuration('a.wav', 100); r.engine.setDuration('b.wav', 100);
  r.engine.go(); r.advance(10);
  r.engine.go();
  assert.deepEqual(r.audio.calls.at(-1), ['fade', s.id('a'), -60, 6, undefined]);
  r.advance(60);
  assert.equal(r.engine.running.size, 0);
  assert.equal(r.audio.calls.filter((c) => c[0] === 'play').length, 1);
});

test('a counted section goes round that many times by itself, the click with it, then plays on', () => {
  const s = build([
    { op: 'cue.add', ref: 'g', cue: { type: 'group', number: '10', name: 'Opening' } },
    { op: 'cue.add', ref: 't', parent: '@g', cue: { type: 'audio', file: 'track.wav', loops: [{ start: 16, end: 24, name: 'Vamp', count: 3 }] } },
    { op: 'cue.add', ref: 'c', parent: '@g', cue: { type: 'audio', file: 'click.wav' } },
  ]);
  const r = rig(s.doc);
  r.engine.setDuration('track.wav', 48); r.engine.setDuration('click.wav', 48);
  r.engine.go();
  r.engine.setExact(s.id('t'), true); r.engine.setExact(s.id('c'), true);
  const armed = r.audio.calls.filter((c) => c[0] === 'setRegion' && c[2] === 16 && c[3] === 24).map((c) => c[1]).sort();
  assert.deepEqual(armed, [s.id('c'), s.id('t')].sort());
  r.advance(35);                                    // 16 + 8 + 8 + 3: the third pass
  const a = r.engine.active().find((x) => x.id === s.id('t')) as SoundLine;
  assert.ok(a.holding);
  assert.deepEqual(a.count, { of: 3, pass: 3 });
  r.advance(2);                                     // let go in the last pass: it plays out and goes on
  for (const id of [s.id('t'), s.id('c')]) assert.equal((r.engine.active().find((x) => x.id === id) as SoundLine).holding, false);
  assert.ok(Math.abs(r.engine.positionOf(r.engine.running.get(s.id('t'))!) - 21) < 0.01);
  r.advance(5);                                     // 0:26 in the file: past the section, not round again
  assert.ok(Math.abs(r.engine.positionOf(r.engine.running.get(s.id('t'))!) - 26) < 0.01);
});

test('a play count plays a sound that many times', () => {
  const s = build([{ op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', file: 'ring.wav', plays: 3 } }]);
  const r = rig(s.doc);
  r.engine.setDuration('ring.wav', 2);
  r.engine.go();
  assert.equal(r.audio.calls.find((c) => c[0] === 'play')![2].exact, true);
  r.engine.setExact(s.id('a'), true);
  assert.deepEqual(r.audio.calls.filter((c) => c[0] === 'setRegion').map((c) => [c[2], c[3]]), [[0, 2]]);
  r.advance(4.5);
  assert.deepEqual((r.engine.active()[0] as SoundLine).count, { of: 3, pass: 3 });
  r.advance(1);                                     // in the third pass it is let go, to end at its end
  assert.deepEqual(r.audio.calls.filter((c) => c[0] === 'setRegion').at(-1)!.slice(2), [null, null]);
  assert.equal(r.engine.lengthOf(s.id('a')), 6);
});

test('a playlist group plays one child after another; repeat, shuffle, crossfade, and a stop ends it', () => {
  const make = (props: Partial<CueSpec>) => build([
    { op: 'cue.add', ref: 'g', cue: { type: 'group', number: '1', name: 'Walk-in', mode: 'playlist', ...props } },
    { op: 'cue.add', ref: 'a', parent: '@g', cue: { type: 'audio', file: 'a.wav' } },
    { op: 'cue.add', ref: 'b', parent: '@g', cue: { type: 'audio', file: 'b.wav' } },
    { op: 'cue.add', ref: 'c', parent: '@g', cue: { type: 'audio', file: 'c.wav' } },
  ]);
  const start = (props: Partial<CueSpec>, opts?: Partial<EngineOptions>) => { const s = make(props); const r = rig(s.doc, opts); for (const f of ['a', 'b', 'c']) r.engine.setDuration(`${f}.wav`, 10); r.engine.go(); return { s, r }; };
  const playing = (x: { s: Built; r: Rig }) => [...x.r.engine.running.keys()].map((id) => ['a', 'b', 'c'].find((k) => x.s.id(k) === id));

  let x = start({});
  assert.deepEqual(playing(x), ['a']);
  x.r.engine.audioEnded(x.s.id('a')); assert.deepEqual(playing(x), ['b']);
  x.r.engine.audioEnded(x.s.id('b')); x.r.engine.audioEnded(x.s.id('c'));
  assert.deepEqual(playing(x), []);
  assert.equal(x.r.engine.isLive(x.s.id('g')), false);

  x = start({ repeat: true });
  for (const k of ['a', 'b', 'c']) x.r.engine.audioEnded(x.s.id(k));
  assert.deepEqual(playing(x), ['a']);
  x.r.engine.stopCue(x.s.id('a'));                  // the operator's stop: the playlist ends, the next does not start
  assert.deepEqual(playing(x), []);

  x = start({ crossfade: 2 });
  x.r.advance(8.1);                                 // two seconds before a ends, b comes in under it
  assert.deepEqual(playing(x).sort(), ['a', 'b']);
  assert.ok(x.r.audio.calls.some((c) => c[0] === 'fade' && c[1] === x.s.id('a') && c[2] === -60));
  assert.ok(x.r.audio.calls.some((c) => c[0] === 'fade' && c[1] === x.s.id('b') && c[2] === 0 && c[3] === 2));
  x.r.advance(2); assert.deepEqual(playing(x), ['b']);
  x.r.engine.skipPlaylist(x.s.id('g')); assert.ok(playing(x).includes('c'));
  x.r.engine.panic(); x.r.engine.panic();
  assert.equal(x.r.engine.playlists.size, 0);

  x = start({ shuffle: true }, { random: () => 0 });        // (a fixed "random": the order it gives is b, c, a)
  assert.deepEqual(playing(x), ['b']);
});

test('a sound whose cue was deleted while it played carries on, and its own Stop stops it', () => {
  const s = build([{ op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', file: 'a.wav', loop: true } }]);
  const r = rig(s.doc);
  r.engine.go();
  r.engine.load(show.toEngineDoc(applyOps(s.doc, [{ op: 'cue.remove', id: s.id('a') }]).doc));
  assert.ok(r.audio.playing.has(s.id('a')), 'not cut off by the edit');
  r.engine.stopCue(s.id('a'));
  assert.ok(!r.audio.playing.has(s.id('a')) && !r.engine.running.has(s.id('a')));
});

test('a playlist whose sound is shorter than its crossfade plays it out and goes on, not round and round at one moment', () => {
  const s = build([{ op: 'cue.add', ref: 'g', cue: { type: 'group', number: '1', mode: 'playlist', repeat: true, crossfade: 2, children: [{ type: 'audio', ref: 'a', file: 'a.wav' }] } }]);
  const r = rig(s.doc);
  const play = r.audio.play;
  r.audio.play = (key, o) => { if (r.audio.calls.length > 50) throw new Error('started again and again'); play(key, o); };
  r.engine.setDuration('a.wav', 1);
  r.engine.go();
  r.advance(0.5);
  assert.equal(r.audio.calls.filter((c) => c[0] === 'play').length, 1, 'started once, and playing');
  r.audio.playing.delete(s.id('a')); r.engine.audioEnded(s.id('a'));
  assert.equal(r.audio.calls.filter((c) => c[0] === 'play').length, 2, 'round again when it ends');
  assert.ok(r.engine.running.has(s.id('a')));
});

test('a fade out with an End at lands on the End at, and the sound stops there', () => {
  const s = build([{ op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', file: 'a.wav', from: 12, cutAt: 40, fadeOut: 5 } }]);
  const r = rig(s.doc);
  r.engine.setDuration('a.wav', 200);
  r.engine.go();
  r.advance(22.9);                                  // 0:34.9 in the file: not yet
  assert.equal((r.engine.active()[0] as SoundLine).fadingTo, null);
  r.advance(0.2);
  assert.deepEqual(r.audio.calls.at(-1)!.slice(0, 3), ['fade', s.id('a'), -60]);
  assert.equal((r.engine.active().find((x) => x.kind === 'audio') as SoundLine).fadingTo, -60);
  r.advance(5);
  assert.equal(r.engine.running.size, 0);
});

test('a region set to hold goes round by itself until it is let go', () => {
  const s = build([
    { op: 'cue.add', ref: 't', cue: { type: 'audio', number: '1', file: 'track.wav', loops: [{ start: 16, end: 24, hold: true }] } },
    { op: 'cue.add', ref: 'd', cue: { type: 'devamp', number: '2', target: '@t' } },
  ]);
  const r = rig(s.doc);
  r.engine.setDuration('track.wav', 48);
  r.engine.go(); r.engine.setExact(s.id('t'), true);
  r.advance(60);                                    // long past where a count would have let go
  const a = r.engine.active()[0] as SoundLine;
  assert.ok(a.holding); assert.equal(a.count, null);
  r.engine.go();                                    // the Devamp
  assert.equal((r.engine.active()[0] as SoundLine).holding, false);
});

test('a group that starts its first child: each GO enters it, a child’s continue carries on, and the playhead waits', () => {
  const s = build([
    { op: 'cue.add', ref: 'g', cue: { type: 'group', number: '1', name: 'Phone call', mode: 'enter' } },
    { op: 'cue.add', ref: 'a', parent: '@g', cue: { type: 'audio', file: 'a.wav', continue: 'auto-continue', postWait: 2 } },
    { op: 'cue.add', ref: 'b', parent: '@g', cue: { type: 'audio', file: 'b.wav' } },
    { op: 'cue.add', ref: 'c', parent: '@g', cue: { type: 'audio', file: 'c.wav' } },
    { op: 'cue.add', ref: 'n', cue: { type: 'memo', number: '2' } },
  ]);
  const r = rig(s.doc);
  const playing = () => [...r.engine.running.keys()].map((id) => ['a', 'b', 'c'].find((k) => s.id(k) === id)).sort();
  r.engine.go();
  assert.deepEqual(playing(), ['a']);
  assert.equal(r.engine.playhead, s.id('g'));           // still on the group: there is more of it to come
  r.advance(2.1);
  assert.deepEqual(playing(), ['a', 'b']);              // a's auto-continue brought b
  r.engine.go();                                        // the next GO is c, the last: the playhead moves on
  assert.deepEqual(playing(), ['a', 'b', 'c']);
  assert.equal(r.engine.playhead, s.id('n'));

  const f = build([
    { op: 'cue.add', ref: 'g', cue: { type: 'group', number: '1', mode: 'first' } },
    { op: 'cue.add', ref: 'a', parent: '@g', cue: { type: 'audio', file: 'a.wav' } },
    { op: 'cue.add', ref: 'b', parent: '@g', cue: { type: 'audio', file: 'b.wav' } },
    { op: 'cue.add', ref: 'n', cue: { type: 'memo', number: '2' } },
  ]);
  const r2 = rig(f.doc);
  r2.engine.go();
  assert.deepEqual([...r2.engine.running.keys()], [f.id('a')]);
  assert.equal(r2.engine.playhead, f.id('n'));
});

test('fade and stop others on any cue: a sound takes out what was playing; a Fade cue spares the sound it moves', () => {
  const s = build([
    { op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', file: 'a.wav' } },
    { op: 'cue.add', ref: 'b', cue: { type: 'audio', number: '2', file: 'b.wav', fadeOthers: 3 } },
    { op: 'cue.add', ref: 'c', cue: { type: 'audio', number: '3', file: 'c.wav' } },
    { op: 'cue.add', ref: 'f', cue: { type: 'fade', number: '4', target: '@c', db: -10, duration: 2, fadeOthers: 1 } },
  ]);
  const r = rig(s.doc);
  for (const f of ['a', 'b', 'c']) r.engine.setDuration(`${f}.wav`, 100);
  r.engine.go(); r.engine.go();
  assert.ok(r.audio.calls.some((c) => c[0] === 'fade' && c[1] === s.id('a') && c[2] === -60 && c[3] === 3));
  r.advance(3.1);
  assert.deepEqual([...r.engine.running.keys()], [s.id('b')]);
  r.engine.go(); r.engine.go();                     // c starts; the Fade moves c and takes b out
  r.advance(2.5);
  assert.deepEqual([...r.engine.running.keys()], [s.id('c')]);
  assert.equal(r.engine.running.get(s.id('c'))!.db, -10);
});

// ── nothing fires by itself that the operator did not mean ────────────────────

test('a cue stopped in its post-wait does not start the next one; left alone, it does', () => {
  const made = () => build([
    { op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', file: 'a.wav', continue: 'auto-continue', postWait: 10 } },
    { op: 'cue.add', ref: 'b', cue: { type: 'audio', number: '2', file: 'b.wav' } },
    { op: 'cue.add', ref: 'x', cue: { type: 'stop', number: '9', target: '@a' } },
  ]);
  // left alone
  let s = made(), r = rig(s.doc);
  r.engine.go(); r.advance(11);
  assert.ok(r.audio.playing.has(s.id('b')), '2 comes in when the post-wait runs out');
  // the operator's stop (Active Cues)
  s = made(); r = rig(s.doc);
  r.engine.go(); r.advance(4);
  r.engine.stopCue(s.id('a'));
  r.advance(20);
  assert.ok(!r.audio.playing.has(s.id('b')), 'stopped on purpose: 2 does not come in by itself');
  assert.equal(r.engine.active().length, 0, 'and nothing is left waiting in Active Cues');
  assert.ok(r.logs.some((l) => /will not follow/.test(l)), 'the log says why');
  // a Stop cue aimed at it
  s = made(); r = rig(s.doc);
  r.engine.go(); r.advance(4);
  r.engine.start(s.id('x'));
  r.advance(20);
  assert.ok(!r.audio.playing.has(s.id('b')));
  // and 2 is still a cue of its own
  r.engine.start(s.id('b'));
  assert.ok(r.audio.playing.has(s.id('b')));
});

test('every way of stopping a cue in its post-wait keeps the next one from starting', () => {
  const made = (second?: string) => build([
    { op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', file: 'a.wav', continue: 'auto-continue', postWait: 10, ...(second ? { secondTrigger: second } : {}) } },
    { op: 'cue.add', ref: 'b', cue: { type: 'audio', number: '2', file: 'b.wav' } },
    { op: 'cue.add', ref: 'f', cue: { type: 'fade', number: '8', target: '@a', db: -60, duration: 2, stopTarget: true } },
    { op: 'cue.add', ref: 'x', cue: { type: 'reset', number: '9', target: '@a' } },
  ]);
  const ways: [string, string | undefined, (r: Rig, s: Built) => void][] = [
    ['its second trigger, stop', 'stop', (r, s) => r.engine.start(s.id('a'))],
    ['its second trigger, panic', 'panic', (r, s) => r.engine.start(s.id('a'))],
    ['a Reset cue', undefined, (r, s) => r.engine.start(s.id('x'))],
    ['a Fade that stops it', undefined, (r, s) => r.engine.start(s.id('f'))],
  ];
  for (const [why, second, stop] of ways) {
    const s = made(second), r = rig(s.doc, { panicFade: 1 });
    r.engine.go(); r.advance(4);
    stop(r, s);
    r.advance(20);
    assert.ok(!r.audio.playing.has(s.id('a')), `${why}: 1 is stopped`);
    assert.ok(!r.audio.playing.has(s.id('b')), `${why}: 2 does not come in by itself`);
  }
});

test('a cue paused in its post-wait holds the wait with it', () => {
  const s = build([
    { op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', file: 'a.wav', continue: 'auto-continue', postWait: 10 } },
    { op: 'cue.add', ref: 'b', cue: { type: 'audio', number: '2', file: 'b.wav' } },
  ]);
  const r = rig(s.doc);
  r.engine.go(); r.advance(4);
  r.engine.pause(s.id('a'));
  r.advance(30);
  assert.ok(!r.audio.playing.has(s.id('b')), 'held: half a minute paused is not ten seconds waited');
  r.engine.resume(s.id('a'));
  r.advance(5.9);
  assert.ok(!r.audio.playing.has(s.id('b')));
  r.advance(0.2);
  assert.ok(r.audio.playing.has(s.id('b')), 'the six seconds that were left');
});

test('sound that is lost is not sound that finished: no auto-follow, no next song, and the next GO works', () => {
  const s = build([
    { op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', file: 'a.wav', continue: 'auto-follow' } },
    { op: 'cue.add', ref: 'b', cue: { type: 'audio', number: '2', file: 'b.wav' } },
    { op: 'cue.add', ref: 'pl', cue: { type: 'group', number: '3', mode: 'playlist', children: [{ type: 'audio', ref: 'p1', file: 'p1.wav' }, { type: 'audio', ref: 'p2', file: 'p2.wav' }] } },
    { op: 'cue.add', ref: 'w', cue: { type: 'wait', number: '4', duration: 5, continue: 'auto-follow' } },
    { op: 'cue.add', ref: 'c', cue: { type: 'audio', number: '5', file: 'c.wav' } },
  ]);
  const r = rig(s.doc);
  r.engine.go();                                   // 1, with 2 to follow it
  r.engine.start(s.id('pl'));                      // a playlist on its first song
  r.engine.start(s.id('w'));                       // a Wait with 5 to follow: nothing to do with the sound
  assert.ok(r.audio.playing.has(s.id('a')) && r.audio.playing.has(s.id('p1')));
  const before = r.audio.calls.filter((c) => c[0] === 'play').length;
  r.engine.audioLost();                            // the audio window died
  r.advance(1);
  assert.equal(r.audio.calls.filter((c) => c[0] === 'play').length, before, 'nothing started by itself: not 2, not the second song');
  assert.ok(!r.engine.running.size, 'nothing is shown as playing');
  assert.ok(r.logs.some((l) => /AUDIO LOST: 2 sounds cut off/.test(l)));
  r.advance(5);
  assert.ok(r.audio.playing.has(s.id('c')), 'what did not wait for a sound goes on: the Wait ran out and 5 followed');
  r.engine.jumpTo('2'); r.engine.go();
  assert.ok(r.audio.playing.has(s.id('b')), 'and the next GO plays');
  r.engine.audioLost(); r.engine.audioLost();      // with nothing more to lose, nothing happens
});

test('sound that is lost ends a playlist whose song was deleted while it played: no next song', () => {
  const s = build([
    { op: 'cue.add', ref: 'pl', cue: { type: 'group', number: '1', mode: 'playlist', children: [{ type: 'audio', ref: 'p1', file: 'p1.wav' }, { type: 'audio', ref: 'p2', file: 'p2.wav' }] } },
  ]);
  const r = rig(s.doc);
  r.engine.go();
  assert.ok(r.audio.playing.has(s.id('p1')));
  r.engine.load(show.toEngineDoc(applyOps(s.doc, [{ op: 'cue.remove', id: s.id('p1') }]).doc));   // (the song carries on)
  r.engine.audioLost();
  r.advance(1);
  assert.ok(!r.audio.playing.has(s.id('p2')), 'the playlist did not go on to its next song');
  assert.ok(!r.engine.running.size);
});

test('Fade All drops a paused Wait cue: Resume afterwards starts nothing', () => {
  const s = build([
    { op: 'cue.add', ref: 'w', cue: { type: 'wait', number: '1', duration: 5, continue: 'auto-follow' } },
    { op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '2', file: 'a.wav' } },
  ]);
  const r = rig(s.doc);
  r.engine.go();
  r.advance(1);
  r.engine.pause();
  r.engine.fadeAll(1);
  r.advance(2);
  assert.equal(r.engine.fades.size, 0, 'nothing is left paused');
  r.engine.resume();
  r.advance(10);
  assert.ok(!r.audio.playing.has(s.id('a')), 'the Wait did not run out and start 2');
});

test('a loop with a Start and no End goes round from its Start, not from the top of its file', () => {
  const s = build([
    { op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', file: 'bed.wav', loop: true, from: 12 } },
    { op: 'cue.add', ref: 'b', cue: { type: 'audio', number: '2', file: 'top.wav', loop: true } },
    { op: 'cue.add', ref: 'c', cue: { type: 'audio', number: '3', file: 'late.wav', loop: true, from: 5 } },
  ]);
  const r = rig(s.doc);
  r.engine.setDuration('bed.wav', 60); r.engine.setDuration('top.wav', 60);
  r.engine.go(); r.engine.setExact(s.id('a'), true);
  r.engine.go(); r.engine.setExact(s.id('b'), true);
  const regions = () => r.audio.calls.filter((c) => c[0] === 'setRegion').map((c) => c.slice(1));
  assert.deepEqual(regions(), [[s.id('a'), 12, 60]], 'from its Start to the end of its file, to the sample; a loop with no Start is left to loop whole');
  assert.equal(r.audio.calls.find((c) => c[0] === 'play' && c[1] === s.id('a'))![2].loop, true, 'still a loop to the audio side, so a sound not decoded yet goes round all the same');
  r.advance(50);                                    // 12 + 50 = 62: two seconds into its second lap
  const at = (id: string) => (r.engine.active().find((x) => x.id === id) as SoundLine).elapsed;
  assert.ok(Math.abs(at(s.id('a')) - 14) < 0.01, `the second lap began at 12, so it is at 14 (${at(s.id('a'))})`);
  assert.ok(Math.abs(at(s.id('b')) - 50) < 0.01, 'the whole-file loop is where it was');
  r.advance(58);                                    // 108 s in: two laps of 48 s, and twelve seconds of the third
  assert.ok(Math.abs(at(s.id('a')) - 24) < 0.01, `and the third lap too (${at(s.id('a'))})`);
  // a length measured only after the sound has started: from its Start from then on
  r.engine.go(); r.engine.setExact(s.id('c'), true);
  assert.equal(regions().length, 1, 'length not known: nothing to go round yet');
  r.engine.setDuration('late.wav', 30);
  assert.deepEqual(regions()[1], [s.id('c'), 5, 30]);
});

test('a video looping from a Start is skipped back to it as each lap ends', () => {
  const s = build([{ op: 'cue.add', ref: 'v', cue: { type: 'video', number: '1', file: 'clip.mp4', loop: true, from: 4 } }]);
  const stage: unknown[][] = [];
  const r = rig(s.doc, { video: { seek: (...a: unknown[]) => { stage.push(['seek', ...a]); } } });
  r.engine.setDuration('clip.mp4', 20);
  r.engine.go();
  r.advance(15.5);
  assert.equal(r.audio.calls.filter((c) => c[0] === 'seek').length, 0, 'not yet');
  r.advance(0.5);                                   // 4 + 15.85 = the file's end less 0.15 s
  assert.deepEqual(r.audio.calls.filter((c) => c[0] === 'seek').map((c) => c.slice(1)), [[s.id('v'), 4]]);
  assert.ok(stage.some((a) => a[0] === 'seek' && a[2] === 4), 'its picture with it');
  r.advance(16);
  assert.equal(r.audio.calls.filter((c) => c[0] === 'seek').length, 2, 'and again at the end of the next lap');
  assert.ok(r.engine.running.has(s.id('v')), 'it never stops');
});

test('a devamp on a loop that goes round from its Start: this lap is its last, and it is not taken round again', () => {
  const s = build([
    { op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', file: 'bed.wav', loop: true, from: 12 } },
    { op: 'cue.add', ref: 'd', cue: { type: 'devamp', number: '2', target: '@a' } },
  ]);
  const r = rig(s.doc);
  r.engine.setDuration('bed.wav', 60);
  r.engine.go(); r.engine.setExact(s.id('a'), true);
  r.advance(50);                                   // two seconds into its second lap
  r.engine.go();                                   // the devamp
  const after = r.audio.calls.slice(r.audio.calls.findIndex((c) => c[0] === 'setRegion') + 1).filter((c) => c[0] === 'setLoop' || c[0] === 'setRegion').map((c) => c.slice(0, 3));
  assert.deepEqual(after, [['setLoop', s.id('a'), false], ['setRegion', s.id('a'), null]], 'neither the whole-file loop nor the lap is left on');
  const at = () => (r.engine.active().find((x) => x.id === s.id('a')) as SoundLine).elapsed;
  assert.ok(Math.abs(at() - 14) < 0.01, `it is where it was (${at()})`);
  r.engine.setExact(s.id('a'), true);              // told again that it is decoded: it is not armed again
  r.engine.seek(s.id('a'), 20);
  assert.equal(r.audio.calls.filter((c) => c[0] === 'setRegion' && c[2] != null).length, 1, 'only the lap it started with');
  assert.ok(r.logs.some((l) => /last pass/.test(l)));
});

test('a loop from its Start still fades out after its time played (fadeAt)', () => {
  const s = build([{ op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', file: 'siren.wav', loop: true, from: 10, fadeOut: 3, fadeAt: 30 } }]);
  const r = rig(s.doc);
  r.engine.setDuration('siren.wav', 20);
  r.engine.go(); r.engine.setExact(s.id('a'), true);      // decoded just after its GO, as it is in the app: the lap is armed after the fade was timed
  assert.ok(r.audio.calls.some((c) => c[0] === 'setRegion' && c[1] === s.id('a') && c[2] === 10), 'it goes round from its Start');
  const fades = () => r.audio.calls.filter((c) => c[0] === 'fade' && c[1] === s.id('a') && c[2] <= -60);
  r.advance(29);
  assert.equal(fades().length, 0, 'not yet');
  r.advance(2);
  assert.deepEqual(fades().map((c) => c[3]), [3], 'it fades out over 3 s once it has been heard for 30');
  r.advance(4);
  assert.ok(!r.engine.running.has(s.id('a')), 'and is gone when the fade lands');
  // …and after a pause and a resume, which time the fade again with the lap already armed
  const r2 = rig(s.doc);
  r2.engine.setDuration('siren.wav', 20);
  r2.engine.go(); r2.engine.setExact(s.id('a'), true);
  r2.advance(5); r2.engine.pause(s.id('a')); r2.advance(60); r2.engine.resume(s.id('a'));
  r2.advance(26);
  assert.equal(r2.audio.calls.filter((c) => c[0] === 'fade' && c[1] === s.id('a') && c[2] <= -60).length, 1, 'the fade comes after 30 s played, the pause not counted');
});

test('a lap armed only after the sound had gone round the whole file: it is where the file’s own loop has it', () => {
  const s = build([{ op: 'cue.add', ref: 'a', cue: { type: 'audio', number: '1', file: 'bed.wav', loop: true, from: 12 } }]);
  const r = rig(s.doc);
  r.engine.setDuration('bed.wav', 60);
  r.engine.go();
  r.advance(50);                                    // streamed: 12 + 50 = 62, so the file's own loop has it at 2
  const at = () => (r.engine.active().find((x) => x.id === s.id('a')) as SoundLine).elapsed;
  assert.ok(Math.abs(at() - 2) < 0.01, `${at()}`);
  r.engine.setExact(s.id('a'), true);               // decoded only now
  assert.ok(Math.abs(at() - 2) < 0.01, `still at 2, not moved by its Start (${at()})`);
  r.advance(58);                                    // to the end of the file: from here on it goes round from 12
  r.advance(3);
  assert.ok(Math.abs(at() - 15) < 0.01, `${at()}`);
});

test('the snapshot’s live and paused cues are what isLive and isPaused say of each cue', () => {
  const s = basic();
  const r = rig(s.doc);
  const same = (why: string) => {
    const snap = r.engine.snapshot(), top = r.engine.top();
    assert.deepEqual(snap.live, top.filter((c) => r.engine.isLive(c.id)).map((c) => c.id), `live, ${why}`);
    assert.deepEqual(snap.paused, top.filter((c) => r.engine.isPaused(c.id)).map((c) => c.id), `paused, ${why}`);
    assert.deepEqual(snap.lists.map((l) => l.live), r.engine.lists.map((l) => l.cues.filter((c) => r.engine.isLive(c.id)).length), `each list's count, ${why}`);
  };
  same('nothing going');
  r.engine.go(); same('a sound');
  r.engine.go(); r.advance(1); same('a fade on it, filed under the Fade cue with the sound as its target');
  r.engine.go(); same('a group: a sound, and a message in its pre-wait');
  r.engine.pause(s.id('g')); same('the group paused');
  r.engine.resume(); r.engine.go(); same('a Wait');
  r.advance(30); same('later');
  r.engine.panic(); r.advance(10); same('after a panic');
});

test('a group stopped while its Fade brings a sound back: the sound lands where the fade was taking it, and nothing says it is still fading', () => {
  const s = build([
    { op: 'cue.add', ref: 'rain', cue: { type: 'audio', number: '2', name: 'Rain bed', file: 'rain.wav', gainDb: -12, loop: true } },
    { op: 'cue.add', ref: 'g', cue: { type: 'group', number: '3', name: 'Thunder', children: [
      { type: 'audio', ref: 'th', file: 'thunder.wav', gainDb: -6 },
      { type: 'fade', ref: 'dip', target: '@rain', db: -22, duration: 0.5 },
      { type: 'fade', ref: 'back', target: '@rain', db: -12, duration: 5, preWait: 6 },
    ] } },
  ]);
  const r = rig(s.doc);
  r.engine.go(); r.engine.go();
  r.advance(9);                                    // 3 s into the 5 s return
  const rain = () => r.engine.active().find((a) => a.id === s.id('rain')) as SoundLine;
  assert.equal(rain().fadingTo, -12);
  r.engine.stopCue(s.id('g'));
  assert.ok(!r.engine.isLive(s.id('g')), 'the group is stopped');
  r.advance(2.1);
  assert.equal(rain().db, -12, 'back at its own level');
  assert.equal(rain().fadingTo, null, 'and not still fading');
  assert.ok(!r.engine.fades.size, 'no fade left running');
});
