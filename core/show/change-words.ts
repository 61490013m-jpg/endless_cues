/**
 * A change between two shows in the words a person reads: the value of a cue's field (a sound design, a volume line,
 * a device's command), and a setting as what it is ("Mic rig", "Before the show") with a sentence for a summary
 * ("turned the mic rig on", "added a line to Before the show"). Never a setting's path, never JSON: what this file
 * does not know is named by its area ("Sound: a setting changed").
 *
 * Used by core/show/diff.ts for every change it lists; the save toast, the Save button's list, the Versions drawer
 * and Compare all read what it writes.
 */
import { formatSeconds, TYPES } from './cue-types';
import { t, tn, inSentence } from '../i18n/i18n';
import type { Field } from './cue-types';
import type { CueIndex, ShowDoc } from './types';

type Loose = Record<string, unknown>;
const isObj = (v: unknown): v is Loose => !!v && typeof v === 'object' && !Array.isArray(v);
const empty = (v: unknown) => v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length) || (isObj(v) && !Object.keys(v).length);
const num = (v: unknown) => (Number.isFinite(Number(v)) ? String(Math.round(Number(v) * 100) / 100).replace('-', '−') : '—');      // (never “NaN”)
const db = (v: unknown) => (Number(v) <= -60 ? '−∞ dB' : `${Number(v) > 0 ? '+' : ''}${num(v)} dB`);
const secs = (v: unknown) => formatSeconds(Number(v), Number(v) % 1 ? 1 : 0);
const clip = (s: string, n = 40) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);
/** What a thing in a list is called: its name, its text, its label, its id. */
const nameOf = (v: unknown): string => (isObj(v) ? String(v.name || v.text || v.label || v.id || '') : String(v ?? ''));

/** Any value, as plainly as it can be said without knowing what it is: a word, a number, a count, never JSON. */
function plain(v: unknown, key = ''): string {
  if (empty(v)) return '—';
  if (typeof v === 'boolean') return v ? t('on') : t('off');      // i18n: a switch's state, as a change shows it (“Loop: off → on”)
  if (typeof v === 'number') return /db$|^trim$|^level$|^depth$/i.test(key) ? db(v) : num(v);
  if (typeof v === 'string') return clip(v);
  if (Array.isArray(v)) {
    const names = v.map(nameOf).filter(Boolean);
    return names.length === v.length && names.length <= 3 ? names.map((n) => clip(n, 24)).join(', ') : tn(v.length, '1 item', '{n} items');
  }
  return tn(Object.keys(v as Loose).length, '1 setting', '{n} settings');
}

// ── a cue's fields ──────────────────────────────────────────────────────────

/** A sound design (a cue's `chain`): the preset it is, else the tools in use ("Low-pass, Reverb"), and "bypassed". */
function chainWords(v: unknown, presets?: Record<string, { chain?: unknown }>): string {
  if (!isObj(v)) return '—';
  const { TOOLS, PRESETS } = require('../audio/chain') as typeof import('../audio/chain');
  const same = (x: unknown) => JSON.stringify(x) === JSON.stringify(v);
  const preset = Object.entries({ ...PRESETS, ...(presets || {}) }).find(([, p]) => p && same(p.chain));
  const on = TOOLS.filter((x) => isObj(v[x.key]) && (v[x.key] as Loose).on !== false).map((x) => t(x.label));
  const what = preset ? preset[0] : on.length ? on.join(', ') : '—';
  return v.bypass ? t('{what} (bypassed)', { what }) : what;      // i18n: a sound design taken out of the path
}

