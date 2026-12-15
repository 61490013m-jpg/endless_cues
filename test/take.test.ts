import test from 'node:test';
import assert from 'node:assert/strict';
import * as show from '../core/show/show';
import { ShowDocument } from '../core/show/document';
import { keyOf, views } from '../core/show/take';
import { build } from './helpers';
import type { Op } from '../core/show/ops';
import type { ShowDoc } from '../core/show/types';

const doc = () => new ShowDocument({ doc: build([
  { op: 'cue.add', cue: { type: 'audio', number: '1', name: 'Rain', file: 'rain.wav' } },
  { op: 'cue.add', cue: { type: 'audio', number: '2', name: 'Wind', file: 'wind.wav', gainDb: -6 } },
  { op: 'cue.add', cue: { type: 'memo', number: '3', name: 'Interval' } },
]).doc });
const numbers = (d: ShowDoc) => d.lists[0].cues.map((c) => c.number || c.name);
const cue = (d: ShowDoc, n: string) => show.findByNumber(d, n)!;
const keyFor = (d: ShowDocument, pick: (c: { kind: string; label?: string }) => boolean) => keyOf(d.proposal!.changes.find(pick)!);

test('one change of a proposal lands alone; the rest keeps waiting, and lands as it would have', () => {
  const d = doc();
  const ops: Op[] = [
    { op: 'cue.set', id: '#1', props: { name: 'Heavy rain' } },
    { op: 'cue.set', id: '#2', props: { gainDb: -12 } },
    { op: 'cue.add', after: '#2', cue: { type: 'memo', number: '2.5', name: 'Breath' } },
  ];
  const p = d.propose(ops);
  const whole = applyWhole(d.doc, ops);
  assert.equal(p.changes.length, 3);

  const r = d.acceptPart(p.id, [keyFor(d, (c) => c.label === '2 Wind')]);
  assert.equal(r.changed, true);
  assert.equal(cue(d.doc, '2').gainDb, -12, 'the level landed');
  assert.equal(cue(d.doc, '1').name, 'Rain', 'the rename did not');
  assert.equal(d.proposal!.changes.length, 2, 'two changes still wait');
  assert.equal(r.left, 2);

  d.accept(d.proposal!.id);
  assert.equal(d.proposal, null);
  assert.deepEqual(numbers(d.doc), numbers(whole));
  assert.equal(cue(d.doc, '1').name, 'Heavy rain');
  assert.equal(cue(d.doc, '2.5').id, show.findByNumber(p.doc, '2.5')!.id, 'the added cue is the one the proposal named');
});

test('accepting one change is one undo step, and leaves the proposal as it was before it', () => {
  const d = doc();
  d.propose([{ op: 'cue.set', id: '#1', props: { name: 'Heavy rain' } }, { op: 'cue.set', id: '#3', props: { name: 'Break' } }]);
  d.acceptPart(null, [keyFor(d, (c) => c.label === '1 Heavy rain')]);
  assert.equal(cue(d.doc, '1').name, 'Heavy rain');
  d.undo();
  assert.equal(cue(d.doc, '1').name, 'Rain');
  assert.equal(cue(d.doc, '3').name, 'Interval');
});

test('a change brings what it needs: a Fade aimed at a cue the proposal adds brings that cue, ids and order kept', () => {
  const d = doc();
  d.propose([
    { op: 'cue.add', after: '#3', ref: 'thunder', cue: { type: 'audio', number: '4', name: 'Thunder', file: 'thunder.wav' } },
    { op: 'cue.add', after: '@thunder', cue: { type: 'fade', number: '5', target: '@thunder', db: -60, stopTarget: true } },
  ]);
  const thunder = show.findByNumber(d.proposal!.doc, '4')!.id;
  const fadeKey = keyFor(d, (c) => !!c.label && c.label.startsWith('5 '));
  const v = views(d.doc, d.proposal!.doc, d.proposal!.changes);
  assert.deepEqual(v.find((x) => x.key === fadeKey)!.with, [`cue:${thunder}`], 'the window is told what comes with it');
  const r = d.acceptPart(null, [fadeKey]);
  assert.deepEqual(r.taken.sort(), [fadeKey, `cue:${thunder}`].sort());
  assert.deepEqual(numbers(d.doc), ['1', '2', '3', '4', '5'], 'in the proposal’s order');
  assert.equal(cue(d.doc, '5').target, thunder);
  assert.equal(d.proposal, null, 'nothing is left of it');
});

