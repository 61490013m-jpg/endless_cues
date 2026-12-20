// The cue list: QLab's table. Status, type, number, name, target, pre-wait, duration, post-wait, continue.
import { html, useState, useEffect, useLayoutEffect, useRef, useMemo, ec, cmd, edit, setCue, clock, cx, composing, mod, keys, keysOf, comboLabel, t, tn } from './lib.js';
import * as Tidy from './tidy.js';
import { SectionRow, foldLike } from './Sections.js';
import { LV, chainLine, RowLive, useListZoom, linkSays } from './ListTools.js';
import type { ListZoom } from './ListTools.js';
import type { State, Info, Cue, CueList as List, CueIndex, Row, Active, sectionsIn } from './lib.js';
import type { Problem } from './Sections.js';
import type { Change } from '../../core/show/diff';
import type { ChangeView } from '../../core/show/take';
import { answerChange, changeName } from './Drawers.js';
import type { Pending } from './app.js';

/**
 * A long list draws only the rows near what is on screen. A show of two thousand cues drawn whole is two thousand
 * table rows made again at every change of the state: on a computer with no graphics card that was seconds a frame.
 * Up to LONG rows nothing changes: every row is drawn. Past it, the rows above and below the window (and a margin of
 * NEAR pixels either side) are stood in for by two empty rows of their height, so the scroll bar, and where every
 * row is, stay as they were. Zoomed out, the whole show is on screen and every row is drawn again.
 */
const LONG = 300, NEAR = 800;
/** The list's way of bringing a row into view by its id, for whoever cannot find a row that is not drawn (the
 *  section strip): set by the list on screen, null with none. Returns whether it did. */
export const listScroll: { toRow: ((id: string, block: 'start' | 'center' | 'nearest') => boolean) | null } = { toRow: null };

/** A cell being typed in place in the list. */
export interface Editing { id: string; field: string }
type TimeField = 'preWait' | 'postWait' | 'duration';
interface CueListProps {
  secs?: ReturnType<typeof sectionsIn>; lockPlayhead?: boolean; revealed?: number; zoomRef?: { current: ListZoom | null } | null;
  linked?: { ids: string[] } | null; rowSize?: string;
  addCue?: (type: string, at: { before?: string; after?: string } | null) => void; say?: (text: string, bad?: boolean) => void; onMenu?: (id: string) => void;
  s: State; list: List | null; rows: Row[]; byId: CueIndex; sel: string[];
  select: (ids: string[], opts?: { playhead?: boolean }) => void; setSel: (ids: string[]) => void;
  collapsed: Set<string>; setCollapsed: (shut: Set<string>) => void;
  editMode: boolean; editing: Editing | null; setEditing: (e: Editing | null) => void; info: Info; pending: Pending;
}
/** Where a drag would land on a row. */
interface Drop { id: string; where: 'before' | 'after' | 'into' | 'target' | 'file' }

const CONTINUE: Record<string, [string, () => string]> = { 'auto-continue': ['↓', () => t('Auto-continue: the next fires as this starts')], 'auto-follow': ['⤓', () => t('Auto-follow: the next fires as this ends')] };
const TIME_LABEL: Record<TimeField, string> = { preWait: 'pre-wait', postWait: 'post-wait', duration: 'duration' };
/** The cue types whose duration is a field of their own (a sound's is its file's). */
export const HAS_DURATION = ['fade', 'wait', 'mix', 'network', 'device', 'midi', 'timecode', 'light', 'mics'];
export const NEXT_CONTINUE: Record<string, 'none' | 'auto-continue' | 'auto-follow'> = { none: 'auto-continue', 'auto-continue': 'auto-follow', 'auto-follow': 'none' };

// ── a proposal in the list: each change where it happens ──
/** A proposal's change as the list draws it (core/show/take.ts `views`). */
type PChange = Change & Partial<ChangeView>;
/** The height of a proposal's line under a row (styles.css `.list tr.pdiff`): the long list counts it in. */
const PDIFF_H = 26;
const PSIGN: Record<string, string> = { added: '+', removed: '−', changed: '~', moved: '↕' };
/** What goes where among the rows on screen, by row index: the lines under a cue the proposal changes, moves or
 *  removes, and the cues it adds, each a row where it would land (`before` a row, or `after` it: after a group's
 *  last row shown). A cue added inside a folded group, or in another list, is in the assistant's card only. */
interface Around { before: PChange[]; after: PChange[]; lines: PChange[] }
function proposalAround(changes: PChange[], rows: Row[], listId: string | null, collapsed: Set<string>): Map<number, Around> {
  const out = new Map<number, Around>();
  const at = (i: number) => { let a = out.get(i); if (!a) out.set(i, a = { before: [], after: [], lines: [] }); return a; };
  const index = new Map(rows.map((r, i) => [r.cue.id, i]));
  const end = (i: number) => { let j = i; while (j + 1 < rows.length && rows[j + 1].depth > rows[i].depth) j++; return j; };
  for (const c of changes) {
    const id = 'id' in c ? (c as { id?: string }).id : undefined;
    if (c.kind === 'added') {
      const pl = c.place, row = c.row;
      if (!pl || !row) continue;
      if (pl.after != null && index.has(pl.after)) at(end(index.get(pl.after)!)).after.push(c);
      else if (pl.before != null && index.has(pl.before)) at(index.get(pl.before)!).before.push(c);
      else if (pl.parent != null && index.has(pl.parent) && !collapsed.has(pl.parent)) at(end(index.get(pl.parent)!)).after.push(c);
      else if (pl.list != null && pl.list === listId && rows.length) at(rows.length - 1).after.push(c);
    } else if (id && index.has(id) && (c.kind === 'changed' || c.kind === 'removed' || c.kind === 'moved')) at(index.get(id)!).lines.push(c);
  }
  return out;
}
/** The words of a change on its line: the fields old → new, where a cue moves, that it goes. */
function changeWords(c: PChange) {
  if (c.kind === 'changed') return (c.fields || []).map((f) => html`<span class="pf">${t(f.label)} <del>${f.from}</del> → <ins>${f.to}</ins></span>`);
  if (c.kind === 'removed') return html`<span class="pf">${c.count ? tn(c.count, 'Removed with the {n} cue inside', 'Removed with the {n} cues inside') : t('Removed')}</span>`;
  if (c.kind === 'moved') return html`<span class="pf">${t('Moves {to}', { to: (c as { to?: string }).to || '' })}</span>`;
  return null;
}

