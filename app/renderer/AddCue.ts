// The add-cue bar's "+": every cue type the bar does not show, in a short list that narrows as you type (Enter adds
// the first, ↑ ↓ choose, Esc closes). Typed text finds any type, the ones on the bar too. Each type keeps its ⌘ key.
import { html, useState, useEffect, useRef, cx, composing, keys, t } from './lib.js';
import * as Tidy from './tidy.js';
import type { Info } from './lib.js';


export function AddMore({ info, shown, add }: { info: Info; shown: string[]; add: (type: string) => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [at, setAt] = useState(0);
  const box = useRef<HTMLSpanElement>(null);
  const rest = info.typeOrder.filter((ty) => !shown.includes(ty));
  const ids = text.trim() ? Tidy.matchTypes(info.types, info.typeOrder, text) : rest;
  const close = () => { setOpen(false); setText(''); setAt(0); };
  // a click anywhere else closes it
  useEffect(() => {
    if (!open) return undefined;
    const away = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) close(); };
    document.addEventListener('mousedown', away, true);
    return () => document.removeEventListener('mousedown', away, true);
  }, [open]);
  const pick = (ty: string | undefined) => { if (!ty) return; close(); add(ty); };
  const key = (e: KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'Enter' && !composing(e)) { e.preventDefault(); pick(ids[Math.min(at, ids.length - 1)]); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); setAt((i) => Math.min(ids.length - 1, i + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setAt((i) => Math.max(0, i - 1)); }
  };
  return html`<span class="add-more" ref=${box}>
    <button class=${cx('tool more', open && 'on')} data-tools-more onClick=${() => (open ? close() : setOpen(true))} title=${t('Every other cue type (type to find one)')}>+</button>
    ${open ? html`<div class="add-list" data-add-list>
      <input type="text" placeholder=${t('Find a cue type')} value=${text} ref=${(el: HTMLInputElement | null) => { if (el && document.activeElement !== el) el.focus(); }}
        onInput=${(e: InputEvent) => { setText((e.target as HTMLInputElement).value); setAt(0); }} onKeyDown=${key} />
      <div class="opts">${ids.length ? ids.map((ty, i) => { const n = info.typeOrder.indexOf(ty); return html`<button key=${ty} data-add-pick=${ty} class=${cx(i === at && 'on')}
          onMouseEnter=${() => setAt(i)} onClick=${() => pick(ty)} title=${t(info.types[ty].summary)}>
          <span class="g">${info.types[ty].glyph}</span><span class="nm">${t(info.types[ty].label)}</span>${n < 10 ? html`<span class="k">${keys(`⌘${(n + 1) % 10}`)}</span>` : null}</button>`; })
        : html`<div class="none">${t('No cue type is called that.')}</div>`}</div>
    </div>` : null}
  </span>`;
}
