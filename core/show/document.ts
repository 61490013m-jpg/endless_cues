/**
 * The open show: the working document, its undo stack, its saved versions and
 * any change waiting for review.
 *
 * Every edit is an `edit(ops)`: applied whole or not at all (ops.ts), heard and
 * seen at once, and undoable — but NOT kept. Nothing reaches show.json until
 * `save()`, which writes the file and records a version (versions.ts). Until
 * then `unsaved()` says exactly what is pending, change by change, so the app
 * can mark each changed control, put one back, and warn before quitting (so an
 * accidental nudge of a level never becomes the show).
 *
 * Pending edits are not lost to a crash: they are journalled beside the show
 * (show.unsaved.json) and offered back, still unsaved, the next time it opens.
 * A show with no folder yet (new, imported, from a template) is journalled whole
 * in the file its maker names (`journalFile`: this computer's settings folder),
 * for as long as it has a cue in it.
 *
 * A show file that cannot be read (cut short by a full disk or a power cut) is
 * never a dead end while the folder holds a saved version or a timed backup:
 * `open` says so (ShowUnreadable, with what there is), and with `rescue` opens
 * that in its place, the unreadable file kept beside it under another name.
 *
 * A proposal is a batch of ops shown as a diff before anyone accepts it — the
 * assistant never edits a show directly, it proposes; accepting is one
 * undoable, unsaved edit like any other.
 * A proposal may also carry a few text files for the show folder (prop firmware,
 * the guide for coding agents: files.ts says which are allowed), written when
 * it is accepted; a proposal may be files alone. Undo takes back the change to
 * the show and leaves the files.
 *
 * Emits 'change' ({ doc, reason }) after anything that alters the document.
 * Plain node: the disk is the only side effect, and `showDir: null` keeps
 * even that away (tests, an untitled show).
 */
import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter } from 'events';
import * as show from './show';
import { applyOps, OpError } from './ops';
import { outsideChange, clashes } from './outside';
import { diffShows, describe, summary } from './diff';
import { take } from './take';
import * as versions from './versions';
import * as backups from './backups';
import * as showFiles from './files';
import type { ShowDoc } from './types';
import type { Op } from './ops';
import type { Change } from './diff';
import type { VersionEntry } from './versions';
import type { ShowFile, CheckedFile } from './files';
import { t, tn } from '../i18n/i18n';

/** A step of undo or redo: the document as it was (its text), and what the step was called. */
interface UndoStep { doc: string; label: string }

/** A change waiting for review: its ops (null: a whole draft), the document it would make, and the show it was made against (`base`, a hash). */
export interface Proposal {
  id: string;
  summary: string;
  author: string;
  ops: Op[] | null;
  doc: ShowDoc;
  base: string;
  changes: Change[];
  counts: ReturnType<typeof summary> & { files: number };
  made: string[];
  files: CheckedFile[];
  /** The show it was made against (a change made in the window since is brought under it on accept: `rebase`). */
  from: ShowDoc;
  /** A change read from show.json changed outside the app: the file as it was then (answering it answers the file). */
  disk?: ShowDoc;
}

/** What an edit (or an accepted proposal) did: the cues it made, their refs, whether anything changed, and the files it wrote. */
export interface Edited { made: string[]; refs?: Record<string, string>; changed: boolean; files?: string[] }

/** What 'change' is emitted with. */
export interface DocChange { doc: ShowDoc; reason: string }

/** What a show folder holds that could be opened in place of a show file that cannot be read. */
export interface Rescue { from: 'version' | 'backup'; label: string; doc: ShowDoc }

/**
 * show.json was changed outside the app since this show last read or wrote it, and nobody here has answered that
 * change (accepted, turned down, or reloaded): a save would write over it, so save() refuses until told to (`over`).
 * `disk`: the file as it is now.
 */
export class DiskChanged extends Error {
  disk: ShowDoc;
  constructor(disk: ShowDoc) {
    super(t('show.json was changed outside the app and that change has not been answered: nothing was saved'));
    this.name = 'DiskChanged';
    this.disk = disk;
  }
}