/** Above the list while a proposal waits: what it is, a step to each of its changes in the list, and the whole of it
 *  answered at once (one with files is answered in the assistant's card, where the files can be read). */
export function ProposalBar({ s, say, onReview }: { s: State; say: (text: string, bad?: boolean) => void; onReview: () => void }) {
  const p = s.proposal as { id: string; summary: string; changes: PChange[]; files?: unknown[] } | null;
  const [at, setAt] = useState(-1);
  useEffect(() => setAt(-1), [p && p.id, p && p.changes.length]);
  if (!p) return null;
  const n = p.changes.length, files = (p.files || []).length;
  const locked = s.mode === 'show';
  // the changes a step goes to, in the show's order: each by its cue, or (a cue it adds) the cue it lands beside.
  // (By the show, not by what is drawn: a long list draws only the rows near the window, CueList's LONG.)
  const steps = (() => {
    const pos = new Map<string, number>(); let k = 0;
    const walk = (cs: Cue[] | undefined) => { for (const c of cs || []) { pos.set(c.id, k++); walk(c.children); } };
    for (const l of s.doc.lists) walk(l.cues);
    const anchor = (c: PChange) => (c.kind === 'added' ? (c.place ? c.place.after || c.place.before || c.place.parent || null : null) : (c as { id?: string }).id || null);
    return p ? p.changes.map((c) => ({ c, id: anchor(c) })).filter((x): x is { c: PChange; id: string } => !!x.id && pos.has(x.id)).sort((a, b) => pos.get(a.id)! - pos.get(b.id)!) : [];
  })();
  const step = (by: number) => {
    if (!steps.length) { say(t('Its changes are not in the cue list: see the assistant'), true); onReview(); return; }
    const i = ((at + by) % steps.length + steps.length) % steps.length;
    setAt(i);
    const { c, id } = steps[i];
    if (listScroll.toRow) listScroll.toRow(id, 'center');
    const find = () => document.querySelector<HTMLElement>(`.list [data-change="${CSS.escape(c.key || '')}"]`) || document.querySelector<HTMLElement>(`.list tr[data-cue="${CSS.escape(id)}"]`);
    const focus = (el: HTMLElement | null) => {
      if (!el) { say(t('That change is in another list or a folded group: see the assistant'), true); return; }
      el.scrollIntoView({ block: 'center' });
      el.classList.remove('pfocus'); void el.offsetWidth; el.classList.add('pfocus');
    };
    const now = find();
    if (now) { focus(now); return; }
    // (drawn a frame later when the list had to move there; a window not on screen may have no frames, so a timer too)
    let done = false;
    const later = () => { if (!done) { done = true; focus(find()); } };
    requestAnimationFrame(() => requestAnimationFrame(later));
    setTimeout(later, 150);
  };
  const all = async (yes: boolean) => {
    if (yes && files) { onReview(); return; }
    const r = await cmd({ op: yes ? 'accept' : 'reject', id: p.id });
    if (r && r.error) say(String(r.error), true);
    else say(keys(yes ? t('Accepted — ⌘Z undoes it') : t('Turned down')));
  };
  return html`<div class="pbar" data-proposal-bar>
    <span class="k">${t('Proposed')}</span>
    <span class="s" title=${p.summary}>${p.summary}</span>
    <span class="dim">${tn(n, '{n} change', '{n} changes')}${files ? ` · ${tn(files, '{n} file', '{n} files')}` : ''}</span>
    <button class="btn small ghost" data-proposal-prev title=${t('The change before')} onClick=${() => step(-1)}>‹</button>
    <button class="btn small ghost" data-proposal-next title=${t('The next change in the list')} onClick=${() => step(1)}>›</button>
    <button class="btn small ghost" onClick=${onReview} title=${t('The whole proposal, in the assistant')}>${t('Review')}</button>
    <button class="btn small" data-proposal-reject onClick=${() => all(false)}>${n > 1 ? t('Reject all') : t('Reject')}</button>
    <button class="btn small go" data-proposal-accept disabled=${locked} title=${locked ? t('Show mode: nothing is accepted') : files ? t('It writes files: accepted in the assistant, where they can be read') : ''} onClick=${() => all(true)}>${n > 1 ? t('Accept all') : t('Accept')}</button>
  </div>`;
}

/** show.json changed outside the app while coding agents are not let in: nothing was read in, and this says so. The
 *  next save asks before writing over it. Turn on lets agents (and the file) in from now on; Reload brings it in once. */
export function OutsideBar({ s, say }: { s: State; say: (text: string, bad?: boolean) => void }) {
  const o = s.outside;
  if (!o) return null;
  const locked = s.mode === 'show';
  const reload = async () => { const r = await cmd({ op: 'reload-disk' }); if (r && !r.error) say(keys(t('Read in from show.json — ⌘Z undoes it'))); };
  const letIn = async () => { await ec.app({ op: 'assistant-config', config: { agents: true } }); say(t('Changes to show.json are read in now (Settings ▸ Assistant)')); };
  return html`<div class="pbar" data-outside-bar>
    <span class="k">${t('Changed on disk')}</span>
    <span class="s" title=${o.what}>${o.what}</span>
    <span class="dim" title=${t('Settings ▸ Assistant ▸ Let coding agents work on the show is off, so a change made to show.json is not read in. The next save asks before writing over it.')}>${t('not read in')}</span>
    <button class="btn small ghost" data-outside-on onClick=${letIn} title=${t('Let coding agents work on the show (Settings ▸ Assistant): a change to show.json is then offered for review, as this one will be')}>${t('Turn on')}</button>
    <button class="btn small" data-outside-reload disabled=${locked} title=${locked ? t('Show mode: editing is locked') : t('Bring the change in the file into the show; your unsaved changes stay')} onClick=${reload}>${t('Reload from disk')}</button>
  </div>`;
}

