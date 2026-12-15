/**
 * The show document: one JSON file that is the whole show.
 *
 *   MyShow.ecshow/
 *     show.json        this document (pretty-printed, stable key order: it diffs)
 *     media/           the show's sound files (a cue's `file` is relative to the folder)
 *     versions/        saved versions (versions.ts)
 *
 * Plain data in, plain data out; nothing here touches the disk or Electron.
 * The format is specified in docs/specs/03-show-file.md.
 */
import * as crypto from 'crypto';
import { TYPES, STAGE_TYPES, fieldsOf, coerce, defaultName, stopsTarget } from './cue-types';
import { mediaKind, movesOf, FADEABLE } from '../video/stage';
import * as midi from '../net/midi';
import * as lightPatch from '../light/patch';
import * as lightCommands from '../light/commands';
import * as mics from '../audio/mics';
import * as netRaw from '../net/raw';
import * as networkCue from '../net/network-cue';
import * as timecode from '../timecode/timecode';
import * as cart from './cart';
import * as script from './script';
import { cleanLimits } from '../audio/curves';
import * as rigDevices from '../rig/devices';
import type { ShowDoc, Settings, Modules, Cue, CueList, CueIndex, Bus, Device, ImportedFrom } from './types';
import type { EngineCue, EngineDoc } from '../engine/cue-engine';
import { t, tn, inSentence } from '../i18n/i18n';

const FORMAT = 'endless-cues-show';
const VERSION = 1;

// (a bus's kind is a label: core/audio/kinds.ts)
const DEFAULT_BUSES: Bus[] = [
  { id: 'music', name: 'Music', db: 0, kind: 'music' },
  { id: 'effects', name: 'Effects', db: 0, kind: 'effects' },
  { id: 'vocals', name: 'Vocals', db: 0, kind: 'voice' },
];

function defaultSettings(): Settings {
  return {
    go: {
      doubleGoProtection: 0.3,   // s: a second GO this soon is ignored
      panicFade: 1.0,            // s: Esc fades everything out over this; Esc again stops dead
    },
    audio: {
      masterDb: 0,
      limiter: true,
      buses: DEFAULT_BUSES.map((b) => ({ ...b })),
      // level limits: a cue or a fade asking for more than `max` dB is played at `max`; a level at or below `min` is silence
      levels: { min: -60, max: 12 },
      // the monitor feed: a mono copy of what outputs 1–2 get, on one more output of the device (`out`, counted from 1)
      monitor: { on: false, out: 3, db: -12 },
      // a newly added sound is listened to and put on the bus for its kind (core/audio/kinds.ts): off unless asked for
      sortNew: false,
    },
    // how the list behaves while the show is being built
    editing: {
      autoNumber: true,          // a new top-level cue takes the next number after the cue it follows
      numberStep: 1,             // …counting by this much (10: 10, 20, 30)
      lockPlayhead: true,        // selecting a cue makes it the one standing by; off, the selection and the playhead go their own ways
      longSoundsToMusic: false,  // a sound added with no bus chosen goes on the Music bus when it is half a minute or longer (off: every new sound is on the bus an Audio cue starts on)
    },
    // what a new cue of a type starts with: { fade: { duration: 5 }, audio: { bus: 'music' } } (core/show/templates.ts)
    templates: {},
    network: {
      // [{ id, name, host, port, protocol: 'udp' | 'tcp', framing: 'slip' | 'length', device, listenPort, notes,
      //    iface (the network interface it leaves by: a name such as en0; none: the system chooses),
      //    destinations: [{ host, port, protocol?, framing?, iface? }] (further places the same message goes) }]
      patches: [],
      inputPort: 53000,          // where this app listens for OSC (remote control, cue triggers); 53000 is QLab's
      listen: false,             // listen even when nothing needs it (to watch what arrives, in the monitor)
      // OSC messages that run the show, written as an OSC trigger is ("/box/1", "/desk/macro 1"): '' is none
      commands: { go: '', panic: '', pause: '', resume: '', next: '', previous: '' },
    },
    backup: {
      minutes: 5,                // a copy of the show as it is being worked on, this often while it is changing (0: never)
      keep: 30,                  // how many are kept (beyond these, the last of each day for two weeks)
    },
    midi: {
      output: '',                // the MIDI output MIDI cues go to, by name ('': every output there is)
      mscIn: false,              // MIDI Show Control arriving runs the show (GO, STOP, RESUME, ALL OFF, RESET)
      deviceId: 1,               // the device ID this app answers to (and to 127, "every device")
      // MIDI messages that run the show, written as a MIDI trigger is ("note 36", "cc 64 127"): '' is none
      commands: { go: '', panic: '', pause: '', resume: '', next: '', previous: '' },
    },
    // the app's own lighting: where DMX goes, the patch, groups, the show's fixtures (core/light/patch.ts)
    light: lightPatch.defaults(),
    // the mic rig: microphones open all show, each with a voice (core/audio/mics.ts). Off until a person turns it on
    mics: mics.defaults(),
    // the rig: the equipment this show talks to (core/rig/devices.ts), the operator's own checklist, and the script
    rig: {
      devices: [],               // [{ id, name, kind, via, host, port, commands: [...], alive: {...}, … }]: changed only by device.add / device.set / device.remove
      checks: [],                // [{ id, text }]: the operator's own lines on the Rig page ("Fresh batteries in both lanterns")
      script: '',                // a text file in the show folder whose "@cue 12 Thunder" lines are checked against the cues ('': none)
    },
    timecode: {
      source: 'off',             // incoming timecode the show chases: 'off' | 'mtc' (any MIDI input) | 'ltc' (an audio input)
      rate: '30',                // the frame rate timecode triggers are written at: '24' | '25' | '29.97df' | '30'
      input: '',                 // LTC: the audio input, by name ('': this computer's default input)
      channel: 1,                // LTC: which of that device's inputs
      catchUp: true,             // timecode that arrives part way through a cue starts it that far in
      follow: true,              // the playhead stands on the next cue with a timecode trigger
    },
  };
}

