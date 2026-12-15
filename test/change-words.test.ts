import test from 'node:test';
import assert from 'node:assert/strict';
import * as show from '../core/show/show';
import { applyOps } from '../core/show/ops';
import { diffShows, describe } from '../core/show/diff';
import { TYPES } from '../core/show/cue-types';
import { PRESETS } from '../core/audio/chain';
import { build } from './helpers';
import type { Change } from '../core/show/diff';
import type { ShowDoc } from '../core/show/types';
import type { Op } from '../core/show/ops';

type Setting = Extract<Change, { kind: 'setting' }>;
type Changed = Extract<Change, { kind: 'changed' }>;

/** Nothing a person reads is code: no setting path, no JSON, no [object Object]. */
function plainly(text: string, what: string) {
  assert.doesNotMatch(text, /\[object Object\]|NaN|undefined/, `${what}: ${text}`);
  assert.doesNotMatch(text, /[{[]"|"[}\]]|settings\.|modules\.|\w+\.\w+\.\w+/, `${what}: ${text}`);
}
/** Every word of every change the window shows, and the one-line note. */
function words(changes: Change[]) {
  const out: string[] = [describe(changes, 99)];
  for (const c of changes) {
    if (c.kind === 'setting') out.push(c.label, c.text, c.from, c.to);
    else if (c.kind === 'changed' || c.kind === 'device-changed') for (const f of c.fields) out.push(f.label, f.from, f.to);
    else out.push(c.label);
  }
  return out;
}
const after = (doc: ShowDoc, ops: Op[]) => applyOps(doc, ops).doc;
const settings = (a: ShowDoc, b: ShowDoc) => diffShows(a, b).filter((c): c is Setting => c.kind === 'setting');

test('the mic rig turned on, a mic added and renamed: said as a person would, never as a path', () => {
  const a = show.newShow('Mics');
  const b = after(a, [{ op: 'show.set', path: 'settings.mics.on', value: true }, { op: 'show.set', path: 'settings.mics.strips', value: [{ id: 'mic1', name: 'Mic 1', channel: 1 }] }]);
  const ch = diffShows(a, b);
  assert.match(describe(ch), /turned the mic rig on/);
  assert.match(describe(ch), /added the mic Mic 1/);
  const c = after(b, [{ op: 'show.set', path: 'settings.mics.strips.0.name', value: 'Keeper' }]);
  const r = diffShows(b, c);
  assert.equal(describe(r), 'renamed Mic 1 to Keeper');
  assert.equal((r[0] as Setting).path, 'settings.mics.strips.0.name');      // (the path is still there to put it back by)
  for (const w of [...words(ch), ...words(r)]) plainly(w, 'mics');
});

test('Before the show, the script, the title: a line added, changed, taken off', () => {
  const a = show.newShow('Dance');
  const b = after(a, [{ op: 'show.set', path: 'title', value: 'Dance Evening' }, { op: 'show.set', path: 'settings.rig.checks', value: [{ id: 'k1', text: 'Check the venue’s output' }] }]);
  const ch = diffShows(a, b);
  assert.match(describe(ch), /renamed the show to Dance Evening/);
  assert.match(describe(ch), /added a line to Before the show/);
  const rig = settings(a, b).find((c) => c.path === 'settings.rig.checks')!;
  assert.equal(rig.label, 'Before the show');
  assert.deepEqual([rig.from, rig.to], ['0 lines', '1 line']);
  const c = after(b, [{ op: 'show.set', path: 'settings.rig.checks.0.text', value: 'Check the output' }, { op: 'show.set', path: 'settings.rig.script', value: 'Act one.' }]);
  assert.match(describe(diffShows(b, c)), /changed a line of Before the show · changed the script/);
  assert.match(describe(diffShows(b, a)), /took a line off Before the show/);
  for (const w of [...words(ch), ...words(diffShows(b, c))]) plainly(w, 'rig');
});

