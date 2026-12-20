// Report a problem (Help ▸ Report a Problem…, or Settings ▸ About): a bug, an idea or anything else, sent to the
// service with a picture of the window if the person wants one. Nothing is sent until Send is pressed; what goes
// with it is said under the form, and can be looked at in full.
//
// The picture is taken by the app (app/main/report.ts) before the form is drawn, so the form is never in it; it is
// made into a WebP here, because the window has a canvas and the service never re-encodes what it is sent.
import { html, useState, useEffect, useRef, ec, cx, composing, keys, t, tn } from './lib.js';

const SHOT = { side: 2400, quality: 0.84, max: 8 * 1024 * 1024 };
const THUMB = { side: 480, quality: 0.72, max: 256 * 1024 };

type Category = 'bug' | 'idea' | 'other';
interface Draft { category: Category; comment: string; email: string; picture: boolean; showName: boolean; showLog: boolean; features: boolean; submissionId: string | null }
/** A picture made for the report: the WebP, its bytes and its size. */
interface Webp { blob: Blob; bytes: Uint8Array; width: number; height: number }
/** The picture of the window and what goes with it (app/main/report.ts `capture`), shown in the form before it is sent. */
export interface Taken {
  png: Uint8Array<ArrayBuffer> | null;
  width?: number;
  height?: number;
  capturedAt: string;
  context?: { issue?: string | string[]; errors?: string[]; earlier_errors?: string[]; [k: string]: unknown };
  logTail?: string[];
  /** which features the show uses, as counts: sent only when ticked */
  features?: Record<string, unknown>;
  showName?: string;
  os: string;
  version: string;
  waiting?: number;
  sends?: boolean;
  /** opened from the status bar's "Something went wrong" */
  fromIssue?: boolean;
  /** opened from "Endless Cues closed unexpectedly" */
  fromCrash?: boolean;
}
/** What is on screen as the report is opened, and how Settings is closed first. */
export interface ReportAbout { view?: string; selected?: { number: string; type: string } | null; closeSettings?: () => void }

// What was written is kept here until it is sent: closing the form, or a failure, never loses it.
let draft: Draft = { category: 'bug', comment: '', email: '', picture: true, showName: false, showLog: false, features: false, submissionId: null };

/** A PNG made into a WebP that fits `side` and `max`, a little less fine each time it is too big. */
async function webpOf(png: Uint8Array<ArrayBuffer>, { side, quality, max }: { side: number; quality: number; max: number }): Promise<Webp | null> {
  const bmp = await createImageBitmap(new Blob([png], { type: 'image/png' }));
  const k = Math.min(1, side / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * k)), h = Math.max(1, Math.round(bmp.height * k));
  const canvas = new OffscreenCanvas(w, h);
  const g = canvas.getContext('2d')!;
  g.imageSmoothingQuality = 'high';
  g.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  for (let q = quality; q >= 0.3; q -= 0.12) {
    const blob = await canvas.convertToBlob({ type: 'image/webp', quality: q });
    if (blob.type !== 'image/webp') return null;           // (a Chromium without a WebP encoder: no picture rather than the wrong kind)
    if (blob.size <= max) return { blob, bytes: new Uint8Array(await blob.arrayBuffer()), width: w, height: h };
  }
  return null;
}
const dataUrlOf = (blob: Blob) => new Promise<string | null>((resolve) => { const r = new FileReader(); r.onload = () => resolve(r.result as string); r.onerror = () => resolve(null); r.readAsDataURL(blob); });

/**
 * The form's opening: `open()` takes the picture first (from Settings, once Settings has closed), then shows the
 * form with it. `about()` says what is on screen: { view, selected, closeSettings }.
 */