function defaultModules(): Modules {
  return {
    // (who may do what is `passcodes` [{ code, view, edit, control }] and `noPasscode` { view, edit, control }, once set.
    //  53001 is where QLab answers a UDP sender.)
    'osc-control': { enabled: false, replyPort: 53001 },
    'show-feedback': { enabled: false, patch: '', prefix: '/endlesscues' },
    'lighting-desk': { enabled: false, kind: 'etc-eos', host: '', port: 8000, listenPort: 8001, list: 1 },
    // (GO and Panic once it is on; the faders and Load to Time only when asked for too. Its key is never kept in the
    //  show: a key that lets anyone press GO is this computer's, app/main/host.ts `remoteKey`)
    'web-remote': { enabled: false, port: 8137, control: true, levels: false },
    'backup-link': { enabled: false, role: 'main', patch: '', passcode: '' },
  };
}

const isCue = (c: Cue | null): c is Cue => !!c;

function newId(prefix = 'c') { return `${prefix}_${crypto.randomBytes(4).toString('hex')}`; }

function newShow(title = 'Untitled show'): ShowDoc {
  const settings = defaultSettings();
  // a new show's sounds start on its Music bus: a template, so it is seen and can be cleared (Settings ▸ Show). (Not
  // in the defaults a show file is read with: a show saved before this keeps its sounds where they were, on Effects.)
  settings.templates = { audio: { bus: 'music' } };
  return {
    format: FORMAT,
    version: VERSION,
    id: newId('show'),
    title,
    notes: '',
    settings,
    modules: defaultModules(),
    lists: [{ id: newId('list'), name: 'Main', cues: [] }],
  };
}

/** Every cue in the show, depth first: fn(cue, parentCue | null, list). */
function walk(doc: Pick<ShowDoc, 'lists'>, fn: (cue: Cue, parent: Cue | null, list: CueList) => void) {
  const go = (cues: Cue[] | undefined, parent: Cue | null, list: CueList) => {
    for (const c of cues || []) { fn(c, parent, list); if (c.children) go(c.children, c, list); }
  };
  for (const l of doc.lists || []) go(l.cues, null, l);
}

function index(doc: ShowDoc) {
  const byId = new Map<string, Cue>() as CueIndex, parentOf = new Map<string, string | null>(), listOf = new Map<string, string>();
  walk(doc, (c, parent, list) => { byId.set(c.id, c); parentOf.set(c.id, parent ? parent.id : null); listOf.set(c.id, list.id); });
  // (the cue lists by id, beside the cues: a Start, Stop or Fade cue can be aimed at a whole list)
  byId.lists = new Map((doc.lists || []).map((l) => [l.id, l]));
  // (and the show's devices, for a Device cue's name)
  byId.devices = new Map(rigDevices.list(doc).map((d) => [d.id, d]));
  // (and the mic rig, for a Mics cue's name: its mics by name)
  if (doc.settings && doc.settings.mics) byId.mics = doc.settings.mics;
  return { byId, parentOf, listOf };
}

/** Where a cue sits: the array it is in, its place in it, the group it is in (or null) and its list. */
export interface Located { siblings: Cue[]; at: number; parent: Cue | null; list: CueList }

/** The array a cue sits in, and where: { siblings, at, parent, list } or null. */
function locate(doc: Pick<ShowDoc, 'lists'>, id: string): Located | null {
  let found: Located | null = null;
  const go = (cues: Cue[] | undefined, parent: Cue | null, list: CueList) => {
    for (let i = 0; cues && i < cues.length && !found; i++) {
      if (cues[i].id === id) { found = { siblings: cues, at: i, parent, list }; return; }
      if (cues[i].children) go(cues[i].children, cues[i], list);
    }
  };
  for (const l of doc.lists || []) { if (found) break; go(l.cues, null, l); }
  return found;
}

function findByNumber(doc: Pick<ShowDoc, 'lists'>, number: string | number): Cue | null {
  const want = String(number).trim().toLowerCase();
  let hit: Cue | null = null;
  walk(doc, (c) => { if (!hit && c.number != null && String(c.number).toLowerCase() === want) hit = c; });
  return hit;
}

function deepMerge(base: any, over: any): any {
  if (!over || typeof over !== 'object' || Array.isArray(over)) return over === undefined ? base : over;
  const out = { ...(base && typeof base === 'object' && !Array.isArray(base) ? base : {}) };
  // (a show file is anyone's: a key that would reach an object's prototype is not a setting)
  for (const [k, v] of Object.entries(over)) if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype') out[k] = deepMerge(out[k], v);
  return out;
}

/**
 * A document as this version of the app wants it: defaults filled in, ids on
 * everything, fields coerced. Never throws on a hand-edited file: what cannot be
 * understood is reported in `warnings` and left out of the result.
 */
