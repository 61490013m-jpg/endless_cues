// The Rig: everything the show depends on, whether each part is ready, and what to do about the parts that are not
// (docs/specs/15-assistant-and-rig.md, section 5). The rows are the host's (`s.rig.items`, from core/rig/check.ts);
// the devices are the show's (`settings.rig.devices`), drawn and edited from the tables in core/rig/devices.ts, as
// the inspector draws a cue from core/show/cue-types.ts. This file also has the Device cue's part of the inspector.
// Nothing here holds show state: a device changes through `device.add` / `device.set` / `device.remove`, a tick and
// a Try are host commands, and what is kept in this view is only what is selected and what is typed but not yet sent.
import { html, useState, useEffect, useRef, ec, cmd, edit, setCue, cx, keys, nextNumber, relTime, t, tn, inSentence } from './lib.js';
import { TextBox } from './Inspector.js';
import { Was } from './Sidebar.js';
import { overrideLabel } from './Settings.js';
import type { State, Info, Command, Op, CueIndex, Cue, CueList } from './lib.js';
import type { Pending, PendingField } from './app.js';
import type { Device, DeviceAlive, DeviceCommand, DeviceParam, RigCheck } from '../../core/show/types';
import type { OPTIONS as KIT_OPTIONS } from '../../core/kit/kit';

type Say = (text: string, bad?: boolean) => void;
type RigState = 'ready' | 'look' | 'problem' | 'unknown';
/** A button on a Rig row, as core/rig/check.ts names it: `cmd` is the host command that does it, `cue` the cue it shows. */
interface RigAction { id: string; label: string; cmd?: Command & { ops?: Op[]; label?: string; command?: string }; cue?: string }
/** A row of the Rig page (core/rig/check.ts `items`). */
export interface RigItem { id: string; group?: string; label: string; state: string; text?: string; fix?: string; actions?: RigAction[]; patch?: string; device?: string }
/** One of a device's reports, as it stands now. */
interface ReportNow { key: string; label: string; value?: unknown; unit?: string; warn?: boolean }
/** What the host knows of a device now (the Rig's `devices`): its state, its reports, the last message each way. */
interface DeviceNow { state?: string; text?: string; reports?: ReportNow[]; lastOut?: string; lastIn?: string }
/** A prop that answered the last look (core/rig/scan.ts), and what it is against the show now. */
interface FoundProp { name: string; host: string; port?: number; kind?: string; fw?: string }
/** Something heard on the network that is not a device (core/rig/senders.ts). */
interface Sender { address: string; port?: number; count?: number; messages?: { address?: string; every?: number | null }[] }
/** The Rig's summary line (core/rig/check.ts `summary`). */
interface RigSummary { ready?: number; total?: number; look?: number; problems?: number; unknown?: number; at?: number; text?: string }
/** The Rig part of the host's state, as this page reads it. */
interface RigView { items?: RigItem[]; devices?: Record<string, DeviceNow>; summary?: RigSummary; ticks?: Record<string, boolean>; found?: FoundProp[] | null; scanning?: boolean; senders?: Sender[] }
/** A field of one of core/rig/devices.ts's tables, as the editor reads it. */
interface TableField { key: string; label?: string; help?: string; labels?: Record<string, string> }
/** A button of a row: what it says and what it does. */
interface RowAction { id: string; label: string; run: () => unknown; disabled?: boolean; title?: string }
/** What a parameter's box holds, as typed (a cue's `args` once given). */
type Vals = Record<string, string | number | boolean>;
/** A change not saved yet, as the host lists them (`show.unsaved`). */
type Unsaved = State['show']['unsaved'][number];
/** core/rig/devices.ts's tables, as ec.init() gives them (`info.rig`). */
interface DeviceTables { fields?: TableField[]; commandFields?: TableField[]; aliveFields?: TableField[]; kinds?: string[]; vias?: string[] }
/** A change to a device, a command or a parameter: null takes a setting off. */
type DeviceChange = { [K in keyof Device]?: Device[K] | null };
type CommandChange = { [K in keyof DeviceCommand]?: DeviceCommand[K] | null };
/** A parameter as it is being edited: its default and limits may still be what was typed. */
type ParamChange = Omit<Partial<DeviceParam>, 'default' | 'min' | 'max'> & { default?: unknown; min?: unknown; max?: unknown };
/** One thing the kit's firmware form may set (core/kit/kit.ts `OPTIONS`). */
type KitOption = (typeof KIT_OPTIONS)[number];
/** What a test run lays over the pushed state (`window.ecFixture`): Rig states, the assistant's first-time offer, a proposal. */
export interface Fixture { rig?: Partial<State['rig']>; first?: State['assistant']['first']; proposal?: State['proposal'] }

// ── the four states (3.7). The mark is the only colour on a row, and it is a shape as well as a colour. ──
const MARK: Record<RigState, string> = { ready: '●', look: '◐', problem: '✕', unknown: '○' };
/** A state in words (said with the mark, never by colour alone). */
const word = (st: RigState) => ({ ready: t('Ready'), look: t('To look at'), problem: t('A problem'), unknown: t('Can’t be checked from here') }[st]);
/** A translated string with html in its {slots}: the words are the translation's, the slots are filled in where it put them. */
const rich = (text: string, slots: Record<string, unknown>) => text.split(/(\{\w+\})/).map((p) => { const k = /^\{(\w+)\}$/.exec(p); return k && k[1] in slots ? slots[k[1]] : p; });
/** A table's help, translated (none: nothing). */
const helpOf = (help: string | undefined) => (help ? t(help) : '');
const stateOf = (v: unknown): RigState => (MARK[v as RigState] ? v as RigState : 'unknown');
export function Mark({ state, big }: { state: unknown; big?: boolean }) {
  const st = stateOf(state);
  return html`<span class=${cx('rig-mark', `m-${st}`, big && 'big')} title=${word(st)} aria-label=${word(st)}>${MARK[st]}</span>`;
}

const GROUPS: [key: string, label: string][] = [['show', 'The show'], ['sound', 'Sound'], ['picture', 'Picture'], ['lights', 'Lights'], ['equipment', 'Equipment'], ['connections', 'Connections'], ['held', 'Held back'], ['before', 'Before the show']];
/** A row's group as one of the names above, whether the host gave the short word or the title. */
const groupKey = (g: unknown) => { const x = String(g || '').trim().toLowerCase(); const hit = GROUPS.find(([k, l]) => x === k || x === l.toLowerCase() || x.startsWith(k)); return hit ? hit[0] : x || 'show'; };
/** A group's title as the page shows it (GROUPS keeps the English the host's titles are compared with). */
const groupLabel = (k: string) => (({ show: t('The show'), sound: t('Sound'), picture: t('Picture'), lights: t('Lights'), equipment: t('Equipment'), connections: t('Connections'), held: t('Held back'), before: t('Before the show') } as Record<string, string>)[k] || k.charAt(0).toUpperCase() + k.slice(1));