test('a sound design by its preset, a volume line by its points, other lines by their names', () => {
  const s = build([{ op: 'cue.add', cue: { type: 'audio', number: '4', name: 'Phone rings', file: 'media/a.wav' } }]);
  const id = s.doc.lists[0].cues[0].id;
  const b = after(s.doc, [{ op: 'cue.set', id, props: { chain: PRESETS['Next room'].chain, eq: PRESETS['Next room'].eq } }]);
  const ch = diffShows(s.doc, b);
  const f = (ch[0] as Changed).fields;
  assert.equal(f.find((x) => x.field === 'chain')!.to, 'Next room');
  assert.match(describe(ch), /4: 2 changes/);
  const c = after(b, [{ op: 'cue.set', id, props: { chain: { lowpass: { hz: 900, slope: 12 }, reverb: { size: 0.3, decay: 0.6, predelay: 5, mix: 0.4 } } } }]);
  assert.equal((diffShows(b, c)[0] as Changed).fields[0].to, 'Low-pass, Reverb');
  const d = after(c, [{ op: 'cue.set', id, props: { envelope: [[49.29, 0], [50.41, -11]], automation: { pan: [[0, -100], [4, 100]] } } }]);
  const lines = (diffShows(c, d)[0] as Changed).fields;
  assert.equal(lines.find((x) => x.field === 'envelope')!.to, '2 points, 00:49.3 to 00:50.4, −11 dB to 0 dB');
  assert.equal(lines.find((x) => x.field === 'automation')!.to, 'Pan (2 points)');
  for (const w of [...words(ch), ...words(diffShows(b, c)), ...words(diffShows(c, d))]) plainly(w, 'sound');
});

test('every field of every cue type, set to something odd, reads without code', () => {
  for (const [type, def] of Object.entries(TYPES)) {
    const s = build([{ op: 'cue.add', cue: { type } }]);
    const cue = s.doc.lists[0].cues[0];
    const changes: Change[] = [];
    for (const f of def.fields) {
      // the value as the show keeps it (cloned and changed), or a made-up object where there is none
      const text = ['text', 'longtext', 'file', 'cue', 'input', 'camera', 'bus', 'device', 'command', 'patch'].includes(f.kind);
      const odd = { [f.key]: f.kind === 'bool' ? !cue[f.key] : text ? 'odd' : { strange: { deep: [1, 2] } } };
      const b: ShowDoc = JSON.parse(JSON.stringify(s.doc));
      Object.assign(b.lists[0].cues[0], odd);
      changes.push(...diffShows(s.doc, b));
    }
    for (const w of words(changes)) plainly(w, type);
  }
});

test('settings anywhere in the show, and the modules: by their names, and what is not named by its part of the settings', () => {
  const a = show.newShow('All');
  const ops: Op[] = [
    { op: 'show.set', path: 'settings.audio.masterDb', value: -3 },
    { op: 'show.set', path: 'settings.audio.limiter', value: false },
    { op: 'show.set', path: 'settings.audio.buses.0.db', value: -6 },
    { op: 'show.set', path: 'settings.audio.monitor', value: { on: true, out: 5, db: 0 } },
    { op: 'show.set', path: 'settings.audio.chains', value: { Hall: { chain: { reverb: { size: 1, decay: 3, predelay: 10, mix: 0.3 } } } } },
    { op: 'show.set', path: 'settings.go.panicFade', value: 2 },
    { op: 'show.set', path: 'settings.editing.numberStep', value: 10 },
    { op: 'show.set', path: 'settings.templates', value: { fade: { duration: 5 } } },
    { op: 'show.set', path: 'settings.backup.keep', value: 10 },
    { op: 'show.set', path: 'settings.midi.mscIn', value: true },
    { op: 'show.set', path: 'settings.network.commands.go', value: '/box/1' },
    { op: 'show.set', path: 'settings.timecode.source', value: 'ltc' },
    { op: 'show.set', path: 'modules.web-remote.enabled', value: true },
    { op: 'show.set', path: 'modules.web-remote.port', value: 8081 },
  ];
  const b = after(a, ops);
  const ch = settings(a, b);
  const note = describe(ch, 99);
  for (const want of [/Master level: −3 dB/, /turned limiter off/, /: level: −6 dB/, /turned monitor feed on/, /saved the sound design preset Hall/, /Panic fade: 2/,
                      /Number step: 10/, /changed what a new fade cue starts with/, /Backups kept: 10/, /turned midi show control in on/, /OSC command: go: \/box\/1/,
                      /Timecode source: ltc/, /turned web remote on/, /Web remote: 8081/]) assert.match(note, want);
  for (const w of words(ch)) plainly(w, 'settings');
  // the lighting settings, whatever they hold, read as "Lighting"
  const l = after(a, [{ op: 'show.set', path: 'settings.light', value: { ...a.settings.light, universes: [{ id: 'u1', name: 'Stage', proto: 'artnet' }] } }]);
  for (const w of words(settings(a, l))) plainly(w, 'light');
  assert.match(describe(settings(a, l)), /Lighting/);
});
