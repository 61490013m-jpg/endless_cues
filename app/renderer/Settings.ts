// Settings: everything that is set once and left, kept out of the operator's way. The show's settings are
// part of the show file (and so are versioned and undoable); this computer's (the output device, the
// assistant's sign-in) are not.
import { html, useState, useEffect, useRef, ec, cmd, edit, cx, composing, keys, KEY_ACTIONS, FIXED_KEYS, comboOf, keysOf, comboLabel, t, tn, language } from './lib.js';
import { Qirx, qirxState } from './Qirx.js';
import { TextBox } from './Inspector.js';
import { OutputsSettings, EffectsSettings } from './Routing.js';
import { BusKinds, Ducking } from './Kinds.js';
import { LightPane } from './Lights.js';
import { TriggersPane, TimecodeCard } from './Triggers.js';
import { askForReport } from './Report.js';
import { useUpdate, UpdateLine } from './Update.js';
import type { State, Info, Reply, KeyOver } from './lib.js';
import type { ComponentChildren } from 'preact';
import type { Settings as ShowSettings, Bus, Patch, Destination, ShowCommands, Passcode, Modules } from '../../core/show/types';

type Say = (text: string, bad?: boolean) => void;
/** An event from a control, with the control it came from. */
type On<T extends EventTarget> = Event & { target: T };
/** What every pane is given (each takes what it needs of it). */
interface PaneProps { s: State; info: Info; say: Say; refreshInfo: () => unknown; review?: () => void; section: string; setSection: (section: string) => void }

const set = (path: string, value: unknown, label?: string) => edit([{ op: 'show.set', path, value }], label || path.split('.').pop());
/** An output that can be held back (host.ts OVERRIDES), as Settings names it. */
export const overrideLabel = (o: { id: string; label: string }) => (({ osc: t('OSC out'), midi: t('MIDI out'), timecode: t('Timecode out'), dmx: t('DMX out') } as Record<string, string>)[o.id] || o.label);

