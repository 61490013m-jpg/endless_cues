// What is happening now: the waveform of what is playing (with its markers and loop lane), Active Cues, and the mixer.
import { html, useState, useEffect, useRef, cmd, edit, setCue, clock, db, cx, composing, t, tn } from './lib.js';
import * as Lanes from '../../core/audio/lanes.js';
import { lentTempo } from '../../core/audio/tempo.js';
import { bpmText, sectionAt, barsOf, barBeatAt, nearestBar, loopFromHere } from './Tempo.js';
import { DialFace } from './Knob.js';
import type { State, CueIndex, Cue, Reply, Command } from './lib.js';
import type { VNode } from 'preact';
import type { Marker, Envelope } from '../../core/show/types';
import type { Pending } from './app.js';

/** A stretch of a sound, as the loop lane draws it. */
export interface Span { start: number; end: number; name?: string }
/** What the waveform and the pin read of a sound playing (a line of the engine's Active Cues). */
export interface Sounding { id: string; armed?: Span[]; holding?: boolean; region?: Span | null; exact?: boolean }
/** A sound's waveform as the host reads it: a peak and a loudness per column, 0 … 1. */
interface Peaks { peaks: number[]; rms?: number[] }
/** A line of Active Cues (the engine's `active()`), and the line of a sound playing. */
type Line = State['engine']['active'][number];
type AudioLine = Extract<Line, { file: unknown }>;
const isAudio = (a: Line): a is AudioLine => a.kind === 'audio';

const peaksCache = new Map<string, Peaks | null>();        // file -> { peaks, rms } (null: none to be had)

export interface WaveformProps {
  file?: string; duration: number; position?: number | null; markers?: Marker[]; loops?: Span[]; active?: Sounding | null; from?: number; cutAt?: number;
  onSeek?: (t: number) => void; onLoop?: (g: Span) => void; onRegion?: (g: Span, fine: boolean) => void; small?: boolean; pin?: number | null; bars?: number[]; tall?: boolean; envelope?: Envelope | null;
  /** what to do with the place marked: drawn beside it, on the waveform */
  pinTools?: VNode | null;
}

