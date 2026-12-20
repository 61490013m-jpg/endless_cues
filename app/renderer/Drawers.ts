// The two drawers: the assistant (a conversation that ends in changes you review) and the show's saved versions.
import { Monitor } from './Settings.js';
import { html, useState, useEffect, useRef, ec, cmd, cx, relTime, keys, t, tn, language } from './lib.js';
import { Qirx, QirxSign, qirxState } from './Qirx.js';
import type { State, Info } from './lib.js';

type Say = (text: string, bad?: boolean) => void;
/** One line of a diff (core/show/diff.ts): a cue, a list, a device or a setting, and what changed of it. */
export interface Change { kind: string; label?: string; path?: string | null; from?: unknown; to?: unknown; count?: number; /** a device's description, or a setting's change in a sentence */ text?: string; fields?: { label: string; from: unknown; to: unknown }[];
  /** A proposal's change (take.ts `views`): its key, whether it can be answered alone, the keys that come with it. */
  key?: string; alone?: boolean; with?: string[] }
/** A file a proposal would write into the show folder. */
interface ProposalFile { path: string; lines: number; replaces: boolean; text?: string | null }
/** A change the assistant proposes, waiting to be accepted (host.ts `snapshot`: proposal). */
interface Proposal { id: string; summary: string; changes: Change[]; counts?: Record<string, number>; files?: ProposalFile[] }
/** What accepting wrote that is used outside this window: a guide for a coding agent, a prop's firmware. */
interface Wrote { guide: boolean; props: string[]; dir?: string }
/** One of the assistant's suggested asks (core/assistant/starters.ts). */
interface Ask { label: string; text?: string; action?: string; offline?: boolean }
/** A way to have someone answer: set at once (`set`), or Settings opened on it (`open`). */
interface SetupRow { id: string; label: string; says: string; set?: string | null; open?: string | null; signIn?: boolean }
/** What the assistant says first, of this show (core/assistant/starters.ts `first`). */
interface First { state?: string; line: string; asks?: Ask[]; next?: Ask; setup?: { title?: string; rows: SetupRow[]; foot?: string } | null }

const SIGN: Record<string, string> = { added: '+', removed: '−', changed: '~', moved: '↕', setting: '~', 'list-added': '+', 'list-removed': '−', 'list-renamed': '~', 'device-added': '+', 'device-removed': '−', 'device-changed': '~' };
/** A translated string with html in its {slots}: the words are the translation's, the slots are filled in where it put them. */
const rich = (text: string, slots: Record<string, unknown>) => text.split(/(\{\w+\})/).map((p) => { const k = /^\{(\w+)\}$/.exec(p); return k && k[1] in slots ? slots[k[1]] : p; });
const isDevice = (c: Change) => String(c.kind).startsWith('device-');

/** What a change is called in a sentence: its cue's label, or its setting's name. */
export const changeName = (c: Change) => c.label || t('the change');
/** A proposal's change answered on its own (the rest keeps waiting): what was taken with it, said, and any refusal. */
export async function answerChange(p: { id: string; changes: Change[] }, c: Change, yes: boolean, say: Say) {
  const r = await cmd({ op: yes ? 'accept' : 'reject', id: p.id, keys: [c.key || ''] });
  if (!r || r.error) { say(r && r.error ? String(r.error) : t('Not done'), true); return; }
  const got: string[] = (yes ? r.taken : r.dropped) || [];
  const also = got.filter((k) => k !== c.key).map((k) => p.changes.find((x) => x.key === k)).filter((x): x is Change => !!x).map(changeName);
  const v = { name: changeName(c), also: also.join(', ') };
  say(keys(yes ? (also.length ? t('Accepted: {name}, with {also} — ⌘Z undoes it', v) : t('Accepted: {name} — ⌘Z undoes it', v)) : also.length ? t('Turned down: {name}, with {also}', v) : t('Turned down: {name}', v)));
}

/** A diff, as an operator reads it: one line per cue, the fields that changed under it. With `act`, a proposal's: each
 *  line that can be answered alone has its own Reject and Accept. */