export const devicesOf = (s: State | null | undefined): Device[] => (s && s.doc && s.doc.settings && s.doc.settings.rig && s.doc.settings.rig.devices) || [];
const checksOf = (s: State | null | undefined): RigCheck[] => (s && s.doc && s.doc.settings && s.doc.settings.rig && s.doc.settings.rig.checks) || [];
const holesOf = (template: unknown) => [...String(template || '').matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
const given = (v: unknown) => v !== undefined && v !== null && v !== '';
/** The message a command would send for these values (a value left empty is the parameter's default), for showing:
 *  the host composes and checks the real one (core/rig/devices.ts `compose`). */
export function messageOf(command: DeviceCommand | null | undefined, vals: Vals = {}) {
  return String((command && command.template) || '').replace(/\{(\w+)\}/g, (_m, k: string) => { const p: Partial<DeviceParam> = ((command!.params || []).find((x) => x.key === k)) || {}; return String(given(vals[k]) ? vals[k] : p.default ?? ''); });
}
/** What is typed for a command's parameters, as a cue's `args`: only what was given, a number as a number. */
function argsOf(command: DeviceCommand | null | undefined, vals: Vals = {}) {
  const out: Vals = {};
  for (const p of (command && command.params) || []) if (given(vals[p.key])) out[p.key] = p.kind === 'number' && Number.isFinite(Number(vals[p.key])) ? Number(vals[p.key]) : vals[p.key];
  return out;
}
/** "Lantern A ▸ Effect (breathe)": a Device cue's default name, as the host's labels write it. */
function sendName(d: Device, c: DeviceCommand, vals: Vals = {}) {
  const shown = (c.params || []).map((p) => (given(vals[p.key]) ? vals[p.key] : p.default)).filter(given);
  return `${d.name} ▸ ${c.label || c.id}${shown.length ? ` (${shown.join(', ')})` : ''}`;
}
/** An id made from a name, as core/rig/devices.ts `idFrom` makes it (given with the edit, so the new one can be selected at once). */
function idFrom(name: unknown, taken: Set<string>) {
  let base = String(name || '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'device';
  if (!/^[a-z]/.test(base)) base = `d_${base}`;
  base = base.slice(0, 28).replace(/_$/, '');
  let id = base;
  for (let k = 2; taken.has(id); k++) id = `${base}_${k}`;
  return id;
}
const takenIds = (s: State) => new Set([...devicesOf(s).map((d) => d.id), ...s.doc.settings.network.patches.map((p) => p.id)]);
/** A prop answers with its device's id ("lantern_a"): as a name a person reads, "Lantern a". */
const propName = (n: unknown) => { const t = String(n || '').replace(/_/g, ' ').trim(); return t ? t[0].toUpperCase() + t.slice(1) : 'Prop'; };
const hhmmss = (at: number | string | null | undefined) => (at ? new Date(at).toLocaleTimeString([], { hour12: false }) : '');
const heldOf = (s: State, d: Device | null) => (s.overrides || []).find((o) => o.on && o.id === (d && d.via === 'midi' ? 'midi' : 'osc')) || null;
/** A refusal from the host, as a person should read it (a part of the app that is not in this build says so plainly). */
const plain = (err: unknown) => (/cannot find module/i.test(String(err)) ? t('That part of Endless Cues is not in this build yet.') : /not built yet/i.test(String(err)) ? t('Not in this build yet: the Rig’s checks and Try arrive with the rest of it.') : String(err));
/** A host command whose refusal is said here, in plain words. Resolves the answer, or null when it was refused. */
async function ask(c: Command, say: Say) {
  let r;
  try { r = await ec.cmd(c); } catch (err) { r = { error: String((err && (err as Error).message) || err) }; }
  if (!r || r.error) { say(r ? plain(r.error) : t('The app did not answer'), true); return null; }
  return r;
}

/**
 * A test run only (`ec.init().fixtures`): invented Rig and assistant states laid over what the host pushes, so the
 * pages can be looked at with no equipment and before the parts that compute them are in the build. `fix` is
 * { rig?, first?, proposal? }; null (as it always is outside a test run) leaves the state exactly as pushed.
 */
export function layFixture(s: State | null, fix: Fixture | null): State | null {
  if (!s || !fix) return s;
  const first = { first: fix.first };
  return { ...s, ...(fix.rig ? { rig: { ...(s.rig || {}), ...fix.rig } } : {}), ...(fix.first !== undefined ? { assistant: { ...(s.assistant || {}), ...first } } : {}),
    ...(fix.proposal !== undefined ? { proposal: fix.proposal } : {}) };
}

/** The Rig tab's dot: red when the show is not whole, yellow when something should be looked at, else nothing.
 *  Unsaved changes are not counted: the title bar's Save already says so, and a new show would wear a dot for it. */
export function rigDot(s: State | null) {
  const rig = s && (s.rig as RigView);
  const m: RigSummary = (rig && rig.summary) || {}, items = (rig && rig.items) || [];
  if ((m.problems ?? 0) > 0) return 'danger';
  const look = items.length ? items.filter((it) => it.state === 'look' && it.id !== 'show.saved').length : m.look;
  return (look ?? 0) > 0 ? 'standby' : '';
}

// ── adding a device ──────────────────────────────────────────────────────────
/** Add a device: from a model, a prop on this network, or empty. Each is one edit; the new device is selected. */
function AddDevice({ s, info, onAdded, scan, label = t('Add a device'), primary }: { s: State; info: Info; onAdded: (id: string) => void; scan: () => void; label?: string; primary?: boolean }) {
  const [open, setOpen] = useState<'menu' | 'models' | null>(null);
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return undefined;
    const away = (ev: MouseEvent) => { if (box.current && !box.current.contains(ev.target as Node)) setOpen(null); };
    window.addEventListener('mousedown', away);
    return () => window.removeEventListener('mousedown', away);
  }, [open]);
  const add = async (device: Partial<Device> & { name: string }) => {
    setOpen(null);
    const names = new Set(devicesOf(s).map((d) => d.name));
    let name = device.name; for (let k = 2; names.has(name); k++) name = `${device.name} ${k}`;
    const id = idFrom(name, takenIds(s));
    const r = await edit([{ op: 'device.add', device: { ...device, name, id } }], `add ${name}`);
    if (r && !r.error) onAdded(id);
  };
  // the kit's props and the lighting desks first: they are what most people come here to add
  const models = (info.devices || []).filter((m) => m.id !== 'generic').sort((a, b) => (Number(/^ec-prop/.test(b.id)) - Number(/^ec-prop/.test(a.id))) || (Number(b.kind === 'desk') - Number(a.kind === 'desk')));
  return html`<span class="rig-add" ref=${box}>
    <button class=${cx('btn small', primary && 'primary', open && 'on')} data-rig-add onClick=${() => setOpen(open ? null : 'menu')}>${label} ▾</button>
    ${open === 'menu' ? html`<div class="rig-pop" onKeyDown=${(ev: KeyboardEvent) => { if (ev.key === 'Escape') { ev.stopPropagation(); setOpen(null); } }}>
      <button data-rig-add-model onClick=${() => setOpen('models')}><b>${t('From a model…')}</b><span>${t('Its commands come with it')}</span></button>
      <button onClick=${() => { setOpen(null); scan(); }}><b>${t('A prop on this network')}</b><span>${t('Look for kit props')}</span></button>
      <button data-rig-add-empty onClick=${() => add({ name: 'New device' })}><b>${t('An empty device')}</b><span>${t('Write its commands yourself')}</span></button>
    </div>` : null}
    ${open === 'models' ? html`<div class="rig-pop models">
      ${models.map((m) => html`<button key=${m.id} data-rig-model=${m.id} title=${t(m.label)} onClick=${() => add({ name: m.label.split(' (')[0], model: m.id })}><b>${t(m.label)}</b><span>${[m.kind ? t(m.kind) : null, tn((m.commands || []).length, '{n} command', '{n} commands'), m.port ? t('port {port}', { port: m.port }) : null].filter(Boolean).join(' · ')}</span></button>`)}
    </div>` : null}
  </span>`;
}

// ── a row ────────────────────────────────────────────────────────────────────
/** A row. `where`: the part of the rig it belongs to, said on a row gathered under Needs you (which marks it `data-rig-need`:
 *  a device's own row stays in Equipment). `meta`: what it is, before what state it is in (a device's kind and address). */
function Row({ item, selected, onPick, actions = [], extra, pendingDot, where, meta }: { item: RigItem; selected?: boolean; onPick?: (() => void) | null; actions?: RowAction[]; extra?: unknown; pendingDot?: boolean; where?: string; meta?: unknown }) {
  const st = stateOf(item.state);
  return html`<div class=${cx('rig-row', selected && 'sel', onPick && 'pick')} data-rig-row=${where ? null : item.id || ''} data-rig-need=${where ? item.id || '' : null} data-state=${st} onClick=${onPick || null}>
    <${Mark} state=${st} />
    <div class="rw">
      <div class="rl"><span class="lb">${item.label}${pendingDot ? html` <span class="unsaved-dot" title=${t('Not saved yet')}></span>` : null}</span>${meta ? html`<span class="rmeta">${meta}</span>` : null}${item.text ? html`<span class="rt">${item.text}</span>` : null}${extra || null}${where ? html`<span class="rwhere">${where}</span>` : null}</div>
      ${st !== 'ready' && item.fix ? html`<div class="rfix">${item.fix}</div>` : null}
    </div>
    ${actions.length ? html`<div class="ra" onClick=${(ev: MouseEvent) => ev.stopPropagation()}>${actions.map((a) => html`<button class="btn small" key=${a.id} data-rig-act=${a.id} disabled=${!!a.disabled} title=${a.title || ''} onClick=${a.run}>${a.label}</button>`)}</div>` : null}
  </div>`;
}

