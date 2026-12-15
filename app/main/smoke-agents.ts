/**
 * The agent door (docs/agents.md), through the host as the bridge reaches it (no port is opened here: smoke.ts runs
 * with none): shut until the person lets agents in; the state; a proposal made and turned down; GO and Panic in Edit
 * mode, refused in Show mode; and show.json changed outside the app arriving as a proposal, with the window's own
 * unsaved change kept.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { Smoke } from './smoke';

type Api = { code: number; body: any };

async function run({ host, check, until, page, sleep }: Pick<Smoke, 'host' | 'check' | 'until' | 'page' | 'sleep'>) {
  const api = (method: string, url: string, body?: Record<string, unknown>) => host.agentApi(method, url, body || {}, 'smoke agent') as Promise<Api>;
  const agents = async (on: boolean) => { await page(`window.ec.app({ op: 'assistant-config', config: { agents: ${on} } })`); };
  host.cmd({ op: 'mode', mode: 'edit' });
  if (host.document.proposal) host.document.reject();

  await agents(false);
  const shut = await api('GET', '/api/state');
  check('the agent door is shut until the person lets agents in, and says how to', shut.code === 403 && /Let coding agents/.test(shut.body.error), shut);
  await agents(true);

  const index = await api('GET', '/api');
  check('GET /api lists its routes and the controls, and where the guide is', index.code === 200 && index.body.routes.some((r: { path: string }) => r.path === '/api/state') && !!index.body.control.go && /docs\/agents\.md/.test(index.body.docs), index.body);
  const st = await api('GET', '/api/state');
  check('GET /api/state: the mode, the cue standing by, what is playing, the show', st.code === 200 && st.body.mode === 'edit' && Array.isArray(st.body.playing) && 'standingBy' in st.body && typeof st.body.show.title === 'string', st.body);

  // a proposal, as from outside: waiting for review (Apply at once is off), then turned down
  const first = host.document.doc.lists[0].cues.find((c) => c.type !== 'group')!;
  const was = first.name || '';
  const prop = await api('POST', '/api/propose', { ops: [{ op: 'cue.set', id: first.id, props: { name: 'Named by an agent' } }], summary: 'rename one' });
  check('POST /api/propose stages a proposal for the person; the show is not changed', prop.code === 200 && !!prop.body.proposal && !prop.body.applied && (host.document.doc.lists[0].cues.find((c) => c.id === first.id)!.name || '') === was, prop.body);
  check('…and the window shows it, with the agent’s name', await until(() => page<boolean>(`!!document.querySelector('[data-proposal-bar]')`), 3000));
  const bad = await api('POST', '/api/propose', { ops: [{ op: 'cue.set', id: 'no-such-cue', props: { name: 'x' } }] });
  check('…a proposal that does not fit is refused with the reason', bad.code === 422 && /no cue/.test(bad.body.error), bad);
  const checked = await api('POST', '/api/check', { ops: [{ op: 'cue.add', cue: { type: 'fade', number: 'AG1' } }] });
  check('POST /api/check with operations: what they would break, before anything is proposed', checked.code === 200 && /target/i.test(checked.body.text) && host.document.proposal!.id === prop.body.proposal, checked.body);
  await api('POST', '/api/reject', {});
  check('POST /api/reject turns it down', !host.document.proposal);

  // the transport, in Edit mode
  host.cmd({ op: 'playhead', id: host.document.doc.lists[0].cues[0].id });
  const go = await api('POST', '/api/control', { op: 'go' });
  check('POST /api/control go: the cue standing by goes, and the show log says who', go.code === 200 && await until(async () => (await api('GET', '/api/state')).body.playing.length > 0, 3000)
    && (await api('GET', '/api/log?since=0')).body.lines.some((l: { text: string }) => /smoke agent: go/.test(l.text)), (await api('GET', '/api/state')).body.playing);
  const stopAll = await api('POST', '/api/control', { op: 'stop' });
  check('…stop with no cue named stops everything', stopAll.code === 200 && await until(async () => (await api('GET', '/api/state')).body.playing.length === 0, 4000));
  const nope = await api('POST', '/api/control', { op: 'format-disk' });
  check('…a control it does not have is refused, naming the ones it has', nope.code === 409 && /go, stop/.test(nope.body.error), nope.body);

  host.cmd({ op: 'mode', mode: 'show' });
  const locked = await api('POST', '/api/control', { op: 'go' });
  const lockedEdit = await api('POST', '/api/propose', { ops: [{ op: 'cue.set', id: first.id, props: { name: 'x' } }] });
  check('in Show mode an agent can read but not run the show or change it', locked.code === 409 && /only a person/.test(locked.body.error) && lockedEdit.code === 409 && (await api('GET', '/api/state')).body.mode === 'show', [locked.body, lockedEdit.body]);
  host.cmd({ op: 'mode', mode: 'edit' });
  host.cmd({ op: 'panic', hard: true });

  // show.json changed outside the app, while the window has an unsaved change of its own
  const dir = host.document.showDir;
  if (dir) {
    host.cmd({ op: 'save', note: 'before an outside edit' });
    await sleep(400);
    const second = host.document.doc.lists[0].cues.filter((c) => c.type !== 'group')[1] || first;
    host.document.edit([{ op: 'cue.set', id: second.id, props: { notes: 'typed in the window' } }], { label: 'a note' });
    const file = path.join(dir, 'show.json');
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    const walk = (cues: { id: string; name?: string; children?: unknown[] }[]) => { for (const c of cues) { if (c.id === first.id) c.name = 'Renamed in an editor'; if (c.children) walk(c.children as typeof cues); } };
    for (const l of disk.lists) walk(l.cues);
    fs.writeFileSync(file, JSON.stringify(disk, null, 2));
    const came = await until(() => !!host.document.proposal && host.document.proposal.author === 'outside', 5000);
    check('show.json changed outside the app arrives as a proposal, of what changed outside only', came && host.document.proposal!.changes.length === 1 && /Renamed in an editor/.test(JSON.stringify(host.document.proposal!.changes)), host.document.proposal && host.document.proposal.summary);
    if (came) {
      host.cmd({ op: 'accept', id: host.document.proposal!.id });
      const now = host.document.doc.lists[0].cues;
      check('…accepted, the rename is in, and the window’s own unsaved note is kept', now.find((c) => c.id === first.id)!.name === 'Renamed in an editor' && now.find((c) => c.id === second.id)!.notes === 'typed in the window');
      host.document.undo();
    }
    host.document.undo();
    host.cmd({ op: 'save', note: 'put back after the outside edit' });
    await sleep(500);
    check('…and the app’s own save, read back, is not taken for a change from outside', !host.document.proposal || host.document.proposal.author !== 'outside');
  }
  if (host.document.proposal) host.document.reject();

  // show.json changed outside, and a save in the app before anyone answered it: never written over in
  // silence, and the outside change can still be accepted after a change in the window to another cue
  if (dir) {
    const show = require('../../core/show/show') as typeof import('../../core/show/show');
    const file = path.join(dir, 'show.json');
    const kept = JSON.parse(show.stringify(host.document.doc));
    const [a, b] = host.document.doc.lists[0].cues.filter((c) => c.type !== 'group');
    const nameOn = (doc: { lists: { cues: { id: string; name?: string }[] }[] }, id: string) => doc.lists[0].cues.find((c) => c.id === id)!.name;
    const outside = (id: string, name: string) => { const disk = JSON.parse(fs.readFileSync(file, 'utf8')); for (const c of disk.lists[0].cues) if (c.id === id) c.name = name; fs.writeFileSync(file, JSON.stringify(disk, null, 2)); };
    const readDisk = () => JSON.parse(fs.readFileSync(file, 'utf8'));
    const answer = (...n: number[]) => { global.ecAsk = { asked: [], answers: n, said: [] }; };
    host.document.edit([{ op: 'cue.set', id: a.id, props: { notes: 'saved first' } }]); host.cmd({ op: 'save', note: 'before the outside edits' });
    await sleep(400);

    // agents let in: the proposal waits; a different cue renamed in the window; Accept brings the file's change onto it
    outside(a.id, 'From the editor');
    await until(() => !!host.document.proposal && host.document.proposal.author === 'outside', 5000);
    host.document.edit([{ op: 'cue.set', id: b.id, props: { name: 'From the window' } }]);
    const acc = host.cmd({ op: 'accept', id: host.document.proposal ? host.document.proposal.id : '' }) as { error?: string };
    check('an outside change accepted after another cue was changed in the window: both are in, nothing refused', !acc.error && nameOn(host.document.doc, a.id) === 'From the editor' && nameOn(host.document.doc, b.id) === 'From the window', acc);
    answer();
    const s1 = host.cmd({ op: 'save' }) as { version?: unknown; canceled?: boolean };
    check('…and saved without a question, the file holds both', !!s1.version && !global.ecAsk!.asked.length && nameOn(readDisk(), a.id) === 'From the editor' && nameOn(readDisk(), b.id) === 'From the window', s1);
    await sleep(400);

    // a save with the file's change still waiting: asked; Bring It In and Save keeps both
    outside(a.id, 'Second edit');
    await until(() => !!host.document.proposal && host.document.proposal.author === 'outside', 5000);
    host.document.edit([{ op: 'cue.set', id: b.id, props: { name: 'Window again' } }]);
    answer();
    const s2 = host.cmd({ op: 'save' }) as { canceled?: boolean };
    check('Save with an outside change waiting asks first, and cancelled writes nothing', !!s2.canceled && global.ecAsk!.asked.length === 1 && nameOn(readDisk(), b.id) === 'From the window' && nameOn(readDisk(), a.id) === 'Second edit', [s2, global.ecAsk!.asked]);
    answer(0);
    const s3 = host.cmd({ op: 'save' }) as { version?: unknown };
    check('…Bring It In and Save keeps the file’s change and the window’s', !!s3.version && nameOn(readDisk(), a.id) === 'Second edit' && nameOn(readDisk(), b.id) === 'Window again' && !host.document.proposal, [s3, global.ecAsk!.asked]);
    await sleep(400);

    // agents not let in: nothing read in, a line says so; Keep Mine and Save keeps what the file held as a version
    await agents(false);
    outside(a.id, 'Not let in');
    const said = await until(() => !!(host.snapshot() as { outside?: { what: string } | null }).outside, 5000);
    const line = (host.snapshot() as { outside?: { what: string } | null }).outside;
    check('with agents not let in, a change to show.json is still noticed and said (not read in), in plain words', said && !host.document.proposal && nameOn(host.document.doc, a.id) === 'Second edit' && /Cue .*name Second edit → Not let in/.test(line ? line.what : ''), line);
    check('…the line above the list says it, with Turn on and Reload from disk', await until(() => page<boolean>(`(() => { const b = document.querySelector('[data-outside-bar]'); return !!b && /Not let in/.test(b.textContent) && !!b.querySelector('[data-outside-on]') && !!b.querySelector('[data-outside-reload]'); })()`), 3000));
    host.document.edit([{ op: 'cue.set', id: b.id, props: { name: 'Mine' } }]);
    answer(1);
    host.cmd({ op: 'save' });
    const versions = host.document.listVersions();
    check('…Keep Mine and Save writes the show, and what the file held is kept as a version', nameOn(readDisk(), a.id) === 'Second edit' && nameOn(readDisk(), b.id) === 'Mine' && versions.some((v) => v.author === 'outside'), versions.slice(-2));
    await sleep(400);
    outside(a.id, 'Reloaded');
    await until(() => !!(host.snapshot() as { outside?: unknown }).outside, 5000);
    host.cmd({ op: 'reload-disk' });
    check('…and Reload from disk brings the file’s change in, as an undoable edit', nameOn(host.document.doc, a.id) === 'Reloaded' && !(host.snapshot() as { outside?: unknown }).outside && host.document.dirty);
    global.ecAsk = undefined;
    host.document.replace(kept); host.cmd({ op: 'save', note: 'put back after the outside edits', over: true });
    await sleep(400);
  }
  if (host.document.proposal) host.document.reject();
  await agents(false);
}

export { run };
