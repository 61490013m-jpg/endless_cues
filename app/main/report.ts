/**
 * Report a problem, the app's side: the picture of the main window, what the app knew when it was taken, and the
 * outbox that sends it (core/report). Help ▸ Report a Problem… and Settings ▸ About open the form
 * (app/renderer/Report.ts); nothing here sends anything until the person presses Send.
 *
 *   report-capture  { view, selected }   the picture now (before the form is drawn), and the context with it
 *   report-send     { … }                one report: built, sent, and kept on disk when the service cannot take it
 *   report-flush                         try every report waiting
 *   report-crash / report-crash-dismiss  whether the last sitting closed unexpectedly; put the offer away
 *   report-list                          the reports sent from this computer, and what became of them
 *
 * Where reports go: the service (docs/specs/17-service-protocol.md section 3), or EC_REPORTS_URL. A test run has
 * no endpoint unless it is given one (`testHooks`), so no test can ever send to the real service.
 */
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import * as R from '../../core/report/report';
import { createOutbox } from '../../core/report/outbox';
import { createSent } from '../../core/report/sent';
import { settingsOf } from '../../core/update/updates';
import type { Unended } from '../../core/report/sitting';
import { t, tn } from '../../core/i18n/i18n';
import type { App, BrowserWindow } from 'electron';
import type { Host } from './host';
import type { AppConfig } from './main';
import type { Cue } from '../../core/show/types';

/** The form's commands (`window.ec.app`). */
export type ReportCommand =
  | { op: 'report-capture'; view?: string; selected?: R.About['selected']; issue?: string | null; crash?: boolean }
  | { op: 'report-send'; category: string; comment: string; email: string; showName?: boolean; submissionId?: string | null; leaveOut?: string[]; showLog?: boolean; features?: boolean; picture?: boolean; screenshot?: R.Bytes | null; thumbnail?: R.Bytes | null }
  | { op: 'report-flush' | 'report-crash' | 'report-crash-dismiss' | 'report-list' };
export interface ReportOptions {
  app: App;
  mainWindow: () => BrowserWindow | null;
  host: Host;
  getConfig: () => AppConfig;
  saveConfig: (change: Partial<AppConfig>) => void;
  log: (line: string) => void;
  logLines: () => string[];
  version: string;
  test?: boolean;
  notice?: (text: string, ms?: number) => void;
  /** the last sitting, when it did not end as it should (core/report/sitting.ts) */
  unended?: Unended | null;
}

let current: Reports | null = null;
const TICK = 60000;               // how often it looks whether the service may be asked (no network unless it is due)
const LOG_LINES = 150;            // the show log's last lines a report may carry

