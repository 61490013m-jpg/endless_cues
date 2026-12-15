/**
 * The check: one pure function that says whether the show is ready
 * (docs/specs/15-assistant-and-rig.md, section 3.7). It is the Rig page.
 *
 *   items(doc, facts)   → [{ id, group, groupLabel, label, state, text, fix, needed, actions: [{ id, label, cmd? }] }]
 *   summary(items, at)  → { ready, total, look, problems, unknown, at, text }
 *   folderFacts(showDir, doc) → the facts a show folder alone can give (no running app): `ec check`, an agent with no app
 *
 * A row's label is an assertion, the thing that should be true ("Every file is found"), or for a device or a
 * patch its name alone, with its state in the text ("Lantern A" · "answering · 3 ms"); its state says whether it is:
 *
 *   ready     it is
 *   look      it will work, look at it (and anything wrong with a thing the show does not need)
 *   problem   the show is not whole without it
 *   unknown   it can't be checked from here: never counted as ready
 *
 * A row exists only when the show uses the thing, so an empty new show has three. `fix` says what to do with
 * your hands, and is empty when the row is ready. An action may carry `cmd`, the host command that does it.
 *
 * `facts` is what only the running app knows; every part of it may be missing, and a row whose fact is
 * missing is `unknown` (or, for `app: false`, a command line asking, is left out when no folder could answer it):
 *
 *   app        false: asked with no app running
 *   saved      { untitled, dirty, changes }
 *   broken     [{ id, why }]: cues that cannot run beyond what show.problems says (a missing file)
 *   files      { total, missing: [path] }
 *   audio      { device, ok, fallback, outputs, inputs: [label] | null }
 *   stage      { open, waiting, label }
 *   light      { error, held }
 *   network    the hub's status(): { input: { port, listening, error }, patches: { id: { state, text } } }
 *   liveness   { deviceId: core/rig/liveness.ts state }
 *   midi       { outputs: [name], error }
 *   modules    [{ id, name, enabled, running, status: { ok, text } }]
 *   timecode   { arriving }
 *   overrides  [{ id, label, on }]
 *   script     { found, why, lines, marks, missing: [{ number, line, name }] }
 *   ticks      { checkId: true }
 *
 * Pure: no disk, no network (folderFacts is the one function here that reads the folder).
 */
import * as show from '../show/show';
import { STAGE_TYPES } from '../show/cue-types';
import * as rigDevices from './devices';
import { DEVICES as MODELS } from '../net/devices';
import type { LiveState } from './liveness';
import type { Device, Patch, ShowDoc } from '../show/types';
import type { Op } from '../show/ops';
import { t, tn } from '../i18n/i18n';

/** What only the running app knows (any of it may be missing): see the list above. */
export interface CheckFacts {
  app?: boolean;
  saved?: { untitled?: boolean; dirty?: boolean; changes?: number };
  broken?: { id: string; why: string }[];
  files?: { total?: number; missing: string[] };
  audio?: { device?: string; ok?: boolean; fallback?: string; outputs?: number; inputs?: string[] | null } | null;
  stage?: { open?: boolean; waiting?: boolean; label?: string } | null;
  light?: { error?: unknown; held?: boolean } | null;
  network?: { input?: { port?: number; listening?: boolean; error?: string; tcpError?: string }; patches?: Record<string, { state: string; text?: string }> } | null;
  liveness?: Record<string, LiveState | null> | null;
  midi?: { outputs?: string[]; error?: string } | null;
  modules?: { id: string; name: string; enabled?: boolean; running?: boolean; status?: { ok?: boolean; text?: string } }[];
  timecode?: { arriving?: boolean; text?: string } | null;
  overrides?: { id: string; label: string; on?: boolean }[];
  script?: { file?: string; found?: boolean; why?: string; lines?: number; marks?: number; missing: { number: string; line: number; name?: string }[] };
  ticks?: Record<string, boolean>;
}
/** A button on a row: `cmd` is the host command it sends. */
export interface CheckAction { id: string; label: string; cmd?: Record<string, unknown>; cue?: string }
/** One row of the Rig page. */
export interface CheckItem {
  id: string; group: string; groupLabel: string; label: string; state: string; text: string; fix: string; needed: boolean;
  actions: CheckAction[]; device?: string; patch?: string; check?: string;
}

