// Sound design in the window: the inspector's tab for one sound's chain of tools and its eq, and the little
// editor for what of a chain a Fade cue moves. What each tool is and does is core/audio/chain.ts (the table comes
// in `info.sound`); nothing here holds show state.
//
// The tab is a rack, as a sound engineer knows it from a channel strip or a DAW: one device per tool in use, left to
// right in the order they run, each with a power button and its main settings as knobs (Knob.ts).
import { html, useState, useEffect, useRef, ec, edit, setCue, cx, composing, t, tn } from './lib.js';
import type { Cue, State, Info } from './lib.js';
import type { LanePoint } from '../../core/show/types';
import type { Pending } from './app.js';
import type { ComponentChildren, VNode } from 'preact';
import * as Lanes from '../../core/audio/lanes.js';
import { ParamKnob } from './Knob.js';
import { curvePath, filterDb, eqDb, quantize } from './dial.js';
import type { KnobParam } from './Knob.js';
import type { Tool, Param, NumberParam, EqBandSpec, EqBandValue, Sweepable, ChainValue, EqValue } from '../../core/audio/chain';

/** A tool's settings as this tab handles them, whatever the tool: { hz: 300, slope: 24 }, `on: false` while it is off. */
type Settings = Record<string, number | string | boolean | undefined>;
/** A chain as this tab handles it: { tool: settings }, and `tail` and `bypass`. */
type Rack = Record<string, Settings | true | undefined>;
/** An eq as this tab handles it: { band: dB } at its usual place, or { band: { db, hz, q } } once moved. */
type Bands = Record<string, EqBandValue | undefined>;
/** A preset: a chain and an eq. */
interface Preset { chain?: ChainValue; eq?: EqValue }


/** One small box that commits on Enter or when it loses the keyboard, and goes back on Esc. */
interface BoxProps { value: string | number | null | undefined; onCommit: (text: string) => void; title?: string; placeholder?: string; width?: number; [attr: string]: unknown }
function Box({ value, onCommit, title, placeholder = '', width = 52, ...rest }: BoxProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const typed = useRef<string | null>(null);            // what has been typed, whether or not the box has been drawn again since
  const type = (v: string | null) => { typed.current = v; setDraft(v); };
  const drawn = useRef(false);
  useEffect(() => { if (drawn.current) type(null); drawn.current = true; }, [value]);
  const done = () => { const d = typed.current; type(null); if (d !== null && d !== String(value ?? '')) onCommit(d); };
  return html`<input type="text" class="mono" ...${rest} style=${`width:${width}px`} title=${title} placeholder=${placeholder} value=${draft !== null ? draft : (value ?? '')}
    onInput=${(e: InputEvent & { target: HTMLInputElement }) => type(e.target.value)} onBlur=${done}
    onKeyDown=${(e: KeyboardEvent & { target: HTMLInputElement }) => { if (e.key === 'Enter' && !composing(e)) { e.preventDefault(); done(); e.target.blur(); } if (e.key === 'Escape') { type(null); e.target.blur(); e.stopPropagation(); } }} />`;
}
const numberOf = (text: string) => { const t = String(text).trim().replace('−', '-').replace(/\s*(hz|db|ms|s|st|ct)$/i, ''); const k = /k$/i.test(t) ? 1000 : 1; const n = Number(t.replace(/k$/i, '')) * k; return t !== '' && Number.isFinite(n) ? n : null; };
const shown = (v: unknown) => (v === undefined || v === null ? '' : String(v));
const defaultsOf = (t: Tool): Settings => Object.fromEntries(t.params.filter((p) => p.def !== undefined).map((p) => [p.key, p.def]));

/** What a chain has switched on, in a few words: for the tab's name and the cue's summary. */
export function chainCount(cue: Cue) {
  const c: Rack = cue.chain || {};
  return Object.keys(c).filter((k) => { const t = c[k]; return t && typeof t === 'object' && t.on !== false; }).length + (cue.eq ? 1 : 0);
}