/** A sound drawn as loudness (RMS) inside its peaks, with a cursor, markers and — above it — the loop lane. */
export function Waveform({ file, duration, position, markers = [], loops = [], active, from = 0, cutAt, onSeek, onLoop, onRegion, small, pin = null, bars = [], tall, envelope = null, pinTools = null }: WaveformProps) {
  const canvas = useRef<HTMLCanvasElement>(null), box = useRef<HTMLDivElement>(null);
  // a drag across the waveform (with onRegion): the stretch to go round, drawn as it is made; a click still seeks
  const [sweep, setSweep] = useState<{ x0: number; x1: number } | null>(null);
  const swept = useRef(false), drag = useRef<{ x0: number; x1: number } | null>(null);      // (the drag itself in a ref: its events can come faster than a redraw)
  const [data, setData] = useState<Peaks | null | undefined>(file ? peaksCache.get(file) : undefined);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    let alive = true, tries = 0;
    setData(file ? peaksCache.get(file) : undefined);
    if (!file || peaksCache.has(file)) return undefined;
    const ask = async () => {
      const r: Reply | null = await window.ec.cmd({ op: 'peaks', file });
      if (!alive) return;
      if (r && r.pending && tries++ < 40) { setTimeout(ask, 300); return; }
      const got = r && r.peaks ? { peaks: r.peaks, rms: r.rms } : null;
      peaksCache.set(file, got); setData(got);
    };
    ask();
    return () => { alive = false; };
  }, [file]);
  useEffect(() => {
    const ro = new ResizeObserver(() => setWidth(box.current ? box.current.clientWidth : 0));
    ro.observe(box.current!);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    const c = canvas.current;
    if (!c || !width) return;
    const dpr = window.devicePixelRatio || 1, h = c.clientHeight;
    c.width = Math.round(width * dpr); c.height = Math.round(h * dpr);
    const g = c.getContext('2d')!;
    g.scale(dpr, dpr);
    g.clearRect(0, 0, width, h);
    const css = getComputedStyle(document.documentElement);
    const mid = h / 2;
    g.fillStyle = css.getPropertyValue('--line'); g.fillRect(0, mid, width, 1);
    if (!data) return;
    const n = data.peaks.length;
    const played = duration > 0 && position != null ? (position / duration) * width : -1;
    const go = css.getPropertyValue('--go');
    for (const [arr, a] of [[data.peaks, css.getPropertyValue('--bg-4')], [data.rms || data.peaks, css.getPropertyValue('--text-2')]] as [number[], string][]) {
      const isRms = arr !== data.peaks || !data.rms;
      for (let x = 0; x < width; x++) {
        const v = arr[Math.min(n - 1, Math.floor((x / width) * n))] || 0;
        const y = Math.max(0.5, v * (mid - 3));
        g.fillStyle = x < played ? go : a;
        g.globalAlpha = x < played ? (isRms ? 0.95 : 0.35) : 1;
        g.fillRect(x, mid - y, 1, y * 2);
      }
    }
    g.globalAlpha = 1;
    // outside the part that plays (before Start at, after End at): dimmed
    g.fillStyle = 'rgba(8,9,10,.62)';
    if (duration > 0 && from > 0) g.fillRect(0, 0, (from / duration) * width, h);
    if (duration > 0 && cutAt != null && cutAt > 0 && cutAt < duration) g.fillRect((cutAt / duration) * width, 0, width, h);
  }, [data, width, duration, Math.round((position || 0) * 4), from, cutAt]);

  const pct = (t: number) => (duration > 0 ? `${Math.max(0, Math.min(100, (t / duration) * 100))}%` : '0%');
  const near = (a: Span | null | undefined, b: Span | null | undefined) => a && b && Math.abs(a.start - b.start) < 0.02 && Math.abs(a.end - b.end) < 0.02;
  const armed = (active && active.armed) || [];
  return html`<div>
    ${loops.length > 0 && html`<div class="lane">${loops.map((g, i) => {
      const holding = active && active.holding && near(active.region, g);
      return html`<button class=${cx('loop', armed.some((x) => near(x, g)) && 'armed', holding && 'holding')} style=${`left:${pct(g.start)};width:calc(${pct(g.end - g.start)} - 2px)`}
        title=${onLoop ? (holding ? t('Holding: click to let go') : t('Click to hold here')) : `${clock(g.start)}–${clock(g.end)}`}
        onClick=${() => onLoop && onLoop({ start: g.start, end: g.end })}>${holding ? '⟳ ' : ''}${g.name || t('Loop {n}', { n: i + 1 })}</button>`;
    })}</div>`}
    <div ref=${box} class=${cx('wave', small && 'small', tall && 'tall')} onClick=${(e: MouseEvent) => { if (swept.current) { swept.current = false; return; } if (!onSeek || !(duration > 0)) return; const r = box.current!.getBoundingClientRect(); onSeek(((e.clientX - r.left) / r.width) * duration); }}
      onPointerDown=${(e: PointerEvent) => { if (!onRegion || !(duration > 0) || e.button !== 0) return; const r = box.current!.getBoundingClientRect(); try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* a pointer the page did not see go down */ } drag.current = { x0: e.clientX - r.left, x1: e.clientX - r.left }; setSweep(drag.current); }}
      onPointerMove=${(e: PointerEvent) => { if (!drag.current) return; const r = box.current!.getBoundingClientRect(); drag.current = { ...drag.current, x1: Math.max(0, Math.min(r.width, e.clientX - r.left)) }; setSweep(drag.current); }}
      onPointerUp=${(e: PointerEvent) => { const g = drag.current; drag.current = null; setSweep(null); if (!g || !onRegion || Math.abs(g.x1 - g.x0) < 6) return; swept.current = true; const w = box.current!.getBoundingClientRect().width, t = (x: number) => (x / w) * duration; onRegion({ start: t(Math.min(g.x0, g.x1)), end: t(Math.max(g.x0, g.x1)) }, e.shiftKey); }}
      onPointerCancel=${() => { drag.current = null; setSweep(null); }}>
      <canvas ref=${canvas}></canvas>
      ${duration > 0 ? bars.slice(0, 600).map((t, i) => html`<div class=${cx('barline', i % 4 === 0 && 'four')} style=${`left:${pct(t)}`}></div>`) : null}
      ${markers.map((m) => html`<div class="marker" style=${`left:${pct(m.at)}`}><span>${m.name}</span></div>`)}
      ${envelope && envelope.length && duration > 0 && width ? html`<svg class="envline" width=${width} height="100%" viewBox=${`0 0 ${width} 100`} preserveAspectRatio="none" aria-hidden="true">
        <path d=${Array.from({ length: Math.floor(width / 3) + 1 }, (_, i) => { const x = Math.min(width, i * 3), d = Lanes.envelopeAt(envelope, (x / width) * duration); return `${i ? 'L' : 'M'}${x} ${((1 - toPos(d)) * 92 + 4).toFixed(1)}`; }).join(' ')} /></svg>` : null}
      ${position != null && duration > 0 ? html`<div class="cursor" style=${`left:${pct(position)}`}></div>` : null}
      ${sweep && Math.abs(sweep.x1 - sweep.x0) >= 6 ? html`<div class="sweep" style=${`left:${Math.min(sweep.x0, sweep.x1)}px;width:${Math.abs(sweep.x1 - sweep.x0)}px`}></div>` : null}
      ${pin != null && duration > 0 ? html`<div class="pin" style=${`left:${pct(pin)}`}><span>${clock(pin)}</span></div>` : null}
      ${pin != null && duration > 0 && pinTools ? html`<div class=${cx('pin-at', pin / duration > 0.6 && 'flip')} style=${`left:${pct(pin)}`}>${pinTools}</div>` : null}
      ${!data && file ? html`<div class="nothing" style="padding:0;position:absolute;inset:0;display:grid;place-items:center">${data === null ? t('No waveform for this file') : t('Reading the waveform…')}</div>` : null}
    </div>
  </div>`;
}

/** The place marked on a playing track: a click on its waveform leaves it there, with its time. Skip jumps to it,
 *  Fade to crossfades to it inside the track; the marker stays, so Skip again goes back to the same spot. */