function Inline({ value, onDone, mono }: { value: string; onDone: (v: string | null) => void; mono?: boolean }) {
  const ref = useRef<HTMLInputElement>(null), over = useRef(false);        // Enter or Esc ends it once; the blur that follows is ignored
  const end = (v: string | null) => { if (over.current) return; over.current = true; onDone(v); };
  // (as it is drawn, not a frame later: a focus that lands late takes the keyboard back from whatever was typed or
  // pressed meanwhile, and until it lands the keys meant for the box are the list's single-key commands)
  useLayoutEffect(() => { ref.current!.focus(); ref.current!.select(); }, []);
  return html`<input ref=${ref} class=${cx('inline', mono && 'mono')} type="text" defaultValue=${value}
    onKeyDown=${(e: KeyboardEvent) => { e.stopPropagation(); if (e.key === 'Enter' && !composing(e)) end((e.target as HTMLInputElement).value); if (e.key === 'Escape') end(null); }}
    onBlur=${(e: FocusEvent) => end((e.target as HTMLInputElement).value)} onClick=${(e: MouseEvent) => e.stopPropagation()} onDblClick=${(e: MouseEvent) => e.stopPropagation()} />`;
}

export function CueList({ secs = [], lockPlayhead = true, revealed = 0, zoomRef = null, linked = null, rowSize = 'normal', addCue, say, onMenu, s, list, rows, byId, sel, select, setSel, collapsed, setCollapsed, editMode, editing, setEditing, info, pending }: CueListProps) {
  const e = s.engine, goKey = keysOf('go', info.keys)[0], panicKey = keysOf('panic', info.keys)[0];
  const [drop, setDrop] = useState<Drop | null>(null);            // { id, where: 'before' | 'after' | 'into' | 'target' | 'file' }
  const [filesOver, setFilesOver] = useState(false);
  const dragged = useRef<string | null>(null);
  const wrap = useRef<HTMLDivElement>(null);

  // ── a long list: only the rows near the window are drawn (LONG, above) ──
  // how tall a row and a heading are (measured from the rows drawn: the stylesheet's sizes, the row size chosen)
  // (begun at the stylesheet's own sizes, so a long show is never drawn whole even once, and put right by measuring)
  const [pitch, setPitch] = useState<{ row: number; sec: number }>(() => { const row = ({ compact: 22, large: 38 } as Record<string, number>)[rowSize] || 30; return { row, sec: row + 8 }; });
  const [view, setView] = useState({ top: 0, h: 0 });
  const viewAt = useRef({ top: 0, h: 0 });
  const long = rows.length > LONG;
  // where each row starts, below the table's head (a prefix sum of the heights)
  const pchanges = (s.proposal ? s.proposal.changes : []) as PChange[];
  // a show started from a folder of sounds: the empty list offers to make them into cues, as the assistant's first
  // screen does (the built-in helper's proposal, for any choice of assistant; it waits above the list to be accepted)
  const firstAsks = (s.assistant && s.assistant.first && (s.assistant.first as { asks?: { text: string; sounds?: number }[] }).asks) || [];
  const sounds = firstAsks.find((k) => Number(k.sounds) > 0) || null;
  const around = useMemo(() => proposalAround(pchanges, rows, list ? list.id : null, collapsed), [s.proposal, rows, list, collapsed]);
  const tops = useMemo(() => {
    const t = new Float64Array(rows.length + 1);
    // (a proposal's lines and added rows are counted with the row they stand by)
    const extra = (i: number) => { const a = around.get(i); return a ? (a.before.length + a.after.length) * pitch.row + a.lines.length * PDIFF_H : 0; };
    if (long && pitch.row > 0) for (let i = 0; i < rows.length; i++) t[i + 1] = t[i] + (rows[i].heading ? pitch.sec || pitch.row + 8 : pitch.row) + extra(i);
    return t;
  }, [rows, pitch, long, around]);
  const headH = () => { const h = wrap.current && wrap.current.querySelector<HTMLElement>('thead'); return h ? h.offsetHeight : 24; };
  const look = (force = false) => {
    const el = wrap.current; if (!el) return;
    const next = { top: el.scrollTop, h: el.clientHeight };
    // (drawn again only when the window has moved a good part of the margin, or changed its height)
    if (!force && Math.abs(next.top - viewAt.current.top) < NEAR / 3 && next.h === viewAt.current.h) return;
    viewAt.current = next; setView(next);
  };
  /** A row brought into view by its place in the list, drawn or not. False: this list is not a long one (the row is there to be found). */
  const toRow = (id: string, block: 'start' | 'center' | 'nearest') => {
    const el = wrap.current, i = rows.findIndex((r) => r.cue.id === id);
    if (!el || !windowedRef.current || i < 0) return false;
    const top = tops[i], h = tops[i + 1] - tops[i], vh = el.clientHeight - headH();
    if (block === 'start') el.scrollTop = top;
    else if (block === 'center') el.scrollTop = Math.max(0, top - (vh - h) / 2);
    else if (top < el.scrollTop) el.scrollTop = top;
    else if (top + h > el.scrollTop + vh) el.scrollTop = top + h - vh;
    look(true);
    return true;
  };
  const windowedRef = useRef(false);

  // keep the playhead in view when it moves
  useEffect(() => {
    if (e.playhead && toRow(e.playhead, 'nearest')) return;
    const el = wrap.current && wrap.current.querySelector('tr.head');
    if (el) el.scrollIntoView({ block: 'nearest' });
  }, [e.playhead]);

  // a cue that was gone to (its target, a flagged cue, a problem, a match of Find) is brought to the middle of the
  // list, and flashes for a moment so the eye lands on it (zoomed out too)
  const [found, setFound] = useState<{ id: string; n: number } | null>(null);
  useEffect(() => {
    if (!revealed) return undefined;
    if (!(sel[0] && toRow(sel[0], 'center'))) {
      const el = wrap.current && wrap.current.querySelector('tr.sel');
      if (!el) return undefined;
      el.scrollIntoView({ block: 'center' });
    }
    setFound({ id: sel[0], n: revealed });
    const t = setTimeout(() => setFound(null), 900);
    return () => clearTimeout(t);
  }, [revealed]);

  // chains of continues: what links to what, and the line each drawn row carries (list-view.ts)
  const links = useMemo(() => LV.linksOf(list ? list.cues : [], { skipLights: e.skipLights }), [list, e.skipLights]);
  const marks = useMemo(() => LV.chainMarks(list ? list.cues : [], rows, collapsed, links, { skipLights: e.skipLights }), [rows, collapsed, links]);
  // zoomed out: the whole show in the window; a click there zooms back in at that place (and selects nothing)
  const zoom = useListZoom(wrap, { dir: s.show && s.show.dir, rowSize, rows });
  if (zoomRef) zoomRef.current = zoom;

  // the rows drawn: all of them, or (a long list, not zoomed out, its rows measured) those near the window
  const windowed = long && !zoom.zoomed && pitch.row > 0;
  windowedRef.current = windowed;
  let first = 0, last = rows.length;
  if (windowed) {
    const from = view.top - NEAR, to = view.top + (view.h || 900) + NEAR;
    // (the last row that starts at or before `from`; the first that starts after `to`)
    let lo = 0, hi = rows.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (tops[m + 1] <= from) lo = m + 1; else hi = m; }
    first = lo;
    hi = rows.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (tops[m] <= to) lo = m + 1; else hi = m; }
    last = Math.max(first + 1, lo);
  }
  const shown = windowed ? rows.slice(first, last) : rows;
  const padTop = windowed ? tops[first] : 0, padBottom = windowed ? tops[rows.length] - tops[last] : 0;
  // the height of a row and of a heading, read from the rows drawn (again when the row size or the zoom changes)
  useLayoutEffect(() => {
    const el = wrap.current; if (!el || !long || zoom.zoomed) return;
    const r = el.querySelector('tbody tr[data-cue]'), sec = el.querySelector('tbody tr.section');
    const row = r ? r.getBoundingClientRect().height : 0, sh = sec ? sec.getBoundingClientRect().height : 0;
    if (row > 0 && (Math.abs(row - pitch.row) > 0.01 || (sh > 0 && Math.abs(sh - pitch.sec) > 0.01))) setPitch({ row, sec: sh > 0 ? sh : pitch.sec });
  });
  // the window watched: a scroll, and a change of the list's own height
  useEffect(() => {
    const el = wrap.current; if (!el || !long) return undefined;
    let due = 0;
    const on = () => { if (!due) due = requestAnimationFrame(() => { due = 0; look(); }); };
    el.addEventListener('scroll', on, { passive: true });
    const ro = new ResizeObserver(() => look(true));
    ro.observe(el);
    look(true);
    return () => { el.removeEventListener('scroll', on); ro.disconnect(); cancelAnimationFrame(due); };
  }, [long]);
  useEffect(() => { listScroll.toRow = toRow; return () => { if (listScroll.toRow === toRow) listScroll.toRow = null; }; });

  // the cues related to the selected one: the cue it is aimed at, and the cues aimed at it
  const one = sel.length === 1 && byId.get(sel[0]) ? byId.get(sel[0])!.cue : null;
  const related = new Map<string, 'source' | 'target'>();
  if (one) {
    for (const [id, x] of byId) if (x.cue.target === one.id) related.set(id, 'source');
    if (one.target && byId.has(one.target)) related.set(one.target, 'target');
  }
  const played = new Set(e.played || []);
  // a collapsed group that holds a flagged cue shows a hollow flag, so a flag is never folded out of sight
  const holdsFlag = (c: Cue): boolean => (c.children || []).some((k) => k.flagged || holdsFlag(k));

  const problems = new Map<string, Problem>();
  for (const p of s.problems) if (!problems.has(p.id) || p.level === 'error') problems.set(p.id, p);
  const proposed = new Map<string, 'remove' | 'change'>();
  if (s.proposal) for (const c of s.proposal.changes as (Change & { id?: string })[]) if (c.id) proposed.set(c.id, c.kind === 'removed' ? 'remove' : 'change');
  const act = new Map<string, Active>();                               // cue id -> its own running entry
  const under = new Map<string, Active>();                             // top-level id -> the longest sound under it
  for (const a of e.active as Active[]) {
    if (!act.has(a.id) || a.kind === 'audio') act.set(a.id, a);
    if (a.kind === 'audio' && a.parent && (!under.has(a.parent) || a.total > under.get(a.parent)!.total)) under.set(a.parent, a);
  }

  const click = (ev: MouseEvent, id: string) => {
    if (ev.shiftKey && sel.length) {
      const a = rows.findIndex((r) => r.cue.id === sel[0]), b = rows.findIndex((r) => r.cue.id === id);
      setSel(rows.slice(Math.min(a, b), Math.max(a, b) + 1).map((r) => r.cue.id).sort((x, y) => (x === sel[0] ? -1 : y === sel[0] ? 1 : 0)));
    } else if (mod(ev)) setSel(sel.includes(id) ? sel.filter((x) => x !== id) : [...sel, id]);
    else select([id]);
  };
  const toggle = (ev: MouseEvent, id: string) => { ev.stopPropagation(); const n = new Set(collapsed); if (n.has(id)) n.delete(id); else n.add(id); setCollapsed(n); };
  const commit = (id: string, field: 'name' | 'number', value: string | null) => { setEditing(null); if (value !== null && value !== (byId.get(id)!.cue[field] || '')) setCue(id, { [field]: value }, field); };
  // a time typed in place ("1:30", "90"); emptied, a wait goes back to none
  const commitTime = (id: string, field: TimeField, value: string | null) => { setEditing(null); if (value === null) return; const v = value.trim(); const c = byId.get(id)!.cue; if (v === (c[field] ? clock(Number(c[field]), 2) : '')) return; setCue(id, { [field]: v === '' ? (field === 'duration' ? null : 0) : v }, TIME_LABEL[field]); };
  const timeCell = (c: Cue, field: TimeField, shown: unknown) => (editing && editing.id === c.id && editing.field === field
    ? html`<${Inline} mono value=${c[field] ? clock(Number(c[field]), 2) : ''} onDone=${(v: string | null) => commitTime(c.id, field, v)} />` : shown);

  const duration = (c: Tidy.CueLike) => {
    // (a video's length is its file's, as a sound's is; a still, a title or a camera has one only if it was given one)
    if (['video', 'text', 'camera'].includes(c.type!) && !e.durations[c.file!]) return Number(c.duration) > 0 ? clock(Number(c.duration)) : '';
    if (c.type === 'audio' || c.type === 'video') {
      const d = e.durations[c.file!];
      if (!d) return '';
      const end = c.cutAt! > 0 ? Math.min(c.cutAt!, d) : d;
      return clock(Math.max(0, end - (c.from || 0)));
    }
    if (c.type === 'fade' || c.type === 'wait' || c.type === 'mix' || c.type === 'light') {
      // left alone, it runs for the default the inspector shows in grey
      const f = ((info.types[c.type] || {}).fields || []).find((x) => x.key === 'duration');
      return clock(Number(c.duration ?? (f && f.default)) || 0);
    }
    if ((c.type === 'network' || c.type === 'device' || c.type === 'midi' || c.type === 'timecode' || c.type === 'mics') && Number(c.duration) > 0) return clock(Number(c.duration));
    if (c.type === 'midifile' && e.durations[c.file!]) return clock(e.durations[c.file!] / (Number(c.rate) > 0 ? Number(c.rate) : 1));
    return '';
  };

  // the optional columns (Target, Pre-wait, Duration, Post-wait): one that nothing in this list fills is left out, and
  // comes back with the first cue that has a value. Decided in Edit; in Show mode they stay as they were when it began
  // (tidy.ts), so no row moves while the show runs.
  const usedNow = useMemo(() => Tidy.usedColumns(list ? list.cues : [], duration), [list, e.durations, info]);
  const heldCols = useRef<{ held?: Tidy.Columns | null }>({});
  const cols = Tidy.frozenColumns(heldCols.current, usedNow, !editMode);

  // ── drag: cues to reorder (or into a group), sound files from the desktop to add ──
  const over = (ev: DragEvent, row: Row) => {
    const files = ev.dataTransfer!.types.includes('Files'), newType = ev.dataTransfer!.types.includes('application/x-ec-type');
    if (!files && !dragged.current && !newType) return;
    if (!editMode) return;
    ev.preventDefault();
    const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
    const y = (ev.clientY - r.top) / r.height;
    const mid = y > 0.25 && y < 0.75;
    const into = row.cue.type === 'group' && y > 0.3 && y < 0.7 && !files && !newType;
    // the middle of a row is the cue itself: a cue dropped there becomes its target (when it is a kind of cue this
    // one can be aimed at), and one sound file dropped on an Audio cue becomes the file it plays
    const d = dragged.current && byId.get(dragged.current) ? byId.get(dragged.current)!.cue : null;
    const tf = d && d.id !== row.cue.id && info.types[row.cue.type].fields.find((f) => f.key === 'target');
    const aim = mid && tf && (!tf.targets || tf.targets.includes(d.type));
    const swap = mid && files && row.cue.type === 'audio' && ev.dataTransfer!.items.length === 1;
    setDrop({ id: row.cue.id, where: aim ? 'target' : swap ? 'file' : into ? 'into' : y < 0.5 ? 'before' : 'after' });
  };
  const dropOn = async (ev: DragEvent) => {
    ev.preventDefault();
    const d = drop; setDrop(null); setFilesOver(false);
    if (ev.dataTransfer!.files && ev.dataTransfer!.files.length) {
      const paths = [...ev.dataTransfer!.files].map((f) => ec.pathFor(f)).filter(Boolean);
      // a QLab workspace dropped on the window is imported as a new show
      const qlab = paths.find((p) => /\.qlab[45](backup)?$/i.test(p));
      if (qlab) { ec.app({ op: 'import-qlab', path: qlab }); return; }
      if (d && d.where === 'file' && paths.length === 1) { const r = await cmd({ op: 'retarget', id: d.id, path: paths[0] }); if (r && !r.error) { setSel([d.id]); if (say) say(t('{cue} now plays {file}', { cue: s.labels[d.id], file: paths[0].split(/[\\/]/).pop() || '' })); } return; }
      let after = d ? d.id : null;
      if (d && d.where === 'before') { const i = rows.findIndex((r) => r.cue.id === d.id); after = i > 0 && rows[i - 1].depth === rows[i].depth ? rows[i - 1].cue.id : null; }
      const r = await cmd({ op: 'import', paths, after });
      if (r && r.made) setSel(r.made);
      return;
    }
    // a cue type dragged from the toolbar: a new cue of it, where it was dropped
    const newType = ev.dataTransfer!.getData('application/x-ec-type');
    if (newType && !dragged.current) { if (addCue && info.types[newType]) addCue(newType, d && d.where !== 'into' ? { [d.where === 'before' ? 'before' : 'after']: d.id } : null); return; }
    const id = dragged.current; dragged.current = null;
    if (!id || !d) return;
    if (d.where === 'target') { const r = await setCue(d.id, { target: id }, 'target'); if (r && !r.error && say) say(t('{cue} now targets {target}', { cue: s.labels[d.id] || t('The cue'), target: `${byId.get(id)!.cue.number ? byId.get(id)!.cue.number + ' · ' : ''}${s.labels[id]}` })); return; }
    // (a section heading dragged alone takes the cues under it along: the scene moves, not only its title)
    const sec = !sel.includes(id) || sel.length === 1 ? secs.find((x) => x.cue.id === id) : null;
    const ids = sec ? [id, ...list!.cues.filter((c) => sec.ids.has(c.id)).map((c) => c.id)] : sel.includes(id) ? rows.filter((r) => sel.includes(r.cue.id) && !(r.parent && sel.includes(r.parent.id))).map((r) => r.cue.id) : [id];
    if (ids.includes(d.id)) return;
    edit([{ op: 'cue.move', ids, ...(d.where === 'into' ? { parent: d.id } : { [d.where]: d.id }) }], 'move');
  };

  // (the columns on screen: a spacer row spanning more than there are would make columns of its own, beside the
  // rows, where nothing can be clicked or picked up)
  const span = 9 - (['target', 'preWait', 'duration', 'postWait'] as const).filter((k) => !cols[k]).length;

  // ── a proposal's changes where they happen: a line under a cue it changes, a row for a cue it adds ──
  const pid = s.proposal ? s.proposal.id : '';
  const plocked = s.mode === 'show';
  const answer = (c: PChange, yes: boolean) => { if (s.proposal) answerChange(s.proposal as { id: string; changes: PChange[] }, c, yes, say || (() => {})); };
  const pname = (k: string) => { const c = pchanges.find((x) => x.key === k); return c ? changeName(c) : ''; };
  const acts = (c: PChange) => (c.alone ? html`<span class="acts">
      ${c.with && c.with.length ? html`<span class="pwith" title=${t('It cannot land without them')}>${t('with {changes}', { changes: c.with.map(pname).filter(Boolean).join(', ') })}</span>` : null}
      <button class="btn small ghost" data-change-reject title=${t('Turn this change down; the rest still waits')} onClick=${(ev: MouseEvent) => { ev.stopPropagation(); answer(c, false); }}>${t('Reject')}</button>
      <button class="btn small" data-change-accept disabled=${plocked} title=${plocked ? t('Show mode: nothing is accepted') : t('Accept this change alone; the rest still waits')} onClick=${(ev: MouseEvent) => { ev.stopPropagation(); answer(c, true); }}>${t('Accept')}</button>
    </span>` : html`<span class="acts dim">${t('with the whole proposal')}</span>`);
  const stop = (ev: MouseEvent) => ev.stopPropagation();
  const added = (c: PChange) => {
    const r = c.row!, ty = info.types[r.type];
    return html`<tr key=${`p:${pid}:${c.key}`} class="proposed-add ghost" data-ghost=${c.key} data-change=${c.key} onClick=${stop}>
      <td class="c-status"><span class="psign">+</span></td>
      <td class="c-type" title=${ty ? t(ty.label) : r.type}>${ty ? ty.glyph : ''}</td>
      <td class="c-num">${r.number}</td>
      <td class="c-name"><span class="indent" style=${`width:${r.depth * 18}px`}></span><span>${r.name}</span>${c.kind === 'added' && c.count ? html`<span class="tag">${t('{n} inside', { n: c.count })}</span>` : null}</td>
      <td class="c-target">${r.target}</td>
      <td class="c-time c-pre"></td><td class="c-time c-dur"></td><td class="c-time c-post"></td><td class="c-cont">${acts(c)}</td>
    </tr>`;
  };
  const line = (c: PChange) => html`<tr key=${`p:${pid}:${c.key}`} class=${cx('pdiff', c.kind)} data-change=${c.key} onClick=${stop}>
      <td colspan=${span}><div class="pd"><span class="psign">${PSIGN[c.kind] || '~'}</span><span class="pwhat">${changeWords(c)}</span>${acts(c)}</div></td>
    </tr>`;
  const withProposal = (i: number, main: unknown) => {
    const a = around.get(i);
    return a ? html`${a.before.map(added)}${main}${a.lines.map(line)}${a.after.map(added)}` : main;
  };

  return html`<div ref=${wrap} class=${cx('list', filesOver && 'dropping', rowSize && rowSize !== 'normal' && `rows-${rowSize}`, zoom.zoomed && 'zoomed', zoom.overview && 'overview',
      !cols.target && 'no-target', !cols.preWait && 'no-pre', !cols.duration && 'no-dur', !cols.postWait && 'no-post')} tabindex="-1"
      onDragOver=${(ev: DragEvent) => { if (editMode && ev.dataTransfer!.types.includes('Files')) { ev.preventDefault(); setFilesOver(true); } else if (editMode && ev.dataTransfer!.types.includes('application/x-ec-type')) ev.preventDefault(); }}
      onDragLeave=${(ev: DragEvent) => { if (ev.target === wrap.current) { setFilesOver(false); setDrop(null); } }}
      onDrop=${dropOn}
      onClick=${(ev: MouseEvent) => { if (ev.target === wrap.current || (ev.target as HTMLElement).tagName === 'TABLE') setSel([]); }}>
    <table>
      <thead><tr>
        <th class="c-status"></th><th class="c-type"></th><th class="c-num">${t('Number')}</th><th>${t('Name')}</th><th class="c-target">${t('Target')}</th>
        <th class="c-time c-pre r">${t('Pre-wait')}</th><th class="c-time c-dur r">${t('Duration')}</th><th class="c-time c-post r">${t('Post-wait')}</th><th class="c-cont" title=${t('Continue')}><button class="zoom-btn" data-list-zoom tabindex="-1" onMouseDown=${(ev: MouseEvent) => ev.preventDefault()} onClick=${() => zoom.toggle()}
          title=${keys(zoom.zoomed ? t('Back to normal size (⌘=, or pinch)') : t('The whole show (⌘−, or pinch)'))}>${zoom.zoomed ? '+' : '−'}</button></th>
      </tr></thead>
      <tbody>
        ${padTop > 0 ? html`<tr key="pad-top" class="pad" aria-hidden="true" style=${`height:${padTop}px`}><td colspan=${span}></td></tr>` : null}
        ${shown.map((row, k) => withProposal(first + k, (() => {
          const c = row.cue, id = c.id;
          // a section: a heading across the whole row; a plain click folds it (and selects it, so it can be renamed)
          if (row.heading) {
            return html`<${SectionRow} key=${id} span=${span} row=${row} sec=${secs.find((x) => x.cue.id === id)} byId=${byId} shut=${collapsed} sel=${sel} s=${s} labels=${s.labels} problems=${problems}
              editing=${editing && editing.id === id && editing.field === 'name'}
              nameCell=${html`<${Inline} value=${c.name || ''} onDone=${(v: string | null) => commit(id, 'name', v)} />`}
              chain=${chainLine(marks.get(id))}
              onClick=${(ev: MouseEvent) => { if (zoom.overview) { zoom.zoomAt(ev.clientY); return; } if (ev.shiftKey || mod(ev)) { click(ev, id); return; } if (ev.altKey) setCollapsed(foldLike(row, rows, list!, byId, collapsed)); else toggle(ev, id); select([id], { playhead: false }); }}
              onCaret=${(ev: MouseEvent) => { ev.stopPropagation(); if (ev.altKey) setCollapsed(foldLike(row, rows, list!, byId, collapsed)); else toggle(ev, id); }}
              onMenu=${(x: string) => onMenu && onMenu(x)}
              dropClass=${drop && drop.id === id ? `drop-${drop.where}` : ''}
              drag=${{ draggable: editMode && !editing && !zoom.zoomed, onDblClick: (ev: MouseEvent) => { if (editMode && (ev.target as HTMLElement).closest('.sec-name')) setEditing({ id, field: 'name' }); },
                onDragStart: (ev: DragEvent) => { dragged.current = id; ev.dataTransfer!.effectAllowed = 'move'; ev.dataTransfer!.setData('text/plain', id); },
                onDragEnd: () => { dragged.current = null; setDrop(null); }, onDragOver: (ev: DragEvent) => over(ev, row) }} />`;
          }
          const top = row.depth === 0;
          const live = top ? e.live.includes(id) : act.has(id);
          const paused = top ? e.paused.includes(id) : !!(act.get(id) && act.get(id)!.paused);
          const disarmed = e.disarmed.includes(id) || (row.parent && e.disarmed.includes(row.parent.id));
          const p = problems.get(id);
          const a = top ? (act.get(id) && act.get(id)!.kind === 'audio' ? act.get(id) : under.get(id) || act.get(id)) : act.get(id);
          const pct = a && a.total > 0 ? Math.min(100, (a.elapsed / a.total) * 100) : 0;
          const target = c.target ? byId.get(c.target) : null;
          const cont = CONTINUE[c.continue!];
          const isEditing = (f: string) => editing && editing.id === id && editing.field === f;
          const col = Tidy.colorCss(c.color);
          return html`<tr key=${id} data-cue=${id} draggable=${editMode && !editing && !zoom.zoomed} style=${col ? `--cc:${col}` : ''}
              class=${cx(sel.includes(id) && 'sel', e.playhead === id && 'head', live && 'live', disarmed && 'off', !top && 'child',
                         drop && drop.id === id && `drop-${drop.where}`, related.has(id) && `rel-${related.get(id)}`, proposed.has(id) && `proposed-${proposed.get(id)}`,
                         found && found.id === id && 'found', linked && linked.ids.includes(id) && 'chain-new')}
              onClick=${(ev: MouseEvent) => (zoom.overview ? zoom.zoomAt(ev.clientY) : click(ev, id))}
              onContextMenu=${(ev: MouseEvent) => { ev.preventDefault(); if (onMenu) onMenu(id); }}
              onDragStart=${(ev: DragEvent) => { dragged.current = id; ev.dataTransfer!.effectAllowed = 'move'; ev.dataTransfer!.setData('text/plain', id); }}
              onDragEnd=${() => { dragged.current = null; setDrop(null); }}
              onDragOver=${(ev: DragEvent) => over(ev, row)}>
            <td class="c-status" title=${marks.has(id) && marks.get(id)!.down ? t('Linked: {what}', { what: linkSays(marks.get(id)!.down!) }) : lockPlayhead ? '' : t('Stand by on this cue')} onClick=${lockPlayhead || zoom.overview ? null : (ev: MouseEvent) => { ev.stopPropagation(); let up: { cue: Cue; parent?: Cue | null } = row; while (up.parent) up = { cue: up.parent, parent: (byId.get(up.parent.id) || {}).parent }; cmd({ op: 'playhead', id: up.cue.id }); }}>
              ${chainLine(marks.get(id))}
              ${(() => { const col = c.color2 && c.color2 !== 'none' && played.has(id) ? c.color2 : c.color; return Tidy.colorCss(col) ? html`<span class=${cx('swatch', col !== c.color && 'played')} style=${`--cc:${Tidy.colorCss(col)}`}></span>` : null; })()}
              <span class="st">
                ${p ? html`<span class=${p.level === 'error' ? 'x' : 'flag'} title=${p.why}>${p.level === 'error' ? '✕' : '▲'}</span>`
                  : paused ? html`<span class="pause">❙❙</span>` : live ? html`<span class="play">▶</span>` : e.playhead === id ? html`<span class="ph">➤</span>` : null}
                ${c.flagged ? html`<span class="flag" title=${t('Flagged')}>⚑</span>` : c.children && collapsed.has(id) && holdsFlag(c) ? html`<span class="flag hollow" title=${t('A cue inside this group is flagged')}>⚐</span>` : null}
                ${related.has(id) ? html`<span class="rel" title=${related.get(id) === 'target' ? t('The selected cue’s target') : t('Aimed at the selected cue')}>${related.get(id) === 'target' ? '◎' : '↗'}</span>` : null}
                ${pending.cues.has(id) ? html`<span class="unsaved-dot" title=${t('Not saved yet ({what})', { what: [...pending.cues.get(id)!.kinds].join(', ') })}></span>` : null}
              </span></td>
            <td class="c-type" title=${t(info.types[c.type].label)}>${info.types[c.type].glyph}</td>
            <td class="c-num" onDblClick=${() => editMode && setEditing({ id, field: 'number' })}>${isEditing('number') ? html`<${Inline} mono value=${c.number || ''} onDone=${(v: string | null) => commit(id, 'number', v)} />` : c.number || ''}</td>
            <td class="c-name" onDblClick=${() => editMode && setEditing({ id, field: 'name' })}>
              <span class="indent" style=${`width:${row.depth * 18}px`}></span>
              ${c.children ? html`<span class="caret" title=${t('⌥: every group beside it')} onClick=${(ev: MouseEvent) => { if (ev.altKey) { ev.stopPropagation(); setCollapsed(foldLike(row, rows, list!, byId, collapsed)); } else toggle(ev, id); }}>${collapsed.has(id) ? '▶' : '▼'}</span>` : row.depth ? html`<span class="caret"></span>` : null}
              ${isEditing('name') ? html`<${Inline} value=${c.name || (c.type === 'audio' ? s.labels[id] : '')} onDone=${(v: string | null) => commit(id, 'name', v === s.labels[id] && !c.name ? null : v)} />`
                : html`<span class=${c.name ? '' : 'auto'}>${s.labels[id]}</span>`}
              ${drop && drop.id === id && (drop.where === 'target' || drop.where === 'file') ? html`<span class="tag drophint">${drop.where === 'target' ? t('drop: make it the target') : t('drop: play this file')}</span>` : null}
              ${c.type === 'light' ? html`<span class="tag">${t('LIGHTS')}</span>` : null}
              ${c.loop ? html`<span class="tag">${t('loop')}</span>` : null}
              ${c.children && collapsed.has(id) ? html`<span class="tag">${c.children.length}</span>` : null}
              ${c.fadeOthers! > 0 ? html`<span class="tag">${t('fade others {n}s', { n: c.fadeOthers! })}</span>` : null}
              ${c.onBeat && c.onBeat !== 'now' ? html`<span class="tag">${c.onBeat === 'bar' ? t('on the bar') : c.onBeat === 'beat' ? t('on the beat') : t('on the {beat}', { beat: c.onBeat })}</span>` : null}
              ${live ? html`<${RowLive} id=${id} c=${c} s=${s} a=${a} sounding=${!!(a && a.kind === 'audio')} show=${!editMode} />` : null}
            </td>
            <td class="c-target">${target ? `${target.cue.number ? target.cue.number + ' · ' : ''}${s.labels[c.target!]}` : c.target && s.doc.lists.some((l) => l.id === c.target) ? t('the list {name}', { name: s.doc.lists.find((l) => l.id === c.target)!.name }) : c.type === 'audio' || c.type === 'video' ? html`<span title=${`${c.file || ''}${c.bus ? `  ·  ${t('bus: {bus}', { bus: c.bus })}` : ''}`}>${c.name && c.file ? String(c.file).split(/[\\/]/).pop() : c.bus || ''}</span>` : c.type === 'network' ? c.message : (s.does && s.does[id]) || ''}</td>
            <td class="c-time c-pre r num" onDblClick=${() => editMode && setEditing({ id, field: 'preWait' })}>${timeCell(c, 'preWait', c.preWait ? clock(c.preWait) : '')}</td>
            <td class="c-time c-dur r num" onDblClick=${() => editMode && HAS_DURATION.includes(c.type) && setEditing({ id, field: 'duration' })}>${timeCell(c, 'duration', a && a.kind === 'audio' && live ? html`<span style="color:var(--go)">−${clock(Math.max(0, (a.end || a.total) - a.elapsed))}</span>` : duration(c))}</td>
            <td class="c-time c-post r num" onDblClick=${() => editMode && setEditing({ id, field: 'postWait' })}>${timeCell(c, 'postWait', c.postWait ? clock(c.postWait) : '')}</td>
            <td class="c-cont" title=${cont ? cont[1]() : editMode ? t('Continue mode') : ''}
                onClick=${(ev: MouseEvent) => { if (!editMode) return; ev.stopPropagation(); setCue(id, { continue: NEXT_CONTINUE[c.continue || 'none'] }, 'continue'); }}>${cont ? cont[0] : ''}
              ${pct > 0 ? html`<span class=${cx('progress', a!.kind === 'wait' && 'wait')} style=${`width:${pct}%`}></span>` : null}</td>
          </tr>`;
        })()))}
        ${padBottom > 0 ? html`<tr key="pad-bottom" class="pad" aria-hidden="true" style=${`height:${padBottom}px`}><td colspan=${span}></td></tr>` : null}
      </tbody>
    </table>
    ${rows.length === 0 && html`<div class="empty"><div><b>${t('No cues yet')}</b>${editMode ? t('Drop sound files here.') : t('Switch to Edit to add some.')}
      ${goKey && panicKey ? html`<span class="keys-hint" data-keys-hint>${t('{go} is GO, {panic} is Panic', { go: comboLabel(goKey), panic: comboLabel(panicKey) })}</span>` : null}
      ${editMode && sounds && !s.proposal ? html`<button class="btn" data-make-cues disabled=${!!(s.assistant && s.assistant.busy)} onClick=${() => cmd({ op: 'ask', text: sounds.text, helper: true })}>${tn(sounds.sounds!, 'Make a cue from this sound', 'Make cues from these {n} sounds')}</button>` : null}</div></div>`}
  </div>`;
}