// What each device shows on its face: at most four knobs, in this order; the rest of its settings are behind its
// ‹ › (a choice or a switch is a small row of its own under the knobs, a file is behind the ‹ ›).
const FRONT: Record<string, string[]> = {
  highpass: ['hz'], lowpass: ['hz'],
  gate: ['threshold', 'range', 'attack', 'release'],
  comp: ['threshold', 'ratio', 'release', 'makeup'],
  drive: ['db', 'tone', 'out'],
  crush: ['bits', 'hz'],
  pitch: ['semitones', 'cents'],
  chorus: ['rate', 'depth', 'feedback', 'mix'],
  tremolo: ['rate', 'depth'], autopan: ['rate', 'depth'],
  stereo: ['width'],
  delay: ['time', 'feedback', 'tone', 'mix'],
  reverb: ['size', 'decay', 'predelay', 'mix'],
};
// (a knob's name is short: the device's title says what it belongs to)
// i18n: the short names over a sound-design device's knobs, in a narrow space (Thresh: threshold, Semi: semitones, Pre-dly: pre-delay, Fdbk: feedback)
const short = (k: string) => ({ 'gate.threshold': t('Thresh'), 'comp.threshold': t('Thresh'), 'gate.range': t('Range'), 'crush.hz': t('Rate'), 'pitch.semitones': t('Semi'), 'comp.makeup': t('Make-up'), 'reverb.predelay': t('Pre-dly'), 'highpass.hz': t('Freq'), 'lowpass.hz': t('Freq'), 'drive.out': t('Out'), 'chorus.feedback': t('Fdbk'), 'delay.feedback': t('Fdbk') } as Record<string, string>)[k];
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** A small popover under the button that opened it; it goes away on a click outside it, or on that button again.
 *  (Not on Esc: Esc is the show's panic key everywhere but a text field, and a menu does not take it over.) */
export interface PopProps { anchor: HTMLElement | null; onClose: () => void; width?: number; children?: ComponentChildren; [attr: string]: unknown }
export function Pop({ anchor, onClose, width = 240, children, ...rest }: PopProps) {
  const el = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const away = (e: MouseEvent) => { if (el.current && !el.current.contains(e.target as Node) && !(anchor && anchor.contains(e.target as Node))) onClose(); };
    document.addEventListener('mousedown', away, true);
    return () => document.removeEventListener('mousedown', away, true);
  }, [anchor]);
  const r = anchor ? anchor.getBoundingClientRect() : { left: 0, bottom: 0, top: 0 };
  // (below the button when there is room, else above it; never off the window's right edge)
  const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
  const below = window.innerHeight - r.bottom > 260;
  return html`<div class="popover sd-pop" ref=${el} ...${rest} style=${`left:${left}px;width:${width}px;${below ? `top:${r.bottom + 4}px` : `bottom:${window.innerHeight - r.top + 4}px`}`}>${children}</div>`;
}

const POWER = html`<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M5.2 3.6a5.5 5.5 0 1 0 5.6 0" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M8 1.6v6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`;

/** One device of the rack: a title bar (power, name, ‹ ›, ×), maybe a response curve, its knobs, and its small choices. */
interface DeviceProps {
  id: string; label: string; help: string; on: boolean; power?: boolean; pending: boolean; curve: string | null; zero?: number;
  knobs: ComponentChildren; extra?: VNode[]; options?: VNode[] | null; open?: boolean;
  onOpen?: () => void; onPower?: () => void; onRemove: () => void; children?: ComponentChildren;
}
function Device({ id, label, help, on, power = true, pending, curve, zero = 12 / 42, knobs, extra = [], options, open, onOpen, onPower, onRemove, children }: DeviceProps) {
  return html`<div class=${cx('dev', on ? 'on' : 'off', pending && 'pending', open && 'open')} data-device=${id}>
    <div class="dev-head" title=${help}>
      ${power ? html`<button class=${cx('dev-power', on && 'on')} data-power=${id} aria-pressed=${on} aria-label=${t('{name} on', { name: label })} title=${on ? t('On: click to switch it off (its settings are kept)') : t('Off: click to switch it on')} onClick=${onPower}>${POWER}</button>` : html`<span class="dev-power fixed" title=${t('In while a band is moved')}>${POWER}</span>`}
      <span class="dev-name">${label}${pending ? html`<i class="dev-dot" title=${t('Changed since the show was saved')}></i>` : null}</span>
      ${extra.length ? html`<button class="dev-more" data-more=${id} title=${open ? t('Fewer settings') : tn(extra.length, '{n} more setting', '{n} more settings')} onClick=${onOpen}>${open ? '‹' : '›'}</button>` : null}
      <button class="dev-x" data-remove=${id} title=${t('Remove from the chain')} onClick=${onRemove}>×</button>
    </div>
    ${curve ? html`<svg class="dev-curve" viewBox="0 0 120 34" preserveAspectRatio="none" aria-hidden="true"><line class="zero" x1="0" x2="120" y1=${zero * 34} y2=${zero * 34} /><path d=${curve} /></svg>` : null}
    ${children}
    <div class="dev-knobs">${knobs}${open ? extra : null}</div>
    ${options ? html`<div class="dev-opts">${options}</div>` : null}
  </div>`;
}