export function usePin(a: Sounding | null | undefined) {
  const [pin, setPin] = useState<{ id: string; t: number } | null>(null);
  const t = a && pin && pin.id === a.id ? pin.t : null;
  const place = (x: number) => { if (!a) return; setPin({ id: a.id, t: Math.round(x * 100) / 100 }); cmd({ op: 'prepare', id: a.id }); };
  return { t, place, clear: () => setPin(null) };
}
/** A place marked on a playing track (`usePin`). */
export type Pin = ReturnType<typeof usePin>;
export function PinControls({ a, pin, on = null, went = null, onWave = false }: { a: Sounding; pin: Pin; on?: 'bar' | 'beat' | null; went?: ((r: Reply, name: string) => void) | null; onWave?: boolean }) {
  if (pin.t == null) return null;
  // (`on` 'bar': the Playing strip's "on the bar" is ticked, so both leave on the track's next bar line)
  const go = (c: Extract<Command, { op: 'seek' | 'fadeto' }>) => cmd({ ...c, ...(on ? { on } : {}) }).then((r) => went && went(r, clock(pin.t!)));
  const skip = t('Skip'), fadeTo = t('Fade to'), clear = t('Clear');   // i18n: verbs, buttons: jump, or crossfade, to the place marked on a playing track; forget the mark
  // (on the waveform, beside the mark: the next step after the click that placed it. A click here is not one on the waveform)
  const mine = (e: Event) => e.stopPropagation();
  if (onWave) return html`<span class="pin-tools" data-pin-tools onClick=${mine} onPointerDown=${mine}>
    <button class="btn small primary" data-pin-skip onClick=${() => go({ op: 'seek', id: a.id, t: pin.t! })} title=${on ? t('Jump there on the next bar') : t('Jump there now')}>${skip} ▸</button>
    <button class="btn small" data-pin-fade onClick=${() => go({ op: 'fadeto', id: a.id, t: pin.t!, secs: 1.5 })} title=${on ? t('Crossfade there over 1.5 s, on the next bar') : a.exact ? t('Crossfade there over 1.5 s') : t('Still reading the track: a jump for now')}>${fadeTo}</button>
    <button class="btn small icon" onClick=${pin.clear} title=${clear}>×</button></span>`;
  return html`<span class="row-flex" style="gap:5px"><span class="chip mark">◆ ${clock(pin.t)}</span>
    <button class="btn small" data-pin-skip onClick=${() => go({ op: 'seek', id: a.id, t: pin.t! })} title=${on ? t('Jump there on the next bar') : t('Jump there now')}>${skip}</button>
    <button class="btn small" onClick=${() => go({ op: 'fadeto', id: a.id, t: pin.t!, secs: 1.5 })} title=${on ? t('Crossfade there over 1.5 s, on the next bar') : a.exact ? t('Crossfade there over 1.5 s') : t('Still reading the track: a jump for now')}>${fadeTo}</button>
    <button class="btn ghost small" onClick=${pin.clear}>${clear}</button></span>`;
}

// What the strip remembers while the window is open: whether its extra tools are folded out, and "on the bar".
const strip = { more: false, onBar: false };
const LOOP_BARS = [1, 2, 4, 8], LOOP_SECS = [2, 4, 8, 16];

/** The strip under the list: the longest sound playing (or the selected one, if it is playing), big enough to steer by.
 *  Its row of tools is what a show needs when it leaves the script: go round the next few bars from here until let
 *  go (no region drawn first), skip or crossfade to a marker or to a place clicked on the waveform (on the bar, when
 *  that is ticked), mark where the track is. A sound with no tempo shows none of the bar tools, only the way to
 *  find one; the rest is behind More. */