/** The show file is there and cannot be read. `rescue`: what the folder has to open in its place (null: nothing). */
export class ShowUnreadable extends Error {
  rescue: Rescue | null;
  constructor(why: string, rescue: Rescue | null) {
    super(t('The show file cannot be read ({why}).', { why }));
    this.name = 'ShowUnreadable';
    this.rescue = rescue;
  }
}

const UNDO_MAX = 200;
const hasCues = (doc: ShowDoc) => doc.lists.some((l) => l.cues.length > 0);

class ShowDocument extends EventEmitter {
  showDir: string | null;
  warnings: string[];
  undoStack: UndoStep[];
  redoStack: UndoStep[];
  proposal: Proposal | null;
  displaced: Proposal | null;
  proposalSeq: number;
  doc: ShowDoc;
  saved: ShowDoc;
  onDisk: ShowDoc;
  remoteKey: string;
  assisted: boolean;
  recovered: boolean;
  made: boolean;
  localOnly: boolean;
  journalFile: string | null;
  journalOwned: boolean;
  rescued: string | null;
  pendingCache: { doc: ShowDoc; saved: ShowDoc; changes: Change[] } | null;

  constructor({ showDir = null, doc = null, journalFile = null }: { showDir?: string | null; doc?: unknown; journalFile?: string | null } = {}) {
    super();
    this.showDir = showDir;
    this.warnings = [];
    this.undoStack = [];      // { doc (text), label }
    this.redoStack = [];
    this.proposal = null;     // { id, summary, ops, doc, changes, author }
    this.displaced = null;    // the proposal the waiting one took the place of (withdraw brings it back)
    this.proposalSeq = 0;
    this.doc = doc ? show.normalise(doc).doc : show.newShow();
    this.saved = this.doc;    // the document as it is on disk (a new, untitled show: as it was made)
    this.onDisk = this.doc;   // show.json as this show last read or wrote it, or as it was when a change made to it outside was answered
    this.remoteKey = '';      // a web remote's key found in an older show file: this computer's now (the host keeps it), never the show's
    this.assisted = false;    // an accepted proposal is among the unsaved changes (the version says so)
    this.recovered = false;   // opened with unsaved changes from last time
    this.made = false;        // open() made this show (its folder had none): it was made on this computer
    this.localOnly = false;   // a show from another computer, not turned on yet: a file on another computer's share is not opened (trust.ts)
    this.journalFile = showDir ? null : journalFile;   // a show with no folder: where it is journalled (null: nowhere)
    this.journalOwned = false;                          // that file is this show's (written by it, or read back into it)
    this.rescued = null;      // its show file could not be read: what was opened in its place ("the version saved …")
    this.pendingCache = null;
  }

  static filePath(showDir: string) { return path.join(showDir, 'show.json'); }
  static journalPath(showDir: string) { return path.join(showDir, 'show.unsaved.json'); }

  /** The newest thing in a show folder that can be read as a show: its last saved version, else its last timed backup. */
  static rescueFor(showDir: string): Rescue | null {
    for (const v of versions.list(showDir).slice().reverse()) {
      try { return { from: 'version', label: t('the version saved {when} ({id})', { when: v.at.slice(0, 16).replace('T', ' '), id: v.id }), doc: versions.read(showDir, v.id).doc }; } catch { /* that one is gone too: the one before */ }
    }
    for (const b of backups.list(backups.dirOf(showDir))) {
      try { return { from: 'backup', label: t('the backup taken {day} {time}', { day: b.day, time: b.time }), doc: backups.read(backups.dirOf(showDir), b.name) }; } catch { /* the one before */ }
    }
    return null;
  }

