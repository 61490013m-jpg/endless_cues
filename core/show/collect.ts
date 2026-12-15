/**
 * A show carried to a new folder (Save As): every file its cues name comes along.
 *
 *   - a file inside the old show folder keeps its place (songs/act1/rain.wav stays songs/act1/rain.wav), so a folder
 *     of sounds that became a show ("Start from a Folder") arrives whole, and no cue changes;
 *   - a file anywhere else (an untitled show names its sounds by where they are on this computer) is copied into
 *     media/ and the cue re-aimed at the copy;
 *   - a file that is not there is said, by name, and its cue left as it was: nothing is skipped in silence.
 *
 * Every kind of cue with a file: sounds, videos and pictures, MIDI files. Originals are never moved or changed.
 * Returns the ops that re-aim the cues (for the caller to apply), what was copied, and what was missing.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as show from './show';
import type { ShowDoc } from './types';
import type { Op } from './ops';
import { tn } from '../i18n/i18n';

/** `names`: each file name a cue had that is now another (as the cue named it → as it names it now), for re-aiming
 *  other copies of the show the same way (its undo steps, the show as it was imported). */
export interface Collected { ops: Op[]; copied: number; bytes: number; missing: string[]; names: Record<string, string> }

const inside = (rel: string) => !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
const slashes = (p: string) => p.split(path.sep).join('/');

/** The same bytes (a copy has a new date, so the date says nothing). Read in pieces: a sound may be gigabytes. */
function sameBytes(a: string, b: string) {
  let fa: number | null = null, fb: number | null = null;
  try {
    if (fs.statSync(a).size !== fs.statSync(b).size) return false;
    fa = fs.openSync(a, 'r'); fb = fs.openSync(b, 'r');
    const ba = Buffer.allocUnsafe(1 << 20), bb = Buffer.allocUnsafe(1 << 20);
    for (;;) {
      const na = fs.readSync(fa, ba, 0, ba.length, null), nb = fs.readSync(fb, bb, 0, bb.length, null);
      if (na !== nb) return false;
      if (!na) return true;
      if (ba.compare(bb, 0, nb, 0, na) !== 0) return false;
    }
  } catch { return false; }
  finally { for (const f of [fa, fb]) if (f != null) { try { fs.closeSync(f); } catch { /* closed */ } } }
}

/**
 * Bring the files of `doc` into the show folder `to`. `from`: the folder the show is in now (null: none yet).
 * `skip(file)`: files not to be touched at all (another computer's share, for a show not turned on yet).
 */
function collect(doc: ShowDoc, { from, to, skip = () => false }: { from: string | null; to: string; skip?: (file: string) => boolean }): Collected {
  const out: Collected = { ops: [], copied: 0, bytes: 0, missing: [], names: {} };
  const media = path.join(to, 'media');
  const placed = new Map<string, string | null>();      // a source file → what its cues are to name (null: as they do now)
  const copy = (src: string, dest: string) => {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    out.copied++; out.bytes += fs.statSync(dest).size;
  };
  /** Into media/, under its own name or the next free one; a file already there with the same bytes is the copy. */
  const intoMedia = (src: string) => {
    const ext = path.extname(src), stem = path.basename(src, ext);
    let name = path.basename(src), k = 1;
    while (fs.existsSync(path.join(media, name)) && !sameBytes(path.join(media, name), src)) name = `${stem}-${++k}${ext}`;
    if (!fs.existsSync(path.join(media, name))) copy(src, path.join(media, name));
    return `media/${name}`;
  };
  const missing = (file: string) => { if (!out.missing.includes(file)) out.missing.push(file); };
  show.walk(doc, (c) => {
    const file = typeof c.file === 'string' ? c.file : '';
    if (!file || skip(file)) return;
    const abs = path.isAbsolute(file);
    if (!abs && !from) { missing(file); return; }
    const src = abs ? file : path.resolve(from!, file);
    if (!placed.has(src)) {
      const rel = from ? path.relative(from, src) : '';
      const there = path.relative(to, src);
      if (inside(there)) {                                                          // already in the new folder
        if (!fs.existsSync(src)) { missing(file); return; }
        placed.set(src, abs ? slashes(there) : null);
      } else if (from && inside(rel)) {
        // inside the old show folder: the same place in the new one
        const dest = path.join(to, rel);
        if (fs.existsSync(src)) { if (!fs.existsSync(dest)) copy(src, dest); }
        else if (!fs.existsSync(dest)) { missing(file); return; }
        placed.set(src, abs ? slashes(rel) : null);
      } else {
        if (!fs.existsSync(src)) { missing(file); return; }
        placed.set(src, intoMedia(src));
      }
    }
    const name = placed.get(src);
    if (name && name !== file) { out.ops.push({ op: 'cue.set', id: c.id, props: { file: name } }); out.names[file] = name; }
  });
  return out;
}

/** `doc` (a copy: it is changed) with every file named as `names` says (Collected `names`). */
function reaim<T extends ShowDoc>(doc: T, names: Record<string, string>): T {
  show.walk(doc, (c) => { if (typeof c.file === 'string' && Object.prototype.hasOwnProperty.call(names, c.file)) c.file = names[c.file]; });
  return doc;
}

/** What Save As says it did, or '' when there is nothing to say. */
function collectedText(r: Collected) {
  const size = r.bytes > 1e9 ? `${(r.bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(r.bytes / 1e6))} MB`;
  const got = r.copied ? tn(r.copied, '1 file, {size}, copied into the show folder. The originals are untouched.', '{n} files, {size}, copied into the show folder. The originals are untouched.', { size }) : '';
  const names = r.missing.slice(0, 3).map((f) => path.basename(f)).join(', ');
  const lost = r.missing.length ? tn(r.missing.length, '1 file could not be found and did not come along: {names}.', '{n} files could not be found and did not come along: {names}.', { names: `${names}${r.missing.length > 3 ? ', …' : ''}` }) : '';      // i18n: {names} are file names
  return [got, lost].filter(Boolean).join(' ');
}

export { collect, collectedText, sameBytes, reaim };