export function Playing({ s, byId, selected, size = 'normal' }: { s: State; byId: CueIndex; selected: Cue[]; size?: string }) {
  const audio = s.engine.active.filter(isAudio);
  const sel = selected.length === 1 ? audio.find((a) => a.id === selected[0].id || a.parent === selected[0].id) : null;
  // the longest thing sounding is the bed the operator steers by
  const a = sel || audio.slice().sort((x, y) => (y.total || 0) - (x.total || 0))[0] || null;
  const pin = usePin(a);
  const [more, setMoreState] = useState(strip.more);
  const [onBar, setOnBarState] = useState(strip.onBar);
  const [finding, setFinding] = useState(false);
  const [going, setGoing] = useState<{ id: string; text: string } | null>(null);           // { id, text }: a skip or a fade waiting for its bar line
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  if (!a) return null;
  const x = byId.get(a.id);
  const own: Partial<Cue> = x ? x.cue : {};
  // a track with no tempo of its own is played to the bars of a cue started beside it (its click, in its group),
  // as the engine has them: the strip says whose bars they are
  const lent = x && !own.tempo ? lentTempo(x.cue, x.parent) : null;
  const cue: Partial<Cue> = lent ? { ...own, tempo: lent.tempo } : own;
  const lender = lent ? lent.from.name || lent.from.number || t('the cue beside it') : '';
  const editMode = s.mode !== 'show';
  const sec = sectionAt(cue.tempo, a.elapsed);
  const beat = sec ? 60 / sec.bpm : 0;
  const bb = barBeatAt(cue.tempo, a.elapsed);
  const on = sec && onBar ? 'bar' : null;
  const setMore = (v: boolean) => { strip.more = v; setMoreState(v); };
  const setOnBar = (v: boolean) => { strip.onBar = v; setOnBarState(v); };
  const near = (p: Span | null | undefined, q: Span | null | undefined) => p && q && Math.abs(p.start - q.start) < 0.02 && Math.abs(p.end - q.end) < 0.02;
  // a loop made here (not one of the cue's own regions) is drawn in the lane with the others, named by its length
  const free = [a.region, ...(a.armed || [])].filter((g): g is Span => !!g && !(a.loops || []).some((l: Span) => near(l, g)));
  const nameOf = (g: Span) => { const n = beat ? (g.end - g.start) / beat : 0, bars = n / (sec ? sec.bar : 4); return beat ? (Math.abs(bars - Math.round(bars)) < 0.01 && bars >= 1 ? `${Math.round(bars)} bar${Math.round(bars) === 1 ? '' : 's'}` : `${Math.round(n * 4) / 4} beat${Math.abs(n - 1) < 0.01 ? '' : 's'}`) : `${Math.round((g.end - g.start) * 10) / 10} s`; };
  const lane = [...(a.loops || []), ...free.filter((g, i) => !free.slice(0, i).some((y) => near(y, g))).map((g) => ({ ...g, name: nameOf(g) }))];
  const looping = a.holding || (a.armed || []).length > 0;
  // a stretch dragged on the waveform goes round at once, its ends on the nearest beats (⇧: where they were let go)
  const onBeat = (t: number) => { const q = sectionAt(cue.tempo, t); if (!q) return t; const b = 60 / q.bpm; return Math.round((q.first + Math.round((t - q.first) / b) * b) * 1000) / 1000; };
  const sweepLoop = (g: Span, fine: boolean) => { const s0 = fine ? g.start : onBeat(g.start), e0 = fine ? g.end : onBeat(g.end); if (e0 - s0 >= 0.2) cmd({ op: 'loop', id: a.id, region: { start: Math.round(s0 * 1000) / 1000, end: Math.round(e0 * 1000) / 1000 }, free: true }); };
  // a stretch going round that is not one of the cue's own regions can be kept as one (Edit mode)
  const keep = free.find((g) => near(g, a.region)) || null;
  const keepIt = () => { if (keep && x) setCue(a.id, { loops: [...(cue.loops || []), { start: keep.start, end: keep.end, name: nameOf(keep) }].sort((p, q) => p.start - q.start) }, 'keep loop region'); };
  const loop = (len: number, inBeats: boolean) => { const g = loopFromHere(cue.tempo, a, len, inBeats); if (g) cmd({ op: 'loop', id: a.id, region: g, free: true }); };
  // a move that waits for the bar says so until it lands (nothing is heard to change for up to a bar)
  const went = (r: Reply, name: string) => { if (!r || !(r.wait > 0.2)) return; clearTimeout(timer.current); setGoing({ id: a.id, text: t('→ {name} on the bar', { name }) }); timer.current = setTimeout(() => setGoing(null), r.wait * 1000); };
  const toMarker = (mk: Marker, fade: boolean) => { const t = on ? nearestBar(cue.tempo, mk.at) : mk.at; cmd({ op: fade ? 'fadeto' : 'seek', id: a.id, t, ...(fade ? { secs: 1.5 } : {}), ...(on ? { on } : {}) }).then((r) => went(r, mk.name)); };
  const markHere = () => cmd({ op: 'mark-here', id: a.id });      // (the host knows where the track is to the moment; this page, to its last redraw)
  const findTempo = async () => { setFinding(true); await cmd({ op: 'tempo-find', ids: [a.id], again: false }); setFinding(false); };
  const markers = (a.markers || []).slice(0, 8);
  const noLoop = a.stretched ? t('Keeping its pitch, it cannot loop') : '';
  const HOLDING = t('HOLDING');                                      // i18n: a status chip, in capitals: a loop is going round until let go
  const [resume, pause, stop] = [t('Resume'), t('Pause'), t('Stop')];  // i18n: verbs, buttons for the sound playing
  const keepWord = t('Keep');                                         // i18n: verb, a button: keep this loop as one of the sound's regions
  const loopWord = t('Loop'), barsWord = t('bars');                   // i18n: "Loop [1] [2] [4] [8] bars": a label, buttons, a label; loop that many bars from here
  const hereWord = t('here');                                         // i18n: a button "+ here": a marker where the track is now
  // (Show mode: where the track is, how long is left and the bar are read from a step back, as the standby is; larger
  // again with Appearance ▸ Large)
  const left = a.total && !a.loop ? Math.max(0, (a.end || a.total) - a.elapsed) : null;
  return html`<div class=${cx('playing', !editMode && 'show', size === 'large' && 'large')}>
    <div class="head">
      <span class=${cx('dot', a.paused ? 'standby' : 'go')}></span>
      <span class="name">${a.topNumber ? a.topNumber + ' · ' : ''}${a.name}</span>
      ${a.holding ? html`<span class="chip warn">⟳ ${HOLDING}</span>` : null}
      ${going && going.id === a.id ? html`<span class="chip" data-going>${going.text}</span>` : null}
      <span class="grow"></span>
      ${lent ? html`<span class="dim" data-bars-from title=${t('This sound has no tempo of its own: its bars are those of {cue}, which plays beside it', { cue: lender })}>${t('Bars from {cue}', { cue: lender })}</span>` : null}
      ${bb ? html`<span class="t bb" data-barbeat title=${t('Bar {bar}, beat {beat} · {bpm} bpm', { bar: bb.bar, beat: bb.beat, bpm: bpmText(sec!.bpm) })}>${bb.bar}.${bb.beat}</span>` : null}
      <span class="t" data-playing-time>${clock(a.elapsed)} <span class="dim">/ ${a.total ? clock(a.total) : '—'}</span></span>
      ${!editMode && left != null ? html`<span class="t left" data-playing-left title=${t('Time left')}>−${clock(left)}</span>` : null}
      <button class="btn small" onClick=${() => cmd({ op: 'toggle', id: a.id })}>${a.paused ? resume : pause}</button>
      <button class="btn small" onClick=${() => cmd({ op: 'stop', id: a.id })}>${stop}</button>
    </div>
    <${Waveform} small file=${a.file} duration=${a.total} position=${a.elapsed} markers=${a.markers || []} loops=${lane} active=${a} from=${0} cutAt=${cue.cutAt} pin=${pin.t} envelope=${cue.envelope}
      pinTools=${html`<${PinControls} a=${a} pin=${pin} on=${on} went=${went} onWave />`}
      bars=${barsOf(cue.tempo, a.total)} onSeek=${(t: number) => pin.place(on ? nearestBar(cue.tempo, t) : t)} onLoop=${(g: Span) => cmd({ op: 'loop', id: a.id, region: g, free: true })} onRegion=${a.stretched ? undefined : sweepLoop} />
    <div class="ptools" data-ptools>
      ${looping ? html`<button class="btn small standby" data-letgo onClick=${() => cmd({ op: 'hold', id: a.id })} title=${t('Plays this pass out (L)')}>${a.holding ? t('Let go') : t('Will hold · let go')}</button>${keep && editMode && x ? html`<button class="btn ghost small" data-keep-loop onClick=${keepIt} title=${t('Keep this stretch as one of the sound’s loop regions')}>${keepWord}</button>` : null}`
        : sec ? html`<span class="lbl">${loopWord}</span>${LOOP_BARS.map((n) => html`<button class="btn small" data-loop-bars=${n} disabled=${!!a.stretched} onClick=${() => loop(n * sec.bar, true)} title=${noLoop || tn(n, 'Loop {n} bar from here (L lets go)', 'Loop {n} bars from here (L lets go)')}>${n}</button>`)}<span class="lbl">${barsWord}</span>` : null}
      ${markers.length ? html`${looping || sec ? html`<span class="sep"></span>` : null}${markers.map((mk: Marker) => html`<button class="btn small" data-marker onClick=${(e: MouseEvent) => toMarker(mk, e.shiftKey)} title=${on ? t('Skip to {time} on the bar (⇧: crossfade)', { time: clock(mk.at) }) : t('Skip to {time} (⇧: crossfade)', { time: clock(mk.at) })}>${mk.name}</button>`)}` : null}
      ${pin.t == null ? html`<span class="dim pin-hint">${t('Click the waveform to mark a place to skip to')}</span>` : null}
      <span class="grow"></span>
      ${!cue.tempo && cue.id && cue.file ? html`<button class="btn ghost small" data-find-tempo-here disabled=${finding || !editMode} onClick=${findTempo} title=${editMode ? t('Listen for this sound’s beat') : t('Show mode: switch to Edit to find it')}>${finding ? t('Listening…') : t('Find the tempo')}</button>` : null}
      <button class=${cx('btn ghost small', more && 'on')} data-more onClick=${() => setMore(!more)}>${t('More')} ${more ? '▴' : '▾'}</button>
    </div>
    ${more ? html`<div class="ptools more" data-ptools-more>
      <span class="lbl">${loopWord}</span>
      ${sec ? [1, ...(sec.bar > 2 ? [2] : [])].map((n) => html`<button class="btn small" data-loop-beats=${n} disabled=${!!a.stretched || looping} onClick=${() => loop(n, true)} title=${noLoop || tn(n, 'Loop {n} beat from here (L lets go)', 'Loop {n} beats from here (L lets go)')}>${tn(n, '{n} beat', '{n} beats')}</button>`)
        : LOOP_SECS.map((n) => html`<button class="btn small" data-loop-secs=${n} disabled=${!!a.stretched || looping} onClick=${() => loop(n, false)} title=${noLoop || t('Loop {n} s from here (L lets go)', { n })}>${n} s</button>`)}
      <span class="sep"></span>
      <button class="btn small" data-mark-here disabled=${!editMode || !cue.id} onClick=${markHere} title=${editMode ? t('Keep a marker where it is now') : t('Show mode: markers are made in Edit')}>+ ${hereWord}</button>
      ${sec ? html`<label class="check" title=${t('Skips and crossfades leave and land on the bar')}><input type="checkbox" data-on-bar checked=${onBar} onChange=${(e: Event) => setOnBar((e.target as HTMLInputElement).checked)} /> ${t('on the bar')}</label>
        <span class="grow"></span><span class="dim" style="font-size:11.5px">${t('{bpm} bpm · {n} in a bar', { bpm: bpmText(sec.bpm), n: sec.bar })}</span>` : null}
    </div>` : null}
  </div>`;
}