function Row({ title, help, children }: { title: string; help?: string; children?: ComponentChildren }) {
  return html`<div class="setting"><div class="txt"><b>${title}</b>${help ? html`<span>${help}</span>` : null}</div><div class="ctl">${children}</div></div>`;
}
/** A translated string with html in its {slots}: the words are the translation's, the slots are filled in where it put them. */
const rich = (text: string, slots: Record<string, unknown>) => text.split(/(\{\w+\})/).map((p) => { const k = /^\{(\w+)\}$/.exec(p); return k && k[1] in slots ? slots[k[1]] : p; });
const Switch = ({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) => html`<button class=${cx('switch', on && 'on')} onClick=${() => onChange(!on)}></button>`;
const Num = ({ value, onCommit, unit, width = 80 }: { value: unknown; onCommit: (n: number) => void; unit?: string; width?: number }) => html`<div class="row-flex"><${TextBox} mono style=${`width:${width}px`} value=${value} onCommit=${(v: string) => { const n = Number(v); if (Number.isFinite(n)) onCommit(n); }} />${unit ? html`<span class="dim">${unit}</span>` : null}</div>`;

function ShowPane({ s, info }: { s: State; info: Info }) {
  const lists = s.doc.lists;
  const showWord = t('Show');      // i18n: verb, a button: show this cue list in the window
  return html`<h2>${t('Show')}</h2><p class="lede">${t('Saved in the show file.')}</p>
    <${Row} title=${t('Title')}><${TextBox} value=${s.doc.title} onCommit=${(v: string) => set('title', v || 'Untitled show')} /><//>
    <${Row} title=${t('Notes')}><${TextBox} area value=${s.doc.notes} onCommit=${(v: string) => set('notes', v)} /><//>
    <${Row} title=${t('Show folder')} help=${s.show.dir || t('Not saved yet. Versions and media need a folder.')}>
      ${s.show.dir ? html`<button class="btn" onClick=${() => ec.app({ op: 'reveal' })}>${info.platform === 'darwin' ? t('Show in Finder') : t('Show in folder')}</button>` : html`<button class="btn primary" onClick=${() => ec.app({ op: 'save-as' })}>${t('Save the show…')}</button>`}<//>
    <${Script} s=${s} />
    ${s.show.dir ? html`<${UnusedMedia} s=${s} info=${info} />` : null}
    <${Building} s=${s} info=${info} />
    <div class="setting" style="grid-template-columns:1fr"><div class="txt"><b>${t('Cue lists')}</b><span>${t('Choose one in the title bar. A cart is a grid of buttons.')}</span></div>
      <div class="tablelike" style="margin-top:8px">
        ${lists.map((l) => html`<div class="tr" style="grid-template-columns:1fr 190px 70px 80px 30px" key=${l.id} data-list=${l.name}>
          <${TextBox} value=${l.name} onCommit=${(v: string) => { if (v && v !== l.name) edit([{ op: 'list.rename', id: l.id, name: v }], 'rename list'); }} />
          <span class="row-flex">${l.cart ? html`<span class="dim">${t('cart')}</span>
              <${Num} value=${l.cart.rows} width=${34} onCommit=${(v: number) => edit([{ op: 'list.cart', id: l.id, rows: Math.round(v), columns: l.cart!.columns }], 'cart size')} /><span class="dim">×</span>
              <${Num} value=${l.cart.columns} width=${34} onCommit=${(v: number) => edit([{ op: 'list.cart', id: l.id, rows: l.cart!.rows, columns: Math.round(v) }], 'cart size')} />
              <button class="btn ghost small" onClick=${() => edit([{ op: 'list.cart', id: l.id, rows: null }], 'cart to list')}>${t('as a list')}</button>`
            : html`<button class="btn ghost small" title=${t('Draw it as a grid of buttons')} onClick=${() => edit([{ op: 'list.cart', id: l.id, rows: 4, columns: 4 }], 'list to cart')}>${t('make it a cart')}</button>`}</span>
          <span class="dim">${tn(l.cues.length, '{n} cue', '{n} cues')}</span>
          ${s.engine.listName === l.name ? html`<span class="dim">${l.cart ? t('showing') : t('being run')}</span>` : l.cart ? html`<span class="dim" title=${t('Choose it in the title bar')}>${t('title bar')}</span>` : html`<button class="btn small" onClick=${() => cmd({ op: 'list', name: l.name })}>${showWord}</button>`}
          <button class="btn ghost small icon" disabled=${lists.length <= 1} title=${l.cues.length ? keys(tn(l.cues.length, 'Remove the list and its {n} cue (⌘Z undoes)', 'Remove the list and its {n} cues (⌘Z undoes)')) : t('Remove the list')} onClick=${() => edit([{ op: 'list.remove', id: l.id }], 'remove list')}>×</button></div>`)}
        <div class="row-flex"><button class="btn small" onClick=${() => edit([{ op: 'list.add', name: '' }], 'add list')}>${t('Add a list')}</button>
          <button class="btn small" title=${t('A grid of buttons, up to 15 × 15. The playhead stays put.')} onClick=${() => { let n = 1, name: string; do { name = n === 1 ? 'Cart' : `Cart ${n}`; n++; } while (lists.some((x) => x.name === name)); edit([{ op: 'list.add', name, cart: { rows: 4, columns: 4 } }], 'add cart'); }}>${t('Add a cart')}</button></div>
      </div></div>`;
}

/** The show's script: a text file in the show folder whose "@cue 12 Thunder" lines mark where each cue is called
 *  (core/rig/script.ts). The Rig page and Check say which marks have no cue. */
function Script({ s }: { s: State }) {
  const file = (s.doc.settings.rig && s.doc.settings.rig.script) || '';
  const choose = () => ec.app({ op: 'choose-script' });      // (a file outside the show folder is refused by the app, in a dialog)
  return html`<${Row} title=${t('The show’s script')} help=${file ? t('Its “@cue 12 Thunder” marks are compared with the cues: the Rig page and Check say which have none.') : t('A text file in the show folder, with a line “@cue 12 Thunder” where each cue is called.')}>
    <div class="row-flex" data-script=${file}>${file ? html`<span class="mono">${file}</span>` : null}
      <button class="btn small" disabled=${!s.show.dir} title=${s.show.dir ? '' : t('Save the show to a folder first: the script is a file in it.')} onClick=${choose}>${file ? t('Change…') : t('Choose…')}</button>
      ${file ? html`<button class="btn ghost small" onClick=${() => set('settings.rig.script', '', 'no script')}>${t('None')}</button>` : null}</div><//>`;
}

/** How the list behaves while the show is built: numbering, the playhead and the selection, and the cue templates. */
function Building({ s, info }: { s: State; info: Info }) {
  const ed: Partial<ShowSettings['editing']> = s.doc.settings.editing || {}, tpls = Object.entries(s.doc.settings.templates || {}).filter(([ty, v]) => info.types[ty] && v && typeof v === 'object');
  const labelOf = (ty: string, k: string) => { const f = [...info.types[ty].fields, ...info.common].find((x) => x.key === k); return f ? t(f.label) : k; };
  return html`<${Row} title=${t('Number new cues')} help=${t('The next number after the cue before, counting by the step.')}>
      <div class="row-flex"><${Switch} on=${ed.autoNumber !== false} onChange=${(on: boolean) => set('settings.editing.autoNumber', on, 'number new cues')} />
        ${ed.autoNumber !== false ? html`<span class="dim">${t('counting by')}</span><${Num} value=${ed.numberStep ?? 1} width=${54} onCommit=${(v: number) => { if (v > 0) set('settings.editing.numberStep', v, 'numbering step'); }} />` : null}</div><//>
    <${Row} title=${t('Lock the playhead to the selection')} help=${t('On: selecting a cue stands it by. Off: they move apart.')}>
      <${Switch} on=${ed.lockPlayhead !== false} onChange=${(on: boolean) => set('settings.editing.lockPlayhead', on, 'lock the playhead to the selection')} /><//>
    <${Row} title=${t('Long sounds go on the Music bus')} help=${t('A sound of 30 s or more, added with no bus chosen.')}>
      <${Switch} on=${!!ed.longSoundsToMusic} onChange=${(on: boolean) => set('settings.editing.longSoundsToMusic', on, 'long sounds go on the Music bus')} /><//>
    <div class="setting" style="grid-template-columns:1fr"><div class="txt"><b>${t('Cue templates')}</b><span>${t('Make one with “Start like this one” in a cue’s inspector.')}</span></div>
      ${tpls.length ? html`<div class="tablelike" style="margin-top:8px">${tpls.map(([ty, v]) => html`<div class="tr" style="grid-template-columns:110px 1fr 30px" key=${ty}>
        <span>${info.types[ty].glyph} ${t(info.types[ty].label)}</span>
        <span class="dim" style="white-space:normal">${Object.entries(v).map(([k, x]) => `${labelOf(ty, k)}: ${typeof x === 'object' ? '…' : k === 'bus' ? ((s.doc.settings.audio.buses || []).find((b) => b.id === x) || { name: x }).name : x}`).join(' · ') || t('nothing set')}</span>
        <button class="btn ghost small icon" title=${t('Clear the template')} onClick=${() => cmd({ op: 'template', type: ty, clear: true })}>×</button></div>`)}</div>`
        : html`<div class="dim" style="margin-top:6px">${t('None yet: new cues start plain.')}</div>`}</div>`;
}

/** Sounds left in the media folder that no cue plays any more (a file that was replaced): said, and cleared on request. */
function UnusedMedia({ s, info }: { s: State; info: Info }) {
  const [files, setFiles] = useState<{ bytes: number }[] | null>(null);
  const look = () => window.ec.cmd({ op: 'media-unused' }).then((r: Reply) => setFiles((r && r.files) || []));
  useEffect(() => { look(); }, [s.rev, s.show.dirty]);
  if (!files || !files.length) return null;
  const mb = files.reduce((n, f) => n + f.bytes, 0) / 1e6;
  const size = mb < 10 ? mb.toFixed(1) : String(Math.round(mb));
  return html`<${Row} title=${t('Media no cue uses')} help=${tn(files.length, '{n} sound, {mb} MB. Older versions may still use them.', '{n} sounds, {mb} MB. Older versions may still use them.', { mb: size })}>
    <button class="btn" onClick=${async () => { await window.ec.cmd({ op: 'media-clean' }); look(); }}>${info.platform === 'darwin' ? t('Move to the Trash') : t('Move to the Recycle Bin')}</button><//>`;
}

function GoPane({ s }: { s: State }) {
  const g = s.doc.settings.go;
  return html`<h3 class="subhead">${t('GO and safety')}</h3>
    <${Row} title=${t('Double-GO protection')} help=${t('A second GO this soon is ignored. 0: off.')}>
      <${Num} value=${g.doubleGoProtection} unit="s" onCommit=${(v: number) => set('settings.go.doubleGoProtection', Math.max(0, v))} /><//>
    <${Row} title=${t('Panic fade')} help=${t('Esc fades out over this. Esc again stops dead.')}>
      <${Num} value=${g.panicFade} unit="s" onCommit=${(v: number) => set('settings.go.panicFade', Math.max(0, v))} /><//>
    <${Row} title=${t('Timed backups')} help=${t('Unsaved work too, in Versions ▸ Backups. 0: off.')}>
      <${Num} value=${(s.doc.settings.backup || {}).minutes ?? 5} unit=${t('min')} onCommit=${(v: number) => set('settings.backup.minutes', Math.max(0, Math.round(v)))} />
      <${Num} value=${(s.doc.settings.backup || {}).keep ?? 30} unit=${t('kept')} onCommit=${(v: number) => set('settings.backup.keep', Math.max(1, Math.round(v)))} /><//>
    <div class="setting" style="grid-template-columns:1fr"><div class="txt"><b>${t('Hold back outputs')}</b><span>${t('What is held back is not sent; the monitor shows it. This computer only.')}</span></div>
      <div class="row-flex" style="margin-top:8px">${(s.overrides || []).map((o) => html`<label class="row-flex" data-override=${o.id}><${Switch} on=${o.on} onChange=${(on: boolean) => cmd({ op: 'override', what: o.id, on })} /><span>${overrideLabel(o)}</span></label>`)}</div></div>
    <${Row} title=${t('Light cues are stops')} help=${t('Off: GO skips Light cues. This computer only.')}>
      <${Switch} on=${!s.engine.skipLights} onChange=${(on: boolean) => cmd({ op: 'lights', on })} /><//>`;
}

/** A bus as the mixer has it: the show's, and whether this device has its outputs. */
type MixerBus = Bus & { noOutput?: boolean };

/** A few words under the engine's switch: what it is, and what is happening to it. */
function engineHelp(e: State['mixer']['engine']) {
  if (e.wanted === 'native' && e.failed) return t('The native engine failed ({why}). Web Audio plays until the app is opened again.', { why: e.failed });
  if (e.pending) return e.pending === 'native' ? t('Native takes over when nothing is playing.') : t('Web Audio takes over when nothing is playing.');
  return t('Native plays from its own program, with lower latency; not yet proven on a show. A change waits until nothing is playing. This computer’s.');
}

function AudioPane({ s, info }: { s: State; info: Info }) {
  const a = s.doc.settings.audio, m = s.mixer;
  const buses = a.buses;
  const save = (next: Bus[], label: string) => set('settings.audio.buses', next, label);
  const addBus = () => { let n = buses.length + 1, id: string; do { id = `bus${n++}`; } while (buses.some((b) => b.id === id)); save([...buses, { id, name: `Bus ${buses.length + 1}`, db: 0, kind: 'effects' }], 'add bus'); };
  const pairs = (b: Bus) => { const n = Math.max(1, Math.floor(m.outputs / 2), Math.ceil(((b.out || 1) + 1) / 2)); return Array.from({ length: n }, (_, k) => 2 * k + 1); };
  const lost: MixerBus[] = m.buses.filter((b: MixerBus) => b.noOutput);
  const mon = m.monitor || { on: false, out: 3, db: -12 };
  return html`<h2>${t('Audio')}</h2><p class="lede">${t('Each Audio cue plays on a bus. The device is this computer’s.')}</p>
    <${Row} title=${t('Output device')} help=${m.deviceOk ? '' : t('That output could not be used.')}>
      <div><select value=${m.device} onChange=${(e: On<HTMLSelectElement>) => cmd({ op: 'device', id: e.target.value })}>${m.devices.map((d) => html`<option value=${d.id}>${d.label}</option>`)}</select>
        <div class="dim" style="font-size:11.5px;margin-top:4px">${tn(m.outputs, '{n} output', '{n} outputs')}${s.midi && s.midi.test ? ` · ${t('test run, no device open')}` : ''}</div></div><//>
    <${Row} title=${t('Audio engine')} help=${engineHelp(m.engine)}>
      <select data-audio-engine value=${m.engine.wanted} onChange=${(e: On<HTMLSelectElement>) => cmd({ op: 'audio-engine', engine: e.target.value })}>
        <option value="webaudio">${t('Web Audio (default)')}</option><option value="native">${t('Native (experimental)')}</option></select><//>
    ${m.fallback ? html`<div class="problem" style="margin-bottom:10px">${t('{name} is gone. Playing on the default output until it returns.', { name: m.fallback.label })}</div>` : null}
    ${lost.map((b) => html`<div class="problem" style="margin-bottom:10px">${t('{name} goes to outputs {from}–{to}; this device has {n}. It is silent until it has them.', { name: b.name, from: b.out!, to: b.out! + 1, n: m.outputs })}</div>`)}
    <${Row} title=${t('Safety limiter')} help=${t('Catches peaks above −0.3 dBFS at the end of the chain.')}>
      <${Switch} on=${a.limiter !== false} onChange=${(on: boolean) => set('settings.audio.limiter', on)} /><//>
    <${Row} title=${t('Level limits')} help=${t('For cues and fades, not the faders. The minimum is silence.')}>
      <div class="row-flex" data-limits><span class="dim">${t('min')}</span><${Num} value=${m.levels.min} unit="dB" width=${54} onCommit=${(v: number) => set('settings.audio.levels.min', Math.max(-60, Math.min(m.levels.max - 1, v)), 'minimum level')} />
        <span class="dim">${t('max')}</span><${Num} value=${m.levels.max} unit="dB" width=${54} onCommit=${(v: number) => set('settings.audio.levels.max', Math.max(m.levels.min + 1, Math.min(24, v)), 'maximum level')} /></div><//>
    <${Row} title=${t('Monitor feed')} help=${mon.on && !mon.live ? t('No output {n} on this device: the feed is off.', { n: mon.out }) : t('Outputs 1–2 in mono, on one more output.')}>
      <div class="row-flex" data-monitor><${Switch} on=${!!mon.on} onChange=${(on: boolean) => set('settings.audio.monitor.on', on, 'monitor feed')} />
        ${mon.on ? html`<select value=${mon.out} onChange=${(e: On<HTMLSelectElement>) => set('settings.audio.monitor.out', Number(e.target.value), 'monitor output')}>${Array.from({ length: Math.max(m.outputs, mon.out) - 2 }, (_, k) => k + 3).map((o) => html`<option value=${o}>${o > m.outputs ? t('Output {n} (not on this device)', { n: o }) : t('Output {n}', { n: o })}</option>`)}${m.outputs < 3 && mon.out < 3 ? html`<option value=${mon.out}>${t('Output {n}', { n: 3 })}</option>` : null}</select>
          <${Num} value=${mon.db} unit="dB" width=${54} onCommit=${(v: number) => set('settings.audio.monitor.db', Math.max(-60, Math.min(12, v)), 'monitor level')} />
          <div class="fader" style="width:70px;pointer-events:none" title=${t('Monitor level')}><div class="meter"><i style=${`width:${Math.max(0, Math.min(100, (mon.peak + 60) / 60 * 100))}%`}></i></div></div>` : null}</div><//>
    <div class="setting" style="grid-template-columns:1fr"><div class="txt"><b>${t('Buses')}</b><span>${t('A cue on a removed bus plays on the first bus.')}</span></div>
      <div class="tablelike" style="margin-top:8px">
        ${buses.map((b, i) => html`<div class="tr" style="grid-template-columns:1fr 90px 90px 150px 30px" key=${b.id}>
          <${TextBox} value=${b.name} onCommit=${(v: string) => save(buses.map((x, j) => (j === i ? { ...x, name: v || x.name } : x)), 'rename bus')} />
          <span class="dim mono">${b.id}</span>
          <${Num} value=${b.db} unit="dB" width=${54} onCommit=${(v: number) => save(buses.map((x, j) => (j === i ? { ...x, db: v } : x)), 'bus level')} />
          <select data-bus-out=${b.id} title=${t('Its output pair')} value=${b.out || 1} onChange=${(e: On<HTMLSelectElement>) => save(buses.map((x, j) => (j === i ? { ...x, out: Number(e.target.value) > 1 ? Number(e.target.value) : undefined } : x)), `${b.name} outputs`)}>
            ${pairs(b).map((o) => html`<option value=${o}>${o + 1 > m.outputs ? t('Outputs {from}–{to} (not on this device)', { from: o, to: o + 1 }) : t('Outputs {from}–{to}', { from: o, to: o + 1 })}</option>`)}</select>
          <button class="btn ghost small icon" disabled=${buses.length <= 1} title=${t('Remove this bus')} onClick=${() => save(buses.filter((_, j) => j !== i), 'remove bus')}>×</button></div>`)}
        <div><button class="btn small" onClick=${addBus}>${t('Add a bus')}</button></div>
      </div></div>
    <${BusKinds} s=${s} info=${info} />
    <${Row} title=${t('Sort new sounds by kind')} help=${t('New sounds are listened to and put on a bus; you confirm.')}>
      <button class=${cx('switch', a.sortNew === true && 'on')} data-sort-new onClick=${() => set('settings.audio.sortNew', a.sortNew !== true, 'sort new sounds by kind')}></button><//>
    <${Ducking} s=${s} info=${info} />
    <${OutputsSettings} s=${s} />
    <${EffectsSettings} s=${s} />`;
}

/** The stage: the output window Video, Text and Camera cues are drawn in. Which display is this computer's; its size and corners are the show's. */
function VideoPane({ s }: { s: State }) {
  const st = s.stage || { displays: [], cameras: [] };
  const v: NonNullable<ShowSettings['video']> = (s.doc.settings.video) || {};
  const SQUARE = [[0, 0], [1, 0], [1, 1], [0, 1]], NAMES = [t('Top left'), t('Top right'), t('Bottom right'), t('Bottom left')];
  const pin: number[][] = Array.isArray(v.pin) && v.pin.length === 4 ? v.pin : SQUARE;
  const setPin = (i: number, k: number, pct: number) => { const next = pin.map((c) => [...c]); next[i][k] = Math.round(pct * 10) / 1000; set('settings.video.pin', next.every((c, j) => c[0] === SQUARE[j][0] && c[1] === SQUARE[j][1]) ? undefined : next, 'corner pin'); };
  const chosen = st.open ? st.where : st.waiting ? st.waiting.display : st.chosen;
  const others = st.displays.filter((d) => !d.operator);
  const openOn = (display: string) => cmd({ op: 'stage-open', display });
  const state = st.test ? t('Test run: drawn offscreen.')
    : st.waiting ? (st.waiting.label ? t('Waiting for {name} to be connected.', { name: st.waiting.label }) : t('Waiting for its display to be connected.'))
    : st.open ? (st.where === 'window' ? t('Open in a window.') : t('Open on {name}.', { name: st.label || '' }))
    : t('Closed: cues play their sound and show nothing.');
  return html`<h2>${t('Video')}</h2><p class="lede">${t('Where Video, Text and Camera cues are drawn.')}</p>
    <${Row} title=${t('The stage')} help=${state}>
      <div class="row-flex" style="flex-wrap:wrap">
        <select data-stage-display value=${chosen || 'window'} onChange=${(e: On<HTMLSelectElement>) => cmd({ op: 'stage-choose', display: e.target.value })}>
          <option value="window">${t('In a window (on this screen)')}</option>
          ${others.map((d) => html`<option value=${d.id}>${d.label} — ${d.width} × ${d.height}</option>`)}
          ${st.waiting && !others.some((d) => d.id === st.waiting!.display) ? html`<option value=${st.waiting.display}>${t('{name} (not connected)', { name: st.waiting.label || t('The display chosen') })}</option>` : null}
        </select>
        ${st.open || st.waiting ? html`<button class="btn" data-stage-close onClick=${() => cmd({ op: 'stage-close' })}>${t('Close the stage')}</button>` : html`<button class="btn primary" data-stage-open onClick=${() => openOn(chosen || 'window')}>${t('Open the stage')}</button>`}
      </div><//>
    ${!st.test && !others.length ? html`<div class="dim" style="font-size:12px;margin:-4px 0 12px">${t('No second display. “In a window” opens an ordinary window.')}</div>` : null}
    <${Row} title=${t('Test pattern')} help=${t('For focus and the corner pin.')}>
      <${Switch} on=${!!st.pattern} onChange=${(on: boolean) => cmd({ op: 'stage-pattern', on })} /><//>
    <${Row} title=${t('Blackout')} help=${keys(t('The stage goes black; sound goes on (⇧⌘B).'))}>
      <${Switch} on=${!!st.blackout} onChange=${(on: boolean) => cmd({ op: 'stage-blackout', on })} /><//>
    <${Row} title=${t('Stage size')} help=${t('Cue positions are in these pixels, scaled to fit.')}>
      <div class="row-flex"><${Num} value=${st.width || 1920} width=${64} onCommit=${(n: number) => set('settings.video.width', Math.round(n), 'stage width')} /><span class="dim">×</span><${Num} value=${st.height || 1080} width=${64} onCommit=${(n: number) => set('settings.video.height', Math.round(n), 'stage height')} /><span class="dim">px</span></div><//>
    <div class="setting" style="grid-template-columns:1fr"><div class="txt"><b>${t('Corner pin')}</b><span>${t('With the test pattern on, move each corner to the screen’s.')}</span></div>
      <div class="tablelike" style="margin-top:8px">
        ${pin.map((c, i) => html`<div class="tr" style="grid-template-columns:120px 150px 150px" key=${i}>
          <span>${NAMES[i]}</span>
          <div class="row-flex"><span class="dim">${t('across')}</span><${Num} value=${Math.round(c[0] * 1000) / 10} unit="%" width=${58} onCommit=${(n: number) => setPin(i, 0, n)} /></div>
          <div class="row-flex"><span class="dim">${t('down')}</span><${Num} value=${Math.round(c[1] * 1000) / 10} unit="%" width=${58} onCommit=${(n: number) => setPin(i, 1, n)} /></div></div>`)}
        <div class="row-flex"><button class="btn small" disabled=${!v.pin} onClick=${() => set('settings.video.pin', undefined, 'corner pin')}>${t('Square the corners')}</button>
          ${v.pin && !st.pin ? html`<span class="dim">${t('Not used: these corners cross or line up.')}</span>` : null}</div>
      </div></div>`;
}

/** The monitor: every OSC and MIDI message in and out, as it happens, and a line to send one by hand. */
/** One message in or out, as the monitor lists it (the host's network hub). */
interface MonitorEntry { n: number; at: number; dir: 'in' | 'out'; who?: string; text: string; ok?: boolean; why?: string; label?: string; unused?: boolean; types?: string; beat?: boolean; note?: string; held?: boolean }

/** An OSC message's type tags, as the monitor shows them after it: "i f" (an int, then a float). */
const TYPE_NAMES: Record<string, string> = { i: 'int', f: 'float', s: 'string', b: 'blob', h: 'int64', d: 'double', T: 'true', F: 'false', N: 'nil', I: 'impulse', t: 'timetag', c: 'char', r: 'colour', m: 'MIDI' };

/** What a message can be sent to, in one list: the show's devices on the network (the Rig's), then the patches of
 *  shows made before there were devices. */
export const sendables = (s: State): { id: string; name: string }[] => [
  ...((s.doc.settings.rig && s.doc.settings.rig.devices) || []).filter((d) => d.via !== 'midi').map((d) => ({ id: d.id, name: d.name })),
  ...s.doc.settings.network.patches.map((p) => ({ id: p.id, name: p.name }))];

export function Monitor({ s, tall }: { s: State; tall?: boolean }) {
  const [entries, setEntries] = useState<MonitorEntry[]>([]);
  const [paused, setPaused] = useState(false);
  const [dir, setDir] = useState('all');
  const [beats, setBeats] = useState(false);
  const [text, setText] = useState('');
  const [to, setTo] = useState('');
  const [unseen, setUnseen] = useState(0);
  const since = useRef(0), box = useRef<HTMLDivElement>(null), atEnd = useRef(true);
  useEffect(() => {
    if (paused) return undefined;
    let alive = true;
    const pull = async () => { const r: Reply = await window.ec.cmd({ op: 'net-monitor', since: since.current, beats }); if (!alive || !r || !r.entries || !r.entries.length) return; since.current = r.entries[r.entries.length - 1].n; setEntries((old) => [...old, ...r.entries].slice(-300)); if (!atEnd.current) setUnseen((n) => n + r.entries.length); };
    pull(); const timer = setInterval(pull, 400);
    return () => { alive = false; clearInterval(timer); };
  }, [paused, beats]);
  // it follows the newest line while it is scrolled to the bottom; scrolled up, it stays put and says how many came since
  const last = entries.length ? entries[entries.length - 1].n : 0;
  useEffect(() => { if (box.current && !paused && atEnd.current) box.current.scrollTop = box.current.scrollHeight; }, [last]);
  const onScroll = () => { const b = box.current; if (!b) return; atEnd.current = b.scrollHeight - b.scrollTop - b.clientHeight < 24; if (atEnd.current) setUnseen(0); };
  const toEnd = () => { const b = box.current; if (b) b.scrollTop = b.scrollHeight; atEnd.current = true; setUnseen(0); };
  // what can be sent to: the show's devices on the network, then its patches
  const patches = sendables(s);
  const isMidi = text.trim() !== '' && !text.trim().startsWith('/');
  const send = () => { if (!text.trim()) return; if (isMidi) cmd({ op: 'midi-send', text: text.trim() }); else cmd({ op: 'net-send', patch: to || (patches[0] && patches[0].id) || null, text: text.trim() }); };
  const time = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour12: false }) + '.' + String(at % 1000).padStart(3, '0').slice(0, 2);
  const shown = entries.filter((e) => dir === 'all' || e.dir === dir);
  const typesOf = (e: MonitorEntry) => (e.types ? html` <span class="ty" title=${e.types.split('').map((c) => TYPE_NAMES[c] || c).join(', ')}>${e.types.split('').join(' ')}</span>` : null);
  const tag = (e: MonitorEntry) => (e.ok === false ? html`<span class="y" title=${e.why || ''}>${e.why}</span>` : e.unused ? html`<span class="y" title=${e.why || t('No trigger or command matched it')}>${e.why ? t('did nothing: {why}', { why: e.why }) : t('did nothing')}</span>` : e.note ? html`<span class="y note" title=${e.note}>${e.note}</span>` : null);
  const pauseWord = t('Pause'), clearWord = t('Clear'), sendWord = t('Send');      // i18n: verbs, buttons: pause the monitor, clear it, send the message typed
  return html`<div class="monitor" style=${tall ? 'display:flex;flex-direction:column;flex:1;min-height:0' : ''}>
    <div class="row-flex" style="margin-bottom:6px;flex-wrap:wrap;row-gap:6px"><b>${t('Monitor')}</b><span class="grow"></span>
      <button class=${cx('btn small', beats && 'on')} data-monitor-beats aria-pressed=${beats} title=${t('Each device’s “are you there?”, its answers and its heartbeat: kept out of the monitor unless this is on')} onClick=${() => { since.current = 0; setEntries([]); setBeats(!beats); }}>${t('Heartbeats')}</button>
      <div class="seg">${['all', 'out', 'in'].map((d) => html`<button class=${cx(dir === d && 'on')} onClick=${() => setDir(d)}>${d === 'all' ? t('All') : d === 'out' ? t('Sent') : t('Received')}</button>`)}</div>
      <button class=${cx('btn small', paused && 'standby')} onClick=${() => setPaused(!paused)}>${paused ? t('Paused') : pauseWord}</button>
      <button class="btn small" onClick=${() => { cmd({ op: 'net-clear' }); setEntries([]); setUnseen(0); }}>${clearWord}</button></div>
    <div class="mon-wrap" style=${tall ? 'display:flex;flex-direction:column;flex:1;min-height:0' : ''}>
    <div class="mon-list" style=${tall ? 'height:auto;flex:1;min-height:160px' : ''} ref=${box} onScroll=${onScroll} data-monitor-list>
      ${shown.length === 0 ? html`<div class="nothing" style="padding:18px">${t('Nothing sent or received yet.')}</div>` : null}
      ${shown.map((e) => html`<div class=${cx('mon', e.dir, e.ok === false && 'bad', e.unused && 'unused', e.beat && 'beat')} key=${e.n} title=${e.label || ''}>
        <span class="t">${time(e.at)}</span><span class="d">${e.dir === 'out' ? '→' : '←'}</span><span class="w" title=${e.who || ''}>${e.who || '—'}</span><span class="m">${e.text}${typesOf(e)}</span>${tag(e)}</div>`)}
    </div>
    ${unseen > 0 ? html`<button class="btn small mon-new" data-monitor-new onClick=${toEnd}>${tn(unseen, '{n} new ↓', '{n} new ↓')}</button>` : null}
    </div>
    <div class="row-flex" style="margin-top:6px">
      <select style="width:150px" value=${to} onChange=${(e: On<HTMLSelectElement>) => setTo(e.target.value)} disabled=${!patches.length}>${patches.length ? patches.map((p) => html`<option value=${p.id}>${p.name}</option>`) : html`<option>${t('nothing to send to')}</option>`}</select>
      <input type="text" class="mono" placeholder=${t('/address 1 2.5 word   · or note 60')} value=${text} onInput=${(e: On<HTMLInputElement>) => setText(e.target.value)} onKeyDown=${(e: KeyboardEvent) => { if (e.key === 'Enter' && !composing(e)) send(); }} />
      <button class="btn" disabled=${!text.trim() || (!isMidi && !patches.length)} onClick=${send}>${sendWord}</button></div>
    <div class="dim" style="font-size:11.5px;margin-top:5px">${t('1 is an integer, 1.0 a float. Force a type:')} <span class="mono">i:1</span> <span class="mono">f:1</span> <span class="mono">s:1</span> · ${t('after each message, its types: i int, f float, s text')}</div>
  </div>`;
}

