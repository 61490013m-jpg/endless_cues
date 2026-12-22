// A newer version, in one line in the title bar (a pill in the accent, its one action a primary button) (app/main/updates.ts decides when there is one). Never in
// Show mode or while anything plays: the line is not drawn, and the app does nothing about updates meanwhile. A copy
// that cannot install over itself (a Linux .deb) says only that a version is out, and its button opens the download page.
import { html, useState, useEffect, useRef, ec, t } from './lib.js';
import type { State } from './lib.js';
import type { UpdateView } from '../../core/update/updates';
import type { Entry } from '../../core/update/whats-new';

/** The update's state, and the version to say "Updated to …" of once (app/main/updates.ts). */
type View = UpdateView & { news?: string };

export function useUpdate() {
  const [u, setU] = useState<View | null>(null);
  useEffect(() => {
    const seen = () => setU((was) => (was ? { ...was, news: '' } : was));      // (answered here or in Help ▸ What's New…)
    window.addEventListener('ec-news-seen', seen);
    return () => window.removeEventListener('ec-news-seen', seen);
  }, []);
  useEffect(() => { ec.app({ op: 'update-state' }).then((x) => setU(x as View)); ec.onUpdate((x) => setU((was) => ({ ...(was || {}), ...x }))); }, []);
  return u;
}

const newsSeen = () => { ec.app({ op: 'update-news-seen' }); window.dispatchEvent(new Event('ec-news-seen')); };

export function UpdateLine({ u, s, say, openNews }: { u: View | null; s: State; say: (text: string, bad?: boolean) => void; openNews?: () => void }) {
  if (!u || (!u.visible && !(u.news && openNews)) || s.mode === 'show' || (s.engine && s.engine.active && s.engine.active.length)) return null;
  const act = (op: 'update-download' | 'update-later' | 'update-restart') => ec.app({ op }).then((r) => { if (r && r.error) say(r.error, true); });
  const v = u.version;
  // (the first start after an update, once: a newer version to download goes first)
  if (!u.visible) return html`<span class="update-line news" data-update-news><span>${t('Updated to {v}.', { v: u.news! })}</span>
    <button class="btn small" data-update-news-open onClick=${openNews}>${t('What’s new')}</button>
    <button class="btn ghost small icon" data-update-news-seen onClick=${newsSeen} title=${t('Dismiss')}>×</button></span>`;
  return html`<span class="update-line" data-update=${u.step}>
    ${u.step === 'available' && u.page ? html`<span>${t('Version {v} is out.', { v })}</span>
        <button class="btn primary small" data-update-download data-update-page onClick=${() => act('update-download')}>${t('Download page')}</button>
        <button class="btn ghost small" data-update-later onClick=${() => act('update-later')}>${t('Not now')}</button>`
      : u.step === 'available' ? html`<span>${t('Version {v} is ready to download.', { v })}</span>
        <button class="btn primary small" data-update-download onClick=${() => act('update-download')}>${t('Download')}</button>
        <button class="btn ghost small" data-update-later onClick=${() => act('update-later')}>${t('Not now')}</button>`
      : u.step === 'downloading' ? html`<span>${u.percent ? t('Downloading version {v}… {percent}%', { v, percent: u.percent }) : t('Downloading version {v}…', { v })}</span>`
      : html`<span>${t('Version {v} will install when you quit.', { v })}</span>
        <button class="btn primary small" data-update-restart onClick=${() => act('update-restart')}>${t('Restart now')}</button>`}
  </span>`;
}

/** What's New: this version's entry of the changelog that came with the app (in English, as it is written), drawn from
 *  plain pieces (core/update/whats-new.ts), never as HTML. */
export function WhatsNew({ close }: { close: () => void }) {
  const [r, setR] = useState<{ version: string; entry: Entry | null } | null>(null);
  const ok = useRef<HTMLButtonElement>(null);
  useEffect(() => { ec.app({ op: 'update-news' }).then((x) => setR(x as unknown as { version: string; entry: Entry | null })); newsSeen(); }, []);
  useEffect(() => { if (r && ok.current) ok.current.focus(); }, [r]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });
  if (!r) return null;
  const spans = (b: Entry['blocks'][number]) => b.spans.map((x) => (x.href ? html`<a href=${x.href} target="_blank">${x.text}</a>` : x.code ? html`<code>${x.text}</code>` : x.strong ? html`<b>${x.text}</b>` : x.text));
  return html`<div class="scrim" onMouseDown=${(e: MouseEvent) => { if (e.target === e.currentTarget) close(); }}><div class="sheet whats-new" data-whats-new role="dialog" aria-label=${t('What’s new')}>
    <h2>${t('What’s new in {v}', { v: r.version })} ${r.entry && r.entry.date ? html`<small class="dim">${r.entry.date}</small>` : null}</h2>
    <div class="body" lang="en" tabindex="0">${r.entry ? r.entry.blocks.map((b) => html`<p class=${b.item ? 'item' : ''}>${spans(b)}</p>`) : html`<p class="dim">${t('Nothing is written about this version.')}</p>`}</div>
    <div class="acts"><span class="grow"></span><button ref=${ok} class="btn primary" data-whats-new-close onClick=${close}>${t('Close')}</button></div>
  </div></div>`;
}