const GROUPS: Record<string, string> = { show: 'The show', sound: 'Sound', picture: 'Picture', lights: 'Lights', equipment: 'Equipment', connections: 'Connections', held: 'Held back', before: 'Before the show' };
const STATES = ['ready', 'look', 'problem', 'unknown'];

/** The group's name as the window shows it (GROUPS stays English: it is listed in core/i18n/tables.ts). */
const groupName = (g: string) => (GROUPS[g] ? t(GROUPS[g]) : GROUPS[g]);
const cannot = () => t('cannot be asked: press Try');
const notHere = () => t('it can’t be checked from here');
const listOf = (names: unknown[], max = 4) => (names.length <= max ? names.join(', ') : t('{names} and {n} more', { names: names.slice(0, max).join(', '), n: names.length - max }));
const and = (names: string[]) => (names.length < 2 ? names.join('') : t('{list} and {last}', { list: names.slice(0, -1).join(', '), last: names[names.length - 1] }));

/** What of the show's cues uses what: counted once, so each row can ask. */
function uses(doc: ShowDoc) {
  const u = { cues: 0, types: new Set<string>(), files: new Set<string>(), devices: new Set<string>(), patches: new Set<string>(), noPatch: false, inputs: new Set<string>(), mtc: false, unchosen: [] as string[] };
  show.walk(doc, (c) => {
    if (c.type !== 'section') u.cues++;      // (a heading is not a cue: the status bar counts the same way)
    u.types.add(c.type);
    if (c.file) u.files.add(String(c.file));
    if (c.type === 'device' && c.device) u.devices.add(c.device);
    if (c.type === 'network') { if (c.patch) u.patches.add(c.patch); else u.noPatch = true; }
    if (c.type === 'mic') u.inputs.add(String(c.input || ''));
    // (a Mic cue waiting, disarmed, for its input to be chosen: as an imported one comes in)
    if (c.type === 'mic' && !c.input && c.armed === false) u.unchosen.push(c.number || c.name || t('one with no number'));
    if (c.type === 'timecode' && (c.output || 'mtc') === 'mtc') u.mtc = true;
  });
  return u;
}

/** The edit that makes a patch a device: the same id, so every cue that named the patch still does. null: its id cannot be a device's. */
function patchToDevice(doc: ShowDoc, patch: Patch): Op[] | null {
  if (!rigDevices.ID.test(String(patch.id))) return null;       // (a patch id with a capital or a dash is not a device's)
  const device: Record<string, unknown> = { id: patch.id, name: patch.name, host: patch.host, port: patch.port, protocol: patch.protocol || 'udp' };
  for (const k of ['framing', 'listenPort', 'iface', 'destinations', 'notes'] as const) if (patch[k] !== undefined && patch[k] !== '' && patch[k] !== null) device[k] = patch[k];
  if (patch.device && MODELS[patch.device] && patch.device !== 'generic') device.model = patch.device;
  return [{ op: 'device.add', device: device as Partial<Device> }, { op: 'show.set', path: 'settings.network.patches', value: doc.settings.network.patches.filter((p) => p.id !== patch.id) }];
}