// ── the page ─────────────────────────────────────────────────────────────────
export function Rig({ s, info, byId, sel, list, editMode, say, reveal, saveVersion, openSettings, openDrawer, openCheck }: { s: State; info: Info; byId: CueIndex; sel: string[]; list: CueList; editMode: boolean; say: Say; reveal: (id: string) => void; saveVersion: () => unknown;
  openSettings: (section: string) => void; openDrawer: (drawer: string) => void; openCheck?: (() => void) | null }) {
  const rig = (s.rig || {}) as RigView;
  const items = rig.items || [], live = rig.devices || {}, sum = rig.summary || {};
  // (how long ago the rows were worked out, in words, kept true while the page sits still: any change pushes them afresh)
  const [, tick] = useState(0);
  useEffect(() => { const id = setInterval(() => tick((n) => n + 1), 20000); return () => clearInterval(id); }, []);
  const devices = devicesOf(s), checks = checksOf(s), ticks = rig.ticks || {};
  const [picked, setPicked] = useState<string | null>(null);       // the device whose editor is open
  const [naming, setNaming] = useState<string | null>(null);       // the device just added: its name takes the keyboard, once
  const [looking, setLooking] = useState(false);
  const [firmware, setFirmware] = useState<string | null>(null);   // the device a firmware form is open for
  const device = picked && devices.find((d) => d.id === picked);
  // (a device that has gone is no longer selected; one just added is selected a moment before the show that has it arrives)
  const seen = useRef<string | null>(null);
  useEffect(() => { if (device) seen.current = device.id; else if (picked && seen.current === picked) { seen.current = null; setPicked(null); } }, [picked, !!device]);
  const unsaved = (id: string): Unsaved | null => (s.show.unsaved || []).find((c: Unsaved) => c.id === id && String(c.kind).startsWith('device-')) || null;

  const check = async () => { const r = await ask({ op: 'rig-check' }, say); if (r) say(t('Checked')); };
  const scan = async () => {
    if (looking) return;
    setLooking(true); setTimeout(() => setLooking(false), 1600);
    const r = await ask({ op: 'rig-scan' }, say);
    const found = r && (r.found || (Array.isArray(r) ? r : null));
    if (found && !found.length) say(t('Nothing answered'));
    else if (found && found.every((f: FoundProp & { known?: string | null; moved?: boolean }) => f.known && !f.moved)) say(found.length === 1 ? t('{name} answered: already a device', { name: propName(found[0].name) }) : t('{n} props answered: all already devices', { n: found.length }));
  };
  const askDevice = async (d: Device) => {
    const r = await ask({ op: 'device-ask', device: d.id }, say);
    if (!r) return;
    say(r.held ? t('Held back: {name} was not asked', { name: d.name }) : r.answered ? (Number.isFinite(r.ms) ? t('{name} answered in {ms} ms', { name: d.name, ms: Math.round(r.ms) }) : t('{name} answered', { name: d.name })) : r.why ? t('{name} did not answer: {why}', { name: d.name, why: r.why }) : t('{name} did not answer in 1.5 s', { name: d.name }), !r.held && !r.answered);
  };
  const tryIt = async (d: Device, c: DeviceCommand, vals: Vals = {}) => {
    const r = await ask({ op: 'device-try', device: d.id, command: c.id, args: argsOf(c, vals) }, say);
    if (!r) return null;
    // (the host answers { sent: the monitor's entry, held, message: what it composed, text: the sentence when held })
    say(r.held ? r.text || t('Held back: nothing was sent') : t('Sent to {name}: {message}', { name: d.name, message: r.message || messageOf(c, vals) }));
    return { held: !!r.held, at: Date.now() };
  };
  const addCue = async (d: Device, c: DeviceCommand, vals: Vals = {}) => {
    const after = sel && sel.length ? sel[sel.length - 1] : null, args = argsOf(c, vals);
    // (numbered as a cue added from the toolbar is: the next number after the cue it follows, when that is a top-level cue)
    const ed = s.doc.settings.editing || {}, x0 = after && byId.get(after);
    const number = ed.autoNumber === false || (x0 && x0.parent) ? {} : nextNumber(list.cues, after, ed.numberStep, [...byId.values()].map((y) => y.cue.number));
    const r = await edit([{ op: 'cue.add', cue: { type: 'device', device: d.id, command: c.id, ...number, ...(Object.keys(args).length ? { args } : {}) }, ...(after ? { after } : { list: list.id }) }], 'add a device cue');
    if (r && !r.error) { const x = after && byId.get(after), name = sendName(d, c, vals); say(!x ? t('Added “{name}” at the end of the list', { name }) : x.cue.number ? t('Added “{name}” after cue {number}', { name, number: x.cue.number }) : t('Added “{name}” after “{other}”', { name, other: s.labels[after!] })); }
  };
  /** What a row's button does. The host names each action (core/rig/check.ts) and, for most, gives the command that
   *  does it (`cmd`); the few that need this window (a folder to choose, a cue to show, a device to select) are by id. */
  const act = (item: RigItem, a: RigAction, d: Device | null) => () => {
    const id = String(a.id || ''), c = a.cmd || null;
    if (id === 'ask') return d ? askDevice(d) : check();
    if (id === 'try') { const k = d && (d.commands || []).find((x) => x.id === ((c && c.command) || d.test)); return k ? tryIt(d, k) : say(t('It has no command that is safe to try'), true); }
    if (id === 'save') return saveVersion();                       // (an untitled show is asked where first, which is the window's to ask)
    if (id === 'select') return a.cue ? reveal(a.cue) : undefined;
    if (id === 'relink') return ec.app({ op: 'relink' });          // (asks for the folder, and says what it found)
    if (c && c.op === 'edit') return edit(c.ops || [], c.label).then((r) => { if (r && !r.error && id === 'make-device') { setPicked(item.patch ?? null); say(t('{name} is a device now', { name: String(item.label).split(':')[0] })); } });
    if (c) return ask(c, say);
    return say(t('“{label}” is not in this build', { label: a.label }), true);
  };

  // the rows, in the host's order, by group; Equipment is always there (it is where a device is added)
  const order: string[] = [];
  for (const it of items) { const k = groupKey(it.group); if (!order.includes(k)) order.push(k); }
  if (!order.includes('equipment')) { const at = order.findIndex((k) => ['connections', 'held', 'before'].includes(k)); order.splice(at < 0 ? order.length : at, 0, 'equipment'); }
  const groups = order.filter((k) => k !== 'before');
  const deviceItem = (d: Device): RigItem => items.find((it) => it.id === `device.${d.id}`)
    || { id: `device.${d.id}`, label: d.name, state: 'unknown', text: d.via !== 'midi' && !(d.host && d.port) ? t('no address yet') : t('not checked yet'), fix: d.via !== 'midi' && !(d.host && d.port) ? t('Give it an address.') : '', actions: [] };
  const deviceActions = (d: Device, it: RigItem): RowAction[] => {
    const given2: RowAction[] = (it.actions || []).map((a) => ({ id: a.id, label: a.label, run: act(it, a, d) }));
    if (given2.length || !editMode) return given2;
    const k = (d.commands || []).find((c) => c.id === d.test);
    const own: (RowAction | null)[] = [d.alive && d.alive.how === 'ask' ? { id: 'ask', label: t('Ask again'), run: () => askDevice(d) } : null, k ? { id: 'try', label: t('Try: {command}', { command: k.label }), run: () => tryIt(d, k) } : null];
    return own.filter((x): x is RowAction => !!x);
  };
  const found = rig.found;
  // what answered the last look, against the show as it is NOW (a prop added since is one of the show's devices, not one to add again)
  const foundNow = (f: FoundProp) => { const k = devices.find((d) => d.id === f.name || String(d.name).toLowerCase() === String(f.name).toLowerCase()) || devices.find((d) => d.host === f.host && Number(d.port) === Number(f.port)) || null;
    return { ...f, known: k ? k.id : null, moved: !!k && (k.host !== f.host || (f.port && Number(k.port) !== Number(f.port))), name: k ? k.name : f.name }; };
  const setChecks = (next: RigCheck[], label: string) => edit([{ op: 'show.set', path: 'settings.rig.checks', value: next }], label);
  const addCheck = (text: string) => { const line = String(text).trim(); if (!line) return; let k = checks.length + 1; while (checks.some((c) => c.id === `k${k}`)) k++; setChecks([...checks, { id: `k${k}`, text: line }], 'add a checklist line'); };
  const ticked = checks.filter((c) => ticks[c.id]).length;

  // ── what the page says first: ready or not, and what needs a person, problems before things to look at ──
  const rank = (st: RigState) => (st === 'problem' ? 0 : st === 'look' ? 1 : 2);
  const devState = (d: Device) => stateOf((live[d.id] || {}).state || deviceItem(d).state);
  const needy = (st: RigState) => st === 'problem' || st === 'look';
  // (the checklist's own lines are counted in the summary but listed in their group, not here: with one still to tick,
  // the page does not also say that nothing needs you)
  const needs: ({ it: RigItem; d: Device | null })[] = [
    ...items.filter((it) => !/^device\./.test(String(it.id)) && groupKey(it.group) !== 'before' && needy(stateOf(it.state))).map((it) => ({ it, d: null })),
    ...devices.filter((d) => needy(devState(d))).map((d) => ({ it: deviceItem(d), d })),
  ].sort((x, y) => rank(x.d ? devState(x.d) : stateOf(x.it.state)) - rank(y.d ? devState(y.d) : stateOf(y.it.state)));
  const nProblems = sum.problems ?? 0, nLook = sum.look ?? 0, nUnknown = sum.unknown ?? 0, total = sum.total ?? 0;
  const verdict: [RigState, string] = !total ? ['unknown', t('Nothing to check yet')] : nProblems ? ['problem', t('Not ready yet')] : nLook ? ['look', t('Nearly ready')] : ['ready', t('Ready for the show')];
  const counts = [nProblems ? tn(nProblems, '{n} problem', '{n} problems') : '', nLook ? t('{n} to look at', { n: nLook }) : '', nUnknown ? t('{n} can’t be checked from here', { n: nUnknown }) : '', total ? t('{n} of {total} ready', { n: sum.ready ?? 0, total }) : ''].filter(Boolean);

  /** A row of the host's (not a device), with its buttons; a row about the cues can open Check the show. */
  const itemRow = (it: RigItem, where?: string) => html`<${Row} key=${(where ? 'n:' : '') + it.id} item=${it} where=${where}
    onPick=${(it.actions || []).some((a) => a.id === 'select' && a.cue) ? () => reveal(it.actions!.find((a) => a.id === 'select')!.cue!) : null}
    actions=${[...(it.actions || []).map((a) => ({ id: a.id, label: a.label, run: act(it, a, null), disabled: !editMode && (a.id === 'relink' || !!(a.cmd && a.cmd.op === 'edit')), title: !editMode && (a.id === 'relink' || (a.cmd && a.cmd.op === 'edit')) ? t('Show mode: switch to Edit to change the show') : '' })),
      ...(it.id === 'show.cues' && openCheck ? [{ id: 'show-check', label: t('Check the cues'), run: openCheck, title: t('Every cue, target, loop and trigger, without playing anything') }] : [])]} />`;
  /** What a device is and where it is: its kind and its address. */
  const whatIs = (d: Device) => html`${d.kind ? t(d.kind) : t('device')} · <span class="mono">${d.via === 'midi' ? t('MIDI out') : d.host ? `${d.host}${d.port ? `:${d.port}` : ''}` : t('no address')}</span>`;
  const deviceRow = (d: Device, where?: string) => { const it = deviceItem(d), lv: DeviceNow = live[d.id] || {}; const warns = (lv.reports || []).filter((r) => r.warn);
    return html`<${Row} key=${(where ? 'n:' : '') + d.id} item=${{ ...it, state: lv.state || it.state, text: it.text || lv.text }} where=${where} selected=${!where && picked === d.id} onPick=${() => setPicked(picked === d.id && !where ? null : d.id)} pendingDot=${!where && !!unsaved(d.id)}
      meta=${where ? null : whatIs(d)} actions=${deviceActions(d, it)} extra=${[...(where ? [] : (lv.reports || []).filter((r) => !r.warn && given(r.value) && (r.key === 'fw' || r.key === 'signal')).map((r) => html`<span class="rt dim" key=${r.key}>${inSentence(t(r.label))} ${r.value}${r.unit ? ` ${r.unit}` : ''}</span>`)), ...warns.map((r) => html`<span class="rwarn" key=${r.key}><${Mark} state="look" />${t(r.label)} ${r.value}${r.unit ? ` ${r.unit}` : ''}</span>`)]} />`; };
  const added = (id: string) => { setPicked(id); setNaming(id); };
  const heard = rig.senders || [];
  const offered = (found || []).map(foundNow).filter((f) => !f.known || f.moved);

  return html`<div class=${cx('rig', device && 'editing')} data-rig>
    <div class="rig-list">
      <div class="rig-head" data-rig-verdict=${verdict[0]}>
        <${Mark} state=${verdict[0]} big />
        <div class="rv"><h2>${verdict[1]}</h2>
          <div class="rsum" data-rig-summary title=${sum.text || ''}>${counts.length ? counts.join(' · ') : t('Add a sound, a device or a line to check before the show')}${sum.at ? html`<span class="dim" title=${hhmmss(sum.at)}> · ${t('checked {time}', { time: relTime(sum.at) })}</span>` : null}</div></div>
        <button class="btn small" data-rig-check onClick=${check} title=${t('Ask every device and look at every file and output again')}>${t('Check everything')}</button>
      </div>
      ${needs.length ? html`<div class="rig-group needs" data-rig-group="needs">
        <div class="rig-gl"><span>${t('Needs you')}</span><span class="dim num">${needs.length}</span></div>
        ${needs.map((n) => (n.d ? deviceRow(n.d, groupLabel('equipment')) : itemRow(n.it, groupLabel(groupKey(n.it.group)))))}
      </div>` : total && !nProblems && !nLook ? html`<div class="rig-allgood" data-rig-allgood><${Mark} state="ready" /> ${t('Nothing needs you.')}</div>` : null}
      ${groups.map((g) => { const rest = items.filter((it) => groupKey(it.group) === g && !/^device\./.test(String(it.id)) && !needy(stateOf(it.state)));
        const moved = items.filter((it) => groupKey(it.group) === g && !/^device\./.test(String(it.id)) && needy(stateOf(it.state))).length;
        if (g !== 'equipment' && !rest.length) return null;
        return html`<div class="rig-group" key=${g} data-rig-group=${g}>
        <div class="rig-gl"><span>${groupLabel(g)}</span>${g !== 'equipment' ? html`<span class="dim num">${moved ? t('{n} needs you', { n: moved }) : t('all ready')}</span>` : null}<span class="grow"></span>
          ${g === 'equipment' ? html`<button class="btn small" data-rig-scan disabled=${!editMode || looking || rig.scanning} onClick=${scan} title=${editMode ? t('Say hello to kit props on this network; what answers is listed below') : t('Show mode: nothing is looked for')}>${looking || rig.scanning ? t('Looking…') : t('Look for props')}</button>
            ${editMode && devices.length ? html`<${AddDevice} s=${s} info=${info} scan=${scan} onAdded=${added} />` : null}` : null}</div>
        ${g === 'equipment' ? html`
          ${devices.map((d) => deviceRow(d))}
          ${!devices.length ? html`<div class="rig-none" data-rig-none>
            <p>${t('No devices yet. A device is a piece of equipment this show talks to: a lighting desk, a projector, a prop.')}</p>
            ${editMode ? html`<div class="row-flex"><${AddDevice} s=${s} info=${info} scan=${scan} onAdded=${added} /></div>` : null}</div>` : null}` : null}
        ${rest.map((it) => itemRow(it))}
      </div>`; })}
      ${offered.length || heard.length || (found && !found.length) ? html`<div class="rig-group" data-rig-group="found">
        <div class="rig-gl"><span>${t('Found on the network')}</span></div>
        <div class="rig-explain">${offered.length || (found && !found.length) ? t('Props that answered Look for props.') : ''} ${heard.length ? t('Something sending to this computer that is not one of the show’s devices.') : ''} ${t('Nothing here is in the show until you add it.')}</div>
        ${offered.map((f) => (f.moved ? html`<div class="rig-found" key=${f.name + f.host}><${Mark} state="look" /><span class="grow">${rich(t('{name} is now at {address}', { name: f.name }), { address: html`<span class="mono">${f.host}</span>` })}</span>
              <button class="btn small" disabled=${!editMode} onClick=${() => edit([{ op: 'device.set', id: f.known!, props: { host: f.host, ...(f.port ? { port: f.port } : {}) } }], `${f.name}: new address`)}>${t('Use this address')}</button></div>`
            : html`<div class="rig-found" key=${f.name + f.host}><${Mark} state="ready" /><span class="grow">${rich(t('{name} answered at {address}', { name: f.name }), { address: html`<span class="mono">${f.host}</span>` })}${f.fw ? html` <span class="dim">· ${t('firmware {version}', { version: f.fw })}</span>` : null}</span>
              <button class="btn small" disabled=${!editMode} onClick=${async () => { const taken = takenIds(s), id = /^[a-z][a-z0-9_]{0,31}$/.test(f.name) && !taken.has(f.name) ? f.name : idFrom(f.name, taken), name = propName(f.name); const r = await edit([{ op: 'device.add', device: { id, name, model: f.kind === 'switch' ? 'ec-prop-switch' : 'ec-prop-light', host: f.host, ...(f.port ? { port: f.port } : {}) } }], `add ${name}`); if (r && !r.error) setPicked(id); }}>${t('Add it')}</button></div>`))}
        ${found && !found.length ? html`<div class="rig-found dim"><${Mark} state="unknown" /><span class="grow">${t('No prop answered')}</span></div>` : null}
        ${heard.map((x) => { const m: { address?: string; every?: number | null } = (x.messages || [])[0] || {};
          return html`<div class="rig-found" key=${x.address + x.port}><${Mark} state="unknown" /><span class="grow">${rich(m.every ? t('{who} sends {what} every {secs} s', { secs: Math.round(m.every * 10) / 10 }) : x.count ? t('{who} sends {what} ({n} so far)', { n: x.count }) : t('{who} sends {what}'), { who: html`<span class="mono">${x.address}</span>`, what: html`<span class="mono">${m.address || t('messages')}</span>` })}</span>
            <button class="btn small" disabled=${!editMode} onClick=${async () => { const name = `Device at ${x.address}`, id = idFrom(name, takenIds(s)); const r = await edit([{ op: 'device.add', device: { id, name, host: x.address, ...(x.port ? { port: x.port } : {}), alive: { how: 'heartbeat', ...(m.address ? { hears: m.address } : {}), within: 5 } } }], 'a device from what was heard'); if (r && !r.error) added(id); }}>${t('Make it a device')}</button></div>`; })}
      </div>` : null}
      ${checks.length || editMode ? html`<div class="rig-group" data-rig-group="before">
        <div class="rig-gl"><span>${groupLabel('before')}</span>${checks.length ? html`<span class="dim num">${t('{n} of {total} done', { n: ticked, total: checks.length })}</span>` : null}<span class="grow"></span>
          ${checks.length ? html`<button class="btn small" data-rig-again disabled=${!ticked} onClick=${() => ask({ op: 'rig-ticks-clear' }, say)} title=${t('Clear every tick')}>${t('Start again')}</button>` : null}</div>
        ${checks.map((c) => html`<div class=${cx('rig-check', ticks[c.id] && 'done')} key=${c.id} data-rig-tick=${c.id}>
          <button class="tick" role="checkbox" aria-checked=${ticks[c.id] ? 'true' : 'false'} title=${ticks[c.id] ? t('Untick') : t('Tick when done')} onClick=${() => ask({ op: 'rig-tick', id: c.id, on: !ticks[c.id] }, say)}>${ticks[c.id] ? '☑' : '☐'}</button>
          ${editMode ? html`<${TextBox} value=${c.text} onCommit=${(v: string) => (String(v).trim() ? setChecks(checks.map((x) => (x.id === c.id ? { ...x, text: String(v).trim() } : x)), 'checklist line') : setChecks(checks.filter((x) => x.id !== c.id), 'remove a checklist line'))} />
            <button class="btn ghost small icon" title=${t('Remove this line')} onClick=${() => setChecks(checks.filter((x) => x.id !== c.id), 'remove a checklist line')}>×</button>` : html`<span class="ct">${c.text}</span>`}
        </div>`)}
        ${editMode ? html`<div class="rig-check new"><span class="tick dim">+</span><${TextBox} value="" placeholder=${checks.length ? t('Add a line') : t('Add a line: “Fresh batteries in both lanterns”')} onCommit=${addCheck} /></div>` : null}
      </div>` : null}
    </div>
    ${device ? html`<${DeviceEditor} key=${device.id} d=${device} live=${live[device.id] || {}} s=${s} info=${info} byId=${byId} editMode=${editMode} say=${say} naming=${naming === device.id} named=${() => setNaming(null)} unsaved=${unsaved(device.id)}
      tryIt=${tryIt} addCue=${addCue} askDevice=${askDevice} close=${() => setPicked(null)} renamed=${(id: string) => setPicked(id)} openDrawer=${openDrawer} openFirmware=${() => setFirmware(device.id)} />` : null}
    ${firmware && devices.some((d) => d.id === firmware) ? html`<${Firmware} d=${devices.find((d) => d.id === firmware)} s=${s} info=${info} say=${say} close=${() => setFirmware(null)} openDrawer=${openDrawer} />` : null}
  </div>`;
}