/**
 * The inspector's Sound design tab: the cue's chain as a rack of devices, left to right in the order they run. Only
 * the tools in use are drawn; "+" adds one. The order is fixed (core/audio/chain.ts): a device added is placed where
 * it runs, so there is nothing to drag. Every change is one edit through the show's ops (undo works); a device or a
 * knob changed since the show was saved is marked in the standby colour.
 */
/** A field of the cue as last sent from here, until the host's copy says it back (or 2 s go by): two changes made
 *  faster than that round trip each build on the one before, instead of the second undoing the first. */
function useSent<T>(id: string, value: T | null | undefined): [T | null, (value: T | null) => void] {
  const ref = useRef<{ id: string; value: T | null; json: string; at: number } | null>(null);
  const now = value ?? null;
  if (ref.current && (ref.current.id !== id || JSON.stringify(now) === ref.current.json || Date.now() - ref.current.at > 2000)) ref.current = null;
  return [ref.current ? ref.current.value : now, (v: T | null) => { ref.current = { id, value: v, json: JSON.stringify(v), at: Date.now() }; }];
}

export interface SoundDesignProps { cue: Cue; s: State; info: Info; pending: Pending | null }
/** The inspector's tab: the rack on a cue, every change an edit of the cue (its lines kept in step). */
export function SoundDesign({ cue, s, info, pending }: SoundDesignProps) {
  // (a device removed takes its lines with it, in the same edit: core/audio/lanes.ts pruneFor)
  const withLanes = (props: { chain: Rack | null; eq?: Bands | null }) => { const kept = Lanes.pruneFor(cue.automation, props.chain); return kept === cue.automation ? props : { ...props, automation: kept }; };
  // what the saved show has, to mark what has changed since (nothing is marked when the field is not pending)
  const was = (pending && pending.cues.get(cue.id)) || null;
  // (a cue added since the save has nothing saved: every device on it is new)
  const added = !!(was && was.kinds.has('added'));
  const chain = (cue.chain || {}) as Rack, eq = (cue.eq || {}) as Bands;
  const saved = { chain: added ? {} : was && was.fields.get('chain') ? (was.fields.get('chain')!.rawFrom || {}) as Rack : chain, eq: added ? {} : was && was.fields.get('eq') ? (was.fields.get('eq')!.rawFrom || {}) as Bands : eq };
  const kind = ((s.mixer.kinds || {})[cue.bus || (cue.type === 'mic' ? 'vocals' : 'effects')]) || '';
  const S = info.sound;
  const offer = S.offer[kind] && !cue.chain && !cue.eq && !cue.eqOff ? { kind, preset: S.offer[kind] } : null;
  const playing = s.engine.active.some((a: { id: string; kind: string }) => a.id === cue.id && a.kind === 'audio');
  // A knob with a line over it (Time & Loops) shows where the line is (where the sound is playing, else at its
  // Start), and turning it moves the whole line by as much, along the knob's own scale.
  const here = (s.engine.active.find((a: { id: string; kind: string }) => a.id === cue.id && a.kind === 'audio') || {}).elapsed ?? (Number(cue.from) || 0);
  return html`<${RackView} id=${cue.id} chain=${(cue.chain || null) as Rack | null} eq=${(cue.eq || null) as Bands | null} s=${s} info=${info} saved=${saved} offer=${offer} flags=${true}
    note=${playing && (cue.chain || cue.eq) ? t('a change may click') : null}
    lines=${{ at: (lid: string) => ((cue.automation || {})[lid]) || null, here, shift: (lid: string, moved: LanePoint[], label: string) => setCue(cue.id, Lanes.propsFor(cue, lid, moved), label) }}
    setChain=${(value: Rack | null, label: string) => setCue(cue.id, withLanes({ chain: value }), label)}
    setEq=${(value: Bands | null, label: string) => setCue(cue.id, { eq: value }, label)}
    eqOff=${(cue.eqOff || null) as Bands | null} setEqOff=${(on: Bands | null, off: Bands | null, label: string) => setCue(cue.id, { eq: on, eqOff: off }, label)}
    setBoth=${(c: Rack | null, e: Bands | null, label: string) => setCue(cue.id, { ...withLanes({ chain: c, eq: e }), ...(cue.eqOff ? { eqOff: null } : {}) }, label)} />`;
}