function createReports({ app, mainWindow, host, getConfig, saveConfig, log, logLines, version, test = false, notice = () => {}, unended = null }: ReportOptions) {
  let url: string | null = process.env.EC_REPORTS_URL || (test ? null : R.ENDPOINT);
  let fetchImpl = globalThis.fetch;
  const osText = R.osName(process.platform, typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : os.release(), process.arch);
  const scrub = R.scrubber({ home: os.homedir(), user: (() => { try { return os.userInfo().username; } catch { return ''; } })() });
  let crashed = unended;
  let timer: ReturnType<typeof setInterval> | undefined;
  let taken: { at: string; context: R.Context; logTail: string[]; features: R.Features } | null = null;           // the last picture and context: what the form shows is what is sent

  /** This install's id: a random UUID, made the first time it is needed and kept in config.json. */
  function clientId() {
    const c = getConfig();
    if (c.clientId && /^[A-Za-z0-9_.:-]{8,80}$/.test(c.clientId)) return c.clientId;
    const id = crypto.randomUUID();
    saveConfig({ clientId: id });
    return id;
  }

  const agent = () => `EndlessCues/${version} (${osText})`;
  // what became of the reports sent from here (section 3.1): asked once a day at most, and only while `quiet`
  const sent = createSent({
    file: path.join(app.getPath('userData'), 'reports-sent.json'),
    ask: async (ids) => {
      if (!url) return null;
      const res = await fetchImpl(`${url}/status`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': agent() },
        body: JSON.stringify({ client_id: clientId(), submission_ids: ids }), signal: AbortSignal.timeout(30000) });
      return res.ok ? res.json() : null;
    },
  });
  const quiet = () => host.snapshot(false).mode !== 'show' && !host.isSounding();
  async function look() {
    if (!url || !settingsOf(getConfig()).auto || !quiet()) return;
    if (sent.due()) await sent.check();
    const news = quiet() ? sent.news() : [];          // (asked again: a show may have started meanwhile)
    if (!news.length) return;
    notice(news.map((r) => (r.fixed_in ? t('Report {id} is fixed in {version}.', { id: r.id, version: r.fixed_in }) : t('Report {id} is fixed.', { id: r.id }))).join(' '), 9000);
    sent.told(news.map((r) => r.id));
  }

  const outbox = createOutbox({
    sent: (submissionId, id) => sent.add(submissionId, id),
    dir: path.join(app.getPath('userData'), 'reports'),
    sendOptions: () => ({ url: url ?? undefined, fetch: fetchImpl, userAgent: agent() }),
    log,
    told: (out) => notice(tn(out.sent.length, 'The report kept from before has been sent. Thank you.', '{n} reports kept from before have been sent. Thank you.'), 6000),
  });

  function contextNow(about: { view?: string; selected?: R.About['selected']; issue?: string | null; crash?: boolean }) {
    const snap = host.snapshot(false);
    let cueCount = 0;
    const walk = (cues: Cue[] | undefined) => { for (const c of cues || []) { cueCount++; walk(c.children); } };
    for (const l of (host.document.doc.lists || [])) walk(l.cues);
    const m = snap.mixer || {};
    const dev = (m.devices || []).find((d) => d.id === m.device);
    return R.makeContext({
      view: about.view, mode: snap.mode, selected: about.selected, cueCount,
      audio: { device: dev ? dev.label : m.device === 'default' || !m.device ? 'system default' : 'chosen output', ok: m.deviceOk },
      locale: app.getLocale(), log: logLines(), issue: about.issue, earlier: about.crash && crashed ? crashed.lines : null,
    }, scrub);
  }

  /** Which features the show uses: how many cues of each type, the audio engine, whether it came from QLab. No names. */
  function featuresNow(): R.Features {
    const doc = host.document.doc, cues: Record<string, number> = {};
    const walk = (list: Cue[] | undefined) => { for (const c of list || []) { cues[c.type] = (cues[c.type] || 0) + 1; walk(c.children); } };
    for (const l of doc.lists || []) walk(l.cues);
    return { cues, engine: host.snapshot(false).mixer.engine.using === 'native' ? 'native' : 'web', imported_qlab: !!doc.imported };
  }

  async function capture(c: Extract<ReportCommand, { op: 'report-capture' }>) {
    const win = mainWindow();
    if (!win || win.isDestroyed()) return { error: t('No window to take a picture of.') };
    let png: Buffer | null = null, size: Electron.Size | null = null;
    // (a window that has not been drawn for a while can give an empty picture, or Chromium's compositor an error
    // while it is busy: it is asked to draw, and asked again)
    for (let i = 0; i < 4 && !png; i++) {
      try { const img = await win.webContents.capturePage(); if (!img.isEmpty()) { png = img.toPNG(); size = img.getSize(); } } catch (err) { if (i === 3) log(`[report] no picture: ${(err as Error).message}`); }
      if (!png) { win.webContents.invalidate(); await new Promise((r) => setTimeout(r, 120)); }
    }
    const context = contextNow(c || {});
    // the show log's last lines, as they would go if the person ticks the box: no cue's or file's name, scrubbed
    const logTail = (host.reportLog ? host.reportLog(LOG_LINES) : []).map((l) => scrub(l));
    taken = { at: new Date().toISOString(), context, logTail, features: featuresNow() };
    return { png, width: size && size.width, height: size && size.height, capturedAt: taken.at, context, logTail, features: taken.features, showName: host.document.doc.title || '', os: osText, version,
      waiting: outbox.waiting(), sends: !!url };
  }

  async function submit(c: Extract<ReportCommand, { op: 'report-send' }>) {
    const context: R.Context & { show_log?: string[] } = { ...((taken && taken.context) || contextNow({})) };
    // (what the person unticked under "Attached" is left out: the error that was offered, the recent error lines)
    for (const k of Array.isArray(c.leaveOut) ? c.leaveOut : []) if (['issue', 'errors', 'earlier_errors'].includes(k)) delete context[k as 'issue' | 'errors' | 'earlier_errors'];
    if (c.showName) { const t = host.document.doc.title; if (t) context.show_name = String(t).slice(0, 200); }
    if (c.features && taken) context.features = taken.features;
    // the show log's tail, only when ticked (off as the form opens): the lines the form showed, the oldest dropped to fit
    if (c.showLog && taken && taken.logTail && taken.logTail.length) {
      context.show_log = taken.logTail.slice();
      while (context.show_log.length && JSON.stringify(context).length > R.LIMITS.context) context.show_log.shift();
      if (!context.show_log.length) delete context.show_log;
    }
    const built = R.buildReport({
      clientId: clientId(),
      submissionId: /^[A-Za-z0-9_.:-]{8,80}$/.test(String(c.submissionId || '')) ? c.submissionId! : crypto.randomUUID(),
      category: c.category, comment: c.comment, email: c.email, appVersion: version, os: osText,
      capturedAt: taken ? taken.at : new Date().toISOString(), context,
      screenshot: c.picture ? c.screenshot : null, thumbnail: c.picture ? c.thumbnail : null,
    });
    if ('error' in built) return { refused: built.error, message: built.why ? t('Not sent: {why}.', { why: built.why }) : '' };
    // (the offer after a crash is put away once its report is sent, or kept to be sent)
    if (context.closed_unexpectedly) return outbox.submit(built).then((r) => { if (r.sent || r.kept) crashed = null; return r; });
    return outbox.submit(built);
  }

  function handle(c: ReportCommand) {
    switch (c.op) {
      case 'report-capture': return capture(c);
      case 'report-send': return submit(c);
      case 'report-flush': return outbox.flush().then((r) => ({ ...r, waiting: outbox.waiting() }));
      case 'report-crash': return { crash: !!crashed };
      case 'report-crash-dismiss': crashed = null; return { ok: true };
      case 'report-list': return { reports: sent.list() };
      default: return { error: 'unknown' };
    }
  }

  const api = {
    handle,
    /** The app has opened: what was kept is tried once, 30 s from now (never in a test run). */
    start() { if (test || !url) return; outbox.start(30000); timer = setInterval(() => { look().catch(() => { /* tomorrow */ }); }, TICK); },
    stop() { outbox.stop(); clearInterval(timer); },
    /** (a test run only) where its reports go, and the fetch that takes them */
    testHooks({ url: u, fetch: f, unended: x }: { url?: string | null; fetch?: typeof globalThis.fetch; unended?: Unended | null } = {}) { if (!test) return; if (u !== undefined) url = u; if (f) fetchImpl = f; if (x !== undefined) crashed = x; },
    look, sent,
    outbox,
  };
  current = api;
  return api;
}

/** Report a problem, as main.ts has it. */
export type Reports = ReturnType<typeof createReports>;

const currentOf = () => current;
export { createReports, currentOf as current };