function normalise(input: any): { doc: ShowDoc; warnings: string[] } {
  const warnings: string[] = [];
  if (!input || typeof input !== 'object') throw new Error(t('not a show file'));
  if (input.format !== FORMAT) throw new Error(t('not an Endless Cues show (format: {format})', { format: JSON.stringify(input.format) }));
  if (Number(input.version) > VERSION) throw new Error(t('this show was saved by a newer Endless Cues (file version {version}); update the app to open it', { version: String(input.version) }));
  const doc: ShowDoc = {
    format: FORMAT,
    version: VERSION,
    id: input.id || newId('show'),
    title: String(input.title || 'Untitled show'),
    notes: String(input.notes || ''),
    settings: deepMerge(defaultSettings(), input.settings || {}),
    modules: deepMerge(defaultModules(), input.modules || {}),
    lists: [],
  };
  if (!Array.isArray(doc.settings.audio.buses) || !doc.settings.audio.buses.length) doc.settings.audio.buses = DEFAULT_BUSES.map((b) => ({ ...b }));
  // the web remote's key, as an older app wrote it into the show: never the show's (ShowDocument.open hands it to the host)
  delete (doc.modules['web-remote'] as { key?: unknown }).key;
  // a show saved before the faders had a switch of their own had them with GO: it keeps them (a new show starts without)
  const wr = ((input.modules || {}) as Record<string, { levels?: unknown } | undefined>)['web-remote'];
  if (wr && typeof wr === 'object' && !('levels' in wr)) doc.modules['web-remote'].levels = true;
  // OSC control's one passcode, as a show saved by 0.3.0-alpha.5 or earlier may still have it: a passcode that may do
  // everything, as it was. (Left out, the show would be open to any sender on the network.)
  {
    const osc = doc.modules['osc-control'] as Record<string, any> | undefined;
    if (osc && osc.passcode !== undefined) {
      const code = String(osc.passcode ?? '').trim();
      const codes = Array.isArray(osc.passcodes) ? osc.passcodes : [];
      if (code && !codes.some((p: any) => p && String(p.code ?? '').trim() === code)) osc.passcodes = [...codes, { code, view: true, edit: true, control: true }];
      delete osc.passcode;
    }
  }
  // the mic rig: each strip as this version keeps it (bad numbers clamped; what cannot be understood said and left out)
  {
    const m = mics.cleanMics(doc.settings.mics, doc.settings.audio.buses);
    doc.settings.mics = m.mics;
    warnings.push(...m.warnings);
  }
  // the rig: each device as this version wants it (what it does not know is kept; what cannot be understood is said and left out)
  {
    const rig = doc.settings.rig = doc.settings.rig && typeof doc.settings.rig === 'object' && !Array.isArray(doc.settings.rig) ? doc.settings.rig : { devices: [], checks: [], script: '' };
    // (an id made for a device that had none keeps clear of every id a patch or another device already has)
    const taken = new Set([...doc.settings.network.patches.map((p) => p && p.id), ...(Array.isArray(rig.devices) ? rig.devices : []).map((d) => d && d.id).filter((id) => rigDevices.ID.test(String(id || '')))]);
    const devices: Device[] = [];
    for (const raw of Array.isArray(rig.devices) ? rig.devices : []) {
      const r = rigDevices.clean(raw, { taken });
      for (const w of r.warnings) warnings.push(`rig: ${w}`);
      if (!r.device) continue;
      if (devices.some((d) => d.id === r.device!.id)) { warnings.push(`rig: two devices had the id ${r.device.id}; the second was left out`); continue; }
      taken.add(r.device.id); devices.push(r.device);
    }
    rig.devices = devices;
    rig.checks = (Array.isArray(rig.checks) ? rig.checks : []).filter((k) => k && typeof k === 'object' && String(k.text || '').trim()).map((k, i) => ({ ...k, id: String(k.id || `k${i + 1}`), text: String(k.text) }));
    rig.script = typeof rig.script === 'string' ? rig.script : '';
  }
  const seen = new Set();
  const cleanCue = (raw: any, where: string): Cue | null => {
    if (!raw || typeof raw !== 'object') { warnings.push(`${where}: not a cue, dropped`); return null; }
    if (!TYPES[raw.type]) { warnings.push(`${where}: unknown cue type ${JSON.stringify(raw.type)}, kept as a memo`); raw = { ...raw, type: 'memo', notes: `${raw.notes || ''}\n(was type ${raw.type})`.trim() }; }
    let id = raw.id && !seen.has(raw.id) ? String(raw.id) : newId();
    if (raw.id && seen.has(raw.id)) warnings.push(`${where}: two cues had the id ${raw.id}; one was given a new id`);
    seen.add(id);
    const cue: Cue = { id, type: raw.type };
    for (const f of fieldsOf(raw.type)) {
      if (raw[f.key] === undefined) continue;
      const r = coerce({ ...f, required: false }, raw[f.key]);
      if (!r.ok) { warnings.push(`${where} (${raw.number || id}): ${r.why}`); continue; }
      if (r.value !== undefined) cue[f.key] = r.value;
    }
    // what this version does not know (a field from a newer one, or written by hand) is kept as it was, and not played
    const known = new Set(['id', 'type', 'children', ...fieldsOf(raw.type).map((f) => f.key)]);
    for (const k of Object.keys(raw)) if (!known.has(k) && raw[k] !== undefined) cue[k] = raw[k];
    if (TYPES[raw.type].container && raw.children != null && !Array.isArray(raw.children)) warnings.push(`${where}: its cues cannot be read, dropped`);
    if (TYPES[raw.type].container) cue.children = (Array.isArray(raw.children) ? raw.children : []).map((k: unknown, i: number) => cleanCue(k, `${where} › ${i + 1}`)).filter(isCue);
    return cue;
  };
  for (const [i, l] of (Array.isArray(input.lists) ? input.lists : []).entries()) {
    if (!l || typeof l !== 'object' || Array.isArray(l)) { warnings.push(`list ${i + 1}: not a cue list, dropped`); continue; }
    if (l.cues != null && !Array.isArray(l.cues)) warnings.push(`${l.name || `list ${i + 1}`}: its cues cannot be read, dropped`);
    // (`cart`: the list is drawn as a grid of buttons, cart.ts; a plain list has no such key)
    doc.lists.push({ id: l.id || newId('list'), name: String(l.name || `List ${i + 1}`), ...(cart.cleanCart(l.cart) ? { cart: cart.cleanCart(l.cart)! } : {}), cues: (Array.isArray(l.cues) ? l.cues : []).map((c: unknown, j: number) => cleanCue(c, `${l.name || 'list'} #${j + 1}`)).filter(isCue) });
  }
  if (!doc.lists.length) doc.lists.push({ id: newId('list'), name: 'Main', cues: [] });
  const imported = cleanImported(input.imported);
  if (imported) doc.imported = imported;
  return { doc, warnings };
}