/** A line over a sound's length, [[seconds, value, bend?], …]: its points, from where to where, between which values. */
function lineWords(v: unknown, unit: (x: unknown) => string): string {
  if (!Array.isArray(v) || !v.length) return '—';
  const pts = v.filter(Array.isArray) as number[][];
  if (!pts.length) return '—';
  const ys = pts.map((p) => Number(p[1]));
  const lo = Math.min(...ys), hi = Math.max(...ys);
  const where = pts.length === 1 ? secs(pts[0][0]) : t('{from} to {to}', { from: secs(pts[0][0]), to: secs(pts[pts.length - 1][0]) });      // i18n: a stretch of a sound, by time
  const range = lo === hi ? unit(lo) : t('{low} to {high}', { low: unit(lo), high: unit(hi) });      // i18n: the lowest and highest value of a line over a sound
  return t('{points}, {where}, {range}', { points: tn(pts.length, '1 point', '{n} points'), where, range });      // i18n: a line drawn over a sound (“3 points, 0:49 to 0:51, −11 dB to 0 dB”)
}

/** A cue's other lines (`automation`), by lane: "Pan (3 points), Low-pass · Above (2 points)". */
function automationWords(v: unknown): string {
  if (!isObj(v) || !Object.keys(v).length) return '—';
  const { specOf } = require('../audio/lanes') as typeof import('../audio/lanes');
  const { TOOLS } = require('../audio/chain') as typeof import('../audio/chain');
  return Object.entries(v).map(([id, pts]) => {
    const spec = specOf(id, TOOLS);
    return t('{lane} ({points})', { lane: spec ? t(spec.label) : id, points: tn(Array.isArray(pts) ? pts.length : 0, '1 point', '{n} points') });      // i18n: one line of a sound's automation and its points
  }).join(', ');
}

/** A Fade cue's sound design target (`chainTo`): "Low-pass · Above 400 Hz". */
function sweepWords(v: unknown): string {
  if (!isObj(v)) return '—';
  const { SWEEPABLE } = require('../audio/chain') as typeof import('../audio/chain');
  const out: string[] = [];
  for (const [tool, set] of Object.entries(v)) for (const [k, x] of Object.entries(isObj(set) ? set : {})) {
    const p = SWEEPABLE.find((s) => s.tool === tool && s.key === k);
    out.push(`${p ? p.label : `${tool} ${k}`} ${num(x)}${p && p.unit ? ` ${p.unit}` : ''}`);
  }
  return out.join(', ') || '—';
}

/** The value of one of a cue's fields as it reads in a change (`byId`: the show it is from, to name a device). */
function fieldValue(field: Field | null, v: unknown, byId?: CueIndex, presets?: Record<string, { chain?: unknown }>): string {
  if (empty(v)) return '—';
  if (!field) return plain(v);
  const n = typeof v === 'number' || (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)));
  switch (field.kind) {
    case 'seconds': return n ? formatSeconds(Number(v), 2) : plain(v);
    case 'db': return n ? db(v) : plain(v);
    case 'bool': return v ? t('on') : t('off');      // i18n: a switch's state, as a change shows it (“Loop: off → on”)
    case 'markers': case 'regions': case 'numbers': return Array.isArray(v) ? tn(v.length, '1 item', '{n} items') : plain(v);
    case 'levels': case 'eq': return isObj(v) ? Object.entries(v).map(([k, d]) => `${k} ${db(isObj(d) ? d.db : d)}`).join(', ') : plain(v);
    case 'matrix': return !Array.isArray(v) ? plain(v) : (require('../audio/routing') as typeof import('../audio/routing')).describe(v as Parameters<typeof import('../audio/routing').describe>[0]) || '—';
    case 'chain': return chainWords(v, presets);
    case 'sweep': return sweepWords(v);
    case 'envelope': return lineWords(v, db);
    case 'automation': return automationWords(v);
    case 'tempo': return isObj(v) && v.bpm ? t('{bpm} BPM', { bpm: num(v.bpm) }) : plain(v);
    case 'shape': return typeof v === 'string' ? v : t('drawn');      // i18n: a fade's shape drawn by hand
    case 'enum': return typeof v !== 'string' && typeof v !== 'number' ? plain(v) : field.labels && field.labels[String(v)] ? t(field.labels[String(v)]) : String(v);
    case 'device': { const d = byId && byId.devices.get(String(v)); return d ? d.name : String(v); }
    case 'args': return isObj(v) ? Object.entries(v).map(([k, x]) => `${k} ${plain(x)}`).join(', ') : plain(v);
    default: return plain(v, field.key);
  }
}

