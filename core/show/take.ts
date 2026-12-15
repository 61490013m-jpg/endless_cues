/**
 * A proposal taken a change at a time.
 *
 * A proposal is the show it would make (document.ts); its diff (diff.ts) is a line per cue, setting or device. Here,
 * each line becomes the edit operations that bring that one change from one show into the other, so a person can
 * accept one line and leave the rest waiting, or reject one line and keep the rest. Both are the same move:
 * accepting takes a change from the proposed show into the show; rejecting takes the show's own version back into
 * the proposed show.
 *
 * A change can need another: a Fade aimed at a cue the proposal adds cannot land before that cue, and a cue cannot
 * be removed while a cue that stays is aimed at it. Those come along (`needs`), and the person is told which.
 * Whatever is taken is checked afterwards against the diff: if the change is not gone from it, or something new
 * appeared, nothing is taken and the sentence says to answer the proposal whole. A list added, removed or renamed
 * is only ever answered whole (`alone` is false).
 */
import { applyOps } from './ops';
import { diffShows } from './diff';
import { fieldsOf, defaultName } from './cue-types';
import * as show from './show';
import * as rigDevices from '../rig/devices';
import type { Op, Place, CueSpec } from './ops';
import type { Change } from './diff';
import type { ShowDoc, Cue, CueIndex } from './types';
import { t } from '../i18n/i18n';

/** What names a change across both directions: a cue added one way is removed the other, under one key. */
function keyOf(c: Change): string {
  switch (c.kind) {
    case 'added': case 'removed': return `cue:${c.id}`;
    case 'changed': return `set:${c.id}`;
    case 'moved': return `move:${c.id}`;
    case 'setting': return `setting:${c.path}`;
    case 'device-added': case 'device-removed': case 'device-changed': return `device:${c.id}`;
    default: return `list:${c.kind}:${c.label}`;
  }
}

/** Whether a change can be answered on its own (a list's changes are answered with the whole proposal). */
const alone = (c: Change) => !c.kind.startsWith('list-');

/** The ids a cue (and every cue inside it) names: the cues it is aimed at, and the device it drives. */
function namesIn(c: Cue): { cues: string[]; devices: string[] } {
  const out = { cues: [] as string[], devices: [] as string[] };
  const go = (x: Cue) => {
    for (const f of fieldsOf(x.type)) {
      const v = x[f.key];
      if (typeof v !== 'string' || !v) continue;
      if (f.kind === 'cue') out.cues.push(v); else if (f.kind === 'device') out.devices.push(v);
    }
    for (const k of x.children || []) go(k);
  };
  go(c);
  return out;
}

const idsUnder = (c: Cue) => { const s = new Set<string>(); const go = (x: Cue) => { s.add(x.id); for (const k of x.children || []) go(k); }; go(c); return s; };
const cueIn = (doc: ShowDoc, id: string) => { const l = show.locate(doc, id); return l ? l.siblings[l.at] : null; };
const hasDevice = (doc: ShowDoc, id: string) => rigDevices.list(doc).some((d) => d.id === id);

/** Where a cue of `to` goes in `from`: after the nearest cue before it that `from` has, else before the nearest one
 *  after it, else at the end of its group or list. */
function placeFor(from: ShowDoc, to: ShowDoc, id: string): Place {
  const loc = show.locate(to, id);
  if (!loc) throw new Error(`no cue ${id}`);
  const sibs = loc.siblings;
  for (let j = loc.at - 1; j >= 0; j--) if (cueIn(from, sibs[j].id)) return { after: sibs[j].id };
  for (let j = loc.at + 1; j < sibs.length; j++) if (cueIn(from, sibs[j].id)) return { before: sibs[j].id };
  if (loc.parent) return { parent: loc.parent.id };
  return { list: loc.list.id };
}

