/**
 * Whether the last sitting ended as it should: a marker written as the app starts and taken away as it quits. Found
 * again at the next start, the app closed unexpectedly (it crashed, was killed, or the power went), and the window
 * offers a report with the errors it had logged (docs/specs/17-service-protocol.md section 3). Nothing here sends
 * anything.
 *
 * The app's own log (app.log) is kept here too: put aside at a start once it is past 2 MB, one old file kept.
 *
 *   createSitting({ dir, version }).begin() -> { errors, version } of a sitting that did not end, or null
 *   .end()                                    a proper quit, or the computer shutting down
 */
import * as fs from 'fs';
import * as path from 'path';

const MAX_LOG = 2 * 1024 * 1024;
const READ_BACK = 512 * 1024;           // of the earlier sitting's log, at most its last this much is read

/** The marker, `sitting.json`: which process, which version, and where in app.log its lines start. */
interface Marker { pid: number; version: string; startedAt: string; logFrom: number }
/** The sitting that did not end: its log's lines (raw: they are scrubbed as a report's context is made), its version. */
export interface Unended { lines: string[]; version: string; startedAt: string }

/** Whether a process is running (one that is not ours to signal is). */
function runs(pid: number) {
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
}

function createSitting({ dir, version, pid = process.pid, alive = runs, now = () => new Date() }: { dir: string; version: string; pid?: number; alive?: (pid: number) => boolean; now?: () => Date }) {
  const marker = path.join(dir, 'sitting.json'), log = path.join(dir, 'app.log'), old = path.join(dir, 'app.old.log');
  let ours = false;
  const sizeOf = (f: string) => { try { return fs.statSync(f).size; } catch { return 0; } };

  function read(): Marker | null {
    try { const m = JSON.parse(fs.readFileSync(marker, 'utf8')); return m && Number.isInteger(m.pid) ? m : null; } catch { return null; }
  }
  function linesFrom(from: number) {
    const size = sizeOf(log);
    // (a log shorter than the marker says was removed or put aside since: all of it is newer)
    let start = from > size ? 0 : Math.max(0, from);
    const cut = size - start > READ_BACK;
    if (cut) start = size - READ_BACK;
    try {
      const fd = fs.openSync(log, 'r');
      try {
        const b = Buffer.alloc(size - start);
        fs.readSync(fd, b, 0, b.length, start);
        const lines = b.toString('utf8').split('\n').filter(Boolean);
        return cut ? lines.slice(1) : lines;
      } finally { fs.closeSync(fd); }
    } catch { return []; }
  }

  return {
    /** The app has started. What the last sitting left, when it did not end; and this one's marker is written. */
    begin(): Unended | null {
      const m = read();
      // (another copy is running from the same settings: the marker is its own, and so is the log's length)
      if (m && m.pid !== pid && alive(m.pid)) return null;
      const left = m && m.pid !== pid ? { lines: linesFrom(Number(m.logFrom) || 0), version: String(m.version || ''), startedAt: String(m.startedAt || '') } : null;
      try { if (sizeOf(log) > MAX_LOG) { fs.rmSync(old, { force: true }); fs.renameSync(log, old); } } catch { /* it goes on growing until the next start */ }
      try {
        fs.mkdirSync(dir, { recursive: true });
        const mine: Marker = { pid, version, startedAt: now().toISOString(), logFrom: sizeOf(log) };
        fs.writeFileSync(marker, JSON.stringify(mine));
        ours = true;
      } catch { /* not writable: a crash goes unsaid */ }
      return left;
    },
    end() { if (!ours) return; ours = false; try { fs.rmSync(marker, { force: true }); } catch { /* the next start will ask */ } },
  };
}

export { createSitting, MAX_LOG };