export function useReport(about: () => ReportAbout | null) {
  const [taken, setTaken] = useState<Taken | null>(null);
  const latest = useRef(about); latest.current = about;
  const busy = useRef(false);
  // `issue`: the line the status bar offered ("Something went wrong. Report it?"), attached to this report
  const open = async ({ fromSettings = false, issue = null, crash = false }: { fromSettings?: boolean; issue?: string | null; crash?: boolean } = {}) => {
    if (busy.current) return;
    busy.current = true;
    try {
      const a: ReportAbout = latest.current() || {};
      if (fromSettings && a.closeSettings) {
        a.closeSettings();
        // (two frames and a little: the window is drawn without Settings before its picture is taken)
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        await new Promise((r) => setTimeout(r, 80));
      }
      const b: ReportAbout = latest.current() || {};
      const r = await ec.app({ op: 'report-capture', view: b.view, selected: b.selected, issue: issue || undefined, crash }) as Taken & { error?: string };
      if (r && !r.error) setTaken({ ...r, fromIssue: !!issue, fromCrash: crash });
    } finally { busy.current = false; }
  };
  useEffect(() => {
    ec.onMenu((action: string) => { if (action === 'report') open(); });
    const fromAbout = () => open({ fromSettings: true });
    window.addEventListener('ec-report', fromAbout);
    return () => window.removeEventListener('ec-report', fromAbout);
  }, []);
  return { taken, open, close: () => setTaken(null) };
}

/** Settings ▸ About's link asks for the form this way (it has no say over Settings being open). */
export const askForReport = () => window.dispatchEvent(new Event('ec-report'));

const placeholder = (c: Category) => (c === 'bug' ? t('What happened, and what did you expect?') : c === 'idea' ? t('What would help?') : t('Your message'));