// ── the show's settings ─────────────────────────────────────────────────────

/** What a part of the settings is called, by its first key under `settings` (or a module's id). */
function areaOf(root: string, key: string): string {
  if (root === 'modules') return ({ 'osc-control': t('OSC control'), 'show-feedback': t('Show feedback'), 'lighting-desk': t('Lighting desk'), 'web-remote': t('Web remote'), 'backup-link': t('Main and backup') } as Record<string, string>)[key] || key;
  return ({ go: t('GO'), audio: t('Sound'), editing: t('Editing'), templates: t('New cues'), network: t('Network'), backup: t('Backups'), midi: t('MIDI'),
            light: t('Lighting'), mics: t('Mic rig'), rig: t('Rig'), timecode: t('Timecode'), video: t('Stage') } as Record<string, string>)[key] || key;
}

/** The names of settings a person sees, by their path with `#` for a place in a list. */
function leafNames(): Record<string, string> {
  return {
    'title': t('Title'), 'notes': t('Show notes'),
    'settings.go.doubleGoProtection': t('Double-GO protection'), 'settings.go.panicFade': t('Panic fade'),
    'settings.audio.masterDb': t('Master level'), 'settings.audio.limiter': t('Limiter'),
    'settings.audio.levels.min': t('Lowest level'), 'settings.audio.levels.max': t('Highest level'),
    'settings.audio.monitor.on': t('Monitor feed'), 'settings.audio.monitor.out': t('Monitor feed: output'), 'settings.audio.monitor.db': t('Monitor feed: level'),
    'settings.audio.sortNew': t('Sort new sounds by kind'), 'settings.audio.auditionOut': t('Audition output'), 'settings.audio.ducking.on': t('Ducking'),
    'settings.editing.autoNumber': t('Number new cues'), 'settings.editing.numberStep': t('Number step'),
    'settings.editing.lockPlayhead': t('Selecting a cue stands it by'), 'settings.editing.longSoundsToMusic': t('Long sounds go on Music'),
    'settings.network.inputPort': t('OSC input port'), 'settings.network.listen': t('Listen for OSC'), 'settings.network.patches': t('Network patches'),
    'settings.backup.minutes': t('Backup every (minutes)'), 'settings.backup.keep': t('Backups kept'),
    'settings.midi.output': t('MIDI output'), 'settings.midi.mscIn': t('MIDI Show Control in'), 'settings.midi.deviceId': t('MSC device ID'),
    'settings.mics.on': t('Mic rig'), 'settings.mics.input': t('Mic rig input'), 'settings.mics.strips': t('Mics'),
    'settings.rig.checks': t('Before the show'), 'settings.rig.script': t('The show’s script'),
    'settings.timecode.source': t('Timecode source'), 'settings.timecode.rate': t('Timecode rate'),
  };
}
/** A setting of a thing in a list (a bus, a mic), by its key. */
function partNames(): Record<string, string> {
  return { name: t('name'), db: t('level'), level: t('level'), trim: t('trim'), out: t('output'), channel: t('input channel'), voice: t('voice'), mute: t('mute'), bus: t('bus') };
}

/** A setting that changed, in words: `label` names it, `from` and `to` are its values, `text` says it in a sentence. */
export interface SettingWords { label: string; from: string; to: string; text: string }

/** Things in a list, by id (or name), that came and went or changed between two versions of the list. */
function listChange(a: unknown, b: unknown) {
  const A = Array.isArray(a) ? a : [], B = Array.isArray(b) ? b : [];
  const key = (x: unknown) => (isObj(x) ? String(x.id ?? x.name ?? JSON.stringify(x)) : String(x));
  const was = new Map(A.map((x) => [key(x), x])), now = new Map(B.map((x) => [key(x), x]));
  return { added: B.filter((x) => !was.has(key(x))), removed: A.filter((x) => !now.has(key(x))), changed: B.filter((x) => was.has(key(x)) && JSON.stringify(was.get(key(x))) !== JSON.stringify(x)), A, B };
}

