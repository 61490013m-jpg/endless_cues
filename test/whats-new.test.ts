// What's new (core/update/whats-new.ts): a version's changelog entry as plain pieces, and when an update is said.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { entryOf, spansOf, updatedSince } from '../core/update/whats-new';
import pkg from '../package.json';

const LOG = '# Changelog\n\n## Unreleased\n\n## 0.4.0 · 2027-01-02\nIn short.\n- **A `thing`.** It *works*, see [the site](https://endlesscues.com) and [this](docs/x.md),\n  over two lines.\n- <b>not html</b>\n\n## 0.3.0 · 2026-12-01\n- Old.\n';

test('one version’s entry, and no other’s', () => {
  const e = entryOf(LOG, '0.4.0')!;
  assert.equal(e.date, '2027-01-02');
  assert.deepEqual(e.blocks.map((b) => b.item), [false, true, true]);
  assert.deepEqual(e.blocks[1].spans, [
    { text: 'A ', strong: true }, { text: 'thing', code: true, strong: true }, { text: '.', strong: true }, { text: ' It works, see ' },
    { text: 'the site', href: 'https://endlesscues.com' }, { text: ' and this, over two lines.' }]);
  assert.deepEqual(e.blocks[2].spans, [{ text: '<b>not html</b>' }], 'HTML is only ever text');
  assert.equal(entryOf(LOG, '0.4'), null);
  assert.equal(entryOf('', '0.4.0'), null);
});

test('only a web address becomes a link', () => {
  for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', '../x.md']) assert.ok(spansOf(`[x](${bad})`).every((s) => !s.href), bad);
});

test('this version has an entry in the changelog that ships', () => {
  const e = entryOf(fs.readFileSync(path.join(__dirname, '..', 'CHANGELOG.md'), 'utf8'), pkg.version);
  assert.ok(e && e.blocks.length, `CHANGELOG.md has no entry for ${pkg.version}`);
  assert.ok(pkg.build.files.indexOf('CHANGELOG.md') > pkg.build.files.indexOf('!**/*.md'), 'and the packaged app carries it');
});

test('an update is said after an older version, not after a first install, the same version or a newer one', () => {
  assert.equal(updatedSince({}, '0.4.0'), false);
  assert.equal(updatedSince({ updates: { seen: '0.3.0' } }, '0.4.0'), true);
  assert.equal(updatedSince({ updates: { seen: '0.4.0' } }, '0.4.0'), false);
  assert.equal(updatedSince({ updates: { seen: '0.5.0' }, lastShow: 'x' }, '0.4.0'), false);
  assert.equal(updatedSince({ lastShow: '/a.ecshow' }, '0.4.0'), true, 'a copy from before this was kept');
});