  /**
   * Open a show folder (made if it is not there). A show file that is there and cannot be read throws
   * ShowUnreadable; with `rescue`, what the folder has in its place is opened instead and written as the show file,
   * the unreadable one kept beside it (show.json.unreadable-<time>).
   */
  static open(showDir: string, { title, rescue = false }: { title?: string; rescue?: boolean } = {}) {
    const d = new ShowDocument({ showDir });
    const file = ShowDocument.filePath(showDir);
    if (fs.existsSync(file)) {
      let raw: unknown, why = '', r: ReturnType<typeof show.normalise> | null = null;
      // (a byte gone wrong in its format, or a setting that should hold others and holds something else, is as unreadable
      // as a file cut short: the folder's versions are offered. A show from a newer app is not: it says to update.)
      try {
        raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (raw as { format?: unknown }).format !== show.FORMAT) why = t('it is not a show');
        else if (!(Number((raw as { version?: unknown }).version) > show.VERSION)) { try { r = show.normalise(raw); } catch { why = t('it is damaged'); } }
      } catch (err) { why = err instanceof SyntaxError ? (fs.statSync(file).size ? t('it is cut short or damaged') : t('it is empty')) : (err as Error).message; }
      if (why) {
        const found = ShowDocument.rescueFor(showDir);
        if (!rescue || !found) throw new ShowUnreadable(why, found);
        // (copied aside, not moved: were the write below to fail too, the folder would have no show file at all, and
        // the next opening would take it for a new show's and write an empty one over what is left)
        fs.copyFileSync(file, `${file}.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}`);
        d.rescued = found.label;
        // (not write(): the journal beside the show, the changes since that version, is read below and must stay)
        versions.atomicWrite(file, show.stringify(found.doc), { durable: true });
        raw = JSON.parse(show.stringify(found.doc));
      }
      if (!r) r = show.normalise(raw);
      d.doc = d.saved = d.onDisk = r.doc; d.warnings = r.warnings;
      // (an older app wrote the web remote's key into the show: it is read out here, and the next save leaves it out)
      const wr = raw && typeof raw === 'object' ? ((raw as { modules?: Record<string, { key?: unknown }> }).modules || {})['web-remote'] : null;
      if (wr && typeof wr.key === 'string' && wr.key.trim()) d.remoteKey = wr.key.trim();
      // unsaved changes from a session that ended without saving or discarding them
      try {
        const j = show.normalise(JSON.parse(fs.readFileSync(ShowDocument.journalPath(showDir), 'utf8'))).doc;
        if (show.stringify(j) !== show.stringify(d.saved)) { d.doc = j; d.recovered = true; }
      } catch { /* none, or unreadable: the saved show is the show */ }
    } else {
      // a new show's folder gets a media/ for what is brought into it; a folder that already holds a person's files
      // (Start from a Folder) is left as it is: their sounds stay where they are, and media/ is made if one is ever needed
      let theirs = false; try { theirs = fs.readdirSync(showDir).some((n) => !n.startsWith('.')); } catch { /* no folder yet */ }
      fs.mkdirSync(theirs ? showDir : path.join(showDir, 'media'), { recursive: true });
      d.doc = d.saved = show.newShow(title || path.basename(showDir).replace(/\.ecshow$/i, ''));
      d.made = true;
      d.write();
    }
    return d;
  }

  /** The show file itself: only save() and a brand-new show call this. */
  write() {
    if (!this.showDir) return;
    fs.mkdirSync(this.showDir, { recursive: true });
    versions.atomicWrite(ShowDocument.filePath(this.showDir), show.stringify(this.doc), { durable: true });
    this.saved = this.onDisk = this.doc;
    this.journal();
  }

  /** show.json as it is on disk now (null: not there, or not readable as a show: half-written, say). */
  readDisk(): ShowDoc | null {
    if (!this.showDir) return null;
    try { return show.normalise(JSON.parse(fs.readFileSync(ShowDocument.filePath(this.showDir), 'utf8'))).doc; } catch { return null; }
  }

  /**
   * show.json changed outside the app and not answered yet: the file as it is (`disk`), and its changes brought onto
   * the show as it is in the window (outside.ts; null when the window already has them all). null: nothing to answer.
   */
  diskChange(): { disk: ShowDoc; outside: ReturnType<typeof outsideChange> } | null {
    const disk = this.readDisk();
    if (!disk || show.stringify(disk) === show.stringify(this.onDisk)) return null;
    return { disk, outside: outsideChange(this.onDisk, disk, this.doc) };
  }

  /** A change made to show.json outside the app has been answered (taken in, turned down, or saved over): `disk` is
   *  the file as it was answered, and only a change after it is news. */
  answerDisk(disk: ShowDoc) { this.onDisk = disk; }

  /**
   * The crash journal: the working document while it differs from the saved one, nothing otherwise. A show with no
   * folder has nothing saved to differ from: it is journalled whole (in `journalFile`) while it has a cue in it.
   */
  journal() {
    this.pendingCache = null;
    const file = this.showDir ? ShowDocument.journalPath(this.showDir) : this.journalFile;
    if (!file) return;
    try {
      if (this.showDir ? this.dirty : hasCues(this.doc)) {
        if (!this.showDir) fs.mkdirSync(path.dirname(file), { recursive: true });
        versions.atomicWrite(file, show.stringify(this.doc));
        this.journalOwned = true;
      } else if ((this.showDir || this.journalOwned) && fs.existsSync(file)) fs.unlinkSync(file);
    } catch { /* a journal that cannot be written must not stop an edit */ }
  }

  /** A show with no folder is being left on purpose (saved somewhere, or not wanted): its journal goes. Were it not
   *  left after all (a quit that did not happen) and edited again, it is journalled again from that edit. */
  dropJournal() {
    if (!this.journalFile || !this.journalOwned) return;
    this.journalOwned = false;
    try { fs.unlinkSync(this.journalFile); } catch { /* already gone */ }
  }

  /** Whether closing this show now would lose something: pending changes, or a show with cues that is in no folder yet. */
  get unkept() { return this.dirty || (!this.showDir && hasCues(this.doc)); }

  /** Whether anything is pending. */
  get dirty() {
    if (this.doc !== this.saved && show.stringify(this.doc) !== show.stringify(this.saved)) return true;
    // (a change made outside and answered, then undone: the file still holds it, so there is something to write)
    return this.onDisk !== this.saved && show.stringify(this.doc) !== show.stringify(this.onDisk);
  }

  /** What is pending, change by change (diff.ts), from the saved show to the working one. */
  unsaved() {
    if (!this.pendingCache || this.pendingCache.doc !== this.doc || this.pendingCache.saved !== this.saved) {
      this.pendingCache = { doc: this.doc, saved: this.saved, changes: this.dirty ? diffShows(this.saved, this.doc) : [] };
    }
    return this.pendingCache.changes;
  }

  /** Keep what is pending: write the show and record a version of it. Returns the version (or null: nothing to save, no folder). */
  /** show.json changed outside the app and not answered: refused (DiskChanged) unless `over`, and what the file held
   *  is kept as a version before it is written over, so nothing anyone wrote there is lost. */
  save({ note = '', over = false }: { note?: string; over?: boolean } = {}): (VersionEntry & { same?: boolean }) | null {
    if (!this.showDir) throw new Error(t('save the show to a folder first'));
    const first = !versions.list(this.showDir).length;
    if (!this.dirty && !first) return null;
    const disk = this.readDisk();
    if (disk && show.stringify(disk) !== show.stringify(this.onDisk) && !over) throw new DiskChanged(disk);
    // (the file holds what no version has and the save is not about to write: it is kept first)
    if (disk && show.stringify(disk) !== show.stringify(this.saved) && show.stringify(disk) !== show.stringify(this.doc)) {
      versions.save(this.showDir, disk, { note: t('show.json as it was before this save wrote over it (changed outside the app)'), author: 'outside' });
    }
    const text = note || (first && !this.dirty ? t('first version') : describe(this.unsaved()));
    const author = this.assisted ? 'assistant' : 'you';
    this.write();
    this.assisted = false; this.recovered = false;
    const entry = versions.save(this.showDir, this.doc, { note: text || t('first version'), author });
    this.emit('change', { doc: this.doc, reason: 'save' });
    return entry;
  }

  /** Throw away everything pending: the show as it was last saved. Undoable, like any edit. */
  revert() {
    if (!this.dirty) return false;
    this.undoStack.push({ doc: show.stringify(this.doc), label: t('revert to saved') });      // i18n: what Undo undoes, after “Undo”
    this.redoStack = [];
    this.doc = this.saved;
    this.assisted = false; this.recovered = false;
    this.journal();
    this.emit('change', { doc: this.doc, reason: 'revert' });
    return true;
  }

  /** Apply ops as one undoable edit. Throws (OpError) and changes nothing if they do not fit. */
  edit(ops: readonly Op[], { label = '', reason = 'edit', keepIds = false }: { label?: string; reason?: string; keepIds?: boolean } = {}): Edited {
    const r = applyOps(this.doc, ops, { keepIds });
    const before = show.stringify(this.doc);
    if (show.stringify(r.doc) === before) return { made: r.made, changed: false };
    this.undoStack.push({ doc: before, label });
    if (this.undoStack.length > UNDO_MAX) this.undoStack.shift();
    this.redoStack = [];
    this.doc = r.doc;
    this.journal();
    this.emit('change', { doc: this.doc, reason });
    return { made: r.made, refs: r.refs, changed: true };
  }

  undo() { return this.step(this.undoStack, this.redoStack, 'undo'); }
  redo() { return this.step(this.redoStack, this.undoStack, 'redo'); }
  step(from: UndoStep[], to: UndoStep[], reason: string): string | boolean {
    const s = from.pop();
    if (!s) return false;
    to.push({ doc: show.stringify(this.doc), label: s.label });
    this.doc = show.normalise(JSON.parse(s.doc)).doc;
    this.journal();
    this.emit('change', { doc: this.doc, reason });
    return s.label || true;
  }

  // ── versions ──────────────────────────────────────────────────────────

  listVersions() { return this.showDir ? versions.list(this.showDir) : []; }

  /** What a version differs by from the show as it is now (or from another version). */
  compareVersion(id: string, otherId: string | null = null) {
    const a = versions.read(this.showDir!, id);
    const b = otherId ? versions.read(this.showDir!, otherId).doc : this.doc;
    const changes = diffShows(a.doc, b);
    return { entry: a.entry, changes, summary: summary(changes) };
  }

  /** Go back to a version: an edit like any other (undo brings back what was there; it is not kept until saved). */
  restoreVersion(id: string) {
    const { entry, doc } = versions.read(this.showDir!, id);
    const before = show.stringify(this.doc);
    if (show.stringify(doc) === before) return entry;
    this.undoStack.push({ doc: before, label: t('restore {version}', { version: entry.id }) });
    this.redoStack = [];
    this.doc = doc;
    this.journal();
    this.emit('change', { doc: this.doc, reason: 'restore' });
    return entry;
  }

  /** The working document becomes `doc` (a backup, a settings-only copy): an edit like any other, undoable and not kept until saved. */
  replace(doc: unknown, { label = 'restore', reason = 'restore' }: { label?: string; reason?: string } = {}) {
    const next = show.normalise(doc).doc;
    const before = show.stringify(this.doc);
    if (show.stringify(next) === before) return false;
    this.undoStack.push({ doc: before, label });
    if (this.undoStack.length > UNDO_MAX) this.undoStack.shift();
    this.redoStack = [];
    this.doc = next;
    this.journal();
    this.emit('change', { doc: this.doc, reason });
    return true;
  }

  // ── proposals (the assistant's edits, reviewed before they land) ─────────

  /** The files a proposal carries, checked (files.ts): [] for none. Throws, with the sentence to show, when one may not be written. */
  filesFor(files: ShowFile[] | null | undefined): CheckedFile[] {
    if (!files || !files.length) return [];
    const r = showFiles.check(this.showDir, files);
    if (!r.ok) throw new Error(r.why);
    return r.files;
  }
  /** What a proposal is called when nobody named it. */
  static proposalText(changes: Change[], files: CheckedFile[]) {
    const f = files.length ? tn(files.length, '1 file for the show folder', '{n} files for the show folder') : '';
    return changes.length ? `${describe(changes)}${f ? ` · ${f}` : ''}` : f || describe(changes);
  }

  /** Stage ops for review. Throws if they do not apply; nothing changes until accept(). `files`: [{ path, text }] written on accept. */
  propose(ops: Op[], { summary: text = '', author = 'assistant', files = null }: { summary?: string; author?: string; files?: ShowFile[] | null } = {}): Proposal {
    const r = applyOps(this.doc, ops);
    const changes = diffShows(this.doc, r.doc);
    const carried = this.filesFor(files);
    this.displaced = this.proposal;
    this.proposal = { id: `p${++this.proposalSeq}`, summary: text || ShowDocument.proposalText(changes, carried), author, ops, doc: r.doc, base: show.hash(this.doc), from: this.doc, changes, counts: { ...summary(changes), files: carried.length }, made: r.made, files: carried };
    this.emit('proposal', this.proposal);
    return this.proposal;
  }

  /** Stage a whole draft for review (the assistant's working copy, itself built only by edit operations). `files` as for propose:
   *  a draft that is the show as it stands, with files, is a proposal of files alone. */
  proposeDocument(draft: unknown, { summary: text = '', author = 'assistant', files = null, disk }: { summary?: string; author?: string; files?: ShowFile[] | null; disk?: ShowDoc } = {}): Proposal {
    const doc = show.normalise(draft).doc;
    const changes = diffShows(this.doc, doc);
    const carried = this.filesFor(files);
    this.displaced = this.proposal;
    this.proposal = { id: `p${++this.proposalSeq}`, summary: text || ShowDocument.proposalText(changes, carried), author, ops: null, doc, base: show.hash(this.doc), from: this.doc, changes, counts: { ...summary(changes), files: carried.length }, made: [], files: carried, ...(disk ? { disk } : {}) };
    this.emit('proposal', this.proposal);
    return this.proposal;
  }

  /** The proposal lands: one undoable edit, pending like any other until the show is saved. */
  accept(id?: string | null): Edited {
    const p = this.current(id);
    // its files first, checked again against the folder as it is now: if one cannot be written, nothing has changed
    // and the proposal is still waiting
    const written = p.files && p.files.length ? showFiles.write(this.showDir!, p.files) : [];
    this.proposal = null; this.displaced = null;
    if (p.disk) this.answerDisk(p.disk);
    let r: Edited;
    if (p.ops) r = this.edit(p.ops, { label: p.summary, reason: 'proposal' });
    else {
      // a draft: the working document becomes it, as one undoable step
      const before = show.stringify(this.doc);
      r = { made: [], changed: show.stringify(p.doc) !== before };
      if (r.changed) {
        this.undoStack.push({ doc: before, label: p.summary });
        if (this.undoStack.length > UNDO_MAX) this.undoStack.shift();
        this.redoStack = [];
        this.doc = p.doc;
        this.journal();
        this.emit('change', { doc: this.doc, reason: 'proposal' });
      }
    }
    if (r.changed) this.assisted = true;
    if (written.length) r = { ...r, files: written };
    this.emit('proposal', null);
    return r;
  }

  /**
   * One change of the proposal lands (or several: `keys`, from take.ts `keyOf`), with what it cannot land without; the
   * rest keeps waiting, now as the show it would make from here. One undoable edit, as accepting the whole is. Its
   * files are written only when the rest is accepted.
   */
  acceptPart(id: string | null | undefined, keys: readonly string[]): Edited & { taken: string[]; left: number } {
    const p = this.current(id);
    const tk = take(this.doc, p.doc, keys);
    const r = this.edit(tk.ops, { label: describe(tk.changes), reason: 'proposal', keepIds: true });
    if (r.changed) this.assisted = true;
    this.narrow(p, p.doc);
    return { ...r, taken: tk.keys, left: this.proposal ? this.proposal.changes.length : 0 };
  }

  /** One change of the proposal is turned down (or several, as for acceptPart, with what goes with them): the
   *  proposal becomes the show it would make without them, and the rest keeps waiting. Nothing in the show changes. */
  rejectPart(id: string | null | undefined, keys: readonly string[]): { dropped: string[]; left: number } {
    const p = this.current(id);
    const tk = take(p.doc, this.doc, keys);
    this.narrow(p, tk.doc);
    return { dropped: tk.keys, left: this.proposal ? this.proposal.changes.length : 0 };
  }

  /** The proposal after part of it was answered: the show it would make from the show as it is now (`doc`); gone
   *  when nothing is left of it (its files are something left). */
  private narrow(p: Proposal, doc: ShowDoc) {
    const changes = diffShows(this.doc, doc);
    this.displaced = null;
    this.proposal = changes.length || (p.files && p.files.length)
      ? { ...p, ops: null, doc, base: show.hash(this.doc), from: this.doc, changes, counts: { ...summary(changes), files: p.files ? p.files.length : 0 }, made: [] }
      : null;
    if (!this.proposal && p.disk) this.answerDisk(p.disk);
    this.emit('proposal', this.proposal);
  }

  /**
   * The waiting proposal (`id`, when given, must be it), made to fit the show as it is now. Changed in the window
   * since it was made, its changes are brought onto the show as it is (outside.ts: each on its own, the window's own
   * kept), so a rename proposed for one cue still lands after another cue was renamed here. Refused in words when
   * the two touch the same thing, or the proposal cannot be brought across whole.
   */
  private current(id?: string | null): Proposal {
    const p = this.proposal;
    if (!p || (id && p.id !== id)) throw new OpError(t('no such proposal'), -1);
    if (p.base === show.hash(this.doc)) return p;
    const r = outsideChange(p.from, p.doc, this.doc);
    const met = clashes(p.from, p.doc, this.doc);
    if (met.length) throw new OpError(t('The show has changed since this was proposed, in the same place: {what}. Reject it, and ask again.', { what: met.slice(0, 3).join(', ') }), -1);
    if (r && (r.whole || r.skipped.length)) throw new OpError(t('The show has changed since this was proposed, and not every part of it can be brought onto the show as it is now. Reject it, and ask again.'), -1);
    const doc = r ? r.doc : this.doc;
    const changes = diffShows(this.doc, doc);
    const np: Proposal = { ...p, ops: null, doc, base: show.hash(this.doc), from: this.doc, changes, counts: { ...summary(changes), files: p.files ? p.files.length : 0 }, made: [] };
    this.proposal = np;
    return np;
  }

  reject(id?: string | null) {
    if (!this.proposal || (id && this.proposal.id !== id)) return false;
    if (this.proposal.disk) this.answerDisk(this.proposal.disk);
    this.proposal = null; this.displaced = null;
    this.emit('proposal', null);
    return true;
  }

  /**
   * Take back a proposal that should never have been waiting (the turn that staged it failed before it ended).
   * Unlike reject, which is the person's answer, this puts back the proposal it had taken the place of, when
   * that one still fits the show: a turn that goes wrong leaves the review as it found it.
   */
  withdraw(id?: string | null) {
    if (!this.proposal || (id && this.proposal.id !== id)) return false;
    const was = this.displaced;
    this.proposal = was && was.base === show.hash(this.doc) ? was : null;
    this.displaced = null;
    this.emit('proposal', this.proposal);
    return true;
  }

  /** Where a cue's file is on disk: relative to the show folder unless absolute. */
  resolveFile(file: string | null | undefined) {
    if (!file) return null;
    // (\\host\share and //host/share: not touched for a show from another computer until it is turned on)
    if (this.localOnly && /^[\\/]{2}/.test(String(file))) return null;
    if (path.isAbsolute(file)) return file;
    return this.showDir ? path.join(this.showDir, file) : null;
  }
}

export { ShowDocument };