// faders: −60 … +12 dB, with more of the travel given to the top (where the work is)
export const toPos = (d: number) => (d <= -60 ? 0 : Math.pow((Math.max(-60, Math.min(12, d)) + 60) / 72, 2.2));
export const toDb = (p: number) => (p <= 0.001 ? -60 : Math.round((Math.pow(p, 1 / 2.2) * 72 - 60) * 2) / 2);

function Fader({ value, peaks, onLive, onCommit, locked = false }: { value: number; peaks: number | number[]; onLive: (d: number) => void; onCommit: (d: number) => void; locked?: boolean }) {
  const [drag, setDrag] = useState<number | null>(null);
  const shown = drag !== null ? drag : value;
  const two = Array.isArray(peaks);
  return html`<div class=${cx('fader', locked && 'locked')} onDblClick=${locked ? null : () => { onLive(0); onCommit(0); }} title=${locked ? t('Show mode: the mixer is locked') : t('Double-click: 0 dB')}>
    ${(two ? peaks : [peaks]).map((p: number | undefined, i: number) => html`<div class=${cx('meter', two && 'two', i === 1 && 'b')}><i style=${`width:${toPos(p ?? -60) * 100}%`}></i></div>`)}
    <div class="zero" style=${`left:${toPos(0) * 100}%`}></div>
    <input type="range" min="0" max="1" step="0.001" value=${toPos(shown)} disabled=${locked}
      onInput=${(e: Event) => { const d = toDb(Number((e.target as HTMLInputElement).value)); setDrag(d); onLive(d); }}
      onChange=${(e: Event) => { const d = toDb(Number((e.target as HTMLInputElement).value)); setDrag(null); onCommit(d); }} />
  </div>`;
}

/** A pending change's mark beside its control: yellow, says what the saved value was, and ↺ puts that one control back. */
export function Was({ was, onBack }: { was: unknown; onBack?: (() => void) | null }) {
  if (was === undefined) return null;
  return html`<span class="was" title=${t('Not saved yet. Saved: {was}', { was: String(was) })}><i></i>${onBack ? html`<button onClick=${(e: MouseEvent) => { e.stopPropagation(); onBack(); }} title=${t('Put back to {was}', { was: String(was) })}>↺</button>` : null}</span>`;
}

/** A bus level as a round knob, and nothing beside it: drag up or down (Shift: finer), or the scroll wheel;
 *  double-click to type a level; ⌥-click sends it home (0 dB). It takes the keyboard too (Tab to it): the arrows
 *  step it by 1 dB (Shift: 0.5), Enter types a level. The move is heard as it is made, and is
 *  pending until the show is saved. */