function items(doc: ShowDoc, facts: CheckFacts = {}): CheckItem[] {
  const out: CheckItem[] = [];
  const app = facts.app !== false;
  const s = doc.settings, u = uses(doc);
  const rig = s.rig || { devices: [], checks: [], script: '' };
  const row = (group: string, id: string, label: string, state: string, text = '', fix = '', more: Partial<CheckItem> = {}) => out.push({ id, group, groupLabel: groupName(group), label, state, text, fix: state === 'ready' ? '' : fix, needed: true, actions: [], ...more });

  // ── the show ──
  const sv = facts.saved;
  const save: Partial<CheckItem> = { actions: [{ id: 'save', label: t('Save'), cmd: { op: 'save' } }] };   // i18n: verb, a button
  const saved = t('The show is saved');
  if (!sv) row('show', 'show.saved', saved, 'unknown', notHere());
  else if (sv.untitled) row('show', 'show.saved', saved, 'look', t('not in a folder yet'), t('Save it to a folder (⌘S).'), save);
  else if (sv.dirty) row('show', 'show.saved', saved, 'look', sv.changes! > 0 ? tn(sv.changes!, '1 unsaved change', '{n} unsaved changes') : t('unsaved changes'), app ? t('Save (⌘S).') : t('It has unsaved changes from the app: save or revert them there.'), app ? save : {});
  else row('show', 'show.saved', saved, 'ready');
  const mins = Number((s.backup || {}).minutes) || 0;
  if (mins > 0) row('show', 'show.backups', t('Backups are on'), 'ready', tn(mins, 'every 1 minute', 'every {n} minutes'));
  else row('show', 'show.backups', t('Backups are on'), 'look', t('off'), t('Turn them on in Settings ▸ Show.'));   // i18n: short: backups are off
  {
    const { byId } = show.index(doc);
    const why = new Map<string, string>();
    for (const p of show.problems(doc)) if (p.level === 'error' && !why.has(p.id)) why.set(p.id, p.why);
    for (const p of facts.broken || []) if (p && byId.has(p.id) && !why.has(p.id)) why.set(p.id, p.why);
    // (named in the order they are in the list, which is the order they will be met in)
    const bad = new Map<string, string>();
    show.walk(doc, (c) => { if (why.has(c.id)) bad.set(c.id, why.get(c.id)!); });
    // (a flagged cue runs, but someone meant to look at it first: an import flags each one it could not bring across whole)
    const flagged: string[] = [];
    show.walk(doc, (c) => { if (c.flagged && c.type !== 'section') flagged.push(c.id); });
    if (!bad.size && flagged.length) {
      const f = byId.get(flagged[0])!;
      row('show', 'show.cues', t('Every cue can run'), 'look', `${tn(u.cues, '1 cue', '{n} cues')} · ${tn(flagged.length, '1 flagged to look at', '{n} flagged to look at')}`, t('Look at each, then take its flag off (F, or Remove Flag from its right-click).'), { actions: [{ id: 'select', label: t('Show it'), cue: f.id }] });
    } else if (!bad.size) row('show', 'show.cues', t('Every cue can run'), 'ready', tn(u.cues, '1 cue', '{n} cues'));
    else {
      const names = [...bad.keys()].map((id) => { const c = byId.get(id)!; return c.number || c.name || t('one with no number'); });
      const [first, why] = [...bad][0];
      row('show', 'show.cues', t('Every cue can run'), 'problem', tn(bad.size, '1 cue is broken: {names}.', '{n} cues are broken: {names}.', { names: listOf(names, 6) }), t('{cue}: {why}.', { cue: names[0], why }), { actions: [{ id: 'select', label: t('Show it'), cue: first }] });
    }
  }
  if (rig.script) {
    const sc = facts.script;
    const label = t('Every script mark has a cue');
    const file = rig.script;
    if (!sc) row('show', 'show.script', label, 'unknown', t('{file} has not been read', { file }));
    else if (!sc.found) row('show', 'show.script', label, 'look', t('{file} cannot be read', { file }), sc.why || t('Put {file} in the show folder, or name another script.', { file }));
    else if ((sc.missing || []).length) {
      const marks = and(sc.missing.slice(0, 6).map((m) => (m.name ? t('{number} {name} (line {line})', { number: m.number, name: m.name, line: m.line }) : t('{number} (line {line})', { number: m.number, line: m.line }))));
      const text = sc.missing.length > 6 ? t('{marks} and {n} more have no cue.', { marks, n: sc.missing.length - 6 }) : sc.missing.length === 1 ? t('{marks} has no cue.', { marks }) : t('{marks} have no cue.', { marks });
      row('show', 'show.script', label, 'look', text, t('Add a cue with each number.'));
    }
    else row('show', 'show.script', label, 'ready', sc.marks ? tn(sc.marks, '1 mark', '{n} marks') : t('no @cue marks in {file}', { file }));
  }


  // ── sound ──
  const sounding = ['audio', 'mic', 'video'].some((ty) => u.types.has(ty));
  const a = facts.audio;
  if (sounding && (a || app)) {
    const name = (a && a.device) || t('this computer’s output');
    const goes = (o: string) => t('Sound goes to {output}', { output: o });
    if (!a) row('sound', 'sound.output', t('Sound goes to the chosen output'), 'unknown', notHere());
    else if (a.fallback) row('sound', 'sound.output', goes(a.fallback), 'problem', t('away: on this computer’s default output'), t('Plug in {output}, or choose another in Settings ▸ Audio.', { output: a.fallback }));
    else if (a.ok === false) row('sound', 'sound.output', goes(name), 'problem', t('the output has failed'), t('Plug in {output}, or choose another in Settings ▸ Audio.', { output: name }));
    else row('sound', 'sound.output', goes(name), 'ready');
    // the Master at its bottom: every sound is sent and none is heard
    if (Number(s.audio.masterDb) <= -60) row('sound', 'sound.master', t('The Master is up'), 'problem', t('the Master is at −∞: nothing is heard'), t('Bring the Master fader up (the mixer, in Edit mode).'));
  }
  const far = s.audio.buses.filter((b) => Number(b.out) > 1);
  if (far.length && (a || app)) {
    const lost = a && Number(a.outputs) > 0 ? far.filter((b) => Number(b.out) + 1 > a.outputs!) : [];
    const label = t('Every bus has its outputs');
    if (!a || !(Number(a.outputs) > 0)) row('sound', 'sound.buses', label, 'unknown', notHere());
    else if (lost.length) row('sound', 'sound.buses', label, 'problem', tn(a.outputs!, '{buses} cannot be heard: this device has 1 output', '{buses} cannot be heard: this device has {n} outputs', { buses: and(lost.map((b) => t('{bus} (outputs {from}–{to})', { bus: b.name, from: Number(b.out), to: Number(b.out) + 1 }))) }), t('Choose a device with enough outputs in Settings ▸ Audio, or send the bus to outputs 1–2.'));
    else row('sound', 'sound.buses', label, 'ready', tn(a.outputs!, '1 output', '{n} outputs'));
  }
  if (u.files.size) {
    const f = facts.files;
    const label = t('Every file is found');
    if (!f) row('sound', 'sound.files', label, 'unknown', t('the files have not been looked for'));
    else if ((f.missing || []).length) row('sound', 'sound.files', label, 'problem', tn(f.missing.length, '1 file is missing: {files}', '{n} files are missing: {files}', { files: listOf(f.missing.map((p) => String(p).split(/[\\/]/).pop())) }), t('Put them back, or press Find them… and choose their folder.'), { actions: [{ id: 'relink', label: t('Find them…') }] });
    else row('sound', 'sound.files', label, 'ready', tn(f.total != null ? f.total : u.files.size, '1 file', '{n} files'));
  }
  if (u.types.has('mic') && (a || app)) {
    const inputs = a && Array.isArray(a.inputs) ? a.inputs : null;
    const wanted = [...u.inputs].filter(Boolean);
    const away = inputs ? wanted.filter((w) => !inputs.includes(w)) : [];
    const label = t('The microphone input is there');
    if (!inputs) row('sound', 'sound.mic', label, 'unknown', notHere());
    else if (!inputs.length) row('sound', 'sound.mic', label, 'problem', t('this computer has no audio input'), t('Plug in the microphone, or the interface it is on.'));
    else if (away.length) row('sound', 'sound.mic', label, 'problem', tn(away.length, '{inputs} is not connected', '{inputs} are not connected', { inputs: and(away.map((w) => `“${w}”`)) }), t('Plug it in, or choose another input on the Mic cue.'));
    else if (u.unchosen.length) row('sound', 'sound.mic', label, 'look', tn(u.unchosen.length, 'no input chosen for Mic cue {cues}: it is disarmed until one is', 'no input chosen for Mic cues {cues}: they are disarmed until one is', { cues: listOf(u.unchosen) }), t('Choose its input on the Mic cue’s Mic tab, then arm it.'));
    else row('sound', 'sound.mic', label, 'ready', wanted.length ? and(wanted) : t('this computer’s default input'));
  }

  // ── picture ──
  if (STAGE_TYPES.some((ty) => u.types.has(ty)) && (facts.stage || app)) {
    const st = facts.stage;
    const on = (display: string) => t('The stage is on {display}', { display });
    if (!st) row('picture', 'picture.stage', t('The stage is on a display'), 'unknown', notHere());
    else if (st.waiting) row('picture', 'picture.stage', on(st.label || t('its display')), 'problem', t('its display is not connected'), t('Plug the display in: the stage returns to it.'));
    else if (!st.open) row('picture', 'picture.stage', t('The stage is on a display'), 'look', t('the stage is not open'), t('Open it from View ▸ Stage.'), { actions: [{ id: 'stage-open', label: t('Open the stage'), cmd: { op: 'stage-open' } }] });
    else row('picture', 'picture.stage', on(st.label || t('a window')), 'ready', '', '', { actions: [{ id: 'stage-pattern', label: t('Test pattern'), cmd: { op: 'stage-pattern' } }] });
  }

  // ── lights ──
  if (s.light && s.light.on && (s.light.instruments || []).length && (facts.light || app)) {
    const l = facts.light;
    const label = t('DMX is going out');
    if (!l) row('lights', 'lights.dmx', label, 'unknown', notHere());
    else if (l.error) row('lights', 'lights.dmx', label, 'problem', String(l.error), t('Check the lights’ network and Settings ▸ Integrations ▸ Light.'));
    else if (l.held) row('lights', 'lights.dmx', label, 'look', t('held back: nothing reaches the lights'), t('Let DMX out go (Tools ▸ Hold Back).'), { actions: [{ id: 'let-go-dmx', label: t('Let it go'), cmd: { op: 'override', what: 'dmx', on: false } }] });
    else row('lights', 'lights.dmx', label, 'ready');
  }


  // ── equipment: each device, each patch a cue uses, the input port, the MIDI output ──
  const live = facts.liveness || null;
  for (const d of rigDevices.list(doc)) {
    const how = (d.alive || {}).how || 'none';
    const net = rigDevices.isNetwork(d);
    // the name alone: the text says the state ("answering · 3 ms", "not answering", "cannot be asked", "no address yet")
    const label = d.name;
    const used = u.devices.has(d.id) || u.patches.has(d.id);
    const needed = d.needed !== false && used;
    const actions: CheckAction[] = [];
    if (how === 'ask') actions.push({ id: 'ask', label: t('Ask again'), cmd: { op: 'device-ask', device: d.id } });
    const test = d.test && d.commands.find((c) => c.id === d.test);
    if (test) actions.push({ id: 'try', label: t('Try: {command}', { command: test.label }), cmd: { op: 'device-try', device: d.id, command: test.id } });
    const more: Partial<CheckItem> = { needed, actions, device: d.id };
    const id = `device.${d.id}`;
    if (net && (!d.host || !(Number(d.port) > 0))) { row('equipment', id, label, 'look', t('no address yet'), t('Give it an address.'), { ...more, actions: [] }); continue; }
    const l = live && live[d.id];
    if (!l) { row('equipment', id, label, 'unknown', how === 'ask' ? (app ? t('not asked yet') : t('not asked: ec check --ask asks it')) : how === 'heartbeat' ? t('heard only while the app runs') : cannot(), '', more); continue; }
    const fix = l.held ? t('Let OSC out go in Tools ▸ Hold Back: until then nothing is asked.')
      : how === 'ask' ? t('Check its power, and that it is on the show’s network.')
      : how === 'heartbeat' ? t('Check its power, and that it is on the show’s network.')
      : net ? t('Check that it is switched on, and its address.') : t('Connect a MIDI output (Settings ▸ Integrations ▸ Network).');
    // a fault on a thing the show does not need (no cue uses it, or it is marked so) is something to look at, never a problem
    let state = l.state === 'problem' && !needed ? 'look' : l.state;
    let text = how === 'none' && state === 'unknown' ? cannot() : l.text || '';
    let why = fix;
    // what the network says of the last message sent to it: that nothing was listening (the system said so), or that
    // it went with no way to know whether it arrived
    const sent = net && facts.network && facts.network.patches ? facts.network.patches[d.id] : null;
    if (sent && sent.state === 'error' && sent.text && !l.held) { state = needed ? 'problem' : 'look'; text = sent.text; why = t('Check its address and port, and that it is switched on.'); }
    else if (sent && sent.state === 'sent' && how === 'none' && state === 'unknown') text = t('sent; there is no way to know whether it arrived. Press Try and look at it.');
    const warns = (l.reports || []).filter((r) => r.warn);
    if (state === 'ready' && warns.length) { state = 'look'; text = `${text} · ${warns.map((r) => `${r.label} ${r.value}${r.unit ? ` ${r.unit}` : ''}`).join(', ')}`; why = t('{what} out of range.', { what: and(warns.map((r) => r.label)) }); }
    if (l.state === 'problem' && !needed) text = `${text} · ${used ? t('not needed') : t('no cue uses it')}`;

    row('equipment', id, label, STATES.includes(state) ? state : 'unknown', text, state === 'unknown' ? '' : why, more);
  }
  const net = facts.network || null;
  const patches = s.network.patches || [];
  for (const p of patches) {
    if (!p || !(u.patches.has(p.id) || (u.noPatch && patches.length === 1))) continue;
    const ops = patchToDevice(doc, p);
    const actions: CheckAction[] = ops ? [{ id: 'make-device', label: t('Make it a device'), cmd: { op: 'edit', ops, label: `${p.name} made a device` } }] : [];
    const st = net && net.patches ? net.patches[p.id] : null;
    const id = `patch.${p.id}`;
    if (!st) row('equipment', id, p.name, 'unknown', t('cannot be asked'), '', { actions, patch: p.id });
    else if (st.state === 'error') row('equipment', id, p.name, 'problem', st.text || t('it cannot be sent to'), t('Check it is on, and its address in Settings ▸ Integrations ▸ Network.'), { actions, patch: p.id });
    else if (st.state === 'answering') row('equipment', id, p.name, 'ready', t('answering'), '', { actions, patch: p.id });
    else row('equipment', id, p.name, 'unknown', st.state === 'connecting' ? t('connecting…') : st.state === 'connected' ? t('connected, no answer yet') : st.state === 'sent' ? t('sent; cannot be asked if it arrived') : t('nothing sent yet'), '', { actions, patch: p.id });
  }
  if (net && net.input && Number(net.input.port) > 0) {
    const port = net.input.port;
    const label = t('Listening on port {port}', { port: port! });
    if (net.input.error || net.input.tcpError) row('equipment', 'equipment.input', label, 'problem', net.input.error || net.input.tcpError!, t('Another program has it: close that, or change the port in Settings ▸ Integrations ▸ Network.'));
    else if (!net.input.listening) row('equipment', 'equipment.input', label, 'look', t('not listening yet'), t('If it stays shut, change the port in Settings ▸ Integrations ▸ Network.'));
    else row('equipment', 'equipment.input', label, 'ready');
  }
  const midiDevice = rigDevices.list(doc).some((d) => !rigDevices.isNetwork(d));
  if ((u.types.has('midi') || u.types.has('midifile') || u.mtc || midiDevice) && (facts.midi || app)) {
    const m = facts.midi, port = String((s.midi || {}).output || '');
    const label = port ? t('MIDI goes to {port}', { port }) : t('MIDI goes to every MIDI output');
    if (!m) row('equipment', 'equipment.midi', label, 'unknown', notHere());
    else if (!(m.outputs || []).length) row('equipment', 'equipment.midi', label, 'problem', m.error || t('no MIDI output on this computer'), t('Connect the MIDI interface or the instrument.'));
    else if (port && !m.outputs!.includes(port)) row('equipment', 'equipment.midi', label, 'problem', t('“{port}” is not connected', { port }), t('Connect it, or choose another output in Settings ▸ Integrations ▸ Network.'));
    else row('equipment', 'equipment.midi', label, 'ready', port ? '' : and(m.outputs!.slice(0, 3)));
  }

  // ── connections: each module that is on, and timecode ──
  for (const m of facts.modules || []) {
    if (!m.enabled) continue;
    const id = `module.${m.id}`, label = t('{module} is running', { module: m.name });
    if (!m.running) row('connections', id, label, 'look', t('switched on, not started'), t('It starts with the app.'));
    else if (m.status && m.status.ok === false) row('connections', id, label, 'problem', m.status.text || t('not working'), t('See Settings ▸ Integrations ▸ Modules.'));
    else row('connections', id, label, 'ready', (m.status && m.status.text) || '');
  }
  if (s.timecode && s.timecode.source !== 'off' && (facts.timecode || app)) {
    const tc = facts.timecode;
    const label = t('Timecode is arriving');
    if (!tc) row('connections', 'connections.timecode', label, 'unknown', notHere());
    else if (tc.arriving) row('connections', 'connections.timecode', label, 'ready', tc.text || '');
    else row('connections', 'connections.timecode', label, 'look', t('none has arrived yet'), s.timecode.source === 'ltc' ? t('Start the timecode at its source (LTC on an audio input).') : t('Start the timecode at its source (MTC on a MIDI input).'));
  }

  // ── held back ──
  const heldNow = (facts.overrides || []).filter((o) => o.on);
  if (heldNow.length) {
    const what = and(heldNow.map((o) => o.label)), gear = heldNow.some((o) => o.id === 'osc' || o.id === 'midi');
    const text = heldNow.length === 1 ? (gear ? t('{what} is held back: nothing reaches the equipment.', { what }) : t('{what} is held back: nothing reaches what it feeds.', { what }))
      : (gear ? t('{what} are held back: nothing reaches the equipment.', { what }) : t('{what} are held back: nothing reaches what it feeds.', { what }));
    row('held', 'held', t('Nothing is held back'), 'look', text, t('Let it go after the rehearsal, in Tools ▸ Hold Back.'),
      { actions: heldNow.map((o) => ({ id: `let-go-${o.id}`, label: heldNow.length === 1 ? t('Let it go') : t('Let {what} go', { what: o.label }), cmd: { op: 'override', what: o.id, on: false } })) });
  }


  // ── before the show: the operator's own lines, ticked per sitting (a command line has no sitting) ──
  if (app) for (const k of rig.checks || []) {
    const on = !!(facts.ticks && facts.ticks[k.id]);
    row('before', `check.${k.id}`, k.text, on ? 'ready' : 'look', '', '', { check: k.id, actions: [{ id: 'tick', label: on ? t('Untick') : t('Tick'), cmd: { op: 'rig-tick', id: k.id, on: !on } }] });
  }
  return out;
}