// ── the device editor ────────────────────────────────────────────────────────
const TEMPLATE_FOR: Record<string, string> = { osc: '/address', text: 'TEXT', hex: '00', midi: 'note 60 100' };

/** A parameter as its tooltip says it: its name, its limits, its help (a device's own words: the show's). */
function paramTitle(p: DeviceParam) {
  const name = p.label || p.key, limits = p.kind === 'number' && (p.min !== undefined || p.max !== undefined) ? t('{name} ({min} to {max})', { name, min: String(p.min ?? '…'), max: String(p.max ?? '…') }) : name;
  return p.help ? `${limits}: ${p.help}` : limits;
}
/** One control for a parameter's value, by its kind, with its name before it. What is typed is this view's until
 *  Try or +cue sends it; a parameter with a default shows it as its value (what is sent when nothing is typed). */
function ParamBox({ p, value, onChange }: { p: DeviceParam; value: unknown; onChange: (value: string) => void }) {
  const title = paramTitle(p);
  const box = p.kind === 'enum'
    ? html`<select class="pv" title=${title} value=${String(given(value) ? value : p.default ?? '')} onChange=${(ev: Event) => onChange((ev.target as HTMLSelectElement).value)}>${(p.options || []).map((o) => html`<option value=${String(o)}>${String(o)}</option>`)}</select>`
    : html`<${TextBox} mono value=${given(value) ? value : p.default ?? ''} placeholder=${p.default === undefined ? p.label || p.key : ''} style=${p.kind === 'number' ? 'width:50px' : 'width:110px'} onCommit=${onChange} />`;
  return html`<label class="pb" title=${title}><span class="pl">${p.label || p.key}</span>${box}</label>`;
}