export function Changes({ changes, act, locked }: { changes: Change[]; act?: (c: Change, yes: boolean) => void; locked?: boolean }) {
  if (!changes.length) return html`<div class="nothing">${t('No differences.')}</div>`;
  return changes.map((c) => html`<div class=${cx('change', c.kind.replace('list-', '').replace('device-', ''))} data-change=${c.key || null}>
    <span class="sign">${SIGN[c.kind] || '~'}</span>
    <div class="what">
      <b>${c.label}</b>
      ${c.kind === 'added' ? html` <span class="dim">${c.count ? tn(c.count, 'added with {n} cue inside', 'added with {n} cues inside') : t('added')}</span>` : null}
      ${c.kind === 'removed' ? html` <span class="dim">${c.count ? t('removed (and {n} inside)', { n: c.count }) : t('removed')}</span>` : null}
      ${c.kind === 'moved' ? html` <span class="dim">${t('moved {where}', { where: String(c.to) })}</span>` : null}
      ${c.kind === 'list-added' ? html` <span class="dim">${t('list added')}</span>` : null}
      ${c.kind === 'list-removed' ? html` <span class="dim">${t('list removed')}</span>` : null}
      ${c.kind === 'list-renamed' ? html` <span class="dim">${t('list renamed from {name}', { name: String(c.from) })}</span>` : null}
      ${c.kind === 'device-added' ? html` <span class="dim">· ${c.text || t('device added')}</span>` : null}
      ${c.kind === 'device-removed' ? html` <span class="dim">· ${c.text ? t('device removed ({what})', { what: c.text }) : t('device removed')}</span>` : null}
      ${c.kind === 'setting' ? (c.from || c.to ? html`<div class="f"><del>${c.from}</del> → <ins>${c.to}</ins></div>` : c.text ? html` <span class="dim">${c.text}</span>` : null) : null}
      ${(c.fields || []).map((f) => html`<div class="f">${t(f.label)}: <del>${f.from}</del> → <ins>${f.to}</ins></div>`)}
    </div>
    ${act && c.key && c.alone ? html`<span class="acts">
      <button class="btn small ghost" data-change-reject title=${t('Turn this change down; the rest still waits')} onClick=${() => act(c, false)}>${t('Reject')}</button>
      <button class="btn small" data-change-accept disabled=${locked} title=${locked ? t('Show mode: nothing is accepted') : t('Accept this change alone; the rest still waits')} onClick=${() => act(c, true)}>${t('Accept')}</button>
    </span>` : null}</div>`);
}

/** A proposal's files: each a line (click it to read the file before accepting), a replaced one signed ~. */
function Files({ files }: { files: ProposalFile[] }) {
  const [open, setOpen] = useState<string | null>(null);
  return files.map((f) => html`<div class=${cx('change file', f.replaces ? 'changed' : 'added')} key=${f.path} data-review-file=${f.path}>
    <span class="sign">${f.replaces ? '~' : '+'}</span>
    <div class="what">
      <button class=${cx('filename', open === f.path && 'on')} title=${f.path} onClick=${(ev: MouseEvent) => { const card = (ev.currentTarget as HTMLElement).closest('[data-review]'); setOpen(open === f.path ? null : f.path); /* (the card grows: its Accept stays in view) */ requestAnimationFrame(() => card && card.scrollIntoView({ block: 'nearest' })); }}><span class="mono">${f.path}</span></button>
      <span class="dim"> · ${tn(f.lines, '{n} line', '{n} lines')}${f.replaces ? ` · ${t('replaces one')}` : ''}</span>
      ${open === f.path ? html`<pre class="filetext mono" data-review-text>${f.text !== undefined && f.text !== null ? f.text : t('Not sent to this window.')}</pre>` : null}
    </div></div>`);
}