function NetworkPane({ s, info }: { s: State; info: Info }) {
  const n = s.doc.settings.network, patches = n.patches, net = s.network;
  const devices = info.devices, dev = (id: string) => devices.find((d) => d.id === id) || devices[0];
  const save = (next: Patch[], label: string) => set('settings.network.patches', next, label);
  const upd = (i: number, change: Partial<Patch>) => save(patches.map((x, j) => (j === i ? { ...x, ...change } : x)), 'network patch');
  const add = (deviceId: string) => {
    const d = dev(deviceId);
    let k = patches.length + 1, id: string; do { id = `patch${k++}`; } while (patches.some((p) => p.id === id));
    save([...patches, { id, name: d.id === 'generic' ? `Patch ${patches.length + 1}` : d.label.split(' (')[0], host: '', port: d.port, protocol: d.protocol as Patch['protocol'], device: d.id }], 'add patch');
  };
  const why = [s.modules.some((m) => m.id === 'osc-control' && m.enabled) && t('OSC control is on'), net.triggers > 0 && tn(net.triggers, '{n} cue trigger', '{n} cue triggers'), Object.values(n.commands || {}).some((x) => String(x || '').trim().startsWith('/')) && t('a message is set to a show command'), n.listen && t('set to always listen')].filter(Boolean);
  const inputState = net.input.error || (net.input.listening ? `${net.input.tcp ? t('listening on UDP and TCP {port}', { port: net.input.port }) : t('listening on UDP {port}', { port: net.input.port })}${net.input.tcpError ? ` (${net.input.tcpError})` : ''}${net.input.connections ? ` · ${t('{n} connected', { n: net.input.connections })}` : ''}` : t('not listening'));
  const and = ` ${t('and')} `;
  const testWord = t('Test');      // i18n: verb, a button: send a test message to this patch      // i18n: joins the reasons: "Listening because OSC control is on and 2 cue triggers."
  const rigCount = ((s.doc.settings.rig && s.doc.settings.rig.devices) || []).length;
  return html`<h2>${t('Network')}</h2><p class="lede">${t('OSC and MIDI: what comes in, and how it is listened for.')}</p>

    ${patches.length === 0 ? html`<div class="card" data-equipment-card>
      <div class="ch"><b>${t('Equipment')}</b><span class="st">${tn(rigCount, '{n} device in the Rig', '{n} devices in the Rig')}</span></div>
      <p>${t('Each piece of equipment is a device in the Rig (View ▸ Rig): Network and Device cues, Show feedback and the monitor all send to it.')}</p>
    </div>` : html`<div class="card">
      <div class="ch"><b>${t('Patches')}</b><span class="st">${patches.length}</span></div>
      <p>${t('Equipment named before the Rig had devices. They work as they are, beside the Rig’s devices; the Rig’s checklist can make each one a device.')}</p>
      ${patches.map((p, i) => { const st = net.patches[p.id] || { state: 'idle', text: '' }; const d = dev(p.device || 'generic'); return html`<div class="patch" key=${p.id}>
        <div class="row-flex">
          <span class=${cx('dot', st.state === 'answering' || st.state === 'connected' ? 'go' : st.state === 'error' ? 'danger' : st.state === 'connecting' ? 'standby' : '')} title=${st.text}></span>
          <${TextBox} style="width:170px;font-weight:600" value=${p.name} onCommit=${(v: string) => upd(i, { name: v || p.name })} />
          <select style="width:210px" value=${p.device || 'generic'} onChange=${(e: On<HTMLSelectElement>) => upd(i, { device: e.target.value })}>${devices.map((x) => html`<option value=${x.id}>${t(x.label)}</option>`)}</select>
          <span class="grow dim" style="font-size:11.5px;text-align:right">${st.text}</span>
          <button class="btn small" disabled=${!p.host} title=${d.test ? (d.answers ? t('Sends {message} and listens for the answer', { message: d.test }) : t('Sends {message}', { message: d.test })) : t('Sends {message}', { message: '/ping' })} onClick=${() => cmd({ op: 'net-test', patch: p.id })}>${testWord}</button>
          <button class="btn ghost small icon" title=${t('Remove this patch')} onClick=${() => save(patches.filter((_, j) => j !== i), 'remove patch')}>×</button>
        </div>
        <div class="pgrid">
          <div><label>${t('Address')}</label><${TextBox} mono value=${p.host} placeholder="10.0.0.20" onCommit=${(v: string) => upd(i, { host: v.trim() })} /></div>
          <div><label>${t('Port')}</label><${TextBox} mono value=${p.port} onCommit=${(v: string) => { const x = Number(v); if (x > 0 && x < 65536) upd(i, { port: x }); }} /></div>
          <div><label>${t('Protocol')}</label><div class="seg">${(['udp', 'tcp'] as const).map((x) => html`<button class=${cx((p.protocol || 'udp') === x && 'on')} onClick=${() => upd(i, { protocol: x })}>${x.toUpperCase()}</button>`)}</div></div>
          ${p.protocol === 'tcp' ? html`<div title=${t('SLIP is OSC 1.1; Length is OSC 1.0')}><label>${t('Framing')}</label><div class="seg">${([['slip', 'SLIP'], ['length', t('Length')]] as const).map(([x, l]) => html`<button class=${cx((p.framing || 'slip') === x && 'on')} onClick=${() => upd(i, { framing: x })}>${l}</button>`)}</div></div>`
            : html`<div title=${t('For equipment that replies to a fixed port')}><label>${t('Answers on port')}</label><${TextBox} mono value=${p.listenPort || ''} placeholder=${t('optional')} onCommit=${(v: string) => upd(i, { listenPort: Number(v) > 0 ? Number(v) : undefined })} /></div>`}
        </div>
        ${(p.destinations || []).map((d, k) => { const updD = (change: Partial<Destination>) => upd(i, { destinations: p.destinations!.map((x, j) => (j === k ? { ...x, ...change } : x)) }); return html`<div class="pgrid" key=${k} data-destination=${k}>
          <div><label>${t('Also to')}</label><${TextBox} mono value=${d.host || ''} placeholder="10.0.0.21" onCommit=${(v: string) => updD({ host: v.trim() })} /></div>
          <div><label>${t('Port')}</label><${TextBox} mono value=${d.port || p.port} onCommit=${(v: string) => { const x = Number(v); if (x > 0 && x < 65536) updD({ port: x }); }} /></div>
          <div><label>${t('Protocol')}</label><div class="seg">${(['udp', 'tcp'] as const).map((x) => html`<button class=${cx((d.protocol || p.protocol || 'udp') === x && 'on')} onClick=${() => updD({ protocol: x })}>${x.toUpperCase()}</button>`)}</div></div>
          <div><label> </label><button class="btn ghost small" onClick=${() => { const rest = p.destinations!.filter((_, j) => j !== k); upd(i, { destinations: rest.length ? rest : undefined }); }}>${t('Remove')}</button></div>
        </div>`; })}
        <div class="row-flex" style="margin-top:8px;gap:12px">
          <button class="btn ghost small" data-add-destination title=${t('Send the same messages to another address too')} onClick=${() => upd(i, { destinations: [...(p.destinations || []), { host: '', port: p.port }] })}>${t('Add a destination')}</button>
          <span class="grow"></span>
          <label style="margin:0" title=${t('The network this patch’s messages use')}>${t('Leaves by')}</label>
          <select style="width:200px" data-iface value=${p.iface || ''} onChange=${(e: On<HTMLSelectElement>) => upd(i, { iface: e.target.value || undefined })}>
            <option value="">${t('Automatic')}</option>${p.iface && !(net.interfaces || []).some((x) => x.name === p.iface) ? html`<option value=${p.iface}>${t('{name} (not on this computer now)', { name: p.iface })}</option>` : null}${(net.interfaces || []).map((x) => html`<option value=${x.name}>${x.name} · ${x.address}</option>`)}</select>
        </div>
        ${st.lastOut || st.lastIn ? html`<div class="plast mono">${st.lastOut ? html`<div>→ ${st.lastOut}</div>` : null}${st.lastIn ? html`<div>← ${st.lastIn}</div>` : null}</div>` : null}
        ${d.notes ? html`<p class="pnote">${t(d.notes)}</p>` : null}
      </div>`; })}
      <div class="row-flex" style="margin-top:10px"><select style="width:260px" value="" onChange=${(e: On<HTMLSelectElement>) => { if (e.target.value) add(e.target.value); e.target.value = ''; }}>
        <option value="">${t('Add a patch…')}</option>${devices.map((x) => html`<option value=${x.id}>${t(x.label)}</option>`)}</select></div>
    </div>`}

    <div class="card">
      <div class="ch"><b>${t('Incoming OSC')}</b><span class="st"><span class=${cx('dot', net.input.error ? 'danger' : net.input.listening ? 'go' : '')}></span>${inputState}</span></div>
      <p>${t('For remote control, cue triggers and show commands.')} ${why.length ? t('Listening because {reasons}.', { reasons: why.join(and) }) : t('Opens when something needs it.')}</p>
      <div class="cfg">
        <div><label>${t('Port')}</label><${TextBox} mono value=${n.inputPort} onCommit=${(v: string) => { const x = Number(v); if (x > 0 && x < 65536) set('settings.network.inputPort', x); }} /></div>
        <div><label>${t('Always listen')}</label><${Switch} on=${!!n.listen} onChange=${(on: boolean) => set('settings.network.listen', on)} /></div>
      </div>
      <p style="margin-top:14px">${t('Any message can run the show: type it, or Capture it.')}</p>
      <div class="cfg">${commandLabels().map(([k, label]) => html`<${OscCommand} key=${k} k=${k} label=${label} s=${s} />`)}</div>
    </div>

    <${MidiCard} s=${s} />
    <${TimecodeCard} s=${s} />

    <${Monitor} s=${s} />`;
}

