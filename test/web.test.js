'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createWeb, parseDdg, htmlToText, isChallenge } = require('../main/web');

const RESULT = `<div class="result results_links web-result"><h2><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.godotengine.org%2Fen%2Fstable%2Fclasses%2Fclass_characterbody3d.html&amp;rut=x">CharacterBody3D &mdash; Godot</a></h2><a class="result__snippet" href="#">Use <b>move_and_slide</b>()</a></div>
<div class="result result--ad"><a class="result__a" href="https://duckduckgo.com/y.js?ad_provider=x">Ad</a></div>`;
const fakeFetch = (status, body, type = 'text/html') => async () => ({ status, ok: status < 400, headers: { get: () => type }, text: async () => body, arrayBuffer: async () => Buffer.from(body) });

test('web: DuckDuckGo results parsed, redirect unwrapped, ads skipped', () => {
  const r = parseDdg(RESULT);
  assert.deepStrictEqual(r, [{ title: 'CharacterBody3D — Godot', url: 'https://docs.godotengine.org/en/stable/classes/class_characterbody3d.html', snippet: 'Use move_and_slide()' }]);
});

test('web: bot check is reported, never retried around; switched off = no request', async () => {
  assert.ok(isChallenge(202, ''));
  let calls = 0;
  const w = createWeb({ fetchImpl: async (...a) => { calls++; return fakeFetch(202, '<div class="anomaly-modal">')(...a); } });
  assert.match(await w.search('godot timer'), /refused this automated search.*fetch_url/s);
  assert.strictEqual(calls, 1);
  const off = createWeb({ fetchImpl: async () => { throw new Error('must not fetch'); }, enabled: () => false });
  assert.match(await off.search('x'), /switched off/);
  assert.match(await off.fetchUrl('https://example.com'), /switched off/);
});

test('web: fetch_url gives readable text and refuses the local network', async () => {
  const w = createWeb({ fetchImpl: fakeFetch(200, '<html><title>Doc</title><script>x()</script><nav>menu</nav><h1>Timer</h1><p>Counts down &amp; emits <code>timeout</code>.</p></html>') });
  const page = await w.fetchUrl('https://docs.example.org/timer');
  assert.match(page, /Doc/); assert.match(page, /Timer\nCounts down & emits/); assert.doesNotMatch(page, /x\(\)|menu/);
  for (const u of ['http://192.168.1.50:8080/', 'http://localhost:11434/', 'http://127.0.0.1/', 'file:///etc/passwd']) assert.match(await w.fetchUrl(u), /^Error/);
  assert.strictEqual(htmlToText('<p>a</p><p>b</p>').text, 'a\nb');
});

test('pagecheck: picture stats and evidence lines from a page check', async () => {
  const { pictureStats } = require('../main/pagecheck');
  const blank = Buffer.alloc(100 * 100 * 4, 10);
  assert.strictEqual(pictureStats(blank, 100, 100).drawn, 0);
  const half = Buffer.from(blank); for (let i = 0; i < half.length / 2; i++) half[i] = 250;
  assert.ok(pictureStats(half, 100, 100).drawn > 0.3);
  const V = require('../main/verify');
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-pc-')); fs.writeFileSync(path.join(root, 'index.html'), '<html></html>');
  const ev = await V.gatherEvidence({ root, touched: ['index.html'], runTests: false, pageCheck: { check: async () => ({ text: 'Page check of index.html ...', errors: ['ReferenceError: foo is not defined (game.js:3)'], endsByItself: true }) } });
  assert.strictEqual(ev.checks.length, 2);
  assert.match(ev.checks[0], /JavaScript error.*foo is not defined/);
  assert.match(ev.checks[1], /game over.*1\.5 s/);
  assert.ok(!ev.clean || ev.checks.length); // clean is computed from checks
  assert.match(V.evidenceText(ev), /Page check of index\.html/);
});