export function ReportForm({ taken, close }: { taken: Taken; close: () => void }) {
  // (opened from "Something went wrong": a bug, with the show log's tail ticked; both shown, both can be changed)
  const [d, setD] = useState(() => (taken.fromIssue ? (draft = { ...draft, showLog: !!(taken.logTail || []).length, ...(draft.comment ? {} : { category: 'bug' }) }) : draft));
  if (taken.fromCrash && !draft.comment && draft.category !== 'bug') draft = { ...draft, category: 'bug' };
  // what is attached (the error the status bar offered, the app's recent error lines), each can be left out
  const [leaveOut, setLeaveOut] = useState<string[]>([]);
  const attached = ([['issue', t('The error')], ['errors', t('Recent error messages')], ['earlier_errors', t('Error messages from before it closed')]] as const).filter(([k]) => taken.context && taken.context[k] && taken.context[k].length);
  const [seeAttached, setSeeAttached] = useState(false);
  const set = (change: Partial<Draft>) => { draft = { ...draft, ...change }; setD(draft); };
  const [pic, setPic] = useState<{ shot: Webp; thumb: Webp; url: string | null } | false | null>(null);            // { shot, thumb, url } once made; false: none could be made
  const [big, setBig] = useState(false);
  const [details, setDetails] = useState(false);
  const [state, setState] = useState<null | 'sending' | { sent?: number; held?: string; refused?: string; message?: string }>(null);        // null | 'sending' | { sent } | { held, message } | { refused, message }
  const [waiting, setWaiting] = useState(taken.waiting || 0);
  const text = useRef<HTMLTextAreaElement>(null);
  const closing = (el: HTMLButtonElement | null) => { if (el) el.focus(); };

  useEffect(() => {
    let gone = false;
    (async () => {
      if (!taken.png) { setPic(false); return; }
      try {
        const shot = await webpOf(taken.png, SHOT), thumb = shot && await webpOf(taken.png, THUMB);
        if (gone) return;
        setPic(shot && thumb ? { shot, thumb, url: await dataUrlOf(shot.blob) } : false);
      } catch { if (!gone) setPic(false); }
    })();
    setTimeout(() => text.current && text.current.focus(), 30);
    return () => { gone = true; };
  }, [taken]);

  const sending = state === 'sending';
  const outcome = state === 'sending' ? null : state;
  const withPicture = d.picture && !!pic;
  const canSend = !sending && !(outcome && outcome.sent) && !!(d.comment.trim() || withPicture);
  const send = async () => {
    if (!canSend) return;
    // (one id per report, kept until it is sent: pressing Send again after a failure is the same report, so the
    // service keeps it once)
    if (!draft.submissionId) set({ submissionId: crypto.randomUUID() });
    setState('sending');
    const r = await ec.app({ op: 'report-send', category: draft.category, comment: draft.comment, email: draft.email, showName: draft.showName, submissionId: draft.submissionId,
      leaveOut, showLog: draft.showLog && !!(taken.logTail || []).length, features: draft.features, picture: withPicture, screenshot: withPicture && pic ? pic.shot.bytes : null, thumbnail: withPicture && pic ? pic.thumb.bytes : null });
    if (r && r.sent) {
      draft = { ...draft, comment: '', submissionId: null };
      setState({ sent: r.id });
      setWaiting(0);
    } else if (r && r.held) setState({ held: r.held, message: r.held === 'offline' ? t('Not sent: no connection.') : r.message || t('The service could not take it just now.') });
    else setState({ refused: (r && r.refused) || 'error', message: (r && r.message) || t('Not sent ({why}).', { why: (r && (r.refused || r.error)) || 'unknown' }) });
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
      else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !composing(e)) { e.preventDefault(); e.stopPropagation(); send(); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  const logTail = taken.logTail || [];
  const context: Record<string, unknown> = { ...taken.context, ...(d.showName && taken.showName ? { show_name: taken.showName } : {}), ...(d.showLog && logTail.length ? { show_log: logTail } : {}), ...(d.features && taken.features ? { features: taken.features } : {}) };
  for (const k of leaveOut) delete context[k];
  const sent = { app_version: taken.version, os: taken.os, category: d.category, ...(d.email.trim() ? { email: d.email.trim() } : {}), captured_at: taken.capturedAt, context };
  // sent: the form gives way to its number, until it is closed
  if (outcome && outcome.sent) return html`<div class="scrim" onMouseDown=${(e: MouseEvent) => { if (e.target === e.currentTarget) close(); }}><div class="sheet report" data-report role="dialog" aria-label=${t('Report sent')}>
    <h2>${t('Report sent')}</h2>
    <p class="report-status" data-report-status="sent">${t('Thank you. This is report {id}. Settings ▸ About shows what became of it.', { id: outcome.sent })}</p>
    <div class="acts"><span class="grow"></span><button class="btn primary" data-report-close ref=${closing} onClick=${close}>${t('Close')}</button></div>
  </div></div>`;
  return html`<div class="scrim" onMouseDown=${(e: MouseEvent) => { if (e.target === e.currentTarget) close(); }}><div class="sheet report" data-report role="dialog" aria-label=${t('Report a problem')}>
    <h2>${t('Report a problem')}</h2>
    <p class="report-note" data-report-note>${t('I’m Jeshua, and I make this myself. I read every report. If something’s broken, I’ll try to fix it quickly. Leave your email and I’ll tell you when it’s done.')}</p>
    <div class="seg report-kind">${[['bug', t('Bug')], ['idea', t('Idea')], ['other', t('Other')]].map(([k, l]) => html`<button key=${k} data-report-kind=${k} class=${cx(d.category === k && 'on')} onClick=${() => set({ category: k as Category })}>${l}</button>`)}</div>
    <textarea ref=${text} data-report-text rows="5" maxlength="5000" placeholder=${placeholder(d.category)} value=${d.comment} onInput=${(e: Event) => set({ comment: (e.target as HTMLTextAreaElement).value })}></textarea>
    <div class="report-picture">
      <label class="check"><input type="checkbox" data-report-picture checked=${d.picture} disabled=${pic === false} onChange=${(e: Event) => set({ picture: (e.target as HTMLInputElement).checked })} /><span>${t('Include a picture of the window')}<small class="dim" data-report-picture-shows>${t('It shows the show’s name and your cues’ names.')}</small></span></label>
      ${pic ? html`<button class=${cx('report-shot', big && 'big', !d.picture && 'off')} data-report-shot onClick=${() => setBig(!big)} title=${big ? t('Smaller') : t('Larger')}><img src=${pic.url} alt=${t('The picture that is sent')} /></button>`
        : pic === false ? html`<span class="dim">${t('No picture could be made.')}</span>` : html`<span class="dim">${t('Making the picture…')}</span>`}
    </div>
    ${attached.length ? html`<div class="report-attached" data-report-attached>
      <span class="dim">${t('Attached:')}</span>
      ${attached.map(([k, label]) => html`<label class="check" key=${k}><input type="checkbox" data-report-attach=${k} checked=${!leaveOut.includes(k)}
        onChange=${(e: Event) => setLeaveOut((l) => ((e.target as HTMLInputElement).checked ? l.filter((x) => x !== k) : [...l, k]))} />${label}${k !== 'issue' ? ` (${taken.context![k]!.length})` : ''}</label>`)}
      <button class="linkish" data-report-attached-see onClick=${() => setSeeAttached(!seeAttached)}>${seeAttached ? t('Hide') : t('Show')}</button>
      ${seeAttached ? html`<pre class="mono report-json">${attached.map(([k]) => ([] as string[]).concat(taken.context![k] || []).join('\n')).join('\n\n')}</pre>` : null}
    </div>` : null}
    <label class="report-line">${t('Email, if you’d like a reply')}<input type="text" data-report-email inputmode="email" autocomplete="email" value=${d.email} onInput=${(e: Event) => set({ email: (e.target as HTMLInputElement).value })} /></label>
    <label class="check"><input type="checkbox" data-report-showname checked=${d.showName} onChange=${(e: Event) => set({ showName: (e.target as HTMLInputElement).checked })} />${taken.showName ? t('Include the show’s name (“{name}”)', { name: taken.showName }) : t('Include the show’s name')}</label>
    <label class="check"><input type="checkbox" data-report-log checked=${d.showLog} disabled=${!logTail.length} onChange=${(e: Event) => set({ showLog: (e.target as HTMLInputElement).checked })} />${logTail.length ? tn(logTail.length, 'Include the show log’s last {n} lines (times, cue numbers and what happened; no names)', 'Include the show log’s last {n} lines (times, cue numbers and what happened; no names)') : t('Include the show log’s last lines (times, cue numbers and what happened; no names)')}</label>
    <label class="check"><input type="checkbox" data-report-features checked=${d.features} onChange=${(e: Event) => set({ features: (e.target as HTMLInputElement).checked })} />${t('Include which features this show uses (counts only)')}</label>
    <p class="report-what dim" data-report-what>${t('Sent with it: the app’s version, your system, what was on screen, the selected cue’s number and type, the number of cues, the sound output, your language and recent error messages. Never: show files, sounds, paths with your name, keys.')}${' '}
      <button class="linkish" data-report-details onClick=${() => setDetails(!details)}>${details ? t('Hide') : t('Exactly what is sent')}</button></p>
    ${details ? html`<pre class="mono report-json" data-report-json>${JSON.stringify(sent, null, 2)}${withPicture ? `\n${t('+ the picture above ({width} × {height}, {kb} KB) and a small copy of it', { width: pic.shot.width, height: pic.shot.height, kb: Math.round(pic.shot.bytes.length / 1024) })}` : ''}${d.comment.trim() ? `\n${t('+ what you wrote')}` : ''}</pre>` : null}
    ${waiting > 0 ? html`<p class="dim" data-report-waiting>${tn(waiting, 'An earlier report is waiting to be sent: they go with this one.', '{n} earlier reports are waiting to be sent: they go with this one.')}</p>` : null}
    ${outcome && outcome.held ? html`<p class="report-status standby" data-report-status="held">${t('{message} It is kept on this computer and sent when the app next opens, or when you press Send again.', { message: outcome.message || '' })}</p>`
      : outcome && outcome.refused ? html`<p class="report-status danger" data-report-status="refused">${outcome.message}</p>` : null}
    ${!taken.sends ? html`<p class="dim">${t('A test run: reports go nowhere.')}</p>` : null}
    <div class="acts">
      <span class="grow"></span>
      ${outcome && outcome.held ? html`<button class="btn" data-report-later onClick=${close}>${t('Send later')}</button>` : html`<button class="btn" onClick=${close}>${t('Cancel')}</button>`}
      <button class="btn primary" data-report-send disabled=${!canSend} onClick=${send} title=${keys(t('Send (⌘Enter)'))}>${sending ? t('Sending…') : outcome && outcome.held ? t('Send again') : t('Send')}</button>
    </div>
  </div></div>`;
}