// the show commands an OSC (or MIDI) message can be set to, in order: each label is followed by the message that does it
const commandLabels = (): [keyof ShowCommands, string][] => [['go', t('GO on')], ['panic', t('Panic on')], ['pause', t('Pause all on')], ['resume', t('Resume all on')], ['next', t('Playhead down on')], ['previous', t('Playhead up on')]];
/** One show command's OSC message: typed, or captured from the next message to arrive (which is then not acted on). */
function OscCommand({ k, label, s }: { k: keyof ShowCommands; label: string; s: State }) {
  const [waiting, setWaiting] = useState(false);
  const value = ((s.doc.settings.network.commands || {} as Partial<ShowCommands>)[k]) || '';
  const save = (v: string) => set(`settings.network.commands.${k}`, v.trim(), `OSC ${k}`);
  const capture = async () => {
    if (waiting) { cmd({ op: 'osc-learn-cancel' }); return; }
    setWaiting(true);
    const r: Reply = await window.ec.cmd({ op: 'osc-learn' });
    setWaiting(false);
    if (r && r.learned) save(r.learned.text || r.learned.address);
  };
  return html`<div data-osc-command=${k}><label>${label}</label>
    <div class="row-flex" style="gap:6px"><${TextBox} mono value=${value} placeholder=${t('none')} onCommit=${save} />
      <button class=${cx('btn small', waiting && 'standby')} onClick=${capture} title=${waiting ? t('Cancel') : t('Then send it to port {port}', { port: s.network.inputPort })}>${waiting ? t('Waiting on {port}…', { port: s.network.inputPort }) : t('Capture')}</button></div></div>`;
}