/** The import report a show keeps (types.ts `ImportedFrom`), as this version reads it; null when there is none to read. */
function cleanImported(v: any): ImportedFrom | null {
  if (!v || typeof v !== 'object' || Array.isArray(v) || !Array.isArray(v.summary)) return null;
  const n = (x: unknown) => (Number.isFinite(Number(x)) && Number(x) >= 0 ? Math.round(Number(x)) : 0);
  const c = v.counts && typeof v.counts === 'object' ? v.counts : {};
  const made: Record<string, number> = {};
  for (const [k, x] of Object.entries(v.made && typeof v.made === 'object' ? v.made : {})) if (/^[a-z]+$/.test(k) && n(x)) made[k] = n(x);
  return {
    source: String(v.source || ''), qlabVersion: String(v.qlabVersion || ''), title: String(v.title || ''),
    counts: { lists: n(c.lists), cues: n(c.cues), patches: n(c.patches) }, made,
    summary: v.summary.filter((x: unknown) => typeof x === 'string').slice(0, 200),
  };
}

/** A clock trigger: "19:30", "19:30:15", optionally followed by the days it holds on ("mon tue", "sat,sun").
 *  Returns { secs (since midnight), days: Set of 0–6 (Sunday 0) | null } or null. */
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
function parseClock(text: unknown): { secs: number; days: Set<number> | null } | null {
  const parts = String(text || '').trim().toLowerCase().split(/[\s,]+/).filter(Boolean);
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(parts.shift() || '');
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59 || Number(m[3] || 0) > 59) return null;
  const days = parts.map((d) => DAYS.indexOf(d.slice(0, 3)));
  if (days.includes(-1)) return null;
  return { secs: Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] || 0), days: days.length ? new Set(days) : null };
}

/** A hotkey as it is compared: "shift+b", "alt+7", "f5". null: not a key a cue can have. */
function normaliseHotkey(text: unknown): string | null {
  const parts = String(text || '').trim().toLowerCase().split('+').map((p) => p.trim()).filter(Boolean);
  const key = parts.pop();
  if (!key || !/^([a-z0-9]|f([1-9]|1[0-2]))$/.test(key) || parts.some((p) => p !== 'shift' && p !== 'alt')) return null;
  return `${parts.includes('shift') ? 'shift+' : ''}${parts.includes('alt') ? 'alt+' : ''}${key}`;
}
// the single keys the app itself answers to (Settings ▸ Keys): a cue cannot take one bare
const APP_KEYS = new Set(['p', 's', 'v', 'l', 'a', 'q', 'n', 'o', 't', 'e', 'd', 'w', 'c', 'f', 'h']);

/** Something the operator should know about a cue before a show. */
export interface Problem { id: string; level: 'error' | 'warning'; why: string }

/** “A or B”, “A or B or C”: a list of choices, each joined in the language in use. */
const orList = (xs: string[]) => xs.reduce((a, b) => t('{a} or {b}', { a, b }));      // i18n: two choices, as “Audio or Video”

