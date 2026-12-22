/**
 * The reports sent from this computer, and what became of them: each one's submission id and number, never its
 * words. While one is not settled the service is asked, at most once a day (docs/specs/17-service-protocol.md
 * section 3.1); a report that has become fixed is said once. When it may ask is the caller's to judge
 * (app/main/report.ts: Edit mode, nothing playing, checking for updates switched on).
 */
import * as fs from 'fs';
import * as path from 'path';

const DAY = 24 * 3600e3;
const KEPT = 50;                        // the newest; as many as one question may name
const STATUSES = ['open', 'in_progress', 'fixed', 'wont_fix'];

export interface SentReport { submission_id: string; id: number; sentAt: string; status: string; fixed_in: string | null; told?: boolean }
interface File { asked: number; reports: SentReport[] }
export interface SentOptions {
  file: string;
  /** POST the question; the answer's JSON, or null for any failure */
  ask: (submissionIds: string[]) => Promise<unknown>;
  now?: () => number;
}

const settled = (r: SentReport) => r.status === 'fixed' || r.status === 'wont_fix';

function createSent({ file, ask, now = () => Date.now() }: SentOptions) {
  let busy = false;
  let kept: File = { asked: 0, reports: [] };
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (j && Array.isArray(j.reports)) kept = { asked: Number(j.asked) || 0, reports: j.reports.filter((r: SentReport) => r && typeof r.submission_id === 'string' && Number.isFinite(r.id)) };
  } catch { /* none sent yet */ }
  function save() {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(`${file}.tmp`, JSON.stringify(kept, null, 2)); fs.renameSync(`${file}.tmp`, file); } catch { /* not writable: remembered until the app quits */ }
  }
  return {
    /** One was sent (or found to have been there already). */
    add(submissionId: string, id: number) {
      if (!submissionId || kept.reports.some((r) => r.submission_id === submissionId)) return;
      kept.reports = [...kept.reports, { submission_id: submissionId, id, sentAt: new Date(now()).toISOString(), status: 'open', fixed_in: null }].slice(-KEPT);
      save();
    },
    /** Newest first. */
    list: () => kept.reports.slice().reverse().map((r) => ({ ...r })),
    /** Whether there is anything to ask, and a day since it was last asked. */
    due: () => !busy && kept.reports.some((r) => !settled(r)) && Math.abs(now() - kept.asked) >= DAY,
    async check() {
      const open = kept.reports.filter((r) => !settled(r));
      if (busy || !open.length) return;
      busy = true;
      // (counted as asked whatever the answer: a service that is away is asked tomorrow, not in a minute)
      kept.asked = now(); save();
      try {
        const a = await ask(open.map((r) => r.submission_id)) as { reports?: unknown } | null;
        for (const x of (a && Array.isArray(a.reports) ? a.reports : []) as Partial<SentReport>[]) {
          const r = x && open.find((o) => o.submission_id === x.submission_id);
          if (!r || !STATUSES.includes(String(x.status))) continue;
          r.status = String(x.status);
          r.fixed_in = typeof x.fixed_in === 'string' && /^[\w.+-]{1,40}$/.test(x.fixed_in) ? x.fixed_in : null;
        }
        save();
      } catch { /* silent: tomorrow */ } finally { busy = false; }
    },
    /** The fixed ones nobody has been told of; `told` marks them. */
    news: () => kept.reports.filter((r) => r.status === 'fixed' && !r.told).map((r) => ({ ...r })),
    told(ids: number[]) { for (const r of kept.reports) if (ids.includes(r.id)) r.told = true; save(); },
  };
}

export { createSent };