/** The count of each state, and the one line that says it: "All 9 are ready", "6 of 9 ready · 2 to look at · 1 problem". */
function summary(list: { state: string }[] = [], at = Date.now()) {
  const n = (k: string) => list.filter((i) => i.state === k).length;
  const ready = n('ready'), look = n('look'), problems = n('problem'), unknown = n('unknown'), total = list.length;
  const text = !total ? '' : ready === total ? (total === 1 ? t('The 1 is ready') : t('All {n} are ready', { n: total }))
    : [t('{ready} of {total} ready', { ready, total }), look ? t('{n} to look at', { n: look }) : '', problems ? tn(problems, '1 problem', '{n} problems') : '', unknown ? t('{n} can’t be checked from here', { n: unknown }) : ''].filter(Boolean).join(' · ');
  return { ready, total, look, problems, unknown, at, text };
}

/** The line said as Show mode starts: what on the Rig is not ready ("Show mode. Not ready on the Rig: Eos (not
 *  answering)."), problems first; '' when nothing is. Unsaved changes and the checklist's unticked lines are left out:
 *  they are not a part of the rig failing. It never stops Show mode. */
function showModeLine(list: CheckItem[] = []) {
  const bad = [...list.filter((i) => i.state === 'problem'), ...list.filter((i) => i.state === 'look' && i.id !== 'show.saved' && i.group !== 'before')];
  if (!bad.length) return '';
  const named = bad.slice(0, 3).map((i) => (i.text ? t('{name} ({why})', { name: i.label, why: i.text }) : i.label));
  const rest = bad.length - named.length;
  return t('Show mode. Not ready on the Rig: {items}.', { items: rest > 0 ? tn(rest, '{list} and 1 more', '{list} and {n} more', { list: named.join(', ') }) : and(named) });
}