/** OSC control's "who may do what": a row for senders with no passcode, and a row for each passcode. */
/** What a sender may do: read the show, change it, run it. */
type Access = { view?: boolean; edit?: boolean; control?: boolean };

function OscAccess({ cfg }: { cfg: Partial<Modules['osc-control']> }) {
  const codes: Passcode[] = Array.isArray(cfg.passcodes) ? cfg.passcodes : [];
  // (as the module reads it: with no passcode at all everyone may view and run the show; once there is one, a sender without it may do
  // nothing unless this row says so. Editing always takes a passcode.)
  const none: Access = { ...(cfg.noPasscode && typeof cfg.noPasscode === 'object' ? cfg.noPasscode : codes.length ? {} : { view: true, control: true }), edit: false };
  // (one edit, so one undo step and one restart of the module)
  const save = (nextCodes: Passcode[], nextNone: Access) => edit([{ op: 'show.set', path: 'modules.osc-control.passcodes', value: nextCodes },
    { op: 'show.set', path: 'modules.osc-control.noPasscode', value: { view: !!nextNone.view, edit: false, control: !!nextNone.control } }], 'OSC access');
  const fresh = () => { let c: string; do { c = String(Math.floor(1000 + Math.random() * 9000)); } while (codes.some((x) => x.code === c)); return c; };
  // (`open`: the no-passcode row, which can never edit)
  const level = { view: t('view'), edit: t('edit'), control: t('control') };      // i18n: short: what a passcode allows: view the show, edit it, control (run) it
  const boxes = <R extends Access>(row: R, change: (row: R) => void, open = false) => (['view', 'edit', 'control'] as const).map((l) => { const off = open && l === 'edit'; return html`<label class="row-flex" style="gap:5px;margin:0" title=${off ? t('Changing the show takes a passcode') : { view: t('Read the show'), edit: t('Change the show'), control: t('Run the show: GO, stop, the playhead') }[l]}><input type="checkbox" style="accent-color:var(--accent)" data-level=${l} disabled=${off} checked=${!!row[l] && !off} onChange=${(e: On<HTMLInputElement>) => change({ ...row, [l]: e.target.checked })} />${level[l]}</label>`; });
  return html`<div class="tablelike" data-osc-access>
    <div class="tr" style="grid-template-columns:150px 1fr 30px" data-access-row="none"><span>${t('No passcode')}</span><div class="row-flex" style="gap:14px">${boxes(none, (r) => save(codes, r), true)}</div><span></span></div>
    ${codes.map((c, i) => html`<div class="tr" style="grid-template-columns:150px 1fr 30px" key=${i} data-access-row=${i}>
      <${TextBox} mono value=${c.code} onCommit=${(v: string) => { if (v.trim()) save(codes.map((x, j) => (j === i ? { ...x, code: v.trim() } : x)), none); }} />
      <div class="row-flex" style="gap:14px">${boxes(c, (r) => save(codes.map((x, j) => (j === i ? r : x)), none))}</div>
      <button class="btn ghost small icon" title=${t('Remove this passcode')} onClick=${() => save(codes.filter((_, j) => j !== i), none)}>×</button></div>`)}
    <div><button class="btn small" data-add-passcode title=${t('A new four-digit code; untick what it may not do')} onClick=${() => save([...codes, { code: fresh(), view: true, edit: true, control: true }], codes.length ? none : {})}>${t('Add a passcode')}</button></div>
  </div>`;
}

/** MIDI: which output MIDI cues go to, what is connected, and show control coming in. */
function MidiCard({ s }: { s: State }) {
  const cfg: Partial<ShowSettings['midi']> = s.doc.settings.midi || {}, md = s.midi || { inputs: [], outputs: [] };
  const gone = cfg.output && !md.outputs.includes(cfg.output);
  return html`<div class="card">
    <div class="ch"><b>MIDI</b><span class="st"><span class=${cx('dot', md.error || gone ? 'danger' : md.outputs.length || md.inputs.length ? 'go' : '')}></span>${md.test ? t('test run: not sent') : md.error || `${tn(md.outputs.length, '{n} output', '{n} outputs')}, ${tn(md.inputs.length, '{n} input', '{n} inputs')}`}</span></div>
    ${md.triggers || md.inputs.length ? html`<p>${md.triggers ? `${tn(md.triggers, '{n} MIDI trigger set.', '{n} MIDI triggers set.')} ` : ''}${md.inputs.length ? t('Listening to {inputs}.', { inputs: md.inputs.join(', ') }) : ''}</p>` : null}
    <div class="cfg">
      <div><label>${t('Send to')}</label><select data-midi-out value=${cfg.output || ''} onChange=${(e: On<HTMLSelectElement>) => set('settings.midi.output', e.target.value, 'MIDI output')}>
        <option value="">${t('Every MIDI output')}</option>${gone ? html`<option value=${cfg.output}>${t('{name} (not connected)', { name: cfg.output! })}</option>` : null}${md.outputs.map((o) => html`<option value=${o}>${o}</option>`)}</select></div>
      <div title=${t('MIDI Show Control in: GO, STOP, RESUME, ALL OFF, RESET')}><label>${t('Obey show control')}</label><${Switch} on=${!!cfg.mscIn} onChange=${(on: boolean) => set('settings.midi.mscIn', on, 'MIDI show control')} /></div>
      ${commandLabels().map(([k, label]) => html`<div title=${t('Written as a trigger: note 36, cc 64 127')}><label>${label}</label><${TextBox} mono value=${(cfg.commands || {} as Partial<ShowCommands>)[k] || ''} placeholder=${t('none')} onCommit=${(v: string) => set(`settings.midi.commands.${k}`, v.trim(), `MIDI ${k}`)} /></div>`)}
      ${cfg.mscIn ? html`<div title=${t('Obeys this ID and 127, all devices')}><label>${t('Device ID')}</label><${TextBox} mono value=${cfg.deviceId ?? 1} onCommit=${(v: string) => { const x = Number(v); if (x >= 0 && x <= 126) set('settings.midi.deviceId', x, 'MIDI device ID'); }} /></div>` : null}
    </div>
  </div>`;
}

/** What is planned: a name and a line each. */
const coming = () => [[t('Motion capture'), t('Tracked performers driving visuals.')]];

/** A setting of a module, as its definition gives it (app/main/modules). */
interface ModuleField { key: string; label: string; kind: string; help?: string; options?: readonly string[]; labels?: Record<string, string>; placeholder?: string }