function Review({ p, s, say, onHanded }: { p: Proposal; s: State | null; say: Say; onHanded?: (w: Wrote) => void }) {
  const n: Record<string, number | undefined> = p.counts || {};
  const devices = p.changes.filter(isDevice), rest = p.changes.filter((c) => !isDevice(c)), files = p.files || [];
  const parts = ([[n.added, (k: number) => t('{n} added', { n: k })], [n.changed, (k: number) => t('{n} changed', { n: k })], [n.removed, (k: number) => t('{n} removed', { n: k })], [n.moved, (k: number) => t('{n} moved', { n: k })], [n.settings, (k: number) => t('{n} settings', { n: k })], [devices.length, (k: number) => tn(k, '{n} device', '{n} devices')], [files.length, (k: number) => tn(k, '{n} file', '{n} files')]] as [number | undefined, (k: number) => string][]).filter(([k]) => k).map(([k, w]) => w(k!));
  const accept = async () => {
    const wrote: Wrote = { guide: files.some((f) => /(^|\/)AGENTS\.md$/.test(f.path)), props: [...new Set(files.map((f) => (/^(props\/[^/]+)\/[^/]+\.ino$/.exec(f.path) || [])[1]).filter((x): x is string => !!x))] };
    const r = await cmd({ op: 'accept', id: p.id });
    if (r && !r.error) { say(keys(files.length ? tn(files.length, 'Accepted: {n} file written — ⌘Z undoes the show’s part', 'Accepted: {n} files written — ⌘Z undoes the show’s part') : t('Accepted — ⌘Z undoes it'))); if ((wrote.guide || wrote.props.length) && onHanded) onHanded(wrote); }
  };
  const locked = !!(s && s.mode === 'show');
  // (one line answered on its own; with a single change, the card's own buttons are the line's)
  const act = p.changes.length > 1 ? (c: Change, yes: boolean) => answerChange(p, c, yes, say) : undefined;
  const many = p.changes.length + files.length > 1;
  return html`<div class="review" data-review>
    <div class="rh"><span class="k">${t('Proposed change')} · ${parts.join(' · ')}</span><span class="s">${p.summary}</span></div>
    <div class="rb">
      ${rest.length || (!devices.length && !files.length) ? html`<${Changes} changes=${rest} act=${act} locked=${locked} />` : null}
      ${devices.length ? html`<div class="rpart" data-review-devices>${t('Devices')}</div><${Changes} changes=${devices} act=${act} locked=${locked} />` : null}
      ${files.length ? html`<div class="rpart" data-review-files>${t('Files for the show folder')}</div><${Files} files=${files} />` : null}
    </div>
    <div class="rf">
      <span class="dim grow note">${t('Nothing has changed yet.')}${files.length ? ` ${t('Undo does not remove files.')}` : ''}</span>
      <button class="btn" data-reject onClick=${() => cmd({ op: 'reject', id: p.id })}>${many ? t('Reject all') : t('Reject')}</button>
      <button class="btn go" data-accept disabled=${locked} title=${locked ? t('Show mode: nothing is accepted') : ''} onClick=${accept}>${many ? t('Accept all') : t('Accept')}</button>
    </div>
  </div>`;
}

/** After files were accepted: where they are and what to do with them, which is outside this window.
 *  A hand-over: what to type in a terminal. Firmware: the folder, and that its README.md has the steps. */
function Written({ w, said = '' }: { w: Wrote; said?: string }) {
  // (the terminal's two lines are said once: when the reply above already gives them, the card does not repeat them)
  const told = /^\s*claude\s*$/m.test(said) && /cd\s/.test(said);
  return html`${w.props.map((dir) => html`<div class="handover" data-written=${dir} key=${dir}><div>${rich(t('Firmware in {folder}; steps in its {readme}.'), { folder: html`<span class="mono">${dir}/</span>`, readme: html`<span class="mono">README.md</span>` })}</div>
      <div><button class="btn small" onClick=${() => ec.app({ op: 'reveal' })}>${t('Show the folder')}</button></div></div>`)}
    ${w.guide && !told ? html`<div class="handover" data-handover><div>${t('Next, in a terminal:')}</div>
      <pre class="mono snippet">cd "${w.dir || t('the show folder')}"\nclaude</pre></div>` : null}`;
}

const SUGGESTIONS = ['Fade out cue 1 over 6', 'Set cue 3 level to -6', 'Add a memo called Interval', 'Rename cue 2 to Storm arrives'];

/** Who should answer, when nobody does yet (spec 15, 4.6.1): the host's rows, each true of this computer
 *  (core/assistant/starters.ts `setupRows`). A row either sets a provider at once (`set`) or opens Settings on one (`open`). */