function Knob({ name, value, peak, was, onLive, onCommit, onBack, locked = false }: { name: string; value: number; peak?: number; was: unknown; onLive: (d: number) => void; onCommit: (d: number) => void; onBack?: () => void; locked?: boolean }) {
  const [drag, setDrag] = useState<number | null>(null);
  const [typing, setTyping] = useState(false);
  const start = useRef<{ y: number; v: number } | null>(null), wheelTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined), live = useRef(value), dial = useRef<HTMLSpanElement>(null);
  const shown = drag !== null ? drag : value;
  live.current = shown;
  const clamp = (d: number) => Math.max(-60, Math.min(12, Math.round(d * 2) / 2));
  const set = (d: number) => { d = clamp(d); onLive(d); onCommit(d); };
  const step = (by: number) => set((live.current <= -60 && by > 0 ? -40 : live.current) + by);
  const down = (e: PointerEvent) => {
    if (e.altKey) { e.preventDefault(); set(0); return; }
    e.preventDefault(); (e.currentTarget as Element).setPointerCapture(e.pointerId); start.current = { y: e.clientY, v: Math.max(-60, shown) };
  };
  const move = (e: PointerEvent) => { if (!start.current) return; const d = clamp(start.current.v + (start.current.y - e.clientY) * (e.shiftKey ? 0.05 : 0.25)); if (d !== live.current) { setDrag(d); onLive(d); } };
  const up = () => { if (!start.current) return; start.current = null; const d = live.current; setDrag(null); if (d !== value) onCommit(d); };
  const wheel = (e: WheelEvent) => { e.preventDefault(); const d = clamp(live.current + (e.deltaY < 0 ? 0.5 : -0.5)); setDrag(d); onLive(d); clearTimeout(wheelTimer.current); wheelTimer.current = setTimeout(() => { setDrag(null); onCommit(live.current); }, 350); };
  // (the keys a knob takes are only these, and only once Tab has given it the keyboard (a click does not): Space and Esc
  // still reach GO and Panic. The window's own keys step aside for them, app.ts)
  const key = (e: KeyboardEvent) => {
    const by = e.shiftKey ? 0.5 : 1;
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); step(by); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') { e.preventDefault(); e.stopPropagation(); step(-by); }
    else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); setTyping(true); }
  };
  const typed = (text: string | null) => {
    setTyping(false);
    if (text !== null) { const t = String(text).trim().replace(/\s*db$/i, '').replace('−', '-'); const d = /^-?inf/i.test(t) ? -60 : Number(t); if (t !== '' && Number.isFinite(d)) set(d); }
    setTimeout(() => { const d = dial.current && dial.current.querySelector('svg'); if (d) d.focus(); }, 0);
  };
  // the dial: −60 dB at 7 o'clock round to +12 dB at 5 o'clock; the arc from 0 dB shows a cut or a boost at a glance
  // (Show mode: drawn, metered and read, and nothing moves it; a Mix cue still does)
  if (locked) return html`<div class=${cx('knob locked', was !== undefined && 'pending')}>
    <div class="kname">${name}<${Was} was=${was} /></div>
    <div class="kbody"><span class="kwrap"><${DialFace} pos=${toPos(value)} origin=${toPos(0)} peak=${toPos(peak ?? -60)} title=${t('Show mode: the mixer is locked')}
      role="slider" aria-label=${t('{name} level', { name })} aria-valuemin="-60" aria-valuemax="12" aria-valuenow=${value} aria-disabled="true" /></span></div>
    <div class="kval-text">${db(value, false)}</div>
  </div>`;
  return html`<div class=${cx('knob', was !== undefined && 'pending')}>
    <div class="kname">${name}<${Was} was=${was} onBack=${onBack} /></div>
    <div class="kbody">
      <span class="kwrap" ref=${dial}><${DialFace} pos=${toPos(shown)} origin=${toPos(0)} peak=${toPos(peak ?? -60)} title=${t('Drag or scroll. Double-click to type. ⌥-click: 0 dB.')}
        tabindex="0" role="slider" aria-label=${t('{name} level', { name })} aria-valuemin="-60" aria-valuemax="12" aria-valuenow=${shown}
        onMouseDown=${(e: MouseEvent) => e.preventDefault()} onPointerDown=${down} onPointerMove=${move} onPointerUp=${up} onPointerCancel=${up} onWheel=${wheel} onKeyDown=${key}
        onDblClick=${(e: MouseEvent) => { if (!e.altKey) setTyping(true); }} /></span>
    </div>
    ${typing ? html`<input class="kval-type mono" data-knob-type autofocus value=${shown <= -60 ? '-inf' : String(shown)}
        ref=${(el: HTMLInputElement | null) => { if (el && document.activeElement !== el) { el.focus(); el.select(); } }}
        onKeyDown=${(e: KeyboardEvent & { currentTarget: HTMLInputElement }) => { e.stopPropagation(); if (e.key === 'Enter' && !composing(e)) typed(e.currentTarget.value); else if (e.key === 'Escape') typed(null); }}
        onBlur=${(e: FocusEvent & { currentTarget: HTMLInputElement }) => typing && typed(e.currentTarget.value)} />`
      : html`<div class="kval-text" onDblClick=${() => setTyping(true)}>${db(shown, false)}</div>`}
  </div>`;
}

/** The side panel: what is playing, the assistant's resident, the network's last messages (only once this viewer
 *  has asked for them: `network`, from the ⋯ menu) and the mixer. With nothing playing, the first part is one line;
 *  the mixer stays where it is either way, so it never moves under a hand when a cue starts. */