function ModulesPane({ s }: { s: State }) {
  return html`<h2>${t('Modules')}</h2><p class="lede">${t('Each is off until you turn it on. Saved with the show.')}</p>
    ${s.modules.map((m) => {
      const cfg: Record<string, unknown> = s.doc.modules[m.id as keyof Modules] || {};
      const up = (key: string, value: unknown) => set(`modules.${m.id}.${key}`, value, m.name);
      return html`<div class="card" key=${m.id}>
        <div class="ch"><${Switch} on=${m.enabled} onChange=${(on: boolean) => up('enabled', on)} /><b>${m.name}</b>
          ${m.enabled ? html`<span class="st"><span class=${cx('dot', m.status ? (m.status.ok ? 'go' : 'danger') : '')}></span>${m.status ? m.status.text : m.running ? '' : t('not running in a test run')}</span>` : null}</div>
        <p>${m.summary}</p>
        ${m.enabled && m.details ? html`<p class="dim">${m.details}</p>` : null}
        ${m.enabled && m.id === 'lighting-desk' && !cfg.host ? html`<p class="dim">${t('No address: the desk’s Network patch is used.')}</p>` : null}
        ${m.enabled ? html`<div class="cfg">${m.fields.map((f: ModuleField) => html`<div key=${f.key} title=${f.help || ''} style=${f.kind === 'osc-access' ? 'grid-column:1 / -1' : ''}><label>${f.label}</label>
          ${f.kind === 'osc-access' ? html`<${OscAccess} cfg=${cfg} />`
            : f.kind === 'bool' ? html`<${Switch} on=${cfg[f.key] !== false} onChange=${(on: boolean) => up(f.key, on)} />`
            : f.kind === 'enum' ? html`<select value=${cfg[f.key]} onChange=${(e: On<HTMLSelectElement>) => up(f.key, e.target.value)}>${f.options!.map((o) => html`<option value=${o}>${(f.labels && f.labels[o]) || o}</option>`)}</select>`
            : f.kind === 'patch' ? html`<select value=${cfg[f.key] || ''} onChange=${(e: On<HTMLSelectElement>) => up(f.key, e.target.value)}><option value="">${sendables(s).length ? t('— choose a device —') : t('— add a device in the Rig first —')}</option>${sendables(s).map((p) => html`<option value=${p.id}>${p.name}</option>`)}</select>`
            : html`<${TextBox} mono value=${cfg[f.key] ?? ''} placeholder=${f.placeholder || ''} onCommit=${(v: string) => up(f.key, f.kind === 'number' ? Number(v) || 0 : v)} />`}</div>`)}</div>` : null}
        ${m.enabled && m.status && m.status.urls ? html`<div class="urls">${m.status.urls.map((u: string) => html`<div>${u}</div>`)}</div><p>${t('Open it on a phone on the same network.')}</p>` : null}
        ${m.enabled && m.status && m.status.setup ? html`<p>${m.status.setup}</p>` : null}
      </div>`;
    })}
    <p class="lede" style="margin-top:22px">${t('Planned')}</p>
    ${coming().map(([name, text]) => html`<div class="card soon"><div class="ch"><b>${name}</b><span class="st">${t('planned')}</span></div><p>${text}</p></div>`)}`;
}

const MODEL_HINT: Record<string, string> = { openrouter: 'vendor/model-name', ollama: 'llama3.1' };

const dayWords = (iso: string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(language() === 'en' || language() === 'en-XA' ? 'en-GB' : language(), { day: 'numeric', month: 'long', timeZone: 'UTC' }); };

/** The Endless Cues assistant's rows: sign in (a code, the browser), who is signed in, this month's asks. */
function CloudRows({ s, refreshInfo }: { s: State; refreshInfo: () => unknown }) {
  const st = s.assistant || {};
  const c: Partial<NonNullable<typeof st.cloud>> = st.cloud || {};
  const signedIn = !!st.signedIn;
  useEffect(() => { if (signedIn) ec.app({ op: 'cloud-usage' }); }, [signedIn]);
  const u = c.usage;
  const signOut = async () => { await ec.app({ op: 'cloud-sign-out' }); await refreshInfo(); cmd({ op: 'state' }); };
  if (signedIn) {
    return html`<${Row} title=${t('Signed in')}><span data-cloud-email>${c.email || t('on this computer')}</span><button class="btn ghost small" data-cloud-signout onClick=${signOut}>${t('Sign out')}</button><//>
      ${u && u.of ? html`<${Row} title=${t('This month')}><span class="dim" data-cloud-usage>${t('{n} of {of} asks', { n: u.asks ?? 0, of: u.of })}${u.tier === 'after' ? ` · ${t('smaller model now')}` : u.tier === 'used_up' ? ` · ${t('back on {day}', { day: dayWords(u.resets || '') })}` : ''}</span><//>` : null}`;
  }
  if (c.code) {
    return html`<${Row} title=${t('Your code')} help=${t('Confirm it in the browser.')}><span class="mono" data-cloud-code style="font-size:18px;letter-spacing:2px">${c.code}</span>
      <button class="btn ghost small" onClick=${() => ec.app({ op: 'cloud-cancel' })}>${t('Cancel')}</button><//>`;
  }
  return html`<${Row} title=${t('Account')} help=${c.error || t('Free to try, for a limited number of asks.')}>
    <button class="btn" data-cloud-signin disabled=${c.step === 'starting'} onClick=${() => ec.app({ op: 'cloud-sign-in' })}>${c.step === 'starting' ? t('Signing in…') : t('Sign in')}</button><//>`;
}