/** A cue as `cue.add` takes it, its ids kept (applyOps `keepIds`). */
function specOf(c: Cue): CueSpec {
  const spec: CueSpec = { type: c.type, id: c.id };
  for (const f of fieldsOf(c.type)) if (c[f.key] !== undefined) spec[f.key] = c[f.key];
  if (c.children) spec.children = c.children.map(specOf);
  return spec;
}

const valueAt = (doc: ShowDoc, path: string) => path.split('.').reduce<any>((v, k) => (v == null ? undefined : v[k]), doc);

/** The operations that make `from` have this one change of `to`. */
function opsFor(from: ShowDoc, to: ShowDoc, c: Change): Op[] {
  switch (c.kind) {
    case 'added': return [{ op: 'cue.add', cue: specOf(cueIn(to, c.id)!), ...placeFor(from, to, c.id) }];
    case 'removed': return [{ op: 'cue.remove', id: c.id }];
    case 'changed': return [{ op: 'cue.set', id: c.id, props: Object.fromEntries(c.fields.map((f) => [f.field, f.rawTo === undefined ? null : f.rawTo])) }];
    case 'moved': return [{ op: 'cue.move', id: c.id, ...placeFor(from, to, c.id) }];
    case 'setting': return [{ op: 'show.set', path: c.path, value: valueAt(to, c.path) }];
    case 'device-added': return [{ op: 'device.add', device: JSON.parse(JSON.stringify(rigDevices.list(to).find((d) => d.id === c.id))) }];
    case 'device-removed': return [{ op: 'device.remove', id: c.id }];
    case 'device-changed': return [{ op: 'device.set', id: c.id, props: Object.fromEntries(c.fields.map((f) => [f.field, f.rawTo === undefined ? null : f.rawTo])) }];
    default: throw new Error(t('{change}: a list is changed only with the whole proposal', { change: c.label }));
  }
}

/** The other changes this one cannot land without (their keys). */
function needs(from: ShowDoc, to: ShowDoc, c: Change, all: Map<string, Change>): string[] {
  const out: string[] = [];
  const want = (k: string) => { if (all.has(k)) out.push(k); };
  const named = (cue: Cue) => {
    const n = namesIn(cue);
    for (const id of n.cues) if (!cueIn(from, id)) want(`cue:${id}`);
    for (const id of n.devices) if (!hasDevice(from, id)) want(`device:${id}`);
  };
  if (c.kind === 'added' || c.kind === 'changed') named(cueIn(to, c.id)!);
  if (c.kind === 'moved' || c.kind === 'added') {
    // (into a group the proposal adds: the group first)
    const loc = show.locate(to, c.id);
    if (loc && loc.parent && !cueIn(from, loc.parent.id)) want(`cue:${loc.parent.id}`);
  }
  if (c.kind === 'removed') {
    // a cue that stays and is aimed at it, or at a cue inside it, changes with it (or goes with it)
    const gone = idsUnder(cueIn(from, c.id)!);
    show.walk(from, (x) => {
      if (gone.has(x.id)) return;
      if (namesIn({ ...x, children: undefined }).cues.some((id) => gone.has(id))) { want(`set:${x.id}`); want(`cue:${x.id}`); }
    });
  }
  if (c.kind === 'device-removed') show.walk(from, (x) => { if (namesIn({ ...x, children: undefined }).devices.includes(c.id)) { want(`set:${x.id}`); want(`cue:${x.id}`); } });
  return out;
}

// the order a batch is taken in: what is named before what names it, removals last
const ORDER: Record<string, number> = { 'device-added': 0, 'device-changed': 1, added: 2, moved: 3, changed: 4, setting: 5, removed: 6, 'device-removed': 7 };

export interface Taken { ops: Op[]; keys: string[]; doc: ShowDoc; changes: Change[]; rest: Change[] }

