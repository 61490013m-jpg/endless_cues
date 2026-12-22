/**
 * The paths in a line of text, each made into its file's name: the folders could name a person, a theatre or a show.
 *
 *   reducePaths('could not read /Volumes/Smith Theatre/Hamlet/rain.wav', home) -> 'could not read …/rain.wav'
 *
 * A path is anything that starts like one: /…/, C:\ (or C:/), \\server\share, file://, ~/. A folder may have spaces
 * in its name, so where a path stops is often a guess: the file's extension ends it, or the quote it was written in.
 * Where neither does, the whole of it goes (`<path>`), with the words after it up to the next : , ; or bracket:
 * better a line that says less than a folder's name sent. An OSC address (/eos/cue/1/2/fire) is left as it is.
 */

const START = /file:\/\/|(?<![A-Za-z0-9])[A-Za-z]:[\\/](?![\\/]?\s)|(?<![\w\\/:])\\\\(?=[^\\\s])|(?<![\w.~…%/\\-])~[\\/]|(?<![\w.~…%/\\<>-])\/(?=[^\s/])/g;
const OSC = /^\/(?:eos|cue|ec|endlesscues|workspace)\/[^\s"'`]*/;
const HOME = /^(?:~|(?:[A-Za-z]:)?[\\/](?:Users|home|Documents and Settings)[\\/][^\\/]+)(?=[\\/]|$)/i;
// (a name's extension: a letter in it, so "v1.2" is not one, and something after it that a name would not go on with)
const EXT = /\.(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{1,8}(?=$|[\s:,;)\]}"'`])/;
const lastSep = (s: string) => Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));

/** What is said instead of a path whose file's name is known: a show's own folder is its name, so that goes too. */
function nameOf(name: string, home: boolean) {
  const file = name.replace(/^.*\.(ecshow|qlab[45](?:backup)?)$/i, '<show>.$1');
  return `${home ? '~/' : ''}…/${file}`;
}

/** One path starting at the start of `rest`: what to say instead, and how many characters it took. null: not a path. */
function onePath(rest: string, quote: string, home: string): { say: string; took: number } | null {
  const inHome = (p: string) => HOME.test(p) || (home.length > 1 && p.toLowerCase().startsWith(home.toLowerCase()));
  const plain = (p: string) => p.replace(/^file:\/\/(?:localhost)?/i, '');
  const osc = OSC.exec(rest);
  if (osc) return { say: osc[0], took: osc[0].length };

  // a file:// address as it is written: no spaces in it (%20), so it ends where the word does
  const url = /^file:\/\/[^\s"'`<>)]*/i.exec(rest);
  if (url && /%[0-9a-f]{2}/i.test(url[0])) {
    const at = (/(?::\d+)+$/.exec(url[0]) || [''])[0];
    let p = plain(url[0].slice(0, url[0].length - at.length));
    try { p = decodeURIComponent(p); } catch { /* as it is */ }
    const name = p.slice(lastSep(p) + 1);
    return { say: (EXT.test(name) ? nameOf(name, inHome(p)) : '<path>') + at, took: url[0].length };
  }

  // written in quotes: it ends at the closing one (not at an apostrophe inside a name)
  if (quote) {
    for (let i = rest.indexOf(quote); i >= 0; i = rest.indexOf(quote, i + 1)) {
      if (/^[A-Za-z0-9]/.test(rest.slice(i + 1))) continue;
      const p = plain(rest.slice(0, i)), name = p.slice(lastSep(p) + 1);
      if (/\n/.test(p)) break;
      const at = (/(?::\d+)+$/.exec(name) || [''])[0], bare = name.slice(0, name.length - at.length);
      return { say: (EXT.test(bare) ? nameOf(bare, inHome(p)) : '<path>') + at, took: i };
    }
  }

  // otherwise: as far as the line, or the next path, goes
  let span = rest.split(/\n/)[0];
  const next = /\s["'`(]?(?:[A-Za-z]:[\\/]|\\\\|file:\/\/|~[\\/]|\/[^\s/])/.exec(span.slice(1));
  if (next) span = span.slice(0, next.index + 1);
  // (an extension and a colon end it for certain: "…/show.json:3", "…/x.wav: no such file")
  const sure = /\.(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{1,8}(?=:(?:\s|\d))/.exec(span);
  if (sure) span = span.slice(0, sure.index + sure[0].length);
  const sep = lastSep(span);
  if (rest[0] === '/' && sep === 0 && !inHome(span)) return { say: rest[0], took: 1 };        // (one name after a slash holds no folder)
  const ext = EXT.exec(span.slice(sep + 1));
  if (ext) { const end = sep + 1 + ext.index + ext[0].length; return { say: nameOf(span.slice(sep + 1, end), inHome(plain(span))), took: end }; }
  const stop = /[:,;()[\]"`]/.exec(span.slice(sep + 1));
  return { say: '<path>', took: stop ? sep + 1 + stop.index : span.trimEnd().length };
}

function reducePaths(text: string, home = ''): string {
  let out = '', at = 0;
  START.lastIndex = 0;
  for (let m = START.exec(text); m; m = START.exec(text)) {
    const before = text[m.index - 1] || '';
    const r = onePath(text.slice(m.index), /["'`]/.test(before) ? before : '', home);
    if (!r) continue;
    out += text.slice(at, m.index) + r.say;
    at = m.index + Math.max(1, r.took);
    START.lastIndex = at;
  }
  return out + text.slice(at);
}

export { reducePaths };
