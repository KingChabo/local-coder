#!/usr/bin/env node
'use strict';
// Usage: node scripts/bench.js [--backend ollama|llamacpp] [--model X] [--fim-model Y] [--draft Z]
//                              [--variant cpu|vulkan] [--ngl N] [--threads N]
const settings = require('../main/settings');
const llm = require('../main/llm');
const servers = require('../main/servers');

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    a[argv[i].slice(2)] = argv[i + 1];
    i++;
  }
  return a;
}

const args = parseArgs(process.argv.slice(2));
const patch = {};
if (args.backend) patch.backend = args.backend;
if (args.model) patch.chatModel = args.model;
if (args['fim-model']) patch.fimModel = args['fim-model'];
if (args.draft) patch.draftModel = args.draft;
if (args.variant) patch.llamacppVariant = args.variant;
if (args.ngl != null) patch.gpuLayers = Number(args.ngl);
if (args.threads != null) patch.threads = Number(args.threads);
settings.override(patch); // in-memory only, never saved

const results = [];
function record(name, value, unit, extra) {
  const r = Object.assign({ metric: name, value: Math.round(value * 10) / 10, unit }, extra);
  results.push(r);
  console.log(JSON.stringify(r));
}

const FIM_PREFIX = `extends CharacterBody2D

@export var speed: float = 220.0
@export var jump_velocity: float = -380.0
var gravity: float = ProjectSettings.get_setting("physics/2d/default_gravity")

func _physics_process(delta: float) -> void:
\tif not is_on_floor():
\t\tvelocity.y += gravity * delta
\tif Input.is_action_just_pressed("jump") and is_on_floor():
\t\tvelocity.y = jump_velocity
\tvar direction := Input.get_axis("move_left", "move_right")
\t`;
const FIM_SUFFIX = `
\tmove_and_slide()
`;
const CHAT_PROMPT = 'Write a Python function that parses a CSV of (name,score) and returns top 3 names, with docstring and type hints';

function longPrompt() {
  // ~1500 tokens of code-like text; nonce defeats prompt caches.
  const nonce = Math.random().toString(36).slice(2);
  let s = '# session ' + nonce + '\n';
  let i = 0;
  while (s.length < 5200) {
    s += `def handler_${i}(request, ctx):\n    value = ctx.lookup("key_${i}")\n    if value is None:\n        return None\n    return value + ${i}\n\n`;
    i++;
  }
  return s + '\nReply with just the single word OK.';
}

async function chatOnce(prompt, maxTokens) {
  let stats = null;
  let text = '';
  for await (const d of llm.chatStream({ messages: [{ role: 'user', content: prompt }], maxTokens, temperature: 0.2, onStats: (s) => { stats = s; } })) text += d;
  if (!stats) throw new Error('no stats received');
  return { stats, text };
}

async function main() {
  const s = settings.get();
  console.error(`# backend=${s.backend} chat=${s.chatModel} fim=${s.fimModel} threads=${s.threads} ctx=${s.contextSize}` +
    (s.backend === 'llamacpp' ? ` variant=${s.llamacppVariant} ngl=${s.gpuLayers} draft=${s.draftModel || '-'}` : ''));
  if (s.backend === 'llamacpp') {
    console.error('# starting llama-server processes (may take a while)...');
    await servers.ensureRunning(s);
  }
  const h = await llm.health();
  console.error('# health: ' + JSON.stringify(h));
  if (!h.chat || !h.fim) throw new Error('models not ready: ' + h.details);

  console.error('# warm-up...');
  await llm.fim({ prefix: 'def f(', suffix: '\n', maxTokens: 4 });
  await chatOnce('Say OK.', 4);

  // FIM TTFT: non-streaming, so latency of the whole 48-token call (median of 3).
  const fimMs = [];
  for (let i = 0; i < 3; i++) {
    const t0 = Date.now();
    const out = await llm.fim({ prefix: FIM_PREFIX + '​'.repeat(0), suffix: FIM_SUFFIX, maxTokens: 48 });
    fimMs.push(Date.now() - t0);
    if (i === 2) console.error('# fim sample: ' + JSON.stringify(out.slice(0, 80)));
  }
  record('fim_latency_48tok', llm.median(fimMs), 'ms', { runs: fimMs });

  const { stats } = await chatOnce(CHAT_PROMPT, 250);
  record('chat_ttft', stats.ttftMs, 'ms', { promptTokens: stats.promptTokens });
  record('chat_gen_speed', stats.tps, 'tok/s', { evalTokens: stats.evalTokens });

  const lp = await chatOnce(longPrompt(), 1);
  const pt = lp.stats.promptTokens;
  record('prompt_processing', pt && lp.stats.ttftMs ? pt / (lp.stats.ttftMs / 1000) : 0, 'tok/s', { promptTokens: pt, ttftMs: lp.stats.ttftMs });

  console.log('\n| metric | value | unit |\n|---|---|---|');
  for (const r of results) console.log(`| ${r.metric} | ${r.value} | ${r.unit} |`);
}

main().then(() => { servers.stopAll(); process.exit(0); }).catch((e) => {
  console.error('bench failed: ' + e.message);
  servers.stopAll();
  process.exit(1);
});
