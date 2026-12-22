/**
 * What's new: one version's entry of CHANGELOG.md, read into plain pieces the window can draw as elements (never as
 * HTML), and whether this start is the first after an update. The file is in the app: nothing is fetched.
 */
import { compareVersions } from './updates';

/** A run of text: plain, strong, code, or a link to a web page. */
export interface Span { text: string; strong?: true; code?: true; href?: string }
/** A paragraph, or a list's item. */
export interface Block { item: boolean; spans: Span[] }
export interface Entry { version: string; date: string; blocks: Block[] }

/** A line's Markdown as spans: **strong**, `code`, [words](address) and *emphasis* (drawn plain). A link that is not
 *  to a web page (a file in the repository) keeps its words only. */
function spansOf(text: string, strong = false): Span[] {
  const out: Span[] = [];
  const put = (s: Span) => { if (!s.text) return; if (strong) s.strong = true; const last = out[out.length - 1];
    if (last && !s.code && !s.href && !last.code && !last.href && last.strong === s.strong) last.text += s.text; else out.push(s); };
  const re = /\*\*(.+?)\*\*|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)|(?<![\w*])\*([^*\s][^*]*?)\*(?![\w*])/g;
  let at = 0;
  for (const m of text.matchAll(re)) {
    put({ text: text.slice(at, m.index) });
    if (m[1] !== undefined) for (const s of spansOf(m[1], true)) out.push(s);
    else if (m[2] !== undefined) put({ text: m[2], code: true });
    else if (m[3] !== undefined) put(/^https?:\/\//i.test(m[4]) ? { text: m[3], href: m[4] } : { text: m[3] });
    else put({ text: m[5] });
    at = m.index! + m[0].length;
  }
  put({ text: text.slice(at) });
  return out;
}

/** The changelog's entry for `version` ("## 0.3.0-beta.2 · 2026-12-15" to the next "## "), or null. */
function entryOf(changelog: string, version: string): Entry | null {
  const lines = String(changelog || '').split(/\r?\n/);
  const heading = (l: string) => /^##\s+(\S+)(?:\s+·\s+(.+?))?\s*$/.exec(l);
  const start = lines.findIndex((l) => { const m = heading(l); return !!m && m[1] === version; });
  if (start < 0) return null;
  const blocks: Block[] = [];
  let open: { item: boolean; text: string } | null = null;
  const close = () => { if (open) blocks.push({ item: open.item, spans: spansOf(open.text) }); open = null; };
  for (const l of lines.slice(start + 1)) {
    if (/^##\s/.test(l)) break;
    const item = /^\s*[-*]\s+(.*)$/.exec(l);
    if (!l.trim()) close();
    else if (item) { close(); open = { item: true, text: item[1] }; }
    else if (open) (open as { text: string }).text += ` ${l.trim()}`;
    else open = { item: false, text: l.replace(/^#+\s*/, '').trim() };
  }
  close();
  return { version, date: heading(lines[start])![2] || '', blocks };
}

/** What config.json says of earlier starts, as far as this file reads it. */
export interface Before { updates?: { seen?: string; lastCheck?: number }; lastShow?: unknown; recent?: unknown[] }
/**
 * Whether this is the first start of a newer version: the version last run here is older. A copy from before that
 * was kept has none, so a computer with a show or an update check behind it counts as updated, an empty one as new.
 */
function updatedSince(config: Before | null | undefined, version: string) {
  const c = config || {}, seen = c.updates && c.updates.seen;
  if (seen) return compareVersions(version, seen) > 0;
  return !!(c.lastShow || (c.recent && c.recent.length) || (c.updates && c.updates.lastCheck));
}

export { entryOf, spansOf, updatedSince };