function AssistantPane({ s, info, refreshInfo, say, review }: { s: State; info: Info; refreshInfo: () => unknown; say: Say; review?: () => void }) {
  const a = info.assistant;
  const provider = a.provider || 'off';
  const [key, setKey] = useState('');
  const apply = async (config: Record<string, unknown>) => { await ec.app({ op: 'assistant-config', config }); await refreshInfo(); cmd({ op: 'state' }); };
  const compat = (a.providers || {})[provider];
  const status = s.assistant;
  const keyRow = (label: string, field: string, help: string) => html`<${Row} title=${label} help=${help}>
      <input type="password" placeholder=${(field === 'token' ? a.signedIn : a.hasKey) ? `•••••••• ${t('(saved on this computer)')}` : a.envKey ? t('using the environment’s key') : t('paste it here')} value=${key} onInput=${(e: On<HTMLInputElement>) => setKey(e.target.value)}
        onKeyDown=${(e: KeyboardEvent) => { if (e.key === 'Enter' && key.trim() && !composing(e)) { apply({ [field]: key.trim() }); setKey(''); say(t('Saved on this computer')); } }} />
      <button class="btn" disabled=${!key.trim()} onClick=${async () => { await apply({ [field]: key.trim() }); setKey(''); say(t('Saved on this computer')); }}>${t('Save')}</button>
      ${(field === 'token' ? a.signedIn : a.hasKey) ? html`<button class="btn ghost small" title=${t('Forget it')} onClick=${() => apply({ [field]: '' })}>${t('Forget')}</button>` : null}<//>`;
  return html`<div class="qtitle"><${Qirx} size=${30} state=${qirxState(s).state} /><h2>${t('Assistant')}</h2></div><p class="lede">${t('Describe a change, then review it. It cannot play or save the show.')}</p>
    ${s.mode === 'show' ? html`<div class="problem warning" style="margin-bottom:14px" data-assistant-show-mode>${t('Show mode: the assistant is asleep, and coding agents may read the show but change and run nothing. These settings are kept; they take effect in Edit mode. Write the guide is for Edit mode too.')}</div>` : null}
    <${Row} title=${t('Who answers')} help=${t('Off: nothing is sent anywhere.')}>
      <select value=${provider} onChange=${(e: On<HTMLSelectElement>) => { setKey(''); apply({ provider: e.target.value }); }}>
        <option value="off">${t('Off')}</option>
        <option value="cloud">${t('Endless Cues assistant')}</option>
        <optgroup label=${t('Your own key')}>
          <option value="anthropic">Anthropic (Claude)</option>
          <option value="openrouter">OpenRouter</option>
          <option value="openai">OpenAI</option>
          <option value="custom">${t('Other, OpenAI-compatible')}</option>
        </optgroup>
        <optgroup label=${t('An agent you already have')}>
          <option value="claude-code">${a.installed && !a.installed['claude-code'] ? t('{name} (not found)', { name: 'Claude Code' }) : 'Claude Code'}</option>
          <option value="codex">${a.installed && !a.installed.codex ? t('{name} (not found)', { name: 'Codex' }) : 'Codex'}</option>
        </optgroup>
        <optgroup label=${t('No internet')}>
          <option value="ollama">Ollama</option>
          <option value="demo">${t('Built-in helper')}</option>
        </optgroup>
      </select><//>
    ${provider === 'cloud' ? html`<${CloudRows} s=${s} refreshInfo=${refreshInfo} />` : null}
    ${provider === 'anthropic' ? keyRow(t('{name} API key', { name: 'Anthropic' }), 'apiKey', t('Or set {name} in the environment.', { name: 'ANTHROPIC_API_KEY' })) : null}
    ${compat && compat.needsKey ? keyRow(t('{name} key', { name: compat.label }), 'apiKey', t('Or set {name} in the environment.', { name: compat.env })) : null}
    ${provider === 'custom' ? html`<${Row} title=${t('Address')}><${TextBox} mono value=${a.baseURL} placeholder="https://host/v1" onCommit=${(v: string) => apply({ baseURL: v })} /><//>
      ${keyRow(t('Key, if it needs one'), 'apiKey', t('Sent as a bearer token.'))}` : null}
    ${provider === 'ollama' ? html`<${Row} title=${t('Address')} help=${t('Empty: this computer.')}><${TextBox} mono value=${a.baseURL} placeholder=${compat.baseURL} onCommit=${(v: string) => apply({ baseURL: v })} /><//>` : null}
    ${compat ? html`<${Row} title=${t('Model')} help=${t('It must be able to call tools.')}><${TextBox} mono value=${a.model} placeholder=${MODEL_HINT[provider] || t('model id')} onCommit=${(v: string) => apply({ model: v })} /><//>` : null}
    ${provider === 'claude-code' || provider === 'codex' ? html`<${Row} title=${provider === 'codex' ? 'Codex' : 'Claude Code'} help=${`${a.installed && a.installed[provider] ? t('Uses its own sign-in.') : t('Not found: install it and sign in first.')} ${provider === 'codex' ? t('It can also read files on this computer and run commands that only read: Codex has no way to turn that off. It cannot change files.') : t('It gets this app’s tools only: no files, no commands.')}`}><span class="dim">${a.installed && a.installed[provider] ? t('found') : t('not found')}</span><//>` : null}
    ${provider === 'demo' ? html`<${Row} title=${t('Built-in helper')} help=${t('No model, nothing sent. Ask it what it can do.')}><span class="dim">${t('ready')}</span><//>` : null}
    ${provider !== 'off' && provider !== 'cloud' ? html`<${Row} title=${t('Status')} help=${status.available ? '' : status.missing || ''}><span class=${cx('dot', status.available ? 'go' : 'standby')}></span><span class="dim">${status.available ? `${t('ready')}${status.model ? ` · ${status.model}` : ''}` : t('not ready')}</span><//>` : null}
    ${provider !== 'off' ? html`<${Row} title=${t('Apply changes at once')} help=${t('Off: you review each change first. Either way: one undo step, not kept until you save, never in Show mode.')}><${Switch} on=${!!a.autoApply} onChange=${(on: boolean) => apply({ autoApply: on })} /><//>` : null}
    <${Row} title=${t('Let coding agents work on the show')} help=${t('Claude Code, Codex or your own scripts may read the show, change it (you review), and run it in Edit mode. This computer only.')}><${Switch} on=${!!a.agents} onChange=${(on: boolean) => apply({ agents: on })} /><//>
    ${a.agents ? html`<div class="card"><div class="ch"><b>${t('Connect an agent')}</b><span class="st"><span class=${cx('dot', a.bridge ? 'go' : 'danger')}></span>${a.bridge ? t('ready') : t('not open')}</span></div>
      <p>${t('Claude Code, once, in a terminal:')}</p><pre class="mono snippet">${a.mcpLines ? a.mcpLines.claude : `claude mcp add endless-cues -- ${a.mcpCommand}`}</pre>
      <p>${t('Codex, in {file}:', { file: '~/.codex/config.toml' })}</p><pre class="mono snippet">${a.mcpLines ? a.mcpLines.codex : `[mcp_servers.endless_cues]\ncommand = "node"\nargs = [${a.mcpCommand!.replace(/^node /, '')}]`}</pre>
      <p>${rich(t('Add {flag} to work without the app.'), { flag: html`<span class="mono">--show path/to/My.ecshow</span>` })}</p></div>` : null}
    <${Row} title=${t('Write the guide for coding agents')} help=${t('AGENTS.md and CLAUDE.md in the show folder. You review them first.')}>
      <button class="btn" data-agent-guide disabled=${s.mode === 'show'} title=${s.mode === 'show' ? t('Show mode: switch to Edit to write it') : ''} onClick=${async () => { let r: Reply; try { r = await ec.cmd({ op: 'agent-guide' }); } catch (err) { r = { error: String((err as Error).message || err) }; } if (!r || r.error) say(/cannot find module/i.test(String(r && r.error)) ? t('Not in this build yet.') : (r && r.error) || t('The app did not answer'), true); else { say(t('The guide is ready to review: nothing is written until you accept')); if (review) review(); } }}>${t('Write the guide…')}</button><//>
    <${Row} title=${t('Show the QIRX')} help=${t('The eye in the side panel.')}>
      <span data-qirx-switch><${Switch} on=${(info.view || {}).qirx !== false} onChange=${async (on: boolean) => { await ec.app({ op: 'view', view: { qirx: on } }); refreshInfo(); }} /></span><//>
    <${Row} title=${t('What is sent')} help=${t('Only when you ask: your message; the show’s outline (cues, settings, file names, each device’s name, address and commands); what it reads to answer (the show folder’s file names, a file you ask it to read, the Rig, the monitor). Never audio, a password or anything outside the show folder. Ollama and the built-in helper send nothing off this computer.')}><span></span><//>
    <p class="lede" style="margin-top:14px">${t('Small local models often cannot call tools reliably.')}</p>`;
}

/** The command line (Help ▸ The Command Line): what `ec` is, and the lines that run it and the MCP server on this
 *  computer. It needs no switch: it reads and changes a show folder, not the running app. */
function CliPane({ info }: { info: Info }) {
  const c = info.cli;
  const ec = c ? c.ec : 'node bin/ec.js';
  return html`<h2>${t('Command line')}</h2><p class="lede">${t('ec works on a show folder from a terminal, with no window: scripts, a repository’s checks, a coding agent. It needs no switch, and does not touch the running app.')}</p>
    <div class="card" data-cli>
      <p>${t('On this computer it is run as:')}</p><pre class="mono snippet" data-cli-ec>${ec}</pre>
      <p>${t('Then a command and the show folder:')}</p>
      <pre class="mono snippet">${['outline  My.ecshow', 'validate My.ecshow', 'simulate My.ecshow', 'apply    My.ecshow ops.json "note"', 'diff     A.ecshow B.ecshow', 'check    My.ecshow --ask', 'devices  My.ecshow', 'import-qlab Show.qlab5'].map((x) => `ec ${x}`).join('\n')}</pre>
      <p class="dim">${t('outline: every cue. validate: what would not work (exit code 1). simulate: a dry run of GO. apply: edit operations, checked, saved as a version. diff: what changed. check: is it ready. devices: the equipment and its commands.')}</p>
    </div>
    <div class="card">
      <div class="ch"><b>${t('Coding agents (MCP)')}</b></div>
      <p>${t('Claude Code, once, in a terminal:')}</p><pre class="mono snippet">${c ? c.mcp.claude : ''}</pre>
      <p>${t('Codex, in {file}:', { file: '~/.codex/config.toml' })}</p><pre class="mono snippet">${c ? c.mcp.codex : ''}</pre>
      <p class="dim">${rich(t('With {flag} it works on a show folder without the app. To reach the running app (its state, GO in Edit mode), turn on Settings ▸ Assistant ▸ Let coding agents work on the show.'), { flag: html`<span class="mono">--show path/to/My.ecshow</span>` })}</p>
    </div>
    <p>${rich(t('Everything an agent needs, the show file, the operations and the HTTP API, is in {guide}.'), { guide: html`<a href="https://github.com/jeshua/endless_cues/blob/main/docs/agents.md" target="_blank">docs/agents.md</a>` })}</p>`;
}

/** The keys: every single key the show answers to can be changed here, kept on this computer; the ⌘ shortcuts are the menus'. */
/** The key being set: one already there (`at`), or one more (`add`). */
type Asking = { id: string; at: number; add?: undefined } | { id: string; add: true; at?: undefined };

function KeysPane({ info, refreshInfo, say }: { info: Info; refreshInfo: () => unknown; say: Say }) {
  const over: KeyOver = info.keys || {};
  const [asking, setAsking] = useState<Asking | null>(null);            // { id, at } | { id, add: true }: waiting for the new key
  const save = async (next: KeyOver) => { await ec.app({ op: 'keys', keys: next }); await refreshInfo(); };
  const all = KEY_ACTIONS.flatMap(([, l]) => l);
  const labelOf = (id: string) => { const l = (all.find((x) => x[0] === id) || [])[1]; return l ? t(l) : ''; };
  const changed = (id: string) => Array.isArray(over[id]);
  useEffect(() => {
    if (!asking) return undefined;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault(); e.stopImmediatePropagation();
      if (['Shift', 'Alt', 'Meta', 'Control', 'CapsLock'].includes(e.key)) return;
      if (e.key === 'Escape' && asking.id !== 'panic') { setAsking(null); return; }
      const c = comboOf(e);
      if (!c) { say(t('⌘ and Ctrl shortcuts belong to the menus: choose a key without them'), true); return; }
      const next = { ...over };
      // the key leaves whatever had it
      const had = all.find(([id]) => id !== asking.id && keysOf(id, over).includes(c));
      if (had) next[had[0]] = keysOf(had[0], over).filter((x) => x !== c);
      const mine = keysOf(asking.id, over).slice();
      if (asking.add) { if (!mine.includes(c)) mine.push(c); } else mine[asking.at] = c;
      next[asking.id] = [...new Set(mine)];
      setAsking(null);
      save(next).then(() => { if (had) { const v = { key: comboLabel(c), what: labelOf(asking.id), other: t(had[1]) }; say(next[had[0]]!.length ? t('{key} is now {what}; {other} keeps its other key', v) : t('{key} is now {what}; {other} has no key now', v)); } });
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [asking, info.keys]);
  const reset = (id: string) => { const next = { ...over }; delete next[id]; save(next); };
  const count = Object.keys(over).length;
  const pressKey = t('press a key…');
  return html`<h2>${t('Keys')}</h2>
    <p class="lede">${t('Click a key, then press the new one. Kept on this computer.')}</p>
    <div class="keybar"><span class="dim">${count ? t('{n} changed', { n: count }) : t('No keys changed')}</span><span class="grow"></span>
      <button class="btn" disabled=${!count} onClick=${() => { setAsking(null); save({}).then(() => say(t('Every key is back to its default'))); }}>${t('Reset all to defaults')}</button></div>
    ${KEY_ACTIONS.map(([group, list]) => html`<h3 class="keygroup">${t(group)}</h3>
      <div class="keytable">${list.map(([id, label]) => { const mine = keysOf(id, over); return html`<div class=${cx('keyrow', changed(id) && 'changed')} key=${id}>
        <span class="what">${t(label)}</span>
        <span class="caps">
          ${mine.map((c, at) => html`<button class=${cx('keycap', asking && asking.id === id && asking.at === at && 'asking')} title=${t('Click, then press a key. Esc cancels')} onClick=${() => setAsking({ id, at })}>${asking && asking.id === id && asking.at === at ? pressKey : comboLabel(c)}</button>`)}
          ${asking && asking.id === id && asking.add ? html`<button class="keycap asking">${pressKey}</button>` : html`<button class="keycap add" title=${mine.length ? t('Add another key') : t('Add a key')} onClick=${() => setAsking({ id, add: true })}>${mine.length ? '+' : t('no key · set one')}</button>`}
          ${mine.length > 1 ? html`<button class="keycap add" title=${t('Remove its last key')} onClick=${() => save({ ...over, [id]: mine.slice(0, -1) })}>−</button>` : null}
          <button class="keycap reset" style=${changed(id) ? '' : 'visibility:hidden'} title=${t('Back to the default')} onClick=${() => reset(id)}>↺</button>
        </span></div>`; })}</div>`)}
    <h3 class="keygroup">${t('In the menus')} <span class="dim" style="font-weight:400">· ${t('fixed')}</span></h3>
    <div class="keytable fixed">${FIXED_KEYS.map(([label, key]) => html`<div class="keyrow"><span class="what">${t(label)}</span><span class="caps">${keys(key).split(/\s{2,}/).map((k) => html`<span class="keycap still">${k}</span>`)}</span></div>`)}
      <div class="keyrow"><span class="what">${t('A cue’s hotkey, on its Triggers tab')}</span><span class="caps"><span class="keycap still">${t('any free key')}</span></span></div></div>`;
}

/** What became of a report, in a word or two (core/report/sent.ts). */
const fate = (r: { status: string; fixed_in: string | null }) => (r.status === 'fixed' ? (r.fixed_in ? t('fixed in {version}', { version: r.fixed_in }) : t('now fixed'))
  : r.status === 'in_progress' ? t('being worked on') : r.status === 'wont_fix' ? t('not planned') : t('received'));

function AboutPane({ info }: { info: Info }) {
  const [sent, setSent] = useState<{ id: number; sentAt: string; status: string; fixed_in: string | null }[]>([]);
  useEffect(() => { ec.app({ op: 'report-list' }).then((r) => setSent((r && r.reports) || [])); }, []);
  const [log, setLog] = useState<string[] | null>(null);
  return html`<img class="about-mark" src="images/mark.svg" alt="" /><h2>Endless Cues <small class="dim" style="font:500 12px var(--font);letter-spacing:.04em" data-version>${info.version}</small></h2><p class="lede">${info.build ? `${info.build.dirty ? t('Build {commit}, {date}, with uncommitted changes.', { commit: String(info.build.commit), date: String(info.build.date) }) : t('Build {commit}, {date}.', { commit: String(info.build.commit), date: String(info.build.date) })} ` : `${t('Run from source.')} `}${t('A free, open cue list that reads QLab’s.')}</p>
    <${Row} title=${t('Made for a show')} help=${t('Made to run Endless Forms. Please credit: “Show control: Endless Cues, by Endless Forms Puppetry (endlesscues.com)”.')}><a class="btn" href="https://endlessformspuppetry.com" target="_blank">endlessformspuppetry.com</a><//>
    <${Row} title="QIRX" help=${t('The eye of QIRX-G, one of three robot puppets from Endless Forms.')}><span data-about-qirx><${Qirx} size=${30} state="awake" label=${t('The eye of QIRX-G, a robot puppet from Endless Forms')} /></span><//>
    <${Row} title=${t('The show file')} help=${t('A folder of plain text and media. Nothing needs the internet.')}><span></span><//>
    <${Row} title=${t('Log')} help=${t('Everything said since launch.')}>
      <button class="btn" onClick=${async () => setLog(log ? null : (await ec.app({ op: 'log' })).lines)}>${log ? t('Hide') : t('Show the log')}</button><//>
    ${log ? html`<pre class="mono" style="user-select:text;white-space:pre-wrap;background:var(--bg-0);border:1px solid var(--line);border-radius:6px;padding:10px;max-height:300px;overflow:auto;color:var(--text-1)">${log.join('\n') || t('(empty)')}</pre>` : null}
    <p style="margin-top:18px"><button class="about-report" data-about-report onClick=${askForReport}>${t('Report a problem…')}</button></p>
    ${sent.length ? html`<ul class="about-sent dim" data-about-sent>${sent.slice(0, 8).map((r) => html`<li key=${r.id}>${t('Report {id}', { id: r.id })} · ${new Date(r.sentAt).toLocaleDateString(language())} · ${fate(r)}</li>`)}</ul>` : null}`;
}

function AppearancePane({ info, refreshInfo }: { info: Info; refreshInfo: () => unknown }) {
  const NAMES: Record<string, [string, string]> = { lab: [t('Lab'), t('Bronze, bone and copper.')], ocean: [t('Ocean'), t('Green dusk into deep water.')], graphite: [t('Graphite'), t('Plain grey, system fonts.')] };     // i18n: the themes' names and what each looks like
  return html`<h3 class="subhead">${t('Appearance')}</h3><p class="lede">${t('On this computer only.')}</p>
    ${info.themes.map((th: string) => html`<div class=${cx('card', info.theme === th && 'picked')} onClick=${async () => { await ec.app({ op: 'theme', theme: th }); refreshInfo(); }}>
      <div class="ch"><span class=${cx('dot', info.theme === th && 'go')}></span><b>${NAMES[th][0]}</b></div><p>${NAMES[th][1]}</p></div>`)}
    <${Row} title=${t('Cue list rows')}>
      <div class="seg rowsize">${[['compact', t('Compact')], ['normal', t('Normal')], ['large', t('Large')]].map(([k, l]) => html`<button class=${cx(((info.view || {}).rowSize || 'normal') === k && 'on')} onClick=${async () => { await ec.app({ op: 'view', view: { rowSize: k } }); refreshInfo(); }}>${l}</button>`)}</div><//>
    <${Row} title=${t('Language')} help=${t('The window, the menus and the web remote. A show’s own words stay as they are written.')}>
      <select data-language value=${info.language.chosen} onChange=${(e: Event) => ec.app({ op: 'language', language: (e.target as HTMLSelectElement).value || null })}>
        <option value="">${t('As the system ({name})', { name: (info.language.languages.find((l) => l.code === info.language.code) || { name: info.language.code }).name })}</option>
        ${info.language.languages.map((l) => html`<option value=${l.code}>${l.name}</option>`)}
      </select><//>`;
}