/** "1 December", from the ISO time a month ends. */
const dayWords = (iso: string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(language() === 'en' || language() === 'en-XA' ? 'en-GB' : language(), { day: 'numeric', month: 'long', timeZone: 'UTC' }); };

/** The built-in helper's list of what it knows: each “phrase” on a line of its own (• “…”, “…”) is a button that asks
 *  it, so the person can try one; words in brackets after them are said, not asked. Any other line is as written. */
function examples(text: string, ask: (q: string) => void, busy: boolean) {
  return String(text || '').split('\n').map((line, i) => {
    const m = /^•\s+(.*)$/.exec(line);
    const head = m ? m[1].split(' (')[0] : '', rest = m ? m[1].slice(head.length) : '';
    const qs = m ? [...head.matchAll(/“([^”]+)”/g)].map((x) => x[1]) : [];
    if (!qs.length) return html`${i ? '\n' : ''}${line}`;
    return html`${i ? '\n' : ''}<span class="ask-examples">${qs.map((q) => html`<button class="btn small ask-example" data-ask-example disabled=${busy} onClick=${() => ask(q)}>${q}</button>`)}${rest ? html`<span class="dim">${rest.trim()}</span>` : null}</span>`;
  });
}

const setupOf = (first: First | null) => (first && first.setup && Array.isArray(first.setup.rows) ? first.setup : null);