/** Things the operator should know about before a show: [{ id, level: 'error' | 'warning', why }]. */
function problems(doc: ShowDoc): Problem[] {
  const out: Problem[] = [];
  const { byId } = index(doc);
  const numbers = new Map<string, string>();
  const hotkeys = new Map<string, string>();
  const buses = new Set(doc.settings.audio.buses.map((b) => b.id));
  const patches = new Set(doc.settings.network.patches.map((p) => p.id));
  const devices = byId.devices;       // a device is also somewhere a Network cue can send (by its id)
  let rigPatch: ReturnType<typeof lightPatch.compile> | null = null;              // the light patch, compiled the first time a Light cue with levels needs it
  const levelMax = cleanLimits(doc.settings.audio.levels).max;
  walk(doc, (c) => {
    if (c.type === 'light') {
      const has = String(c.levels || '').trim();
      if (!has && !String(c.lightCue || '').trim()) out.push({ id: c.id, level: 'error', why: t('no levels and no desk cue number') });
      if (has) {
        rigPatch = rigPatch || lightPatch.compile(doc.settings.light);
        const r = lightCommands.evaluate(c.levels, rigPatch);
        if (r.errors.length) out.push({ id: c.id, level: 'warning', why: tn(r.errors.length, 'a levels line is not understood: line {line}, “{text}”: {why}', '{n} levels lines are not understood: line {line}, “{text}”: {why}', { line: r.errors[0].line, text: r.errors[0].text, why: r.errors[0].why }) });
      }
    }
    for (const f of fieldsOf(c.type)) {
      if (f.required && (c[f.key] === undefined || c[f.key] === '')) out.push({ id: c.id, level: 'error', why: t('no {field}', { field: /^[A-Z]{2}/.test(f.label) ? t(f.label) : inSentence(t(f.label)) }) });      // i18n: {field} is a cue's field, as “no file”, “no target”
      if (f.kind === 'cue' && c[f.key]) {
        const aim = String(c[f.key]);
        const tc = byId.get(aim);
        if (!tc && f.lists && byId.lists.has(aim)) continue;                 // a whole cue list
        if (!tc) out.push({ id: c.id, level: 'error', why: byId.lists.has(aim) ? t('targets a cue list; needs a cue') : f.key === 'target' ? t('its target is gone') : t('its {field} is gone', { field: inSentence(t(f.label)) }) });
        else if (tc.type === 'section') out.push({ id: c.id, level: 'error', why: t('targets a section heading; needs a cue') });
        else if (f.targets && !f.targets.includes(tc.type)) out.push({ id: c.id, level: 'error', why: t('targets a {type} cue; needs {types}', { type: t(TYPES[tc.type].label), types: orList(f.targets.map((x) => t(TYPES[x].label))) }) });
      }
    }
    if (c.type === 'video' && c.file && !mediaKind(c.file)) out.push({ id: c.id, level: 'warning', why: t('a .{ext} file may not play', { ext: String(c.file).split('.').pop() || '' }) });
    if ((c.type === 'audio' || c.type === 'mic' || c.type === 'video' || c.type === 'fade') && Number(c[c.type === 'fade' ? 'db' : 'gainDb']) > levelMax && !(c.type === 'fade' && c.relative)) out.push({ id: c.id, level: 'warning', why: t('+{db} dB is above this show’s maximum: plays at +{max} dB', { db: Number(c[c.type === 'fade' ? 'db' : 'gainDb']), max: levelMax }) });
    if (c.chain && c.chain.bypass) out.push({ id: c.id, level: 'warning', why: t('its sound design is bypassed: no tools, no eq') });
    if (c.type === 'mics') for (const m of Array.isArray(c.mics) ? c.mics : []) if (m.voice && !mics.voiceOf(m.voice, doc.settings.mics)) out.push({ id: c.id, level: 'warning', why: t('gives {mic} the voice “{voice}”, which is not there: the mic is heard as it is', { mic: m.strip, voice: m.voice }) });
    if (c.type === 'audio' && c.preservePitch && Number(c.rate) > 0 && Number(c.rate) !== 1 && ((c.loops && c.loops.length) || (c.loop && Number(c.cutAt) > 0) || Number(c.plays) > 1)) out.push({ id: c.id, level: 'warning', why: t('with Keep pitch at a rate other than 1, its loops and play count will not go round') });
    if ((c.type === 'audio' || c.type === 'mic' || c.type === 'video') && c.bus && !buses.has(c.bus)) out.push({ id: c.id, level: 'warning', why: t('no bus “{bus}”: plays on {other}', { bus: c.bus, other: [...buses][0] }) });
    if (c.type === 'network' && c.patch && !patches.has(c.patch)) {
      const d = devices.get(c.patch);
      if (!d) out.push({ id: c.id, level: 'error', why: t('its network patch is gone') });
      else if (!rigDevices.isNetwork(d)) out.push({ id: c.id, level: 'error', why: t('{device} is a MIDI device: a Network cue cannot send to it', { device: d.name }) });
      else if (!d.host || !(Number(d.port) > 0)) out.push({ id: c.id, level: 'error', why: t('its device has no address yet') });
    }
    if (c.type === 'device' && c.device && c.command) {
      const d = devices.get(c.device);
      if (!d) out.push({ id: c.id, level: 'error', why: t('its device is gone') });
      else {
        const cmd = d.commands.find((x) => x.id === c.command);
        const fading = c.fadeTo !== undefined && !!(cmd && cmd.fade);
        const r = rigDevices.compose(d, c.command, c.args || {});
        if (!r.ok) out.push({ id: c.id, level: 'error', why: r.why });
        else if (rigDevices.isNetwork(d) && (!d.host || !(Number(d.port) > 0))) out.push({ id: c.id, level: 'error', why: t('its device has no address yet') });
        if (r.ok && cmd) for (const k of Object.keys(c.args || {})) if (!cmd.params.some((p) => p.key === k)) out.push({ id: c.id, level: 'warning', why: cmd.params.length ? t('“{command}” has no parameter {key}, only {keys}: not sent', { command: cmd.label, key: k, keys: cmd.params.map((p) => p.key).join(', ') }) : t('“{command}” has no parameter {key}, only none: not sent', { command: cmd.label, key: k }) });
        if (r.ok && fading) { const why = rigDevices.valueTrouble(cmd!, c.fadeTo); if (why) out.push({ id: c.id, level: 'error', why: t('its “Fade to”: {why}', { why }) }); else if (!(Number(c.duration) > 0)) out.push({ id: c.id, level: 'warning', why: t('“Fade to” with no duration: sent once') }); }
        if (r.ok && c.fadeTo !== undefined && !fading) out.push({ id: c.id, level: 'warning', why: t('“{command}” cannot fade: sent once', { command: cmd!.label }) });
      }
    }
    if (c.type === 'network' && c.message && (c.format || 'osc') === 'osc' && !String(c.message).trim().startsWith('/')) out.push({ id: c.id, level: 'error', why: t('an OSC message starts with /, or set “Message is”') });
    if (c.type === 'network' && c.message && c.format === 'hex') { try { netRaw.hex(c.message); } catch (err) { out.push({ id: c.id, level: 'error', why: t('its message is not hex: {why}', { why: (err as Error).message }) }); } }
    if (c.type === 'network' && c.format && c.format !== 'osc' && Number(c.duration) > 0) out.push({ id: c.id, level: 'warning', why: t('text and hex are sent once: the duration does nothing') });
    if (c.type === 'network' && c.format && c.format !== 'osc' && networkCue.fades(c)) out.push({ id: c.id, level: 'warning', why: t('text and hex are sent as typed: Fade from and Fade to do nothing') });
    if (c.type === 'network' && (c.format || 'osc') === 'osc' && /#[xy]#/.test(String(c.message || ''))) { try { if (!networkCue.parsePath(c.path).length) out.push({ id: c.id, level: 'error', why: t('#x# or #y# with no path to follow') }); } catch (err) { out.push({ id: c.id, level: 'error', why: (err as Error).message }); } }
    if (c.type === 'network' && c.patch === undefined && patches.size > 1) out.push({ id: c.id, level: 'error', why: t('no network patch chosen') });
    if (c.type === 'midi' && c.midi) { try { midi.encode(midi.parseText(c.midi)); } catch (err) { out.push({ id: c.id, level: 'error', why: t('its MIDI message is not one: {why}', { why: (err as Error).message }) }); } }
    if (c.type === 'script' && c.script) {
      const parsed = script.parse(c.script);
      for (const e of parsed.errors.slice(0, 3)) out.push({ id: c.id, level: 'error', why: t('its script, line {line}: {why}', { line: e.line, why: e.why }) });
      for (const st of parsed.steps) {
        if (st.number != null && !findByNumber(doc, st.number)) out.push({ id: c.id, level: 'error', why: t('its script, line {line}: no cue numbered {number}', { line: st.line, number: String(st.number) }) });
        if (st.id != null && !byId.has(st.id)) out.push({ id: c.id, level: 'error', why: t('its script, line {line}: no cue with the id {id}', { line: st.line, id: st.id }) });
      }
      if (!parsed.steps.length && !parsed.errors.length) out.push({ id: c.id, level: 'warning', why: t('its script has no commands in it') });
    }
    if (c.midiTrigger) { try { midi.parseText(c.midiTrigger); } catch (err) { out.push({ id: c.id, level: 'warning', why: t('its MIDI trigger is not a MIDI message: {why}', { why: (err as Error).message }) }); } }
    if (c.type === 'midi' && c.fadeTo !== undefined && c.midi) { try { const m = midi.parseText(c.midi), max = midi.valueMax(m); if (!max) out.push({ id: c.id, level: 'warning', why: t('only a controller, pressure or pitch bend can fade') }); else if (c.fadeTo < 0 || c.fadeTo > max) out.push({ id: c.id, level: 'warning', why: t('its “Fade to” is outside 0 to {max}', { max }) }); else if (!(Number(c.duration) > 0)) out.push({ id: c.id, level: 'warning', why: t('“Fade to” with no duration: sent once') }); } catch { /* said above */ } }
    if (c.type === 'timecode') { const why = timecode.whyNot(timecode.parse(c.timecode === undefined ? '01:00:00:00' : c.timecode), c.fps || '30'); if (why) out.push({ id: c.id, level: 'error', why: t('its start is not a timecode: {why}', { why }) }); }
    if (c.type === 'midifile' && c.rate !== undefined && !(Number(c.rate) > 0)) out.push({ id: c.id, level: 'error', why: t('its rate must be above 0') });
    if (c.timecodeTrigger) { const why = timecode.whyNot(timecode.parse(c.timecodeTrigger), ((doc.settings || {}).timecode || {}).rate || '30'); if (why) out.push({ id: c.id, level: 'warning', why: t('its timecode trigger “{trigger}” cannot be used: {why}', { trigger: c.timecodeTrigger, why }) }); }
    if (c.clockTrigger && !parseClock(c.clockTrigger)) out.push({ id: c.id, level: 'warning', why: t('clock trigger “{trigger}” is not a time, as 19:30 or 19:30 mon tue', { trigger: c.clockTrigger }) });      // i18n: mon tue are typed as is, in English
    if (c.hotkey) {
      const k = normaliseHotkey(c.hotkey);
      if (!k) out.push({ id: c.id, level: 'warning', why: t('hotkey “{key}”: use a letter, digit or F1–F12, with shift+ or alt+', { key: c.hotkey }) });
      else if (APP_KEYS.has(k)) out.push({ id: c.id, level: 'warning', why: t('hotkey {key} is the app’s own: add shift+ or alt+', { key: k }) });
      else if (hotkeys.has(k)) out.push({ id: c.id, level: 'warning', why: t('its hotkey {key} is also another cue’s', { key: k }) });
      if (k) hotkeys.set(k, c.id);
    }
    if (c.type === 'target' && c.target !== undefined && byId.has(c.target)) {
      // the cue it re-aims must have a target, and the new one must be a kind that cue can take
      const aimed = byId.get(c.target)!, tf = fieldsOf(aimed.type).find((f) => f.key === 'target' && f.kind === 'cue');
      const to = c.to === undefined ? undefined : byId.get(String(c.to));
      if (!tf) out.push({ id: c.id, level: 'error', why: t('the {type} cue it re-aims has no target to change', { type: t(TYPES[aimed.type].label) }) });
      else if (to && tf.targets && !tf.targets.includes(to.type)) out.push({ id: c.id, level: 'error', why: t('the {type} cue it re-aims cannot target a {other} cue', { type: t(TYPES[aimed.type].label), other: t(TYPES[to.type].label) }) });
      else if (!to && c.to && byId.lists.has(String(c.to)) && !tf.lists) out.push({ id: c.id, level: 'error', why: t('the {type} cue it re-aims cannot target a cue list', { type: t(TYPES[aimed.type].label) }) });
    }
    if (c.duckOthers && Number(c.fadeOthers) > 0) out.push({ id: c.id, level: 'warning', why: t('fades and ducks the others: the fade wins') });
    if (c.type === 'devamp' && c.startNext && c.continue && c.continue !== 'none') out.push({ id: c.id, level: 'warning', why: t('starts the next cue twice: set Continue to none') });
    if (c.type === 'group' && c.mode === 'playlist' && !(c.children || []).length) out.push({ id: c.id, level: 'warning', why: t('a playlist with nothing in it') });
    if (c.oscTrigger && !String(c.oscTrigger).trim().startsWith('/')) out.push({ id: c.id, level: 'warning', why: t('its OSC trigger does not start with /') });
    if (c.number) {
      const k = String(c.number);
      if (numbers.has(k)) out.push({ id: c.id, level: 'warning', why: t('number {number} is used twice', { number: k }) });
      numbers.set(k, c.id);
    }
  });
  // a cart with more cues than buttons: the ones left over cannot be pressed
  for (const l of doc.lists) if (l.cart) for (const id of cart.layout(l).extra) out.push({ id, level: 'warning', why: t('no button free in the cart “{list}”: make it bigger in Settings ▸ Show', { list: l.name }) });
  // the mic rig: a mic on a bus or with a voice that is not there, two mics on one channel (id "mics:<strip>")
  out.push(...mics.problems(doc.settings.mics, doc.settings.audio.buses));
  return out;
}

/**
 * The document as the engine plays it (core/engine/cue-engine.ts): the same
 * cues with the show file's friendlier fields turned into the engine's, and
 * anything that cannot work marked `broken` instead of thrown.
 */
function toEngineDoc(doc: ShowDoc): EngineDoc {
  const { byId } = index(doc);
  const bad = new Map<string, string>();
  for (const p of problems(doc)) if (p.level === 'error' && !bad.has(p.id)) bad.set(p.id, p.why);
  const buses: (string | undefined)[] = doc.settings.audio.buses.map((b) => b.id);
  const floor = cleanLimits(doc.settings.audio.levels).min;
  const conv = (c: Cue): EngineCue => {
    const t = TYPES[c.type];
    const e: EngineCue & Record<string, unknown> = { id: c.id, type: t.engineType || c.type, name: c.name || defaultName(c, byId), number: c.number || '' };
    for (const f of fieldsOf(c.type)) if (c[f.key] !== undefined && f.key !== 'name' && f.key !== 'number') e[f.key] = c[f.key];      // (only what the table knows reaches the engine)
    // a field left alone plays at the default the inspector shows in grey (a new Fade goes to silence in 3 s)
    for (const f of fieldsOf(c.type)) if (e[f.key] === undefined && f.default !== undefined && f.default !== '') e[f.key] = f.default;
    delete e.continue;
    if (c.continue === 'auto-continue') e.autoContinue = true;
    if (c.continue === 'auto-follow') e.autoFollow = true;
    if (c.type === 'group') {
      if (!c.onBeat || c.onBeat === 'now') delete e.onBeat;
      if (!c.blend) delete e.blend;
      e.children = (c.children || []).filter((k) => k.type !== 'section').map(conv);
    }
    if (c.type === 'audio') e.bus = buses.includes(c.bus) ? c.bus : buses[buses.length > 1 ? 1 : 0];
    if (c.type === 'mic') e.bus = buses.includes(e.bus) ? e.bus : buses[buses.length - 1];
    // A cue on the stage. A video file is a sound to the engine (it plays, pauses, skips and fades as one) that
    // carries a picture; a still, a title or a camera is a `picture`, which has no sound and no end of its own.
    if (STAGE_TYPES.includes(c.type)) {
      e.picture = c.type === 'video' ? (mediaKind(c.file) || 'video') : c.type;
      e.type = e.picture === 'video' ? 'audio' : 'picture';
      if (e.type === 'audio') { e.bus = buses.includes(c.bus) ? c.bus : buses[buses.length > 1 ? 1 : 0]; delete e.duration; }
      else for (const k of ['gainDb', 'bus', 'from', 'cutAt', 'loop', 'holdEnd']) delete e[k];
    }
    // A Fade aimed at a picture moves what it names. Naming some geometry and no level, it leaves the sound alone;
    // naming nothing at all, it takes its target out: the sound to silence (the default level) and the picture to nothing.
    if (c.type === 'fade') {
      const t = c.target === undefined ? undefined : byId.get(c.target);
      // (left alone, a fade to silence stops what it faded: cue-types.ts stopsTarget)
      e.stopTarget = stopsTarget(c, t || null, floor);
      if (t && STAGE_TYPES.includes(t.type)) {
        const named = Object.keys(movesOf(c)).length > 0;
        if (named && c.db === undefined) delete e.db;
        if (!named && c.db === undefined) e.opacity = 0;
      } else for (const k of FADEABLE) delete e[k];
    }
    // A Device cue is, to the engine, what it sends: a Network cue to the device (its id is a patch to the hub), or a
    // MIDI cue. The engine has no cue type of its own for it.
    if (c.type === 'device') {
      const d = c.device === undefined ? undefined : byId.devices.get(c.device);
      const cmd = d && d.commands.find((x) => x.id === c.command);
      const net = !d || rigDevices.isNetwork(d);
      const fading = !!(cmd && cmd.fade) && c.fadeTo !== undefined;
      const r = d ? rigDevices.compose(d, c.command, c.args || {}, { fade: fading && net }) : { ok: false as const };
      for (const k of ['device', 'command', 'args']) delete e[k];
      e.sends = e.name;                    // what the dry run and the monitor call it: "Lantern A ▸ Effect (breathe)"
      if (!fading) { delete e.fadeTo; delete e.duration; }         // (a duration with nothing to fade would send the message again and again)
      if (net) {
        e.type = 'network'; e.patch = c.device || ''; e.format = d ? rigDevices.viaOf(d) as 'osc' | 'text' | 'hex' : 'osc'; e.message = r.ok ? r.message : '';
        if (fading && cmd) { const from = Number(rigDevices.valuesOf(cmd, c.args)[cmd.params.findIndex((p) => p.key === cmd.fade)]); e.fadeFrom = Number.isFinite(from) ? from : 0; const p = cmd.params.find((x) => x.key === cmd.fade)!; if (p.whole) e.whole = true; }
      } else { e.type = 'midi'; e.midi = r.ok ? r.message : ''; delete e.curve; }
      // one that cannot be sent (its device or command gone, a value out of range, no address) does nothing when it
      // fires: the engine plays it as a memo, marked broken below, and nothing half-made reaches the equipment
      if (bad.has(c.id)) { e.type = 'memo'; for (const k of ['patch', 'format', 'message', 'midi', 'fadeFrom', 'fadeTo', 'duration', 'curve', 'whole']) delete e[k]; }
    }
    if (c.target && ((!byId.has(c.target) && !byId.lists.has(c.target)) || (byId.get(c.target) || {}).type === 'section')) e.target = null;
    if (bad.has(c.id)) e.broken = bad.get(c.id);
    return e;
  };
  // A section is a heading for the eye: it is not in the list the engine plays, so GO, the playhead, continues and
  // auto-follows run from the cue before it to the cue after it as if it were not there (core/show/sections.ts).
  return { format: 'ec-cuelist', version: 1, lists: doc.lists.map((l) => ({ id: l.id, name: l.name, cues: l.cues.filter((c) => c.type !== 'section').map(conv) })) };
}

/** Stable text for the disk: two-space JSON, keys in a fixed order so a diff shows only what changed. */
const KEY_ORDER = ['format', 'version', 'id', 'title', 'notes', 'type', 'number', 'name', 'target', 'file', 'message', 'patch'];
/** A show as it is written: its settings may go without the rig. */
type Written = Omit<ShowDoc, 'settings'> & { settings: Omit<Settings, 'rig'> & Partial<Pick<Settings, 'rig'>> };
function stringify(doc: Written): string {
  // (a rig with nothing in it is not written: a show with no equipment has no rig on disk)
  const rig = doc && doc.settings && doc.settings.rig;
  if (rig && typeof rig === 'object' && !(rig.devices || []).length && !(rig.checks || []).length && !rig.script && Object.keys(rig).every((k) => ['devices', 'checks', 'script'].includes(k))) {
    const { rig: _none, ...settings } = doc.settings;
    doc = { ...doc, settings };
  }
  const order = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(order);
    if (!v || typeof v !== 'object') return v;
    const keys = Object.keys(v).sort((a, b) => {
      const ia = KEY_ORDER.indexOf(a), ib = KEY_ORDER.indexOf(b);
      if (a === 'children' || a === 'cues' || a === 'lists') return 1;
      if (b === 'children' || b === 'cues' || b === 'lists') return -1;
      if (ia >= 0 || ib >= 0) return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
      return a < b ? -1 : a > b ? 1 : 0;
    });
    const out: Record<string, unknown> = {};
    for (const k of keys) if ((v as Record<string, unknown>)[k] !== undefined) out[k] = order((v as Record<string, unknown>)[k]);
    return out;
  };
  return JSON.stringify(order(doc), null, 2) + '\n';
}

function hash(doc: Written) { return crypto.createHash('sha256').update(stringify(doc)).digest('hex').slice(0, 16); }

export { parseClock, normaliseHotkey, APP_KEYS, FORMAT, VERSION, newShow, newId, normalise, problems, toEngineDoc, stringify, hash, walk, index, locate, findByNumber, defaultSettings, defaultModules, deepMerge };
