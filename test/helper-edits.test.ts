// The built-in helper's whole-show edits and its cues from the script's marks (core/assistant/helper.ts,
// starters.ts `scriptPlan`): each a proposal a person reviews, made with no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createAssistant, demoProvider } from '../core/assistant/assistant';
import * as starters from '../core/assistant/starters';
import * as show from '../core/show/show';
import * as rigCheck from '../core/rig/check';
import { ShowDocument } from '../core/show/document';
import { DESKS } from './users/materials';
import { build } from './helpers';
import type { Cue } from '../core/show/types';

const songs = () => new ShowDocument({ doc: build([
  { op: 'cue.add', cue: { type: 'audio', number: '5', name: 'Tide', file: 'media/a.wav' } },
  { op: 'cue.add', cue: { type: 'memo', number: '7', name: 'Standby' } },
  { op: 'cue.add', cue: { type: 'audio', number: '9', name: 'Salt', file: 'media/b.wav', gainDb: -4 } },
]).doc });
const cues = (d: ShowDocument) => { const out: Cue[] = []; show.walk(d.doc, (c) => out.push(c)); return out; };

test('the helper: every sound fades out over N s, every sound to N dB, and the cues numbered 1, 2, 3', async () => {
  const d = songs();
  const a = createAssistant({ provider: demoProvider() });
  await a.ask('make every sound end with a 3 second fade out', { document: d });
  assert.equal(d.proposal!.summary, 'Every sound fades out over 3 s');
  d.accept(d.proposal!.id);
  assert.deepEqual(cues(d).map((c) => c.fadeOut), [3, undefined, 3], 'each Audio cue, and nothing else');
  await a.ask('set every sound to -6 dB', { document: d });
  d.accept(d.proposal!.id);
  assert.deepEqual(cues(d).map((c) => c.gainDb), [-6, undefined, -6]);
  await a.ask('number the cues 1, 2, 3', { document: d });
  d.accept(d.proposal!.id);
  assert.deepEqual(cues(d).map((c) => c.number), ['1', '2', '3']);
  // what it does not know, it says, with the new ones among the examples
  await a.ask('make it sound like a cathedral', { document: d });
  assert.match(a.status().transcript.at(-1)!.text, /number the cues 1, 2, 3[\s\S]*every sound fades out over 3 s[\s\S]*make cues from script\.md/);
});

/** June's folder: six sounds and a script with seven marks (test/users/materials.ts). */
function lighthouse() {
  const desk = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-lighthouse-'));
  DESKS.june(desk);
  return ShowDocument.open(path.join(desk, 'The Lighthouse'));
}

test('the helper makes cues from the script: one at each mark with none, a sound of the mark’s name where there is one', async () => {
  const d = lighthouse();
  const a = createAssistant({ provider: demoProvider() });
  await a.ask('make cues from script.md', { document: d });
  assert.ok(d.proposal, a.status().transcript.at(-1)!.text);
  assert.equal(d.proposal!.summary, 'Cues for the 7 marks in script.md');
  d.accept(d.proposal!.id);
  const made = cues(d);
  assert.deepEqual(made.map((c) => [c.number, c.name, c.type]), [['1', 'Sea wash', 'audio'], ['2', 'Gulls', 'audio'], ['3', 'Foghorn', 'audio'], ['4', 'Lamp hum', 'audio'], ['5', 'Storm', 'audio'], ['5.5', 'Storm out', 'memo'], ['6', 'Bows', 'audio']]);
  assert.equal(made[1].file, '02 gulls FINAL.wav');
  assert.equal(made[3].file, '04 lamp hum loop.wav');
  assert.equal(made[1].notes, 'On “A gull lands on the rail.”');
  assert.equal(made[0].bus, 'music', 'on the bus a new show’s sounds start on');
  assert.equal(d.doc.settings.rig.script, 'script.md', 'and it is the show’s script now');
  // once every mark has a cue, nothing more to do; take one away and only that one is made again
  await a.ask('make cues from the script', { document: d });
  assert.equal(d.proposal, null);
  assert.match(a.status().transcript.at(-1)!.text, /Every one of the 7 marks in script\.md already has a cue/);
});

test('the script’s marks with no cue are said by number and name, and the ask to cue them stays offered with no model', () => {
  const d = lighthouse();
  d.edit([{ op: 'show.set', path: 'settings.rig.script', value: 'script.md' }, { op: 'cue.add', cue: { type: 'memo', number: '1', name: 'Sea wash' } }], { label: 'x' });
  const facts = { saved: { untitled: false, dirty: false, changes: 0 }, script: { file: 'script.md', found: true, why: '', lines: 30, marks: 7, missing: starters.scriptPlan(d.doc, d.showDir, 'script.md').missing! } };
  const row = rigCheck.items(d.doc, facts as rigCheck.CheckFacts).find((i) => i.id === 'show.script')!;
  assert.equal(row.state, 'look');
  assert.match(row.text, /^2 Gulls \(line 9\), 3 Foghorn \(line 14\)/);
  const f = starters.first({ doc: d.doc, showDir: d.showDir, folder: [], provider: 'demo' });
  assert.ok(f.asks.some((k) => k.label === 'Cue the 6 marks in script.md with no cue' && k.offline), JSON.stringify(f.asks));
});
