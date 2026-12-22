// Report a problem (core/report): the request built as docs/specs/17-service-protocol.md section 3 says, nothing
// personal in it, and the reports kept on disk when the service cannot take them. Sent to a fake local server, never
// to the real one.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as R from '../core/report/report';
import { createOutbox } from '../core/report/outbox';
import { createSitting, MAX_LOG } from '../core/report/sitting';
import { createSent } from '../core/report/sent';
import type { Built, ReportInput, SendOptions } from '../core/report/report';

/** A report built, as these tests read it: its fields and files, or the error it was refused with. */
const buildReport = (r: ReportInput) => R.buildReport(r) as Built & { error?: string; why?: string };
/** A timer as the fake clock keeps it. */
interface FakeTimer { fn: () => void; at: number; unref?(): unknown }

/** The header of a WebP still (VP8L) of the given size, padded to `bytes`: all the service and `webpInfo` read. */
function webp(w: number, h: number, bytes = 64, { animated = false } = {}) {
  const b = Buffer.alloc(Math.max(bytes, 40));
  b.write('RIFF', 0); b.writeUInt32LE(b.length - 8, 4); b.write('WEBP', 8);
  if (animated) {
    b.write('VP8X', 12); b.writeUInt32LE(10, 16); b[20] = 0x02;
    b.writeUIntLE(w - 1, 24, 3); b.writeUIntLE(h - 1, 27, 3);
  } else {
    b.write('VP8L', 12); b.writeUInt32LE(b.length - 20, 16); b[20] = 0x2f;
    b.writeUInt32LE(((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14), 21);
  }
  return new Uint8Array(b);
}

const base = () => ({ clientId: '6f1c2a9e-3b4d-4e5f-8a7b-1c2d3e4f5a6b', submissionId: 's-0001-abcdef', category: 'bug', comment: 'The fade did not finish.', appVersion: '0.2.0-alpha.1', os: 'macOS 15.1 arm64' });

/** A fake reports service on 127.0.0.1: answers from `script` in turn (the last one again once it runs out), and keeps what it was sent. */
async function fakeService(script: [number, unknown, Record<string, string>?][]) {
  const got: { url?: string; headers: http.IncomingHttpHeaders; fields: Record<string, string>; files: Record<string, { type: string; name: string; bytes: Uint8Array }>; size: number }[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const form = await new Request('http://x/', { method: 'POST', headers: { 'content-type': req.headers['content-type']! }, body }).formData();
    const fields: Record<string, string> = {}, files: Record<string, { type: string; name: string; bytes: Uint8Array }> = {};
    for (const [k, v] of form.entries()) { if (typeof v === 'string') fields[k] = v; else files[k] = { type: v.type, name: v.name, bytes: new Uint8Array(await v.arrayBuffer()) }; }
    got.push({ url: req.url, headers: req.headers, fields, files, size: body.length });
    const [status, json, headers] = script.length > 1 ? script.shift()! : script[0];
    res.writeHead(status, { 'content-type': 'application/json', 'x-ec-api': '1', ...(headers || {}) });
    res.end(JSON.stringify(json));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/reports`, got, close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); } };
}

test('the os field and the WebP header are read as the protocol means them', () => {
  assert.equal(R.osName('darwin', '15.1', 'arm64'), 'macOS 15.1 arm64');
  assert.equal(R.osName('win32', '10.0.22631', 'x64'), 'Windows 10.0.22631 x64');
  assert.deepEqual(R.webpInfo(webp(2400, 1500)), { width: 2400, height: 1500, animated: false });
  assert.equal(R.webpInfo(webp(10, 10, 64, { animated: true }))!.animated, true);
  assert.equal(R.webpInfo(new Uint8Array(Buffer.from('\x89PNG\r\n\x1a\n' + 'x'.repeat(40), 'binary'))), null, 'a PNG is not a WebP');
});

test('a report is built in the protocol’s fields, with its limits', () => {
  const b = buildReport({ ...base(), email: 'me@example.com', capturedAt: '2026-11-16T20:00:00Z', context: { view: 'cue list' }, screenshot: webp(2400, 1500, 5000), thumbnail: webp(480, 300, 800) });
  assert.ok(!b.error, b.error);
  assert.deepEqual(Object.keys(b.fields).sort(), ['app_version', 'captured_at', 'category', 'client_id', 'comment', 'context', 'email', 'os', 'submission_id']);
  assert.equal(b.fields.captured_at, '2026-11-16T20:00:00.000Z');
  assert.deepEqual(JSON.parse(b.fields.context), { view: 'cue list' });
  assert.deepEqual(Object.keys(b.files), ['screenshot', 'thumbnail']);

  assert.equal(buildReport({ ...base(), comment: 'x'.repeat(6000) }).fields.comment.length, 5000, 'a long comment is cut, as the service would');
  assert.equal(buildReport({ ...base(), comment: '' }).error, 'empty_report', 'no words and no picture');
  assert.ok(!buildReport({ ...base(), comment: '', screenshot: webp(100, 100) }).error, 'a picture alone is a report');
  assert.equal(buildReport({ ...base(), clientId: 'short' }).error, 'bad_client_id');
  assert.equal(buildReport({ ...base(), submissionId: 'has space here' }).error, 'bad_submission_id');
  assert.equal(buildReport({ ...base(), category: 'rant' }).error, 'bad_category');
  assert.equal(buildReport({ ...base(), email: 'not an address' }).error, 'bad_email');
  assert.equal(buildReport({ ...base(), screenshot: webp(2401, 100) }).error, 'bad_image', 'over 2400 px on its long side');
  assert.equal(buildReport({ ...base(), screenshot: webp(100, 100, 64, { animated: true }) }).error, 'bad_image', 'animated');
  assert.equal(buildReport({ ...base(), screenshot: new Uint8Array(Buffer.from('<svg></svg>'.padEnd(60))) }).error, 'bad_image', 'not a WebP at all');
  assert.equal(buildReport({ ...base(), screenshot: webp(1000, 600, R.LIMITS.screenshot + 1) }).error, 'bad_image', 'over 8 MB');
  assert.equal(buildReport({ ...base(), screenshot: webp(1000, 600), thumbnail: webp(481, 100) }).error, 'bad_image', 'a thumbnail over 480 px');
  assert.equal(buildReport({ ...base(), screenshot: webp(1000, 600), thumbnail: webp(480, 300, R.LIMITS.thumbnail + 1) }).error, 'bad_image', 'a thumbnail over 256 KB');
  assert.deepEqual(Object.keys(buildReport({ ...base(), thumbnail: webp(480, 300) }).files), [], 'a thumbnail goes only with a screenshot');
  assert.equal(buildReport({ ...base(), context: { errors: ['x'.repeat(70 * 1024)] } }).error, 'bad_context');
});

test('nothing personal is in the context: home folders, the user’s name, addresses, keys and emails are taken out', () => {
  const scrub = R.scrubber({ home: '/Users/sam', user: 'sam' });
  const ctx = R.makeContext({
    view: 'cue list', mode: 'edit', selected: { number: '7', type: 'audio', name: 'never sent' } as { number: string; type: string }, cueCount: 64,
    audio: { device: 'Sam’s AirPods', sampleRate: 48000 }, locale: 'en-GB', showName: 'My Show',
    log: [
      '10:00:00.000 [show] opened',
      '10:00:01.000 [page] TypeError: x is undefined at /Users/sam/Shows/Secret.ecshow/show.json:3',
      '10:00:02.000 [audio] could not open C:\\Users\\sam\\Music\\a.wav',
      '10:00:03.000 [net] failed to reach 192.168.1.40:53000 and fe80::1c2b:3a4d',
      '10:00:04.000 [assistant] error: 401 with Bearer ecd_abcdefghijklmnop and sk-ant-api03-abcdefgh',
      '10:00:05.000 [mail] could not write to sam@example.com in /home/sam/x',
    ],
  }, scrub);
  assert.deepEqual(ctx.selected_cue, { number: '7', type: 'audio' }, 'the selected cue is its number and type, never its name');
  assert.equal(ctx.cue_count, 64);
  assert.equal(ctx.audio!.device, '<user>’s AirPods');
  assert.equal(ctx.audio!.sample_rate, 48000);
  assert.equal(ctx.show_name, undefined, 'the show’s name only when asked');
  assert.equal(ctx.errors!.length, 5, 'only the lines that say something went wrong');
  const text = JSON.stringify(ctx);
  for (const bad of ['/Users/sam', 'Users\\\\sam', '/home/sam', 'sam@', '192.168', 'fe80', 'ecd_', 'sk-ant', 'Secret']) assert.ok(!text.includes(bad), `${bad} in ${text}`);
  assert.match(ctx.errors![0], /^10:00:01\.000 \[page\] TypeError: x is undefined at ~\/…\/show\.json:3$/, 'times are left alone; a path is only its file’s name');
  assert.equal(R.makeContext({ showName: 'My Show', includeShowName: true }).show_name, 'My Show');

  const many = R.makeContext({ log: Array.from({ length: 50 }, (_, i) => `error ${i} ${'y'.repeat(900)}`) });
  assert.equal(many.errors!.length, 20, 'at most 20 error lines');
  assert.ok(many.errors!.every((e) => e.length <= 500), 'each at most 500 characters');
  assert.match(many.errors![19], /^error 49 /, 'the latest ones');
});

test('a report reaches the service as multipart, with its pictures, its User-Agent and no token', async () => {
  const svc = await fakeService([[201, { id: 42, status: 'open', created_at: '2026-11-16T20:00:01.000Z', created: true }]]);
  try {
    const built = buildReport({ ...base(), context: { view: 'rig' }, screenshot: webp(1600, 1000, 3000), thumbnail: webp(480, 300, 500) });
    const r = await R.send(built, { url: svc.url, userAgent: 'EndlessCues/0.2.0-alpha.1 (macOS 15.1 arm64)' });
    assert.deepEqual(r, { sent: true, id: 42, created: true, status: 'open' });
    const g = svc.got[0];
    assert.equal(g.url, '/v1/reports');
    assert.match(g.headers['content-type']!, /^multipart\/form-data; boundary=/);
    assert.equal(g.headers['user-agent'], 'EndlessCues/0.2.0-alpha.1 (macOS 15.1 arm64)');
    assert.equal(g.headers.authorization, undefined, 'no account needed: nothing is sent in its place');
    assert.equal(g.fields.client_id, base().clientId);
    assert.equal(g.fields.submission_id, base().submissionId);
    assert.deepEqual(JSON.parse(g.fields.context), { view: 'rig' });
    assert.equal(g.files.screenshot.type, 'image/webp');
    assert.equal(g.files.screenshot.bytes.length, 3000);
    assert.equal(g.files.thumbnail.bytes.length, 500);
    assert.ok(g.size < R.LIMITS.total);
  } finally { await svc.close(); }
});

test('what the service says is understood from its error code', async () => {
  assert.deepEqual(R.outcomeOf(200, { id: 42, created: false }), { sent: true, id: 42, created: false, status: 'open' });
  assert.equal(R.outcomeOf(429, { error: 'rate_limited', retry_after: 1834 }).retryAfter, 1834);
  assert.equal(R.outcomeOf(503, { error: 'try_again' }).held, 'try_again');
  assert.deepEqual(R.outcomeOf(400, { error: 'bad_image', message: 'Not a WebP.' }), { refused: 'bad_image', message: 'Not a WebP.' });
  assert.equal(R.outcomeOf(413, { error: 'too_large' }).refused, 'too_large');
  // the header, when the body has no retry_after
  const svc = await fakeService([[429, { error: 'rate_limited', message: 'Later.' }, { 'retry-after': '90' }]]);
  try { const r = await R.send(buildReport(base()), { url: svc.url }); assert.equal(r.held, 'rate_limited'); assert.equal(r.retryAfter, 90); assert.equal(r.message, 'Later.'); }
  finally { await svc.close(); }
  // no connection at all
  const off = await R.send(buildReport(base()), { url: 'http://127.0.0.1:9/v1/reports', timeoutMs: 3000 });
  assert.equal(off.held, 'offline');
  // and a test run that was given no endpoint sends nothing
  assert.equal((await R.send(buildReport(base()), { url: null } as unknown as SendOptions)).refused, 'no_endpoint');
});

test('the waits between tries are section 2’s: 30 s, 2 and 10 minutes, never sooner than asked, three at most', () => {
  assert.deepEqual([0, 1, 2, 3].map((n) => R.retryDelay(n)), [30000, 120000, 600000, null]);
  assert.equal(R.retryDelay(0, 1834), 1834000);
});

test('a report the service cannot take is kept on disk, tried again on its schedule, and sent once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-reports-'));
  const svc = await fakeService([[0, null]]);
  svc.close();                        // (a port with nobody on it: offline)
  let timers: FakeTimer[] = [], t = 1_000_000;
  const box = createOutbox({ dir, sendOptions: () => ({ url: svc.url, timeoutMs: 2000 }), now: () => t,
    setTimer: (fn, ms) => { const x: FakeTimer = { fn, at: t + ms }; timers.push(x); return x; }, clearTimer: (x) => { timers = timers.filter((y) => y !== x); } });
  const built = buildReport({ ...base(), screenshot: webp(800, 500, 900), thumbnail: webp(480, 300, 200) });
  const r1 = await box.submit(built);
  assert.equal(r1.held, 'offline');
  assert.equal(r1.kept, true);
  assert.equal(box.waiting(), 1, 'kept on disk');
  const kept = box.list()[0];
  assert.equal(kept.built.fields.comment, 'The fade did not finish.', 'every word of it');
  assert.equal(kept.built.files.screenshot.length, 900, 'and its picture');
  assert.equal(timers.length, 1); assert.equal(timers[0].at - t, 30000, 'tried again in 30 s');

  // the service is back, and says 429 first: the next try waits as long as it asked
  const up = await fakeService([[429, { error: 'rate_limited', retry_after: 1834 }], [201, { id: 7, created: true }]]);
  const box2 = createOutbox({ dir, sendOptions: () => ({ url: up.url }), now: () => t,
    setTimer: (fn, ms) => { const x: FakeTimer = { fn, at: t + ms }; timers.push(x); return x; }, clearTimer: (x) => { timers = timers.filter((y) => y !== x); } });
  timers = [];
  box2.start();                       // the app opened again
  assert.equal(timers.length, 1, 'a launch tries what was kept');
  t = timers[0].at; await timers.shift()!.fn();
  assert.equal(up.got.length, 1);
  assert.equal(box2.waiting(), 1, 'still kept after a 429');
  assert.ok(box2.list()[0].notBefore >= t + 1834000, 'with the time it may be tried again');
  assert.ok(timers.some((x) => x.at - t >= 1834000), 'and the next automatic try no sooner');

  // the person presses Send on a new report: the one waiting goes with it, whatever its retry_after
  const second = buildReport({ ...base(), submissionId: 's-0002-abcdef', comment: 'Second.' });
  const svc3 = await fakeService([[201, { id: 8, created: true }], [201, { id: 7, created: false }]]);
  const box3 = createOutbox({ dir, sendOptions: () => ({ url: svc3.url }), now: () => t, setTimer: () => null, clearTimer: () => {} });
  const r3 = await box3.submit(second);
  assert.equal(r3.sent, true);
  assert.deepEqual(svc3.got.map((g) => g.fields.submission_id), ['s-0002-abcdef', 's-0001-abcdef'], 'the same submission id again: a retry is safe');
  assert.equal(box3.waiting(), 0, 'nothing left waiting once it is sent');
  await up.close(); await svc3.close();
});

test('a report the service refuses is set aside, not tried again by itself, and not deleted', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-reports-'));
  const svc = await fakeService([[503, { error: 'try_again' }], [400, { error: 'bad_category', message: 'No.' }]]);
  const box = createOutbox({ dir, sendOptions: () => ({ url: svc.url }), setTimer: () => null, clearTimer: () => {} });
  const built = buildReport(base());
  assert.equal((await box.submit(built)).held, 'try_again');
  assert.equal(box.waiting(), 1);
  const out = await box.flush();
  assert.equal(out.refused, 1);
  assert.equal(box.waiting(), 0);
  assert.ok(fs.existsSync(path.join(dir, 'refused', 's-0001-abcdef', 'report.json')), 'kept aside');
  await svc.close();
});

test('a path in an error line is only its file’s name, wherever the file is and whatever its folders are called', () => {
  const scrub = R.scrubber({ home: '/Users/anna', user: 'anna' });
  const cases: [string, string][] = [
    ['[cues] could not read /Users/anna/Shows/Hamlet/media/x.wav', '[cues] could not read ~/…/x.wav'],
    ['[cues] could not read /Users/anna/My Secret Show/media/Ghost speech Tom Smith.wav', '[cues] could not read ~/…/Ghost speech Tom Smith.wav'],
    ['could not read /Volumes/Smith Theatre/Hamlet.ecshow/media/x.wav', 'could not read …/x.wav'],
    ['could not read D:\\Shows\\My Hamlet\\x.wav: no such file', 'could not read …/x.wav: no such file'],
    ['could not read D:/Shows/My Hamlet/x.wav', 'could not read …/x.wav'],
    ['\\\\nas\\Shows Q\\Hamlet\\x.wav failed', '…/x.wav failed'],
    ['cannot play (file:///Volumes/Smith%20Theatre/Hamlet/x%20y.wav)', 'cannot play (…/x y.wav)'],
    ['cannot play file:///Volumes/Smith Theatre/Hamlet/x.wav', 'cannot play …/x.wav'],
    ['ENOENT: no such file or directory, open \'/Volumes/Tom\'s Drive/Hamlet Q/a b.wav\' (retry)', 'ENOENT: no such file or directory, open \'…/a b.wav\' (retry)'],
    ['copy /a b/c.wav to /d e/f.wav failed', 'copy …/c.wav to …/f.wav failed'],
    ['at f (/Users/anna/app/x.js:3:4)', 'at f (~/…/x.js:3:4)'],
    ['opened /Volumes/X Y/Hamlet.ecshow (2 warnings)', 'opened …/<show>.ecshow (2 warnings)'],
    ['cannot open /Volumes/Smith Theatre/Hamlet Show: denied', 'cannot open <path>: denied'],
    ['nothing at /mnt/Smith Theatre/Hamlet Show', 'nothing at <path>'],
    ['could not send /eos/cue/1/2/fire', 'could not send /eos/cue/1/2/fire'],
    ['POST https://api.example.com/v1/reports 500, n/a and/or none', 'POST https://api.example.com/v1/reports 500, n/a and/or none'],
  ];
  for (const [line, want] of cases) {
    assert.equal(scrub(line), want);
    assert.equal(scrub(want), want, 'scrubbed twice is the same');
  }
});

test('after a crash the earlier sitting’s errors go in fields of their own, and a GO’s line (a cue’s name) never does', () => {
  const ctx = R.makeContext({ log: ['[cues] GO 3 Error message song'], earlier: ['[main] uncaught: TypeError at /Volumes/A B/x.js:1', '[cues] GO 4 The exception', '[assistant] read_show: “Storm” cannot play', '[agent] an agent: ask_device (failed)', '[show] opened'] });
  assert.equal(ctx.errors, undefined);
  assert.equal(ctx.closed_unexpectedly, true);
  assert.deepEqual(ctx.earlier_errors, ['[main] uncaught: TypeError at …/x.js:1']);
  assert.deepEqual(R.makeContext({ earlier: [] }), { closed_unexpectedly: true }, 'killed with nothing logged is still said');
  assert.equal(R.makeContext({ earlier: null }).closed_unexpectedly, undefined);
});

test('a sitting that did not end is found at the next start, with its own lines of the log; a proper quit is not', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-sitting-'));
  const log = path.join(dir, 'app.log');
  const copy = (pid: number, running: number[] = []) => createSitting({ dir, version: `0.${pid}.0`, pid, alive: (p) => running.includes(p) });
  fs.writeFileSync(log, 'before\n');
  const one = copy(1);
  assert.equal(one.begin(), null, 'the first start ever');
  fs.appendFileSync(log, 'first\n');
  one.end();
  const two = copy(2);
  assert.equal(two.begin(), null, 'after a proper quit');
  fs.appendFileSync(log, 'second: error\n');
  // another copy opened from the same settings while it runs: nothing said, and the marker stays the first one's
  const beside = copy(3, [2]);
  assert.equal(beside.begin(), null);
  beside.end();
  const left = copy(4).begin();
  assert.deepEqual([left!.lines, left!.version], [['second: error'], '0.2.0'], 'it was killed');
  // the marker is damaged: nothing is offered
  fs.writeFileSync(path.join(dir, 'sitting.json'), '{');
  assert.equal(copy(5).begin(), null);
});

test('the app’s log is put aside at a start once it is past 2 MB, one old file kept, a crash’s lines read first', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-sitting-'));
  const log = path.join(dir, 'app.log');
  createSitting({ dir, version: '1', pid: 1, alive: () => false }).begin();
  fs.writeFileSync(log, `${'x'.repeat(99)}\n`.repeat(MAX_LOG / 100 + 10) + 'the last error\n');
  const left = createSitting({ dir, version: '2', pid: 2, alive: () => false }).begin();
  assert.equal(left!.lines.at(-1), 'the last error');
  assert.ok(!fs.existsSync(log) && fs.statSync(path.join(dir, 'app.old.log')).size > MAX_LOG);
  fs.writeFileSync(log, 'new\n');
  createSitting({ dir, version: '3', pid: 3, alive: () => false }).begin();
  assert.equal(fs.readFileSync(log, 'utf8'), 'new\n', 'a small log stays');
});

test('what became of the reports sent: asked once a day while one is open, a fix said once, nothing asked when all are settled', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ec-sent-')), 'reports-sent.json');
  let t = 10 * 86400e3; const asked: string[][] = [];
  let answer: () => unknown = () => { throw new Error('offline'); };
  const make = () => createSent({ file, now: () => t, ask: async (ids) => { asked.push(ids); return answer(); } });
  let sent = make();
  assert.equal(sent.due(), false, 'none sent: never asks');
  sent.add('s-1-aaaaaa', 41); sent.add('s-2-bbbbbb', 42); sent.add('s-2-bbbbbb', 42);
  assert.deepEqual(sent.list().map((r) => r.id), [42, 41]);
  assert.equal(sent.due(), true);
  await sent.check();
  assert.equal(sent.due(), false, 'a failure waits for tomorrow too');
  t += 86400e3; sent = make();
  assert.equal(sent.due(), true, 'remembered over a restart');
  answer = () => ({ reports: [{ submission_id: 's-2-bbbbbb', id: 42, status: 'fixed', fixed_in: '0.3.1' }, { submission_id: 'other', id: 9, status: 'fixed' }] });
  await sent.check();
  assert.deepEqual(asked.at(-1), ['s-1-aaaaaa', 's-2-bbbbbb']);
  assert.deepEqual(sent.news().map((r) => [r.id, r.fixed_in]), [[42, '0.3.1']]);
  sent.told([42]);
  assert.deepEqual(make().news(), [], 'said once');
  t += 86400e3;
  answer = () => ({ reports: [{ submission_id: 's-1-aaaaaa', id: 41, status: 'wont_fix', fixed_in: null }, null] });
  await sent.check();
  assert.deepEqual(asked.at(-1), ['s-1-aaaaaa'], 'a settled one is not asked about again');
  t += 86400e3;
  assert.equal(sent.due(), false);
  assert.ok(!fs.readFileSync(file, 'utf8').includes('comment'));
});