/** New versions, on this computer (app/main/updates.ts): whether it looks by itself, and whether test versions are offered. */
function UpdatesPane({ s, info, refreshInfo, say }: { s: State; info: Info; refreshInfo: () => unknown; say: Say }) {
  const u = info.updates || { auto: true, test: false };
  const found = useUpdate();     // (Settings covers the title bar: a newer version is said here too)
  const change = async (c: Record<string, unknown>) => { await ec.app({ op: 'update-settings', ...c }); refreshInfo(); };
  return html`<h3 class="subhead">${t('Updates')}</h3>
    ${found && found.visible ? html`<div class="settings-update" data-settings-update><${UpdateLine} u=${found} s=${s} say=${say} /></div>` : null}
    <${Row} title=${t('Check for updates automatically')} help=${`${t('Once a day, in Edit mode. It says the app’s version and roughly how many days you have used it (1, 2–5 or 6+). Nothing about you or your show.')} ${t('If you sent a report, it also asks whether that is fixed.')}`}>
      <span data-update-auto><${Switch} on=${u.auto !== false} onChange=${(on: boolean) => change({ auto: on })} /></span><//>
    <${Row} title=${t('Test versions')} help=${t('Before everyone else. Not for a show.')}>
      <span data-update-test><${Switch} on=${!!u.test} onChange=${(on: boolean) => change({ test: on })} /></span><//>`;
}

/** General: GO and safety, updates, then how the app looks on this computer. */
const GeneralPane = (p: PaneProps) => html`<h2>${t('General')}</h2><${GoPane} ...${p} /><${UpdatesPane} ...${p} /><${AppearancePane} ...${p} />`;

// Integrations: one entry, its panes chosen by the row of tabs at its top. The section ids are the panes' own, so
// a caller's setSettings('network') opens it on Network.
/** A pane: drawn with everything a pane may be given. */
type Pane = (p: PaneProps) => unknown;
const INTEGRATIONS: [string, string, Pane][] = [['network', 'Network', NetworkPane], ['video', 'Video', VideoPane], ['light', 'Light', LightPane], ['triggers', 'Triggers', TriggersPane], ['modules', 'Modules', ModulesPane]];
let lastIntegration = 'network';            // the tab the Integrations entry opens on: the one last looked at
function IntegrationsPane(p: PaneProps) {
  const [id, , Pane] = INTEGRATIONS.find(([x]) => x === p.section) || INTEGRATIONS[0];
  return html`<div class="seg settings-subtabs">${INTEGRATIONS.map(([x]) => html`<button key=${x} data-section=${x} class=${cx(x === id && 'on')} onClick=${() => p.setSection(x)}>${sectionLabel(x)}</button>`)}</div>
    <${Pane} ...${p} />`;
}

// the nav: [id, label, pane, the section ids it also answers to, the section its button opens, the Show-mode notice]
const NAV: [id: string, label: string, pane: Pane, also: string[], opens: (() => string) | null, lockable: boolean][] = [
  ['general', 'General', GeneralPane, ['go', 'appearance'], () => 'go', true],
  ['show', 'Show', ShowPane, [], null, true],
  ['audio', 'Audio', AudioPane, [], null, true],
  ['integrations', 'Integrations', IntegrationsPane, INTEGRATIONS.map(([x]) => x), () => lastIntegration, true],
  ['assistant', 'Assistant', AssistantPane, [], null, false],
  ['keys', 'Keys', KeysPane, [], null, false],
  ['cli', 'Command line', CliPane, [], null, false],
  ['about', 'About', AboutPane, [], null, false],
];
/** A section's name in the nav and the Integrations tabs (the tables above keep the English). */
const sectionLabel = (id: string) => (({ general: t('General'), show: t('Show'), audio: t('Audio'), integrations: t('Integrations'), assistant: t('Assistant'), keys: t('Keys'), cli: t('Command line'), about: t('About'),
  network: t('Network'), video: t('Video'), light: t('Light'), triggers: t('Triggers'), modules: t('Modules') } as Record<string, string>)[id] || id);
const entryOf = (section: string) => NAV.find(([id, , , also]) => id === section || also.includes(section)) || NAV[1];

export function Settings({ s, info, section, setSection, close, say, refreshInfo, review }: { s: State; info: Info; section: string; setSection: (section: string) => void; close: () => void; say: Say; refreshInfo: () => unknown; review?: () => void }) {
  const [entry, , pane, , , lockable] = entryOf(section);
  if (entry === 'integrations' && INTEGRATIONS.some(([x]) => x === section)) lastIntegration = section;
  const locked = s.mode === 'show';
  return html`<div class="scrim" onMouseDown=${(e: MouseEvent) => { if (e.target === e.currentTarget) close(); }}>
    <div class="modal">
      <nav><h3>${t('Settings')}</h3>${NAV.map(([id, , , , opens]) => html`<button key=${id} data-section=${id} class=${cx(entry === id && 'on')} onClick=${() => setSection(opens ? opens() : id)}>${sectionLabel(id)}</button>`)}</nav>
      <div class="pane">
        <button class="btn ghost small icon close" onClick=${close}>×</button>
        ${locked && lockable ? html`<div class="problem warning" style="margin-bottom:14px">${t('Show mode: the show’s settings are locked. Switch to Edit to change them.')}</div>` : null}
        <${pane} s=${s} info=${info} say=${say} refreshInfo=${refreshInfo} review=${review} section=${section} setSection=${setSection} />
      </div>
    </div>
  </div>`;
}
