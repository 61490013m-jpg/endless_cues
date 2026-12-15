/**
 * A show changed outside the app: show.json written by someone else (a person in an editor, Claude Code, a script)
 * while the show is open (docs/agents.md).
 *
 * What changed outside is what differs between the file as the app last saw it (`seen`: as it saved or read it)
 * and the file now (`disk`). Only those changes are brought onto the show as it is in the app (`current`), each by
 * take.ts, so the person's own unsaved changes are kept: a cue renamed outside and a level changed in the window
 * both stand. A change that cannot be brought across on its own (a list added, say) is skipped and said; when
 * everything outside is like that, the file as a whole is offered instead, which takes the person's unsaved changes
 * with it, and `whole` says so. The result is a proposal's show, for review (or for applying at once, when the person
 * has said so).
 */
import { diffShows } from './diff';
import { take, keyOf, alone } from './take';
import * as show from './show';
import type { Change } from './diff';
import type { ShowDoc } from './types';

export interface Outside { doc: ShowDoc; changes: Change[]; skipped: Change[]; whole: boolean }

/** What one change touches, each thing with what it was made: a cue's field (`<id>.<field>`), a setting, a device's
 *  field, or a whole cue, list or device added, removed or moved. */
function touched(changes: Change[]) {
  const out = new Map<string, string>();
  for (const c of changes) {
    if (c.kind === 'changed' || c.kind === 'device-changed') for (const f of c.fields) out.set(`${c.id}.${f.field}`, JSON.stringify(f.rawTo ?? null));
    else if (c.kind === 'setting') out.set(`setting:${c.path}`, c.to);
    else out.set(`${c.kind.replace(/^device-|^list-/, '')}:${'id' in c ? c.id : c.label}`, JSON.stringify(c));
  }
  return out;
}

/**
 * Where two sets of changes made from the same show (`seen` → `a`, `seen` → `b`) meet: the same field of the same cue
 * (or setting, or device) made two different things, or a cue removed by one and changed by the other. Each is named by
 * its label, for saying. Empty: they can both be kept.
 */
function clashes(seen: ShowDoc, a: ShowDoc, b: ShowDoc): string[] {
  const ca = diffShows(seen, a), cb = diffShows(seen, b);
  const ta = touched(ca), tb = touched(cb);
  const gone = (cs: Change[]) => new Set(cs.filter((c) => c.kind === 'removed' || c.kind === 'device-removed').map((c) => (c as { id: string }).id));
  const ga = gone(ca), gb = gone(cb);
  const labelOf = (key: string) => { const id = key.replace(/^[a-z]+:/, '').split('.')[0]; const c = [...ca, ...cb].find((x) => 'id' in x && x.id === id); return c && 'label' in c ? c.label : key.replace(/^setting:settings\./, ''); };
  const out = new Set<string>();
  for (const [k, v] of ta) if (tb.has(k) && tb.get(k) !== v) out.add(labelOf(k));
  for (const k of [...ta.keys(), ...tb.keys()]) {
    const id = k.replace(/^[a-z]+:/, '').split('.')[0];
    if ((ga.has(id) && tb.has(k) && !k.startsWith('removed:')) || (gb.has(id) && ta.has(k) && !k.startsWith('removed:'))) out.add(labelOf(k));
  }
  return [...out];
}

/** The file as it is, but with each cue changed outside holding the window's own value for every field that was not
 *  changed outside: a cue renamed in the file and given notes in the window keeps both (a change is taken a cue at a
 *  time, take.ts, so the cue it is taken from must already have the window's fields). */
function aimFor(disk: ShowDoc, current: ShowDoc, outside: Change[]): ShowDoc {
  const aim: ShowDoc = JSON.parse(JSON.stringify(disk));
  const fields = new Map<string, Set<string>>();
  for (const c of outside) if (c.kind === 'changed') fields.set(c.id, new Set(c.fields.map((f) => f.field)));
  const now = show.index(current).byId;
  show.walk(aim, (c) => {
    const f = fields.get(c.id), mine = now.get(c.id) as Record<string, unknown> | undefined, cue = c as unknown as Record<string, unknown>;
    if (!f || !mine) return;
    for (const k of new Set([...Object.keys(cue), ...Object.keys(mine)])) {
      if (k === 'id' || k === 'children' || f.has(k)) continue;
      if (mine[k] === undefined) delete cue[k]; else cue[k] = JSON.parse(JSON.stringify(mine[k]));
    }
  });
  return aim;
}

/** The outside changes (`seen` → `disk`) brought onto `current`; null when nothing outside changed anything. */
function outsideChange(seen: ShowDoc, disk: ShowDoc, current: ShowDoc): Outside | null {
  const outside = diffShows(seen, disk);
  if (!outside.length) return null;
  const aim = aimFor(disk, current, outside);
  const skipped: Change[] = [];
  let doc = current;
  // one change at a time, each against the show as the ones before it left it, so one that does not fit stops only itself
  for (const k of [...new Set(outside.filter(alone).map(keyOf))]) {
    if (!diffShows(doc, aim).some((c) => keyOf(c) === k)) continue;      // (made in the window too, already the same)
    try { doc = take(doc, aim, [k]).doc; } catch { skipped.push(...outside.filter((c) => keyOf(c) === k)); }
  }
  skipped.push(...outside.filter((c) => !alone(c)));
  const changes = diffShows(current, doc);
  if (changes.length) return { doc, changes, skipped, whole: false };
  // nothing could be brought across a change at a time: the file as it is, whole
  const all = diffShows(current, disk);
  return all.length ? { doc: disk, changes: all, skipped: [], whole: true } : null;
}

export { outsideChange, clashes };