/**
 * What a show folder alone can say, with no app running: whether it has unsaved changes from the app, which
 * files are there, and the script's marks. Everything else (the output device, MIDI, the stage) needs the app.
 * `liveness` may be added by whoever has asked the devices (ec check --ask).
 */
function folderFacts(showDir: string | null | undefined, doc: ShowDoc): CheckFacts {
  const fs = require('fs') as typeof import('fs');
  const path = require('path') as typeof import('path');
  const facts: CheckFacts = { app: false };
  if (!showDir) return { ...facts, saved: { untitled: true, dirty: false, changes: 0 } };
  facts.saved = { untitled: false, dirty: fs.existsSync(path.join(showDir, 'show.unsaved.json')), changes: 0 };
  const files = new Set<string>();
  show.walk(doc, (c) => { if (c.file) files.add(String(c.file)); });
  facts.files = { total: files.size, missing: [...files].filter((f) => !fs.existsSync(path.isAbsolute(f) ? f : path.join(showDir!, f))) };
  facts.broken = [];
  show.walk(doc, (c) => { if (c.file && facts.files!.missing.includes(String(c.file))) facts.broken!.push({ id: c.id, why: t('its file is missing') });
 });
  const rig = doc.settings.rig || {};
  if (rig.script) {
    const script = require('./script') as typeof import('./script');
    const r = script.read(showDir, rig.script);
    facts.script = { file: rig.script, found: r.ok, why: r.why, lines: r.lines, marks: r.marks.length, missing: r.ok ? script.compare(doc, r.marks).missing : [] };
  }
  return facts;
}

export { items, summary, showModeLine, folderFacts, patchToDevice, GROUPS, STATES };