/**
 * Take the changes named by `keys` (and those they need) from `to` into `from`. Returns the operations (to be applied
 * with `keepIds`), the keys taken, the show they make, the changes taken and what still differs. Throws, with the
 * sentence to show, when they cannot be taken apart from the rest.
 */
function take(from: ShowDoc, to: ShowDoc, keys: readonly string[]): Taken {
  const before = diffShows(from, to);
  const all = new Map<string, Change>();
  for (const c of before) if (!all.has(keyOf(c)) || c.kind !== 'moved') all.set(keyOf(c), c);
  const byKey = (k: string) => before.filter((c) => keyOf(c) === k);
  const wanted = new Set<string>();
  const queue = [...keys];
  while (queue.length) {
    const k = queue.shift()!;
    if (wanted.has(k)) continue;
    const cs = byKey(k);
    if (!cs.length) throw new Error(t('that change is no longer in the proposal'));
    for (const c of cs) {
      if (!alone(c)) throw new Error(t('{change}: a list is changed only with the whole proposal', { change: labelOf(c) }));
      wanted.add(k);
      for (const n of needs(from, to, c, all)) if (!wanted.has(n)) queue.push(n);
    }
  }
  const chosen = before.filter((c) => wanted.has(keyOf(c))).sort((a, b) => (ORDER[a.kind] ?? 9) - (ORDER[b.kind] ?? 9));
  let cur = from;
  const ops: Op[] = [];
  for (const c of chosen) {
    // each against the show as the ones before it left it, so cues added side by side keep their order
    const o = opsFor(cur, to, c);
    try { cur = applyOps(cur, o, { keepIds: true }).doc; } catch (e) { throw new Error(t('{change} cannot be taken on its own ({why}); answer the whole proposal', { change: labelOf(c), why: (e as Error).message })); }
    ops.push(...o);
  }
  const rest = diffShows(cur, to);
  const was = new Set(before.map(keyOf));
  const stuck = rest.find((c) => wanted.has(keyOf(c)) || !was.has(keyOf(c)));
  if (stuck) throw new Error(t('{change} cannot be taken on its own; answer the whole proposal', { change: labelOf(chosen.find((c) => keyOf(c) === keyOf(stuck)) || stuck) }));
  return { ops, keys: [...wanted], doc: cur, changes: chosen, rest };
}

const labelOf = (c: Change): string => c.label || t('This change');

/** A change as the window shows it: its key, whether it can be answered alone, and the keys that come with it. An
 *  added cue also says where it lands in the show as it is now, and reads as a row (`row`). */
export interface ChangeView { key: string; alone: boolean; with: string[]; place?: Place; row?: { number: string; name: string; type: string; target: string; depth: number } }

function views(from: ShowDoc, to: ShowDoc, changes: readonly Change[]): ChangeView[] {
  const all = new Map<string, Change>();
  for (const c of changes) if (!all.has(keyOf(c))) all.set(keyOf(c), c);
  const byId: CueIndex = show.index(to).byId;
  return changes.map((c) => {
    const key = keyOf(c);
    const v: ChangeView = { key, alone: alone(c), with: alone(c) ? [...new Set(needs(from, to, c, all))].filter((k) => k !== key) : [] };
    if (c.kind === 'added' || c.kind === 'moved') {
      try { v.place = placeFor(from, to, c.id); } catch { /* not in the proposed show */ }
    }
    if (c.kind === 'added') {
      const x = cueIn(to, c.id)!;
      let depth = 0; for (let p = show.locate(to, c.id); p && p.parent; p = show.locate(to, p.parent.id)) depth++;
      const tg = typeof x.target === 'string' && x.target ? byId.get(x.target) : null;
      v.row = { number: x.number ? String(x.number) : '', name: x.name || defaultName(x, byId), type: x.type, target: tg ? `${tg.number ? tg.number + ' · ' : ''}${tg.name || defaultName(tg, byId)}` : '', depth };
    }
    return v;
  });
}

export { keyOf, alone, take, views, placeFor };