export function AssistantDrawer({ s, info, close, openSettings, say, refreshInfo }: { s: State; info: Info; close: () => void; openSettings: (section: string) => void; say: Say; refreshInfo?: () => unknown }) {
  const a = s.assistant;
  const first: First | null = a.first && typeof a.first === 'object' ? a.first : null;      // what the host says of THIS show (absent: nothing to say)
  const [text, setText] = useState('');
  const [handed, setHanded] = useState<Wrote | null>(null);       // files just accepted ({ guide, props, dir }): the next step is outside this window, and is said here
  const body = useRef<HTMLDivElement>(null);
  // the newest thing is kept in view: a reply, and above all a change waiting to be accepted (again a frame later, once it is laid out)
  useEffect(() => { const down = () => { if (body.current) body.current.scrollTop = body.current.scrollHeight; }; down(); const f = requestAnimationFrame(down); const tm = setTimeout(down, 120); return () => { cancelAnimationFrame(f); clearTimeout(tm); }; },
    [a.transcript && a.transcript.length, a.busy, s.proposal ? s.proposal.id : '', handed]);
  const locked = s.mode === 'show';
  const setProvider = async (config: { provider?: string | null }) => { await ec.app({ op: 'assistant-config', config }); if (refreshInfo) await refreshInfo(); await cmd({ op: 'state' }); };
  const send = (q: string = text) => { q = String(q).trim(); if (!q || a.busy || locked) return; setText(''); setHanded(null); cmd({ op: 'ask', text: q }); };
  // a message's whole text to the clipboard, the way the log's Copy does it
  const copyMsg = async (text: string) => { const r = await ec.app({ op: 'copy-text', text }); say(r && r.ok ? t('Copied') : t('Could not copy'), !(r && r.ok)); };
  // an ask: most are sent as written; "start from a folder" opens the picker; with no model, one the built-in helper can do switches it on first
  const press = async (k: Ask) => {
    if (k.action === 'start-in-folder') { ec.app({ op: 'start-in-folder' }); return; }
    if (locked) { say(t('Show mode: switch to Edit to make changes'), true); return; }
    if (!a.available) { if (!k.offline) { say(t('That needs a model'), true); return; } await setProvider({ provider: 'demo' }); }
    setHanded(null); cmd({ op: 'ask', text: k.text || k.label });
  };
  const choose = async (r: SetupRow) => {
    // (the Endless Cues assistant: chosen, then signed in here, unless this computer already is: the host knows)
    if (r.signIn) { await setProvider({ provider: r.set }); await ec.app({ op: 'cloud-sign-in' }); return; }
    if (r.set) { await setProvider({ provider: r.set }); }
    else { if (r.open) await setProvider({ provider: r.open }); openSettings('assistant'); }
  };
  const setup = !a.available ? setupOf(first) : null;
  // someone was chosen and cannot answer: one line saying why, never a screen that sits unchanged
  const whyNot = !a.available && a.chosen && a.chosen !== 'off' ? a.missing || t('That one cannot answer yet.') : '';
  // what is missing, with the way to it right there: the account's Sign in, or Settings ▸ Assistant for a key or an address
  const whyNotRow = html`<div class="problem warning whynot"><span data-whynot>${whyNot}</span>
    ${a.chosen === 'cloud' ? html` <button class="btn small" data-whynot-signin disabled=${!!(a.cloud && a.cloud.step === 'starting')} onClick=${() => ec.app({ op: 'cloud-sign-in' })}>${t('Sign in')}</button>`
      : html` <button class="btn small ghost" data-whynot-settings onClick=${() => openSettings('assistant')}>${t('Settings ▸ Assistant')}</button>`}</div>`;
  const talked = (a.transcript || []).length > 0;
  const face = qirxState(s).state;
  const asks = first ? (first.asks || []).filter((k) => a.available || k.offline).slice(0, 4) : [];
  // the Endless Cues assistant past its allowance: one line, never a broken turn
  const month = a.available && a.provider === 'cloud' && a.cloud && a.cloud.usage ? a.cloud.usage : null;
  const monthLine = !month ? '' : month.tier === 'used_up' ? t('This month’s asks are used up: the built-in helper can still help.')
    : month.tier === 'after' ? (month.resets ? t('Using a smaller model until {day}.', { day: dayWords(month.resets) }) : t('Using a smaller model.')) : '';
  return html`<div class="drawer-pane" data-assistant>
    <div class="drawer-head"><span class="qhead"><${QirxSign} state=${face} /> ${t('Assistant')}</span>${a.available ? html`<span class="badge" data-helper=${a.provider === 'demo'}>${a.provider === 'demo' ? t('built-in helper') : a.model || a.label || a.provider}</span>` : null}<span class="grow"></span>
      ${talked ? html`<button class="btn ghost small" onClick=${() => cmd({ op: 'assistant-reset' })}>${t('Clear')}</button>` : null}
      <button class="btn ghost small icon" data-assistant-settings onClick=${() => openSettings('assistant')} title=${t('Assistant settings')}>⚙</button>
      <button class="btn ghost small icon" data-close onClick=${close} title=${t('Close')}>×</button></div>
    <div class="drawer-body" ref=${body}>
      ${locked ? html`<div class="first asleep" data-asleep><div class="fface"><${Qirx} size=${48} state="asleep" /><div class="fline">${t('Asleep in Show mode.')}</div></div></div>` : null}
      ${first && !talked && !locked ? html`<div class="first" data-first=${first.state || ''}>
          <div class="fface"><${Qirx} size=${48} state=${face} /><div class="fline">${first.line}</div></div>
          ${asks.length ? html`<div class="asks">${asks.map((k) => html`<button class="btn ask" key=${k.label} data-ask disabled=${a.busy} onClick=${() => press(k)}>${k.label}</button>`)}</div>` : null}
          ${first.next && first.next.label ? (first.next.text && a.available ? html`<button class="fnext link" disabled=${a.busy} onClick=${() => press(first.next!)}>${first.next.label}</button>` : html`<div class="fnext">${first.next.label}</div>`) : null}
          ${setup ? html`<div class="who" data-who>
            ${whyNot ? whyNotRow : null}
            <div class="wh">${setup.title || t('Who should answer?')}</div>
            ${setup.rows.map((r) => html`<button key=${r.id} data-provider=${r.id} onClick=${() => choose(r)}><b>${r.label}</b><span>${r.says}</span></button>`)}
            ${setup.foot ? html`<div class="dim wf">${setup.foot}</div>` : null}</div>` : null}
        </div>` : null}
      ${!setup && !a.available ? html`<div class="first" data-off>
          <div class="fline">${t('The assistant is off.')}</div>
          ${whyNot ? whyNotRow : null}
          <div class="asks"><button class="btn ask" onClick=${() => openSettings('assistant')}>${t('Choose who answers')}</button></div></div>` : null}
      ${!first && a.available && !talked ? html`<div class="first"><div class="fline">${t('Ask for a change.')}</div></div>` : null}
      ${(a.transcript || []).map((m) => html`${m.steps && m.steps.length ? html`<details class="steps"><summary>${tn(m.steps.length, '{n} step', '{n} steps')}</summary>${m.steps.map((x) => html`<div>· ${x}</div>`)}</details>` : null}
        ${m.role === 'assistant' ? html`<div class="said"><${Qirx} size=${18} state=${locked ? 'asleep' : 'awake'} /><div class=${cx('msg', m.role, m.error && 'error')}>${a.provider === 'demo' && !locked ? examples(m.text, send, !!a.busy) : m.text}<button class="btn ghost small msg-copy" title=${t('Copy')} onClick=${() => copyMsg(m.text)}>${t('Copy')}</button></div></div>` : html`<div class=${cx('msg', m.role, m.error && 'error')}>${m.text}<button class="btn ghost small msg-copy" title=${t('Copy')} onClick=${() => copyMsg(m.text)}>${t('Copy')}</button></div>`}
        ${m.points && m.points.length && !locked ? html`<div class="msg-points">${m.points.map((p) => html`<button class="btn ghost small" data-show-me=${p.target}
          onClick=${() => cmd({ op: 'point', target: p.target, say: p.say, cue: p.cue })} title=${t('Point at it again')}>${m.points!.length > 1 ? t('Show me: {what}', { what: p.say || p.target }) : t('Show me')}</button>`)}</div>` : null}
        ${m.applied ? html`<div class="steps applied">${t('Applied. {key} undoes it.', { key: keys('⌘Z') })}</div>` : null}`)}
      ${a.busy ? html`<div class="thinking" data-thinking><${Qirx} size=${18} state="thinking" /> ${(a.activity || []).slice(-1)[0] || t('thinking')}</div>${(a.activity || []).length > 1 ? html`<div class="steps">${a.activity!.slice(0, -1).map((x) => html`<div>· ${x}</div>`)}</div>` : null}` : null}
      ${s.proposal ? html`<${Review} p=${s.proposal} s=${s} say=${say} onHanded=${(w: Wrote) => setHanded({ ...w, dir: s.show.dir || '' })} />` : null}
      ${handed !== null && !s.proposal ? html`<${Written} w=${handed} said=${((a.transcript || []).filter((m) => m.role === 'assistant').slice(-1)[0] || {}).text || ''} />` : null}
      ${first && talked && !a.busy && !s.proposal && a.available && !locked && (asks.length || (first.next && first.next.label)) ? html`<div class="first after" data-first-after>
          ${asks.length ? html`<div class="asks">${asks.map((k) => html`<button class="btn small ask" key=${k.label} data-ask onClick=${() => press(k)}>${k.label}</button>`)}</div>` : null}
          ${first.next && first.next.label ? html`<div class="fnext">${first.next.label}</div>` : null}</div>` : null}
    </div>
    ${a.available ? html`<div class="compose">
      ${monthLine ? html`<div class="problem warning whynot" data-month=${month!.tier}>${monthLine}${month!.tier === 'used_up' ? html` <button class="btn small" onClick=${() => setProvider({ provider: 'demo' })}>${t('Built-in helper')}</button>` : null}</div>` : null}
      ${!first && !talked ? html`<div class="suggest">${SUGGESTIONS.map((q) => html`<button onClick=${() => send(q)}>${q}</button>`)}</div>` : null}
      <textarea placeholder=${locked ? t('Show mode: switch to Edit to make changes') : t('What should change?')} value=${text} disabled=${locked}
        onInput=${(e: Event) => setText((e.target as HTMLTextAreaElement).value)} onKeyDown=${(e: KeyboardEvent) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }}></textarea>
      <div class="row-flex"><span class="grow"></span><button class="btn primary" disabled=${!text.trim() || a.busy || locked} onClick=${() => send()}>${t('Send')}</button></div>
    </div>` : html`<div></div>`}
  </div>`;
}