export function Sidebar({ s, byId, openSettings, openMonitor, pending, resident = null, network = false }: { s: State; byId: CueIndex; openSettings: (section: string) => void; openMonitor?: () => void; pending: Pending; resident?: unknown; network?: boolean }) {
  const e = s.engine, m = s.mixer;
  const audio = e.active.filter(isAudio);
  const minor = e.active.filter((a) => a.kind !== 'audio');
  // a Timecode cue running: the time it is sending now
  const tcOut = (id: string) => { const t = ((s.timecode || {}).out || []).find((x) => x.id === id); return t ? t.text : ''; };
  const lv = m.level || [];
  const nextWord = t('next');                                  // i18n: a small button on a playlist playing: on to its next sound
  const DUCK = t('DUCK'), LIMIT = t('LIMIT');                  // i18n: short, in capitals: lamps lit while a bus is ducked, while the limiter works
  const defaultsWord = t('Defaults');                          // i18n: a button: every mixer level back to 0 dB
  const rec = t('Rec');                                        // i18n: short: a button, record the outputs
  // Show mode: the mixer is locked as editing is (the levels are drawn and metered; Panic and the cues still move them)
  // (Rec is not part of it: recording what the house hears never changes it, and a show is often recorded from Show mode)
  const locked = s.mode === 'show';
  const lockedWhy = t('Show mode: the mixer is locked');
  // folded to its heading (this window's storage, per viewer): what is wrong or turned down is still said under it
  const [folded, setFolded] = useState(() => { try { return localStorage.getItem('ec.mixerFolded') === '1'; } catch { return false; } });
  const fold = () => { const on = !folded; try { localStorage.setItem('ec.mixerFolded', on ? '1' : '0'); } catch { /* no storage: it is only for now */ } setFolded(on); };
  useEffect(() => { const open = () => setFolded(false); window.addEventListener('ec-mixer-open', open); return () => window.removeEventListener('ec-mixer-open', open); }, []);
  const silent = (b: State['mixer']['buses'][number]) => (b.live !== undefined ? b.live : b.db) <= -60;
  return html`<div class="side">
    <div class="tabs"><button class=${cx('on', !e.active.length && 'idle')} data-active-head>${e.active.length ? t('Active cues · {n}', { n: e.active.length }) : t('Nothing playing')}</button></div>
    <div class="side-body" style="display:flex;flex-direction:column">
      <div style="flex:1;min-height:120px">
        ${audio.map((a) => html`<div class=${cx('act', a.paused && 'paused')} key=${a.id}>
          <div class="top"><span class="n">${a.topNumber}</span><span class="name">${a.name}</span><span class="t">${a.loop ? clock(a.elapsed) + ' ⟳' : a.total ? '−' + clock(Math.max(0, (a.end || a.total) - a.elapsed)) : clock(a.elapsed)}</span></div>
          <div class="bar" title=${s.mode === 'show' ? t('Show mode: skip from the waveform below') : t('Click to skip there')} onClick=${(ev: MouseEvent & { currentTarget: HTMLElement }) => { if (!a.total || s.mode === 'show') return; const r = ev.currentTarget.getBoundingClientRect(); cmd({ op: 'seek', id: a.id, t: ((ev.clientX - r.left) / r.width) * a.total }); }}><i style=${`width:${a.total ? Math.min(100, (a.elapsed / a.total) * 100) : 0}%`}></i></div>
          <div class="ctl">
            <button class="btn small" onClick=${() => cmd({ op: 'toggle', id: a.id })}>${a.paused ? '▶' : '❙❙'}</button>
            <button class="btn small" title=${t('Fade out and stop (again, or ⇧: stop dead)')} onClick=${(ev: MouseEvent) => cmd({ op: 'stop', id: a.id, fade: !ev.shiftKey && a.fadingTo == null })}>■</button>
            ${a.holding ? html`<button class="chip warn" title=${a.count ? t('Lets go after its last pass. Click or L: now') : t('Click or L to let go')} onClick=${() => cmd({ op: 'hold', id: a.id })}>⟳ ${a.count ? t('{pass} of {of} · let go', { pass: a.count.pass, of: a.count.of }) : t('holding · let go')}</button>`
              : (a.armed || []).length ? html`<button class="chip" title=${t('A loop ahead is armed. Click or L to disarm')} onClick=${() => cmd({ op: 'hold', id: a.id })}>⟳ ${t('will hold')}</button>`
              : (a.loops || []).some((l: Span) => l.end > a.elapsed + 0.05) ? html`<button class="chip" title=${t('Hold the next loop (L)')} onClick=${() => cmd({ op: 'hold', id: a.id })}>⟳ ${t('hold next')}</button>` : null}
            ${a.playlist ? html`<button class="chip" title=${t('Fade out, play the next')} onClick=${() => cmd({ op: 'playlist-next', id: a.playlist! })}>${nextWord} ▸</button>` : null}
            <span class="lvl" title=${a.duck ? (a.duck > 0 ? t('Boosted +{db} dB by a running cue', { db: a.duck }) : t('Ducked {db} dB by a running cue', { db: a.duck })) : ''}>${a.fadingTo != null ? `${db(a.db, false)} → ${db(a.fadingTo)}` : db(a.db)}${a.duck ? ` ${a.duck > 0 ? '▴' : '▾'}${Math.abs(a.duck)}` : ''}</span>
          </div></div>`)}
        ${minor.map((a: Line & { run?: string }) => html`<div class=${cx('act minor', a.kind, a.paused && 'paused')} key=${a.kind + a.id}>
          <div class="top"><span class="n">${a.kind === 'wait' ? '◷' : a.run === 'timecode' ? '◴' : a.run ? '♫' : '◢'}</span><span class="name">${a.name}</span><span class="t">${a.run === 'timecode' && tcOut(a.id) ? html`<span class="mono">${tcOut(a.id)}</span> ` : ''}${a.run && !a.total ? '' : `−${clock(Math.max(0, a.total - a.elapsed))}`}</span></div>
          <div class="bar"><i style=${`width:${a.total ? Math.min(100, (a.elapsed / a.total) * 100) : 0}%`}></i></div></div>`)}
      </div>

      ${resident}
      ${network && html`<div class="section" data-side-network style="border-top:1px solid var(--line)"><h4>${t('Network')} <span class="grow"></span><button class="btn ghost small" style="font-size:11px" onClick=${() => (openMonitor ? openMonitor() : openSettings('network'))}>${t('Monitor')}</button></h4>
        ${s.sent.length ? null : html`<div class="sent dim">${t('Nothing sent yet.')}</div>`}
        ${s.sent.slice(-4).map((x) => html`<div class=${cx('sent', !x.ok && 'bad')} title=${x.why || x.to}>${x.ok ? '→' : '✕'} ${x.message}${x.to ? `  (${x.to})` : ''}</div>`)}</div>`}

      <div class=${cx('section', locked && 'mixer-locked', folded && 'mixer-folded')} data-mixer data-mixer-locked=${locked ? 'true' : null} style="border-top:1px solid var(--line);border-bottom:0">
        <h4><button class="mixer-fold" data-mixer-fold aria-expanded=${folded ? 'false' : 'true'} title=${folded ? t('Show the mixer') : t('Fold the mixer to its heading')} onMouseDown=${(ev: MouseEvent) => ev.preventDefault()} onClick=${fold}>${folded ? '▸' : '▾'} ${t('Mixer')}</button> <span class="grow"></span>${m.duckOn ? html`<span class=${cx('limit', m.ducking && 'on')} title=${m.ducking && (m.ducked || []).length ? t('Ducked under a voice: {buses}', { buses: m.buses.filter((b) => m.ducked.includes(b.id)).map((b) => b.name).join(', ') }) : t('Lit while a bus is ducked')}>${DUCK}</span>` : null}<span class=${cx('limit', m.limiting && 'on')} title=${t('The limiter is working')}>${LIMIT}</span>
          ${locked ? html`<span class="lock-word" title=${lockedWhy}>${t('locked')}</span>` : null}
          ${folded ? null : html`<button class="btn ghost small" style="font-size:11px" disabled=${locked} title=${locked ? lockedWhy : t('All levels to 0 dB (not kept until you save)')} onClick=${() => { for (const b of m.buses) cmd({ op: 'bus', name: b.id, db: 0 }); cmd({ op: 'master', db: 0 }); edit([...m.buses.map((b, i) => ({ op: 'show.set' as const, path: `settings.audio.buses.${i}.db`, value: 0 })), { op: 'show.set' as const, path: 'settings.audio.masterDb', value: 0 }], 'mixer defaults'); }}>${defaultsWord}</button>`}
          <button class=${cx('btn ghost small', m.recording && 'on')} style="font-size:11px" title=${m.recording ? t('Recording to {file}. Click to stop.', { file: `recordings/${m.recording.file}` }) : t('Record the main outputs to the show folder')} onClick=${() => cmd({ op: 'record' })}>${m.recording ? `● ${clock(m.recording.secs, 0)}` : `● ${rec}`}</button>
          <button class="btn ghost small icon" onClick=${() => openSettings('audio')} title=${t('Buses and output')}>⚙</button></h4>
        ${folded ? null : html`<div class="knobs">${m.buses.map((b, i) => html`<${Knob} key=${b.id} name=${(b.live !== undefined ? t('{name} ·mix', { name: b.name }) : b.name) + (b.out! > 1 ? ` ${b.noOutput ? '✕' : '›'}${b.out}–${b.out! + 1}` : '')} value=${b.live !== undefined ? b.live : b.db} peak=${b.peak} was=${pending.paths.get(`settings.audio.buses.${i}.db`)}
          onLive=${(d: number) => cmd({ op: 'bus', name: b.id, db: d })} onCommit=${(d: number) => cmd({ op: 'bus', name: b.id, db: d, commit: true })}
          onBack=${() => cmd({ op: 'unset', path: `settings.audio.buses.${i}.db` })} locked=${locked} />`)}</div>`}
        ${m.fallback ? html`<div class="sent bad" title=${t('Settings ▸ Audio')}>✕ ${t('{name} is gone: on the default output', { name: m.fallback.label })}</div>` : null}
        ${m.monitor && m.monitor.on && !m.monitor.live ? html`<div class="sent bad" title=${t('Settings ▸ Audio')}>✕ ${t('Monitor feed: this device has no output {n}', { n: m.monitor.out })}</div>` : null}
        ${m.buses.filter((b) => b.noOutput).map((b) => html`<div class="sent bad" title=${t('Settings ▸ Audio')}>✕ ${t('{name}: no outputs {from}–{to}; silent', { name: b.name, from: b.out!, to: b.out! + 1 })}</div>`)}
        ${((s.routing || {}).lost || []).map((w) => html`<div class="sent bad" title=${t('Settings ▸ Audio')}>✕ ${w}</div>`)}
        ${folded ? html`${m.muted ? html`<div class="sent warn" data-mixer-said="muted">▲ ${t('output muted (test run)')}</div>` : null}
          ${m.masterDb < -0.05 ? html`<div class="sent warn" data-mixer-said="master">▾ ${t('Master')} <span class="mono">${db(m.masterDb)}</span></div>` : null}
          ${m.buses.filter(silent).map((b) => html`<div class="sent warn" data-mixer-said="bus">▾ ${b.name} <span class="mono">${db(-60)}</span></div>`)}` : html`<div class="strip master"><span class="nm">${t('Master')}<${Was} was=${pending.paths.get('settings.audio.masterDb')} onBack=${locked ? null : () => cmd({ op: 'unset', path: 'settings.audio.masterDb' })} /></span>
          <${Fader} value=${m.masterDb} peaks=${[lv[0] ? lv[0].rms : -60, lv[1] ? lv[1].rms : -60]} locked=${locked} onLive=${(d: number) => cmd({ op: 'master', db: d })} onCommit=${(d: number) => cmd({ op: 'master', db: d, commit: true })} />
          <span class="val">${db(m.masterDb, false)}</span></div>`}
      </div>
    </div>
  </div>`;
}