/** What the rack edits, and where its changes go: a cue (the inspector), or a mic's voice being designed (Mics). */
export interface RackProps {
  /** what it is editing: its own state (a band chosen, a device opened) starts afresh when this changes */
  id: string;
  chain: Rack | null; eq: Bands | null; s: State; info: Info;
  setChain: (value: Rack | null, label: string) => void;
  setEq: (value: Bands | null, label: string) => void;
  setBoth: (chain: Rack | null, eq: Bands | null, label: string) => void;
  /** the eq switched off on its card (a cue's `eqOff`), and how its power is switched: the bands heard and the bands
   *  kept, in one edit. None: the eq has no power button (a mic's voice) */
  eqOff?: Bands | null;
  setEqOff?: (on: Bands | null, off: Bands | null, label: string) => void;
  /** as last saved, to mark what has changed since (none: nothing is marked) */
  saved?: { chain: Rack; eq: Bands } | null;
  /** a sound's lines over its settings (Time & Loops): a knob with one moves the whole line */
  lines?: { at: (id: string) => LanePoint[] | null; here: number; shift: (id: string, moved: LanePoint[], label: string) => void } | null;
  /** the preset a bus's kind offers to a sound with none */
  offer?: { kind: string; preset: string } | null;
  note?: string | null;
  /** Bypass and Tail on its top row */
  flags?: boolean;
  /** more on its top row, at the right */
  top?: ComponentChildren;
}
/** The rack itself: the chain as a row of devices, left to right in the order they run, the eq among them. */
export function RackView({ id, chain: chainIn, eq: eqIn, s, info, setChain, setEq: putOn, setBoth, eqOff = null, setEqOff, saved = null, lines = null, offer = null, note = null, flags = false, top = null }: RackProps) {
  const [chainNow, sentChain] = useSent<Rack>(id, chainIn), [eqOn, sentEq] = useSent<Bands>(id, eqIn);
  // the eq switched off: its card shows (and edits) the bands kept, and plays nothing
  const off = !!setEqOff && !!eqOff && Object.keys(eqOff).length > 0;
  const eqNow = off ? eqOff : eqOn;
  const putEq = (value: Bands | null, label: string) => (off ? setEqOff!(null, value, label) : putOn(value, label));
  const S = info.sound, chain: Rack = chainNow || {}, eq: Bands = eqNow || {};
  const [name, setName] = useState('');
  const [eqShown, setEqShown] = useState(false);          // an eq added and not yet moved (an eq of nothing is not kept)
  const [band, setBand] = useState('low');
  const [opened, setOpened] = useState(() => new Set<string>());
  const [pop, setPop] = useState<{ kind: 'add' | 'presets'; anchor: HTMLElement } | null>(null);                   // { kind: 'add' | 'presets', anchor }
  useEffect(() => { setName(''); setEqShown(false); setPop(null); setOpened(new Set()); }, [id]);
  const put = (next: Rack, label: string) => {
    const tools = Object.keys(next).filter((k) => next[k] && typeof next[k] === 'object');
    const value = tools.length ? next : null;
    sentChain(value);
    setChain(value, label);
  };
  const have = (t: { key: string }) => (chain[t.key] || null) as Settings | null;
  const valuesOf = (t: Tool): Settings => ({ ...defaultsOf(t), ...(have(t) || {}) });
  const isOn = (t: { key: string }) => !!have(t) && have(t)!.on !== false;
  const add = (t: Tool | 'eq') => { setPop(null); if (t === 'eq') { setEqShown(true); return; } put({ ...chain, [t.key]: defaultsOf(t) }, `${t.label} added`); };
  const remove = (t: Tool) => { const { [t.key]: _gone, ...rest } = chain; put(rest, `${t.label} removed`); };
  const power = (t: Tool) => { const cur = have(t)!; put({ ...chain, [t.key]: cur.on === false ? (({ on, ...rest }) => rest)(cur) : { ...cur, on: false } }, `${t.label} ${isOn(t) ? 'off' : 'on'}`); };
  // (a setting changed on a device that is off leaves it off, as its power button says)
  const setParam = (t: Tool, p: Param, v: number | string | boolean | undefined) => put({ ...chain, [t.key]: { ...valuesOf(t), [p.key]: v } }, `${t.label} ${p.label.toLowerCase()}`);
  const flag = (k: 'tail' | 'bypass') => put({ ...chain, [k]: chain[k] ? undefined : true }, k === 'tail' ? 'let the tail ring' : 'bypass');
  const toggleOpen = (k: string) => setOpened((o) => { const n = new Set(o); if (n.has(k)) n.delete(k); else n.add(k); return n; });

  const savedChain: Rack = saved ? saved.chain : chain, savedEq: Bands = saved ? saved.eq : eq;

  // the eq's bands: a level alone while a band sits at its usual place, { db, hz, q } once it is moved
  const bandOf = (b: EqBandSpec, from: Bands = eq): { db: number; hz: number; q: number | undefined; [k: string]: number | undefined } => { const v = from[b.key]; const o: { db?: number; hz?: number; q?: number } = v && typeof v === 'object' ? v : { db: v }; return { db: Number(o.db) || 0, hz: o.hz ?? b.hz, q: o.q ?? b.q }; };
  const setEq = (b: EqBandSpec, k: string, n: number) => {
    const cur = { ...bandOf(b), [k]: n };
    const next: Bands = { ...eq };
    if (!cur.db) delete next[b.key]; else next[b.key] = cur.hz !== b.hz || (b.q && cur.q !== b.q) ? { db: cur.db, hz: cur.hz, ...(b.q ? { q: cur.q } : {}) } : cur.db;
    // (an eq brought back to flat stays on the rack until another cue is chosen)
    if (!Object.keys(next).length) setEqShown(true);
    const value = Object.keys(next).length ? next : null;
    sentEq(value);
    putEq(value, 'eq');
  };

  // presets: the built-in ones and the show's own (settings.audio.chains)
  const mine: Record<string, Preset> = s.doc.settings.audio.chains || {};
  const apply = (id: string) => {
    const p = id.startsWith('b:') ? S.presets[id.slice(2)] : mine[id.slice(2)];
    if (p) { sentChain((p.chain || null) as Rack | null); sentEq((p.eq || null) as Bands | null); setBoth((p.chain || null) as Rack | null, (p.eq || null) as Bands | null, `preset ${id.slice(2)}`); }
    setPop(null);
  };
  const save = () => {
    const n = name.trim().slice(0, 40);
    if (!n || (!chainNow && !eqNow)) return;
    const { bypass, ...kept } = chain;
    edit([{ op: 'show.set', path: 'settings.audio.chains', value: { ...mine, [n]: { ...(Object.keys(kept).length ? { chain: kept } : {}), ...(eqOn ? { eq: eqOn } : {}) } } }], `save preset ${n}`);
    setName('');
  };
  const forget = (n: string) => { const next = { ...mine }; delete next[n]; edit([{ op: 'show.set', path: 'settings.audio.chains', value: Object.keys(next).length ? next : undefined }], `remove preset ${n}`); };

  const rings = isOn({ key: 'reverb' }) || isOn({ key: 'delay' });
  const showEq = !!eqNow || eqShown;
  const eqPower = () => {
    if (off) { sentEq(eqOff); setEqOff!(eqOff, null, 'EQ on'); return; }
    if (!eqOn) return;                   // (an eq of nothing has nothing to switch off)
    sentEq(null); setEqOff!(null, eqOn, 'EQ off');
  };

  // ── the devices, in the order they run (the eq after the filters) ──
  const here = lines ? lines.here : 0;
  // (a setting's line, where it is now; none: the knob's own)
  const lineOr = (t: Tool, key: string, own: number) => { const lid = `chain.${t.key}.${key}`, line = lines && lines.at(lid), sp = line && Lanes.specOf(lid, S.tools); return sp ? Lanes.valueAt(line, here, sp)! : own; };
  const knobOf = (tl: Tool, p: NumberParam, v: Settings) => {
    const lid = `chain.${tl.key}.${p.key}`, line = (lines && lines.at(lid)) || null, spec = line && Lanes.specOf(lid, S.tools);
    const value = spec ? quantize(p, Lanes.valueAt(line, here, spec)!) : v[p.key];
    const shift = (x: number) => {
      const by = Lanes.posOf(p, x) - Lanes.posOf(p, value);
      const moved = line!.map((q) => [q[0], quantize(p, Lanes.valueAtPos(p, Lanes.posOf(p, q[1]) + by), true), ...(q[2] ? [q[2]] : [])] as LanePoint);
      lines!.shift(lid, moved, `${tl.label} ${p.label.toLowerCase()} line`);
    };
    return html`<${ParamKnob} key=${p.key} id=${`${tl.key}.${p.key}`} p=${p} label=${short(`${tl.key}.${p.key}`)} value=${value} automated=${!!spec}
      pending=${!!savedChain[tl.key] && !same((savedChain[tl.key] as Settings)[p.key], ((chain[tl.key] || {}) as Settings)[p.key])} onCommit=${(x: number) => (spec ? shift(x) : setParam(tl, p, x))} />`;
  };
  const deviceOf = (tl: Tool) => {
    const v = valuesOf(tl), front = FRONT[tl.key] || [];
    const nums = tl.params.filter((p): p is NumberParam => !p.bool && !p.file && !p.options);
    const shown = front.map((k) => nums.find((p) => p.key === k)).filter((p) => !!p);
    const extra = nums.filter((p) => !front.includes(p.key)).map((p) => knobOf(tl, p, v));
    const file = tl.params.find((p) => p.file);
    if (file) {
      extra.push(html`<div class="dev-file" key="file"><span class="pk-name">${t('IR file')}</span>
        <button class="btn small" data-param=${`${tl.key}.${file.key}`} title=${v[file.key] ? t('{file}: replaces Size and Decay', { file: String(v[file.key]) }) : t('A room’s impulse response (WAV); replaces Size and Decay')}
          onClick=${async () => { const r = await ec.app({ op: 'pick-sound', accept: '' }); if (r && r.file) setParam(tl, file, r.file); }}>${v[file.key] ? String(v[file.key]).split(/[\\/]/).pop() : t('Choose…')}</button>
        ${v[file.key] ? html`<button class="btn ghost small icon" title=${t('Back to the built-in room')} onClick=${() => setParam(tl, file, undefined)}>×</button>` : null}</div>`);
    }
    const choices = tl.params.filter((p) => p.options || p.bool);
    const options = choices.length ? choices.map((p) => (p.options
      ? html`<span class="seg" key=${p.key} title=${`${t(p.label)} (${p.unit})`}>${p.options.map((o: number) => html`<button key=${String(o)} class=${cx(v[p.key] === o && 'on')} data-option=${`${tl.key}.${p.key}`} data-value=${o} onClick=${() => setParam(tl, p, o)}>${o}</button>`)}<span class="pk-unit">${p.unit}</span></span>`
      : html`<button key=${p.key} class=${cx('dev-opt', v[p.key] && 'on')} data-option=${`${tl.key}.${p.key}`} aria-pressed=${!!v[p.key]} onClick=${() => setParam(tl, p, !v[p.key])}>${t(p.label)}</button>`)) : null;
    const curve = tl.key === 'highpass' || tl.key === 'lowpass' ? curvePath((hz) => filterDb(tl.key, lineOr(tl, 'hz', v.hz as number), v.slope as number, hz), 120, 34, 12, -30) : null;
    return html`<${Device} key=${tl.key} id=${tl.key} label=${t(tl.label)} help=${t(tl.help)} on=${isOn(tl)} pending=${!same(savedChain[tl.key], chain[tl.key])}
      curve=${curve} knobs=${shown.map((p) => knobOf(tl, p, v))} extra=${extra} options=${options} open=${opened.has(tl.key)}
      onOpen=${() => toggleOpen(tl.key)} onPower=${() => power(tl)} onRemove=${() => remove(tl)} />`;
  };
  const eqDevice = () => {
    const bands = S.eq.map((b) => ({ ...b, ...bandOf(b), type: b.type }));
    const b = S.eq.find((x) => x.key === band) || S.eq[0], v = bandOf(b), sv = bandOf(b, savedEq);
    const P: Record<string, KnobParam> = { gain: { key: 'db', label: 'Gain', unit: 'dB', min: -40, max: 6, def: 0 }, hz: { key: 'hz', label: 'Freq', unit: 'Hz', min: 20, max: 20000, def: b.hz }, q: { key: 'q', label: 'Q', unit: '', min: 0.1, max: 18, def: b.q } };
    const k = (p: KnobParam) => html`<${ParamKnob} key=${`${b.key}.${p.key}`} id=${`eq.${b.key}.${p.key}`} p=${p} label=${p.key === 'db' ? t('Gain') : p.key === 'hz' ? t('Freq') : p.label} value=${v[p.key]} pending=${v[p.key] !== sv[p.key]} onCommit=${(x: number) => setEq(b, p.key, x)} />`;
    return html`<${Device} key="eq" id="eq" label=${t('EQ')} help=${t('Four bands, after the filters. A band at 0 dB is out of the path.')} on=${!off} power=${!!setEqOff} pending=${!same(savedEq, eq)}
      curve=${curvePath((hz) => eqDb(bands, hz), 120, 34, 18, -18)} zero=${0.5} knobs=${[k(P.gain), k(P.hz), b.q ? k(P.q) : null]}
      onPower=${eqPower} onRemove=${() => { setEqShown(false); sentEq(null); if (off) setEqOff!(null, null, 'eq removed'); else putEq(null, 'eq removed'); }}>
      <div class="seg dev-bands">${S.eq.map((x) => html`<button key=${x.key} class=${cx(band === x.key && 'on', bandOf(x).db && 'set')} data-band=${x.key} title=${t(x.label)} onClick=${() => setBand(x.key)}>${({ low: t('Low'), mid: '1', mid2: '2', high: t('High') } as Record<string, string>)[x.key] || t(x.label)}</button>`)}</div>
    <//>`;
  };
  const devices: VNode[] = [];
  for (const t of S.tools) {
    if (t.key === 'gate' && showEq) devices.push(eqDevice());
    if (have(t)) devices.push(deviceOf(t));
  }
  if (showEq && !S.tools.some((t) => t.key === 'gate')) devices.push(eqDevice());

  // the list "+" opens: every tool, lightly grouped, the eq with the filters; one of each
  const groups: { name: string; tools: (Tool | 'eq')[] }[] = [];
  for (const t of S.tools) { let g: { name: string; tools: (Tool | 'eq')[] } | undefined = groups.find((x) => x.name === t.group); if (!g) groups.push(g = { name: t.group, tools: [] }); g.tools.push(t); if (t.key === 'lowpass') g.tools.push('eq'); }
  const open = (kind: 'add' | 'presets') => (e: MouseEvent & { currentTarget: HTMLElement }) => { const anchor = e.currentTarget; setPop((p) => (p && p.kind === kind ? null : { kind, anchor })); };

  const bypass = t('Bypass');   // i18n: a button: hear the sound without its effects
  const tail = t('Tail');       // i18n: a button: let reverb and delay ring on after the sound stops
  return html`<div class=${cx('sd', chain.bypass && 'bypassed')} data-sound-design>
    <div class="sd-top">
      <button class="btn small" data-presets title=${t('Presets: apply, save or remove')} onClick=${open('presets')}>${t('Presets')} ▾</button>
      ${offer ? html`<span class="sd-offer" data-offer><span class="dim">${offer.kind === 'live' ? t('Live bus:') : t('Voice bus:')}</span><button class="btn ghost small" title=${t('An 80 Hz high-pass and a light compressor')} onClick=${() => apply(`b:${offer.preset}`)}>${t('Use {preset}', { preset: t(offer.preset) })}</button></span>` : null}
      <span class="grow"></span>
      ${note && devices.length ? html`<span class="dim sd-note" title=${t('Switching a device, a slope or a reverb’s size rebuilds the chain under the playing sound')}>${note}</span>` : null}
      ${flags ? html`<button class=${cx('btn small sd-flag', chain.bypass && 'standby')} data-bypass aria-pressed=${!!chain.bypass} disabled=${!chainNow} title=${t('A/B: the sound with none of its effects (they are kept). A cue left bypassed plays bypassed.')} onClick=${() => flag('bypass')}>${bypass}</button>
      <button class=${cx('btn small sd-flag', chain.tail && 'on')} data-tail aria-pressed=${!!chain.tail} disabled=${!rings} title=${t('Let the tail ring: reverb and delay ring out after a stop. Panic twice ends it.')} onClick=${() => flag('tail')}>${tail}</button>` : null}
      ${top}
    </div>
    <div class="rack" data-rack>
      ${devices}
      <button class=${cx('rack-add', !devices.length && 'first')} data-add-effect title=${t('Add an effect')} onClick=${open('add')}>${devices.length ? '+' : `+ ${t('Add effect')}`}</button>
    </div>
    ${pop && pop.kind === 'add' ? html`<${Pop} anchor=${pop.anchor} onClose=${() => setPop(null)} width=${300} data-add-menu>
      ${groups.map((g) => html`<div class="sd-menu-group" key=${g.name}><h5>${t(g.name)}</h5><div class="sd-menu-items">${g.tools.map((tl) => (tl === 'eq'
        ? html`<button key="eq" class="sd-menu-item" data-add-tool="eq" disabled=${showEq} title=${t('Four bands: a low shelf, two bells, a high shelf')} onClick=${() => add('eq')}>${t('EQ')}</button>`
        : html`<button key=${tl.key} class="sd-menu-item" data-add-tool=${tl.key} disabled=${!!have(tl)} title=${t(tl.help)} onClick=${() => add(tl)}>${t(tl.label)}</button>`))}</div></div>`)}
    <//>` : null}
    ${pop && pop.kind === 'presets' ? html`<${Pop} anchor=${pop.anchor} onClose=${() => setPop(null)} width=${260} data-preset-menu>
      <div class="sd-menu-group"><h5>${t('Built in')}</h5><div class="sd-menu-items">${Object.keys(S.presets).map((n) => html`<button key=${n} class="sd-menu-item" data-preset=${`b:${n}`} title=${t('Replaces this cue’s effects')} onClick=${() => apply(`b:${n}`)}>${t(n)}</button>`)}</div></div>
      ${Object.keys(mine).length ? html`<div class="sd-menu-group"><h5>${t('This show’s')}</h5>${Object.keys(mine).map((n) => html`<div class="sd-menu-row" key=${n}><button class="sd-menu-item" data-preset=${`s:${n}`} title=${t('Replaces this cue’s effects')} onClick=${() => apply(`s:${n}`)}>${n}</button><button class="btn ghost small icon" data-preset-forget=${n} title=${t('Remove the preset (cues keep their effects)')} onClick=${() => forget(n)}>×</button></div>`)}</div>` : null}
      <div class="sd-menu-row"><input type="text" data-preset-name placeholder=${t('Save these as…')} value=${name} onInput=${(e: InputEvent & { target: HTMLInputElement }) => setName(e.target.value)} onKeyDown=${(e: KeyboardEvent) => { e.stopPropagation(); if (e.key === 'Enter' && !composing(e)) save(); }} />
        <button class="btn small" data-preset-save disabled=${!name.trim() || (!chainNow && !eqNow)} onClick=${save}>${t('Save')}</button></div>
      <button class="sd-menu-item danger" data-clear disabled=${!chainNow && !eqNow} onClick=${() => { setEqShown(false); setPop(null); sentChain(null); sentEq(null); setBoth(null, null, 'clear sound design'); }}>${t('Remove every effect')}</button>
    <//>` : null}
  </div>`;
}

/** A setting a Fade can move, named as the window shows it ("Low-pass: Above"; core/audio/chain.ts SWEEPABLE). */
function sweepName(p: Sweepable) {
  const [tool, setting] = p.label.split(': ');
  return t('{tool}: {setting}', { tool: t(tool), setting: t(setting || '') });
}

/** A Fade cue's "Sound design to": the settings of its target's chain that move over the fade (a filter sweep). */
export interface SweepFieldProps { value: unknown; target: Cue | null | undefined; info: Info; onCommit: (value: Record<string, Settings> | null) => void }
export function SweepField({ value, target, info, onCommit }: SweepFieldProps) {
  const S = info.sound, to = (value && typeof value === 'object' ? value : {}) as Record<string, Settings>;
  const rows = Object.entries(to).flatMap(([tool, set]) => Object.entries(set || {}).map(([key, v]) => ({ tool, key, v, p: S.sweepable.find((x) => x.tool === tool && x.key === key) }))).filter((r): r is typeof r & { p: Sweepable } => !!r.p);
  const chain: Rack = (target && target.chain) || {};
  const put = (tool: string, key: string, v: Settings[string]) => {
    const next = JSON.parse(JSON.stringify(to));
    if (v === undefined) { if (next[tool]) { delete next[tool][key]; if (!Object.keys(next[tool]).length) delete next[tool]; } } else (next[tool] = next[tool] || {})[key] = v;
    onCommit(Object.keys(next).length ? next : null);
  };
  // a setting added starts where the target has it now (so nothing moves until a destination is typed)
  const add = (id: string) => { const p = S.sweepable.find((x) => x.id === id); if (!p) return; const tool = S.tools.find((t) => t.key === p.tool), now = ((chain[p.tool] || {}) as Settings)[p.key]; put(p.tool, p.key, now !== undefined ? now : tool!.params.find((x) => x.key === p.key)!.def); };
  const off = [...new Set(rows.map((r) => r.tool))].filter((t) => !chain[t] || (chain[t] as Settings).on === false);
  return html`<div data-sweep style="display:grid;gap:5px">
    ${rows.map((r) => html`<div class="with-unit" key=${r.p.id}><span class="unit" style="width:170px">${sweepName(r.p)}</span><span class="unit">${t('to')}</span>
      <${Box} data-sweep-to=${r.p.id} width=${64} value=${shown(r.v)} title=${`${t('{min} to {max}', { min: r.p.min, max: r.p.max })}${r.p.unit ? ` ${r.p.unit}` : ''}`} onCommit=${(t: string) => { const n = numberOf(t); if (n !== null) put(r.tool, r.key, Math.max(r.p.min, Math.min(r.p.max, n))); }} /><span class="unit">${r.p.unit}</span>
      <button class="btn ghost small icon" title=${t('Leave this alone')} onClick=${() => put(r.tool, r.key, undefined)}>×</button></div>`)}
    <div class="with-unit"><select data-sweep-add style="width:230px" value="" onChange=${(e: Event & { target: HTMLSelectElement }) => { const v = e.target.value; e.target.value = ''; if (v) add(v); }}>
      <option value="">${t('Move a setting…')}</option>
      ${S.tools.map((tl) => { const list = S.sweepable.filter((p) => p.tool === tl.key && !rows.some((r) => r.p.id === p.id)); return list.length ? html`<optgroup key=${tl.key} label=${chain[tl.key] && (chain[tl.key] as Settings).on !== false ? t(tl.label) : t('{tool} (not on in its target)', { tool: t(tl.label) })}>${list.map((p) => html`<option key=${p.id} value=${p.id}>${sweepName(p)}</option>`)}</optgroup>` : null; })}</select></div>
    ${off.length ? html`<div class="problem warning">${t('Its target has no {tools} on: nothing to move. Switch it on in the target’s Sound design.', { tools: off.join(', ') })}</div>` : null}
  </div>`;
}