function DeviceEditor({ d, live, s, info, byId, editMode, say, naming, named, unsaved, tryIt, addCue, askDevice, close, renamed, openDrawer, openFirmware }: { d: Device; live: DeviceNow; s: State; info: Info; byId: CueIndex; editMode: boolean; say: Say; renamed: (id: string) => void;
  naming: boolean; named: () => void; unsaved: Unsaved | null; tryIt: (d: Device, c: DeviceCommand, vals?: Vals) => Promise<{ held: boolean; at: number } | null>; addCue: (d: Device, c: DeviceCommand, vals?: Vals) => unknown;
  askDevice: (d: Device) => unknown; close: () => void; openDrawer: (drawer: string) => void; openFirmware: () => void }) {
  const R: DeviceTables = info.rig || {};
  const [vals, setVals] = useState<Record<string, Vals>>({});             // { commandId: { key: value } }: typed, not yet sent
  const [openCmd, setOpenCmd] = useState<string | null>(null);     // the command whose own settings are open
  const [more, setMore] = useState(false);
  const [sure, setSure] = useState(false);
  const [aliveHow, setAliveHow] = useState<'ask' | null>(null);   // "Ask it" chosen, its message not typed yet
  const [tried, setTried] = useState<{ id: string; held: boolean; at: number } | null>(null);         // { id, held, at }: the last Try from here
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => { if (naming) setTimeout(() => { const el = root.current && root.current.querySelector<HTMLInputElement>('[data-rig-name] input'); if (el) { el.focus(); el.select(); } named(); }, 30); }, [naming]);
  const via = d.via || 'osc', network = via !== 'midi';
  const set = (props: DeviceChange, label?: string) => edit([{ op: 'device.set', id: d.id, props }], label || d.name);
  const changed = (key: string) => (unsaved && unsaved.fields ? (unsaved.fields.find((f) => f.field === key) || null) : null);
  const lab = (key: string, text: string) => { const c = changed(key); return html`<label title=${helpOf(((R.fields || []).find((f) => f.key === key) || {}).help)}>${text}${c ? html`<${Was} was=${c.from} onBack=${() => set({ [key]: c.rawFrom === undefined ? null : c.rawFrom }, 'put back')} />` : null}</label>`; };
  const field = (key: string): TableField => (R.fields || []).find((f) => f.key === key) || { key, label: key };
  const model = d.model ? (info.devices || []).find((m) => m.id === d.model) : undefined;
  const held = heldOf(s, d), running = s.engine.active.length > 0;
  const alive: DeviceAlive = d.alive || { how: 'none' }, how = aliveHow || alive.how || 'none';
  const AL = Object.fromEntries((R.aliveFields || []).map((f) => [f.key, f]));
  const howLabels: Record<string, string> = (AL.how && AL.how.labels) || { none: 'It cannot be asked', ask: 'Ask it', heartbeat: 'It says so by itself' };     // (the table's English: drawn through t)
  const setAlive = (next: DeviceAlive) => { setAliveHow(null); set({ alive: next }, 'is it there'); };
  const pickHow = (h: string) => {
    if (h === 'none') return setAlive({ how: 'none' });
    if (h === 'heartbeat') return setAlive({ how: 'heartbeat', within: 5 });
    // asking needs the message it answers to: a model's is known; otherwise it waits to be typed
    const said: Partial<DeviceAlive> | undefined = model && model.alive;
    const send = alive.send || (said && said.send) || (model && model.answers && model.test) || '';
    if (send) return setAlive({ how: 'ask', send, ...(said && said.reply ? { reply: said.reply } : {}), every: 2 });
    return setAliveHow('ask');
  };
  const commands = d.commands || [];
  const setCommands = (next: DeviceCommand[], label: string) => set({ commands: next, ...(d.test && !next.some((c) => c.id === d.test) ? { test: null } : {}) }, label);
  const usedBy = (commandId: string) => { let n = 0; for (const x of byId.values()) if (x.cue.type === 'device' && x.cue.device === d.id && x.cue.command === commandId) n++; return n; };
  const setCommand = (id: string, change: CommandChange, label?: string) => setCommands(commands.map((c) => {
    if (c.id !== id) return c;
    const next: CommandChange = { ...c, ...change };
    if (change.template !== undefined) {
      // a parameter for every {key} in the message, and none it does not use (the show refuses anything else)
      const holes = [...new Set(holesOf(next.template))];
      next.params = holes.map((k): DeviceParam => (c.params || []).find((p) => p.key === k) || { key: k, label: k, kind: 'text', default: '' });
      if (next.fade && !next.params.some((p) => p.key === next.fade && p.kind === 'number')) delete next.fade;
    }
    for (const k of Object.keys(next) as (keyof CommandChange)[]) if (next[k] === null) delete next[k];
    return next as DeviceCommand;
  }), label || 'command');
  const setParam = (c: DeviceCommand, key: string, change: ParamChange) => setCommand(c.id, { params: c.params.map((p) => {
    if (p.key !== key) return p;
    const n: ParamChange = { ...p, ...change };
    if (change.kind === 'number') { n.default = Number.isFinite(Number(p.default)) && p.default !== '' ? Number(p.default) : 0; delete n.options; }
    if (change.kind === 'enum') { n.options = [String(given(p.default) ? p.default : 'one')]; n.default = n.options[0]; delete n.min; delete n.max; }
    if (change.kind === 'text') { n.default = String(p.default ?? ''); delete n.options; delete n.min; delete n.max; }
    if (n.kind === 'number') for (const k of ['default', 'min', 'max'] as const) { if (n[k] === '' || n[k] === null || (n[k] !== undefined && !Number.isFinite(Number(n[k])))) { if (k === 'default') n[k] = 0; else delete n[k]; } else if (n[k] !== undefined) n[k] = Number(n[k]); }
    if (n.kind === 'enum' && !n.options!.includes(String(n.default))) n.default = n.options![0];
    return n as DeviceParam;
  }), ...(change.kind && change.kind !== 'number' && c.fade === key ? { fade: null } : {}) }, 'parameter');
  const addCommand = async () => {
    let id = 'command'; for (let k = 2; commands.some((c) => c.id === id); k++) id = `command_${k}`;
    const r = await setCommands([...commands, { id, label: 'New command', template: TEMPLATE_FOR[via] || '/address', params: [] }], 'add a command');
    if (r && !r.error) setOpenCmd(id);
  };
  const rename = (c: DeviceCommand, label: string) => {
    // a command made here and not yet used by a cue takes its id from its name (cues name a command by its id, for life)
    const fresh = /^command(_\d+)?$/.test(c.id) && !usedBy(c.id) && String(label).trim();
    const id = fresh ? idFrom(label, new Set(commands.filter((x) => x.id !== c.id).map((x) => x.id))) : c.id;
    setCommands(commands.map((x) => (x.id === c.id ? { ...x, id, label: String(label).trim() || x.label } : x)), 'command name');
    if (id !== c.id) { setOpenCmd(id); if (d.test === c.id) set({ test: id }); }
  };
  const tryState = (c: DeviceCommand) => {
    if (network && !(d.host && d.port)) return { off: true, why: t('Give it an address first') };
    if (!editMode && c.id !== d.test) return { off: true, why: t('Show mode: only the command marked safe to try can be sent during a show') };
    if (!editMode && running) return { off: true, why: t('Show mode: not while a cue is running') };
    return { off: false, why: held ? t('Held back: {what} is off for rehearsal, so nothing will be sent', { what: overrideLabel(held) }) : t('Send it once, now: {message}', { message: messageOf(c, vals[c.id]) }) };
  };
  const kit = /^ec-prop/.test(String(d.model || '')) || d.kind === 'prop';
  const tryWord = t('Try'), plusCue = t('+cue');                       // i18n: verb, a button: send this command once, now; "+cue": add a cue that sends it
  const safeWord = t('safe');                                         // i18n: short: a badge on a command that is safe to try at any time
  const heldWord = t('held'), sendsWord = t('sends');                 // i18n: before a command's message: it "sends" this (or it is "held" back)
  const defaultWord = t('default'), anyWord = t('any');               // i18n: short: a parameter's default value; "any": no limit (a placeholder)
  const removeWord = t('Remove');                                     // i18n: verb, a button
  const st = stateOf(live.state);
  const reports = (live.reports || []).filter((r) => given(r.value));

  return html`<div class="rig-editor" ref=${root} data-rig-editor=${d.id}>
    <div class="re-head">
      <button class="btn ghost small back" onClick=${close}>‹ ${t('The rig')}</button>
      <div class="nm" data-rig-name title=${d.name}>${editMode ? html`<${TextBox} value=${d.name} placeholder=${t('Its name')} onCommit=${(v: string) => { if (!String(v).trim()) return; edit([{ op: 'device.set', id: d.id, ref: 'renamed', props: { name: String(v).trim() } }], 'device name').then((r) => { const id = r && r.refs && r.refs.renamed; if (id && id !== d.id) renamed(id); }); }} />` : html`<b>${d.name}</b>`}</div>
      ${editMode ? html`<select class="kind" title=${helpOf(field('kind').help)} value=${d.kind || 'other'} onChange=${(ev: Event) => set({ kind: (ev.target as HTMLSelectElement).value }, 'kind')}>${(R.kinds || [d.kind || 'other']).map((k) => html`<option value=${k}>${t(k)}</option>`)}</select>` : html`<span class="badge">${t(d.kind || 'other')}</span>`}
      <button class="btn ghost small icon x" onClick=${close} title=${t('Close')}>×</button>
    </div>
    <div class="re-body">
      <div class="re-id mono" title=${t('Its id, which cues use')}>${d.id}${model ? html`<span class="dim"> · ${t('started from {model}', { model: model.label.split(' (')[0] })}</span>` : null}${unsaved ? html`<span class="dim"> · </span><span class="unsaved-dot"></span><span class="dim"> ${unsaved.kind === 'device-added' ? t('new, not saved') : t('not saved')}</span>` : null}</div>

      ${editMode ? html`<div class="rig-f">${lab('via', t('Spoken to by'))}<select value=${via} onChange=${(ev: Event) => { const v = (ev.target as HTMLSelectElement).value as Device['via']; return set(v === 'midi' ? { via: 'midi', host: null, port: null, alive: { how: 'none' } } : { via: v }, 'spoken to by'); }}>
          ${(R.vias || ['osc', 'text', 'hex', 'midi']).map((v: string) => html`<option value=${v}>${(field('via').labels || {})[v] ? t((field('via').labels || {})[v]) : v}</option>`)}</select></div>` : null}
      <div class="rig-f">${lab('host', t('Address'))}${!network ? html`<span class="dim">${t('The show’s MIDI output')}</span>`
        : editMode ? html`<div class="addr"><${TextBox} mono value=${d.host || ''} placeholder="10.0.0.42" onCommit=${(v: string) => set({ host: String(v).trim() || null }, 'address')} /><span class="dim">:</span>
            <${TextBox} mono value=${d.port || ''} placeholder=${t('port')} style="width:64px" onCommit=${(v: string) => (String(v).trim() === '' ? set({ port: null }, 'port') : Number.isInteger(Number(v)) && Number(v) > 0 && Number(v) < 65536 ? set({ port: Number(v) }, 'port') : say(t('A port is a number from 1 to 65535'), true))} />
            <select style="width:64px" value=${d.protocol || 'udp'} onChange=${(ev: Event) => set({ protocol: (ev.target as HTMLSelectElement).value as Device['protocol'] }, 'protocol')}><option value="udp">udp</option><option value="tcp">tcp</option></select></div>`
          : html`<span class="mono">${d.host && d.port ? `${d.host} : ${d.port}  ${d.protocol || 'udp'}` : t('no address yet')}</span>`}</div>
      <div class="rig-f top">${lab('alive', t('Is it there'))}<div class="alive">
        ${editMode ? html`<select value=${how} disabled=${!network} onChange=${(ev: Event) => pickHow((ev.target as HTMLSelectElement).value)}>${['none', 'ask', 'heartbeat'].map((h) => html`<option value=${h}>${t(howLabels[h])}</option>`)}</select>` : html`<span>${how === 'ask' ? t('{how}, every {secs} s', { how: t(howLabels[how]), secs: alive.every || 2 }) : t(howLabels[how])}</span>`}
        ${editMode ? html`<div class="alive-more">
          ${how === 'ask' ? html`<span class="dim">${t('with')}</span><${TextBox} mono value=${alive.send || ''} placeholder=${via === 'osc' ? '/ping' : t('its message')} style="flex:1;min-width:70px" onCommit=${(v: string) => String(v).trim() && setAlive({ how: 'ask', every: 2, ...(alive.how === 'ask' ? alive : {}), send: String(v).trim() })} />
              <span class="dim">${t('every')}</span><${TextBox} mono value=${alive.every || 2} style="width:40px" onCommit=${(v: string) => alive.how === 'ask' && setAlive({ ...alive, every: Math.max(1, Math.min(30, Number(v) || 2)) })} /><span class="dim">s</span>`
            : how === 'heartbeat' ? html`<span class="dim">${t('it sends')}</span><${TextBox} mono value=${alive.hears || ''} placeholder=${t('anything')} style="flex:1;min-width:70px" onCommit=${(v: string) => { const { hears, ...rest } = alive; setAlive({ ...rest, ...(String(v).trim() ? { hears: String(v).trim() } : {}) }); }} />
              <span class="dim">${t('within')}</span><${TextBox} mono value=${alive.within || 5} style="width:40px" onCommit=${(v: string) => setAlive({ ...alive, within: Math.max(1, Math.min(600, Number(v) || 5)) })} /><span class="dim">s</span>`
            : html`<span class="dim">${network ? t('Press Try and look') : t('MIDI cannot be asked')}</span>`}
        </div>${aliveHow === 'ask' ? html`<div class="dim hint">${t('The message it answers, from its manual')}</div>` : how === 'heartbeat' ? html`<div class="dim hint">${t('Opens the input port')}</div>` : null}` : null}
      </div></div>
      <div class="re-state" data-rig-state=${st}><${Mark} state=${st} /><span class="grow">${live.text || (st === 'unknown' ? (how === 'none' ? t('Cannot be told from here') : t('Not checked yet')) : word(st))}${held ? html` <span class="dim">· ${t('held back')}</span>` : null}</span>
        ${how === 'ask' && alive.how === 'ask' ? html`<button class="btn small" onClick=${() => askDevice(d)}>${t('Ask again')}</button>` : null}</div>
      ${reports.length ? html`<div class="re-reports">${reports.map((r) => html`<span key=${r.key} class=${cx(r.warn && 'warn')}>${r.warn ? html`<${Mark} state="look" />` : null}${t(r.label)} <b class="mono">${r.value}${r.unit ? ` ${r.unit}` : ''}</b></span>`)}</div>` : null}

      <div class="rig-gl"><span>${t('Commands')}</span><span class="dim num">${commands.length || ''}</span><span class="grow"></span></div>
      ${held ? html`<div class="re-note" data-rig-held>${t('Held back: {what} is off. Try sends nothing.', { what: overrideLabel(held) })}</div>` : null}
      ${!editMode ? html`<div class="re-note">${d.test && commands.some((c) => c.id === d.test) ? t('Show mode: only “{name}” can be tried, while nothing runs.', { name: commands.find((c) => c.id === d.test)!.label }) : t('Show mode: nothing can be tried.')}</div>` : null}
      ${!commands.length ? html`<div class="dim re-none">${t('No commands yet')}</div>` : null}
      ${commands.map((c) => { const v = vals[c.id] || {}, ts = tryState(c), msg = messageOf(c, v), open = openCmd === c.id && editMode; const ch = (key: string, value: string) => setVals({ ...vals, [c.id]: { ...v, [key]: value } });
        return html`<div class=${cx('rig-cmd', open && 'open')} key=${c.id} data-rig-cmd=${c.id}>
          <div class="c1">
            <span class="cl" title=${`${c.label}${c.notes ? `: ${c.notes}` : ''}`}>${c.label}${d.test === c.id ? html`<span class="safe" title=${t('Safe to try at any time')}>${safeWord}</span>` : null}</span>
            <div class="cp">${(c.params || []).map((p) => html`<${ParamBox} key=${p.key} p=${p} value=${v[p.key]} onChange=${(x: string) => ch(p.key, x)} />`)}</div>
            <div class="cb">
              <button class="btn small" data-rig-try=${c.id} disabled=${ts.off} title=${ts.why} onClick=${async () => { const r = await tryIt(d, c, v); if (r) setTried({ id: c.id, ...r }); }}>${tryWord}</button>
              ${editMode ? html`<button class="btn small" data-rig-cue=${c.id} title=${t('Add a cue that sends this')} onClick=${() => addCue(d, c, v)}>${plusCue}</button>
                <button class=${cx('btn ghost small icon', open && 'on')} data-rig-cmd-edit=${c.id} title=${t('Edit this command')} onClick=${() => setOpenCmd(open ? null : c.id)}>✎</button>` : null}
            </div>
          </div>
          <div class="cm mono" title=${msg}><span class="dim">${held ? heldWord : sendsWord}</span> ${msg}${tried && tried.id === c.id ? html`<span class="dim"> · ${tried.held ? t('held back, not sent {time}', { time: hhmmss(tried.at) }) : t('sent {time}', { time: hhmmss(tried.at) })}</span>` : null}</div>
          ${open ? html`<div class="ce">
            <div class="rig-f"><label>${t('Name')}</label><${TextBox} value=${c.label} onCommit=${(x: string) => rename(c, x)} /></div>
            <div class="rig-f"><label title=${helpOf(((R.commandFields || []).find((f) => f.key === 'template') || {}).help)}>${t('Message')}</label><${TextBox} mono value=${c.template} onCommit=${(x: string) => String(x).trim() && setCommand(c.id, { template: String(x).trim() }, 'message')} /></div>
            ${(c.params || []).map((p) => html`<div class="rig-f top" key=${p.key}><label class="mono" title=${t('A value a cue fills in')}>{${p.key}}</label><div class="pe">
              <${TextBox} value=${p.label || ''} placeholder=${t('Its name')} onCommit=${(x: string) => setParam(c, p.key, { label: String(x).trim() || p.key })} />
              <select style="width:86px" value=${p.kind || 'text'} onChange=${(ev: Event) => setParam(c, p.key, { kind: (ev.target as HTMLSelectElement).value as DeviceParam['kind'] })}><option value="number">${t('number')}</option><option value="text">${t('text')}</option><option value="enum">${t('one of')}</option></select>
              ${p.kind === 'enum' ? html`<${TextBox} value=${(p.options || []).join(', ')} placeholder=${t('steady, breathe')} onCommit=${(x: string) => { const o = String(x).split(',').map((y) => y.trim()).filter(Boolean); if (o.length) setParam(c, p.key, { options: o }); }} />`
                : html`<span class="dim pl">${defaultWord}</span><${TextBox} mono value=${p.default ?? ''} placeholder=${t('none')} style="width:64px" onCommit=${(x: string) => setParam(c, p.key, { default: x })} />`}
              ${p.kind === 'number' ? html`<span class="dim pl">${t('from')}</span><${TextBox} mono value=${p.min ?? ''} placeholder=${anyWord} style="width:48px" onCommit=${(x: string) => setParam(c, p.key, { min: x })} /><span class="dim pl">${t('to')}</span><${TextBox} mono value=${p.max ?? ''} placeholder=${anyWord} style="width:48px" onCommit=${(x: string) => setParam(c, p.key, { max: x })} />` : null}
              ${p.kind === 'enum' ? html`<span class="dim pl">${defaultWord}</span><select style="width:110px" title=${t('Default')} value=${String(p.default ?? '')} onChange=${(ev: Event) => setParam(c, p.key, { default: (ev.target as HTMLSelectElement).value })}>${(p.options || []).map((o) => html`<option value=${String(o)}>${String(o)}</option>`)}</select>` : null}
            </div></div>`)}
            ${(c.params || []).some((p) => p.kind === 'number') ? html`<div class="rig-f"><label title=${helpOf(((R.commandFields || []).find((f) => f.key === 'fade') || {}).help)}>${t('Can fade')}</label><select value=${c.fade || ''} onChange=${(ev: Event) => setCommand(c.id, { fade: (ev.target as HTMLSelectElement).value || null }, 'fades')}><option value="">${t('nothing')}</option>${c.params.filter((p) => p.kind === 'number').map((p) => html`<option value=${p.key}>${p.label || p.key}</option>`)}</select></div>` : null}
            <div class="row-flex"><span class="dim grow mono" title=${t('Its id')}>${c.id}${usedBy(c.id) ? ` · ${tn(usedBy(c.id), 'used by {n} cue', 'used by {n} cues')}` : ''}</span>
              <button class="btn small" disabled=${d.test === c.id} title=${t('Can be tried in Show mode')} onClick=${() => set({ test: c.id }, 'safe to try')}>${d.test === c.id ? t('Safe to try') : t('Mark safe to try')}</button>
              <button class="btn small danger" onClick=${() => { setOpenCmd(null); setCommands(commands.filter((x) => x.id !== c.id), 'remove a command'); }}>${removeWord}</button></div>
          </div>` : null}
        </div>`; })}
      ${editMode ? html`<div><button class="btn small" data-rig-add-cmd disabled=${commands.length >= 64} onClick=${addCommand}>${t('Add a command')}</button></div>` : null}

      ${live.lastOut || live.lastIn ? html`<button class="re-last mono" title=${t('Open the monitor')} onClick=${() => openDrawer('monitor')}>
        ${live.lastOut ? html`<div><span class="dim">→</span> ${live.lastOut}</div>` : null}${live.lastIn ? html`<div><span class="dim">←</span> ${live.lastIn}</div>` : null}</button>` : null}

      <div class="rig-f top">${lab('notes', t('Notes'))}${editMode ? html`<${TextBox} area value=${d.notes || ''} placeholder=${t('Where it is, what powers it')} onCommit=${(v: string) => set({ notes: String(v).trim() || null }, 'notes')} />` : html`<span class="notes">${d.notes || ''}</span>`}</div>

      ${editMode ? html`<button class="more" onClick=${() => setMore(!more)}>${more ? '▾' : '▸'} ${t('More')}</button>` : null}
      ${editMode && more ? html`
        <div class="rig-f">${lab('needed', t('The show needs it'))}<div class="row-flex"><button class=${cx('switch', d.needed !== false && 'on')} onClick=${() => set({ needed: d.needed === false }, 'needed')}></button><span class="dim">${d.needed !== false ? t('Missing is a problem') : t('Missing is only a warning')}</span></div></div>
        <div class="rig-f">${lab('test', t('Safe to try'))}<select value=${d.test || ''} onChange=${(ev: Event) => set({ test: (ev.target as HTMLSelectElement).value || null }, 'safe to try')}><option value="">${t('no command')}</option>${commands.map((c) => html`<option value=${c.id}>${c.label}</option>`)}</select></div>
        ${network ? html`<div class="rig-f">${lab('resend', t('Send again'))}<div class="row-flex"><${TextBox} mono value=${d.resend || 0} style="width:48px" onCommit=${(v: string) => set({ resend: Math.max(0, Math.min(5, Math.round(Number(v) || 0))) || null }, 'send again')} /><span class="dim" title=${helpOf(field('resend').help)}>${t('times')}</span></div></div>
          <div class="rig-f">${lab('listenPort', t('Answers on port'))}<div class="row-flex"><${TextBox} mono value=${d.listenPort || ''} placeholder=${t('the sender’s')} style="width:96px" onCommit=${(v: string) => (String(v).trim() === '' ? set({ listenPort: null }) : Number.isInteger(Number(v)) && Number(v) > 0 && Number(v) < 65536 ? set({ listenPort: Number(v) }, 'answers on port') : say(t('A port is a number from 1 to 65535'), true))} /><span class="dim">${t('on this computer')}</span></div></div>` : null}
        ${(d.reports || []).length ? html`<div class="rig-f top"><label title=${helpOf(field('reports').help)}>${t('It reports')}</label><div class="dim rep">${d.reports!.map((r) => html`<div key=${r.key}>${rich(t('{name}: argument {n} of {message}', { name: r.label, n: r.arg || 0 }), { message: html`<span class="mono">${r.from}</span>` })}${r.unit ? t(', in {unit}', { unit: r.unit }) : ''}${r.warnBelow !== undefined ? t(', to look at below {value}', { value: r.warnBelow }) : ''}${r.warnAbove !== undefined ? t(', to look at above {value}', { value: r.warnAbove }) : ''}</div>`)}</div></div>` : null}` : null}
    </div>
    ${editMode ? html`<div class="re-foot">
      ${kit ? html`<button class="btn small" data-rig-firmware onClick=${openFirmware} title=${t('ESP32 firmware from the kit, for review')}>${t('Write firmware…')}</button>` : null}
      <span class="grow"></span>
      <button class=${cx('btn small danger', sure && 'standby')} data-rig-remove onClick=${() => { if (!sure) { setSure(true); setTimeout(() => setSure(false), 3000); return; } edit([{ op: 'device.remove', id: d.id }], `remove ${d.name}`); }} title=${t('Cues that use it break. Undo brings it back.')}>${sure ? t('Sure? Remove') : removeWord}</button>
    </div>` : null}
  </div>`;
}

