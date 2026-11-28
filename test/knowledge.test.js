'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { pickPacks, knowledgeFor, PACKS } = require('../main/knowledge');

test('knowledge: right packs for the task, at most 2, nothing for unrelated tasks', () => {
  assert.deepStrictEqual(pickPacks('make a modern landing page for a bakery', null, { files: [] }), ['ui-design']);
  assert.deepStrictEqual(pickPacks('make a futuristic snake 3d game', null, { files: ['game/project.godot'] }), ['godot', 'game']);
  assert.deepStrictEqual(pickPacks('fix the menu ui', null, { files: ['project.godot', 'main.gd'] }), ['godot']);
  assert.deepStrictEqual(pickPacks('rename variable x to count', null, { files: ['src/math.js'] }), []);
  assert.deepStrictEqual(pickPacks('add a --verbose flag', null, { files: ['tool.py'] }), ['python']);
  assert.strictEqual(knowledgeFor('rename x', null, { files: [] }), '');
  for (const p of PACKS) assert.ok(p.text.length / 3.5 < 380, `${p.id} pack too long: ~${Math.round(p.text.length / 3.5)} tokens`);
});
