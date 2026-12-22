/**
 * The show's sounds that cannot be played because of their file: it is not there (moved, renamed, its drive pulled),
 * or it is there and cannot be read. The disk is asked, never while a GO waits, and asked again every second while
 * any is lost, so a file put back is good again by itself.
 *
 *   failed(file)   something could not play it: the disk says which of the two it is (a promise)
 *   gone(file)     already known not to be there (a look at every file, as a show opens)
 *   why(file)      'missing' | 'unreadable' | null
 *   fine(file)     it has played: forgotten
 */
export type LostWhy = 'missing' | 'unreadable';
export interface LostFilesOptions {
  /** where a show's file is on the disk (null: nowhere this computer may look) */
  resolve: (file: string) => string | null | undefined;
  /** something that changes when the file does, or null when it is not there */
  look: (abs: string) => Promise<string | null>;
  /** the file is there again, or is not the file that could not be read */
  back: (file: string) => void;
  every?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

function createLostFiles({ resolve, look, back, every = 1000,
  setTimer = (fn, ms) => { const x = setTimeout(fn, ms); if (x.unref) x.unref(); return x; }, clearTimer = (x) => clearTimeout(x as NodeJS.Timeout) }: LostFilesOptions) {
  const lost = new Map<string, { why: LostWhy; seen: string | null }>();
  let timer: unknown = null;
  const ask = async (file: string) => { const abs = resolve(file); if (!abs) return null; try { return await look(abs); } catch { return null; } };
  function watch() { if (!timer && lost.size) timer = setTimer(round, every); }
  async function round() {
    // (one look at a time: a drive that has gone can take many seconds to say so)
    for (const [file, was] of [...lost]) {
      const seen = await ask(file);
      if (lost.get(file) !== was) continue;            // (forgotten, or found out again, meanwhile)
      if (seen !== null && seen !== was.seen) { lost.delete(file); back(file); }
      else if (seen === null && was.why === 'unreadable') lost.set(file, { why: 'missing', seen: null });
    }
    timer = null;
    watch();
  }
  return {
    async failed(file: string): Promise<LostWhy> {
      const seen = await ask(file);
      const why: LostWhy = seen === null ? 'missing' : 'unreadable';
      lost.set(file, { why, seen });
      watch();
      return why;
    },
    gone(file: string) { lost.set(file, { why: 'missing', seen: null }); watch(); },
    why: (file: string | null | undefined): LostWhy | null => (file && lost.get(file)?.why) || null,
    fine(file: string) { lost.delete(file); },
    clear() { lost.clear(); },
    stop() { if (timer) clearTimer(timer); timer = null; lost.clear(); },
  };
}

export { createLostFiles };