// ── Write firmware… ──────────────────────────────────────────────────────────
// The form is the kit's own table of what may be set (core/kit/kit.ts `OPTIONS`, given by ec.init()): each option's
// label, choices, default and help are the kit's. Only what an empty box means is said here. The light's own look is
// not in the form (it is three colours and an effect: the assistant's make_prop_files takes it, and so does config.h).
const kitEmpty = (key: string) => (({ ssid: t('typed into secrets.h'), address: t('from the router') } as Record<string, string>)[key] || '');
const kitFields = (info: Info): KitOption[] => ((info.kit && info.kit.options) || []).filter((f) => f && f.key && f.kind !== 'look');
function Firmware({ d, s, info, say, close, openDrawer }: { d: Device; s: State; info: Info; say: Say; close: () => void; openDrawer: (drawer: string) => void }) {
  const fields = kitFields(info);
  const [o, setO] = useState<Record<string, unknown>>(() => ({ sketch: d.model === 'ec-prop-switch' ? 'switch' : 'light' }));
  const val = (f: KitOption) => (o[f.key] !== undefined ? o[f.key] : f.default);
  const sketch = o.sketch;
  const shown = fields.filter((f) => !f.only || f.only === sketch);
  const write = async () => {
    const options: Record<string, unknown> = {};
    for (const f of shown) { const v = val(f); if (!given(v)) continue; if (f.kind === 'integer') { if (!Number.isInteger(Number(v))) { say(t('{name} is a whole number', { name: t(f.label) }), true); return; } options[f.key] = Number(v); } else options[f.key] = v; }
    const r = await ask({ op: 'prop-files', device: d.id, options }, say);
    if (!r) return;
    close(); openDrawer('assistant');
    say(tn((r.files || []).length, '{n} file to review: nothing is written until you accept', '{n} files to review: nothing is written until you accept'));
  };
  return html`<div class="scrim" onMouseDown=${(ev: MouseEvent) => { if (ev.target === ev.currentTarget) close(); }}><div class="sheet rig-fw" data-rig-fw>
    <h2>${t('Firmware for {name}', { name: d.name })}</h2>
    <p>${rich(t('Written to {folder} with the steps, after you review it.'), { folder: html`<span class="mono">props/${d.id}/</span>` })} <b>${t('Never yet run on a board:')}</b> ${t('a first draft.')}</p>
    ${s.show.untitled ? html`<div class="problem warning">${t('Save the show to a folder first.')}</div>` : null}
    <div class="fw-form">${shown.map((f) => html`<div class="rig-f" key=${f.key} title=${helpOf(f.help)} data-rig-fw-field=${f.key}><label>${f.label ? t(f.label) : f.key}</label>
      ${f.kind === 'enum' ? html`<select value=${String(val(f))} onChange=${(ev: Event) => setO({ ...o, [f.key]: (ev.target as HTMLSelectElement).value })}>${(f.options || []).map((x: string) => html`<option value=${x}>${(f.labels || {})[x] ? t((f.labels || {})[x]) : x}</option>`)}</select>`
        : html`<${TextBox} mono value=${val(f) ?? ''} placeholder=${f.key === 'pin' ? (/c3/i.test(String(o.board || '')) ? '4' : '5') : kitEmpty(f.key)} onCommit=${(v: string) => setO({ ...o, [f.key]: String(v).trim() })} />`}</div>`)}</div>
    <p class="dim">${rich(t('The Wi-Fi password goes in {file}, never in the show.'), { file: html`<span class="mono">secrets.h</span>` })}</p>
    <div class="acts"><button class="btn" onClick=${close}>${t('Cancel')}</button><button class="btn primary" data-rig-fw-write disabled=${s.show.untitled} onClick=${write}>${t('Review the files')}</button></div>
  </div></div>`;
}