/** A saved version (core/show/versions.ts), newest first. */
interface Version { id: string; at: string; note?: string; author: string; cues: number }
/** A timed backup: its file's name, and the day and time it was taken. */
interface Backup { name: string; day: string; time: string }

export function VersionsDrawer({ s, close, saveVersion, say }: { s: State; close: () => void; saveVersion: (note?: string) => unknown; say: Say }) {
  const [versions, setVersions] = useState<Version[]>([]);
  const [note, setNote] = useState('');
  const [open, setOpen] = useState<{ id: string; other: string | null; from: string; to: string | null; changes: Change[] } | null>(null);       // { id, other, from, to, changes }: `other` is the version it is compared with (null: the show as it is now)
  const load = () => cmd({ op: 'versions' }).then((r) => setVersions((r && r.versions) || []));
  useEffect(() => { load(); }, [s.rev, s.show.dirty, s.show.dir]);
  // a comparison reads from the older to the newer, whichever of the two was clicked (the list is newest first)
  const compare = async (id: string, other: string | null = null) => {
    if (open && open.id === id && open.other === other) { setOpen(null); return; }
    const at = (x: string | null) => versions.findIndex((v) => v.id === x);
    const [from, to] = other && at(other) > at(id) ? [other, id] : [id, other];
    const r = await cmd({ op: 'compare-version', id: from, other: to });
    if (r && r.changes) setOpen({ id, other, from, to, changes: r.changes });
  };
  const restore = async (v: Version) => { const r = await cmd({ op: 'restore-version', id: v.id }); if (r && !r.error) { say(keys(t('Back to {version} — ⌘Z undoes it', { version: v.id }))); setOpen(null); } };
  // timed backups: copies of the show as it was being worked on, unsaved changes and all
  const [backs, setBacks] = useState<Backup[] | null>(null);       // null: not looked at yet
  const [showBacks, setShowBacks] = useState(false);
  const loadBacks = () => cmd({ op: 'backups' }).then((r) => setBacks((r && r.backups) || []));
  useEffect(() => { if (showBacks) loadBacks(); }, [showBacks, s.rev]);
  const restoreBackup = async (b: Backup) => { const r = await cmd({ op: 'restore-backup', name: b.name }); if (r && !r.error) say(r.restored ? keys(t('The show as it was at {time} — ⌘Z undoes it', { time: b.time.slice(0, 5) })) : t('That backup is the show as it is now')); };
  const mins = Number((s.doc.settings.backup || {}).minutes) || 0;
  return html`<div class="drawer-pane">
    <div class="drawer-head"><span>${t('Versions')}</span><span class="grow"></span><button class="btn ghost small icon" onClick=${close}>×</button></div>
    <div class="drawer-body">
      <div class="dim lede">${t('Changes are kept only when you save. Each save is a version.')}</div>
      ${s.show.untitled ? html`<div class="nothing"><p>${t('Save to a folder to keep versions.')}</p><button class="btn primary" onClick=${() => saveVersion()}>${t('Save the show…')}</button></div>` : null}
      ${!s.show.untitled && s.show.dirty ? html`<div class="version cur"><div class="vt"><span class="id">${t('now')}</span><span class="badge">${t('{n} unsaved', { n: s.show.unsaved.length })}</span><span class="grow"></span>
          <button class="btn ghost small" disabled=${s.mode === 'show'} onClick=${() => cmd({ op: 'revert' })} title=${t('Discard every unsaved change')}>${t('Revert all')}</button></div>
        <div class="vdiff"><${Changes} changes=${s.show.unsaved} /></div>
        <div class="va"><input type="text" placeholder=${t('Note (optional)')} value=${note} onInput=${(e: Event) => setNote((e.target as HTMLInputElement).value)} onKeyDown=${(e: KeyboardEvent) => { if (e.key === 'Enter') { saveVersion(note); setNote(''); } }} />
          <button class="btn standby" onClick=${() => { saveVersion(note); setNote(''); }}>${t('Save')}</button></div></div>` : null}
      ${versions.map((v, i) => html`<div class=${cx('version', i === 0 && !s.show.dirty && 'cur')} key=${v.id}>
        <div class="vt"><span class="id">${v.id}</span><span class=${cx('badge', v.author === 'assistant' && 'ai')}>${v.author === 'assistant' ? `✦ ${t('assistant')}` : v.author === 'you' ? t('you') : v.author === 'outside' ? t('from outside') : v.author}</span>
          ${i === 0 && !s.show.dirty ? html`<span class="badge">${t('current')}</span>` : null}<span class="when">${relTime(v.at)}</span></div>
        <div class="note">${v.note || t('(no note)')}</div>
        <div class="va"><span class="dim meta">${tn(v.cues, '{n} cue', '{n} cues')}</span><span class="grow"></span>
          <button class=${cx('btn small', open && open.id === v.id && !open.other && 'on')} onClick=${() => compare(v.id)}>${t('Compare with now')}</button>
          ${versions.length > 1 ? html`<select class=${cx('vs', open && open.id === v.id && open.other && 'on')} title=${t('Compare with another version')} value=${open && open.id === v.id && open.other ? open.other : ''}
            onChange=${(e: Event) => ((e.target as HTMLSelectElement).value ? compare(v.id, (e.target as HTMLSelectElement).value) : setOpen(null))}>
            <option value="">${t('with…')}</option>${versions.filter((x) => x.id !== v.id).map((x) => html`<option value=${x.id}>${x.id} · ${(x.note || t('(no note)')).slice(0, 40)}</option>`)}</select>` : null}
          <button class="btn small" disabled=${(i === 0 && !s.show.dirty) || s.mode === 'show'} onClick=${() => restore(v)}>${t('Restore')}</button></div>
        ${open && open.id === v.id ? html`<div class="vdiff">
          <div class="dim vfrom">${open.to ? t('From {from} to {to}', { from: open.from, to: open.to }) : t('From {from} to now', { from: open.from })}</div><${Changes} changes=${open.changes} /></div>` : null}
      </div>`)}
      ${!s.show.untitled && !versions.length && !s.show.dirty ? html`<div class="nothing">${t('No versions yet.')}</div>` : null}
      <div class="backups">
        <button class=${cx('btn ghost small', showBacks && 'on')} onClick=${() => setShowBacks(!showBacks)} title=${t('Copies taken while you work')}>${t('Backups')} ${showBacks ? '▾' : '▸'}</button>
        ${showBacks ? html`<div class="dim meta" style="margin:6px 0">${mins > 0 ? tn(mins, 'Every minute while the show changes.', 'Every {n} minutes while the show changes.') : t('Timed backups are off.')} ${t('Going back is an undoable edit.')}</div>
          ${backs && !backs.length ? html`<div class="nothing">${t('No backups yet.')}</div>` : null}
          ${(backs || []).slice(0, 40).map((b) => html`<div class="backup" key=${b.name}><span class="mono">${b.day} ${b.time.slice(0, 5)}</span><span class="grow"></span>
            <button class="btn small" disabled=${s.mode === 'show'} onClick=${() => restoreBackup(b)}>${t('Go back to this')}</button></div>`)}
          <div class="row-flex" style="margin-top:6px"><button class="btn small" onClick=${() => cmd({ op: 'backup-now' }).then((r) => { say(r && r.backup ? t('Backed up') : t('Nothing changed since the last backup')); loadBacks(); })}>${t('Back up now')}</button>
            ${backs && backs.length ? html`<button class="btn ghost small" onClick=${() => window.ec.app({ op: 'backups-reveal' })}>${t('Show the folder')}</button>` : null}</div>` : null}
      </div>
    </div>
    <div></div>
  </div>`;
}

/** The monitor beside the cue list: what is sent and what arrives, while the show is worked on. */
export function MonitorDrawer({ s, close, openSettings }: { s: State; close: () => void; openSettings: (section: string) => void }) {
  return html`<div class="drawer-pane">
    <div class="drawer-head"><span>${t('Monitor')}</span><span class="grow"></span><button class="btn ghost small" onClick=${() => openSettings('network')} title=${t('Settings ▸ Integrations ▸ Network')}>${t('Network settings')}</button><button class="btn ghost small icon" onClick=${close}>×</button></div>
    <div class="drawer-body" style="padding:10px"><${Monitor} s=${s} tall /></div>
  </div>`;
}