test('cues added side by side: the second alone lands where it would have, after the cue before them', () => {
  const d = doc();
  d.propose([
    { op: 'cue.add', after: '#1', cue: { type: 'memo', number: '1.1', name: 'a' } },
    { op: 'cue.add', after: '#1.1', cue: { type: 'memo', number: '1.2', name: 'b' } },
  ]);
  d.acceptPart(null, [keyFor(d, (c) => c.label === '1.2 b')]);
  assert.deepEqual(numbers(d.doc), ['1', '1.2', '2', '3']);
  const v = views(d.doc, d.proposal!.doc, d.proposal!.changes);
  assert.deepEqual(v[0].place, { after: cue(d.doc, '1').id }, 'the first goes after cue 1, before the second');
  d.accept(null);
  assert.deepEqual(numbers(d.doc), ['1', '1.1', '1.2', '2', '3']);
});

test('rejecting one change keeps the rest; the show does not change; what was aimed at it goes too', () => {
  const d = doc();
  const before = show.stringify(d.doc);
  d.propose([
    { op: 'cue.set', id: '#1', props: { name: 'Heavy rain' } },
    { op: 'cue.add', after: '#3', ref: 't', cue: { type: 'audio', number: '4', name: 'Thunder', file: 'thunder.wav' } },
    { op: 'cue.add', after: '@t', cue: { type: 'fade', number: '5', target: '@t', db: -60 } },
  ]);
  const r = d.rejectPart(null, [keyFor(d, (c) => c.label === '4 Thunder')]);
  assert.equal(r.dropped.length, 2, 'the Fade aimed at it is dropped with it');
  assert.equal(show.stringify(d.doc), before);
  assert.deepEqual(d.proposal!.changes.map((c) => c.kind), ['changed']);
  d.rejectPart(null, [keyOf(d.proposal!.changes[0])]);
  assert.equal(d.proposal, null, 'nothing left: the proposal is gone');
});

test('a cue removed while a cue that stays is aimed at it: the change to that cue comes with it', () => {
  const d = new ShowDocument({ doc: build([
    { op: 'cue.add', cue: { type: 'audio', number: '1', name: 'Rain', file: 'rain.wav' } },
    { op: 'cue.add', cue: { type: 'audio', number: '2', name: 'Wind', file: 'wind.wav' } },
    { op: 'cue.add', cue: { type: 'fade', number: '3', target: '#1', db: -60 } },
  ]).doc });
  d.propose([{ op: 'cue.remove', id: '#1' }, { op: 'cue.set', id: '#3', props: { target: '#2' } }]);
  const r = d.acceptPart(null, [keyFor(d, (c) => c.kind === 'removed')]);
  assert.equal(r.taken.length, 2);
  assert.equal(cue(d.doc, '3').target, cue(d.doc, '2').id);
});

test('moves and settings are answered one at a time; a list change only with the whole proposal', () => {
  const d = doc();
  d.propose([{ op: 'cue.move', id: '#3', before: '#1' }, { op: 'show.set', path: 'title', value: 'Storm' }, { op: 'list.add', name: 'Cart' }]);
  d.acceptPart(null, [keyFor(d, (c) => c.kind === 'moved')]);
  assert.deepEqual(numbers(d.doc), ['3', '1', '2']);
  assert.notEqual(d.doc.title, 'Storm');
  assert.throws(() => d.acceptPart(null, [keyFor(d, (c) => c.kind === 'list-added')]), /whole proposal/);
  const v = views(d.doc, d.proposal!.doc, d.proposal!.changes);
  assert.equal(v.find((x) => x.key.startsWith('list:'))!.alone, false);
  d.acceptPart(null, [keyFor(d, (c) => c.kind === 'setting')]);
  assert.equal(d.doc.title, 'Storm');
});

test('a part of a proposal made before the show changed: brought onto the show as it is, or refused where they meet', () => {
  const d = doc();
  d.propose([{ op: 'cue.set', id: '#1', props: { name: 'x' } }, { op: 'cue.set', id: '#2', props: { name: 'y' } }]);
  const k = keyOf(d.proposal!.changes[0]);
  d.edit([{ op: 'cue.set', id: '#3', props: { notes: 'changed under it' } }]);
  d.acceptPart(null, [k]);
  assert.equal(cue(d.doc, '1').name, 'x');
  assert.equal(cue(d.doc, '3').notes, 'changed under it');
  d.edit([{ op: 'cue.set', id: '#2', props: { name: 'z' } }]);
  assert.throws(() => d.rejectPart(null, [keyOf(d.proposal!.changes[0])]), /has changed since this was proposed/);
});

test('an added cue says where it lands and reads as a row', () => {
  const d = doc();
  d.propose([{ op: 'cue.add', after: '#1', cue: { type: 'fade', number: '1.5', target: '#2', db: -60 } }]);
  const [v] = views(d.doc, d.proposal!.doc, d.proposal!.changes);
  assert.deepEqual(v.place, { after: cue(d.doc, '1').id });
  assert.deepEqual(v.row, { number: '1.5', name: v.row!.name, type: 'fade', target: '2 · Wind', depth: 0 });
});

function applyWhole(d: ShowDoc, ops: Op[]) { return require('../core/show/ops').applyOps(d, ops).doc as ShowDoc; }