// ── the Device cue, in the inspector ─────────────────────────────────────────
/** Whether a Device cue's field has nothing to say for the command chosen (Fade to and Duration, for a command with no value that fades). */
export function deviceCueHides(f: { key: string }, cues: Cue[], s: State) {
  if (!['fadeTo', 'duration', 'curve'].includes(f.key)) return false;
  return !cues.every((c) => { const d = devicesOf(s).find((x) => x.id === c.device), k = d && (d.commands || []).find((x) => x.id === c.command); return !!(k && k.fade); });
}
/** Device, Command, and one control for each of the command's parameters: the three fields a Device cue is made of. */
export function DeviceCueField({ f, cues, s, pending }: { f: { key: string; kind: string; label: string; help?: string }; cues: Cue[]; s: State; pending: Pending }) {
  const first = cues[0], ids = cues.map((c) => c.id), devices = devicesOf(s);
  const same = (key: keyof Cue) => cues.every((c) => JSON.stringify(c[key]) === JSON.stringify(first[key]));
  const d = same('device') ? devices.find((x) => x.id === first.device) : null;
  const k = d && same('command') ? (d.commands || []).find((x) => x.id === first.command) : null;
  const changed = cues.map((c): [Cue, PendingField | undefined] => [c, pending.cues.get(c.id) && pending.cues.get(c.id)!.fields.get(f.key)]).filter((x): x is [Cue, PendingField] => !!x[1]);
  const back = () => edit(changed.map(([c, p]) => ({ op: 'cue.set', id: c.id, props: { [f.key]: p.rawFrom === undefined ? null : p.rawFrom } })), 'put back');
  let control;
  if (f.kind === 'device') {
    control = html`<select value=${same('device') ? first.device || '' : ''} onChange=${(ev: Event) => { const v = (ev.target as HTMLSelectElement).value, nd = devices.find((x) => x.id === v); setCue(ids, { device: v || null, command: nd && nd.commands[0] ? nd.commands[0].id : null, args: null, fadeTo: null }, 'device'); }}>
      <option value="">${!devices.length ? t('No devices: add one on the Rig') : same('device') ? t('— choose —') : t('(mixed)')}</option>
      ${first.device && same('device') && !d ? html`<option value=${first.device}>${t('{name} (gone)', { name: first.device })}</option>` : null}
      ${devices.map((x) => html`<option value=${x.id}>${x.name}</option>`)}</select>`;
  } else if (f.kind === 'command') {
    control = html`<select value=${k ? k.id : same('command') && d ? first.command || '' : ''} disabled=${!d} onChange=${(ev: Event) => setCue(ids, { command: (ev.target as HTMLSelectElement).value || null, args: null, fadeTo: null }, 'command')}>
      <option value="">${!d ? t('Choose the device first') : (d.commands || []).length ? t('— choose —') : t('{name} has no commands yet', { name: d.name })}</option>
      ${d && first.command && same('command') && !k ? html`<option value=${first.command}>${t('{name} (gone)', { name: first.command })}</option>` : null}
      ${d ? (d.commands || []).map((x) => html`<option value=${x.id}>${x.label}</option>`) : null}</select>`;
  } else {
    const args: Vals = same('args') && first.args && typeof first.args === 'object' ? first.args : {};
    const setArg = (key: string, v: unknown, p: DeviceParam) => { const next = { ...args }; if (!given(v)) delete next[key]; else next[key] = p.kind === 'number' && Number.isFinite(Number(v)) ? Number(v) : String(v); setCue(ids, { args: Object.keys(next).length ? next : null }, (p.label || key).toLowerCase()); };
    control = !k ? html`<span class="dim">${d ? t('Choose a command') : t('Choose a device and a command')}</span>`
      : !same('args') ? html`<span class="dim">${t('Mixed: select one cue')}</span>`
        : !(k.params || []).length ? html`<span class="dim">${t('No values')}</span>`
          : html`<div class="rig-args">${k.params.map((p) => html`<div class="arg" key=${p.key} title=${paramTitle(p)}>
              <span class="al">${k.fade === p.key && first.fadeTo !== undefined && first.fadeTo !== null ? t('{name}: from', { name: p.label || p.key }) : p.label || p.key}</span>
              ${p.kind === 'enum' ? html`<select value=${String(given(args[p.key]) ? args[p.key] : p.default ?? '')} onChange=${(ev: Event) => setArg(p.key, (ev.target as HTMLSelectElement).value, p)}>${(p.options || []).map((o) => html`<option value=${String(o)}>${String(o)}</option>`)}</select>`
                : html`<${TextBox} mono value=${given(args[p.key]) ? args[p.key] : p.default ?? ''} onCommit=${(v: string) => setArg(p.key, v, p)} />`}</div>`)}
            <div class="sends mono" title=${t('What it sends')}><span class="dim">${t('sends')}</span> ${messageOf(k, args)}</div></div>`;
  }
  const label = f.kind === 'args' ? t('Values') : t(f.label);
  return html`<div data-field=${f.key} class=${cx('field', changed.length && 'pending', f.kind === 'args' && 'wide top')} title=${helpOf(f.help)}><label>${label}${changed.length ? html`<${Was} was=${changed.length === 1 ? changed[0][1].from : t('several values')} onBack=${back} />` : null}</label>${control}</div>`;
}

/** The view switch's words for the Rig (the title bar), kept here so the page and its tab agree. */
export const rigTitle = () => keys(t('What the show needs, and whether it is ready (⇧⌘R)'));