/** One setting that changed (as core/show/diff.ts finds it, by path), in words. `a` and `b` are the two shows. */
function settingWords(path: string, from: unknown, to: unknown, a?: ShowDoc, b?: ShowDoc): SettingWords {
  const parts = path.split('.');
  const generic = parts.map((p) => (/^\d+$/.test(p) ? '#' : p)).join('.');
  const at = (doc: ShowDoc | undefined, keys: string[]): unknown => keys.reduce<unknown>((o, k) => (isObj(o) || Array.isArray(o) ? (o as Loose)[k] : undefined), doc);
  const said = (label: string, text?: string, f = plain(from, parts[parts.length - 1]), tt = plain(to, parts[parts.length - 1])): SettingWords =>
    ({ label, from: f, to: tt, text: text || (typeof to === 'boolean' ? (to ? t('turned {what} on', { what: inSentence(label) }) : t('turned {what} off', { what: inSentence(label) })) : t('{what}: {value}', { what: label, value: tt })) });      // i18n: a setting changed, in a version's note (“turned the limiter on”, “Panic fade: 2”)
  if (path === 'title') return said(t('Title'), t('renamed the show to {name}', { name: clip(String(to || '')) }));
  if (path === 'notes') return said(t('Show notes'), t('changed the show’s notes'), plain(from), plain(to));

  // the mic rig: turned on and off, mics added and renamed
  if (path === 'settings.mics.on') return said(t('Mic rig'), to ? t('turned the mic rig on') : t('turned the mic rig off'));
  if (path === 'settings.mics.strips') {
    const l = listChange(from, to), n = (xs: unknown[]) => xs.map(nameOf).join(', ');
    const text = [l.added.length ? tn(l.added.length, 'added the mic {names}', 'added the mics {names}', { names: n(l.added) }) : '', l.removed.length ? tn(l.removed.length, 'removed the mic {names}', 'removed the mics {names}', { names: n(l.removed) }) : '', l.changed.length ? t('changed {names}', { names: n(l.changed) }) : ''].filter(Boolean).join('; ');
    return said(t('Mics'), text || t('changed the mics'), tn(l.A.length, '1 mic', '{n} mics'), tn(l.B.length, '1 mic', '{n} mics'));
  }
  // a thing in a list changed in one setting: a bus, a mic, a patch, an output
  const inList = /^settings\.(audio\.buses|mics\.strips|network\.patches)\.(\d+)\.(\w+)$/.exec(path);
  if (inList) {
    const listPath = ['settings', ...inList[1].split('.'), inList[2]];
    const thing = nameOf(at(b, listPath)) || nameOf(at(a, listPath)) || `#${Number(inList[2]) + 1}`;
    const key = inList[3], part = partNames()[key] || key;
    const label = t('{thing}: {setting}', { thing, setting: part });      // i18n: one setting of a bus, a mic or a patch (“Music: level”)
    if (key === 'name') return said(label, t('renamed {old} to {new}', { old: String(from || '—'), new: String(to || '—') }));
    return said(label);
  }
  if (path === 'settings.rig.checks') {
    const l = listChange(from, to);
    const text = l.added.length && !l.removed.length && !l.changed.length ? tn(l.added.length, 'added a line to Before the show', 'added {n} lines to Before the show')
      : l.removed.length && !l.added.length && !l.changed.length ? tn(l.removed.length, 'took a line off Before the show', 'took {n} lines off Before the show')
      : t('changed the Before the show list');
    return said(t('Before the show'), text, tn(l.A.length, '1 line', '{n} lines'), tn(l.B.length, '1 line', '{n} lines'));
  }
  if (/^settings\.rig\.checks\.\d+\.text$/.test(path)) return said(t('Before the show'), t('changed a line of Before the show'));
  if (path === 'settings.rig.script') return said(t('The show’s script'), t('changed the script'), plain(from), plain(to));
  if (path === 'settings.audio.buses' || path === 'settings.network.patches') {
    const l = listChange(from, to), n = (xs: unknown[]) => xs.map(nameOf).join(', ');
    const label = path === 'settings.audio.buses' ? t('Buses') : t('Network patches');
    const text = [l.added.length ? t('added {names}', { names: n(l.added) }) : '', l.removed.length ? t('removed {names}', { names: n(l.removed) }) : '', l.changed.length ? t('changed {names}', { names: n(l.changed) }) : ''].filter(Boolean).join('; ');      // i18n: things added to, removed from or changed in a list of the show's settings
    return said(label, text ? t('{what}: {how}', { what: label, how: text }) : undefined, tn(l.A.length, '1 item', '{n} items'), tn(l.B.length, '1 item', '{n} items'));
  }
  if (path === 'settings.audio.chains') {
    const was = Object.keys(isObj(from) ? from : {}), now = Object.keys(isObj(to) ? to : {});
    const added = now.filter((k) => !was.includes(k)), removed = was.filter((k) => !now.includes(k));
    const text = [added.length ? t('saved the sound design preset {name}', { name: added.join(', ') }) : '', removed.length ? t('removed the sound design preset {name}', { name: removed.join(', ') }) : ''].filter(Boolean).join('; ');
    return said(t('Sound design presets'), text || t('changed the sound design presets'), was.join(', ') || '—', now.join(', ') || '—');
  }
  if (parts[0] === 'settings' && parts[1] === 'audio' && parts[2] === 'chains' && parts[3]) {
    const name = parts[3];
    const text = empty(to) ? t('removed the sound design preset {name}', { name }) : empty(from) ? t('saved the sound design preset {name}', { name }) : t('changed the sound design preset {name}', { name });
    return said(t('Sound design preset {name}', { name }), text, '', '');
  }
  if (parts[0] === 'settings' && parts[1] === 'audio' && parts[2] === 'outs' && parts[3]) return said(t('Output {n}: {setting}', { n: parts[3], setting: partNames()[parts[4]] || parts[4] || '' }));
  if (parts[0] === 'settings' && parts[1] === 'templates' && parts[2]) {
    const type = TYPES[parts[2]] ? t(TYPES[parts[2]].label) : parts[2];
    return said(t('New {type} cues', { type }), t('changed what a new {type} cue starts with', { type: inSentence(type) }), '', '');
  }
  if ((parts[1] === 'network' || parts[1] === 'midi') && parts[2] === 'commands' && parts[3]) return said(parts[1] === 'network' ? t('OSC command: {what}', { what: parts[3] }) : t('MIDI command: {what}', { what: parts[3] }));      // i18n: {what} is go, panic, pause, resume, next or previous

  const known = leafNames()[generic];
  if (known) return said(known);
  // what is not named here is named by its part of the settings, and its values said plainly
  const within = Object.entries(PARTS()).filter(([p]) => path === p || path.startsWith(p + '.')).sort((x, y) => y[0].length - x[0].length)[0];
  const area = within ? within[1] : areaOf(parts[0], parts[1] || '');
  const last = parts[parts.length - 1];
  const simple = (v: unknown) => empty(v) || typeof v !== 'object';
  const vague = t('{area}: a setting changed', { area });      // i18n: a setting the app has no plain name for, named by its part of the settings
  if (simple(from) && simple(to)) return typeof to === 'boolean' && last !== 'on' && last !== 'enabled' ? said(area, vague) : said(area);
  return said(area, vague, '', '');
}

/** Parts of the settings with a name of their own, inside an area. */
function PARTS(): Record<string, string> {
  return { 'settings.audio.ducking': t('Ducking'), 'settings.audio.fx.reverb': t('Reverb'), 'settings.audio.fx.delay': t('Delay'), 'settings.audio.monitor': t('Monitor feed'),
           'settings.audio.levels': t('Level limits'), 'settings.mics.voices': t('Mic voices'), 'settings.network.commands': t('OSC commands'), 'settings.midi.commands': t('MIDI commands') };
}

export { fieldValue, settingWords, chainWords, lineWords, plain };
