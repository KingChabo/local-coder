'use strict';
// Chat log per project: every finished task is appended as Markdown to <project>/.local-coder/chat-YYYY-MM-DD.md
// (request, helpers, every tool step and error, what the AI said, the result). Lets the user (and later debugging)
// see exactly what happened. Setting `saveChatLog` (default true).
const fs = require('fs');
const path = require('path');

const MAX_TEXT = 4000; // per text block, so one rambling helper cannot blow up the file

function createChatLog({ enabled = () => true } = {}) {
  const tasks = new Map(); // taskId -> { root, lines, text, t0 }

  const time = () => new Date().toTimeString().slice(0, 8);
  const flushText = (t) => {
    const s = t.text.trim();
    if (s) t.lines.push('', '> ' + (s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) + ' …' : s).replace(/\n/g, '\n> '), '');
    t.text = '';
  };

  function start(taskId, { root, request, mode }) {
    if (!root || !enabled()) return;
    tasks.set(taskId, { root, t0: Date.now(), text: '', lines: [`## ${time()} · ${mode === 'ask' ? 'Ask' : 'Build'}`, '', '**You:** ' + String(request || '').trim(), ''] });
  }

  function event(ev) {
    const t = ev && tasks.get(ev.taskId);
    if (!t) return;
    const who = ev.agent ? `${ev.agent}: ` : '';
    switch (ev.type) {
      case 'text': t.text += ev.delta || ''; return;
      case 'activity': flushText(t); t.lines.push(`- ${ev.kind === 'error' ? '**error** ' : ''}${who}${ev.message || ''}`); return;
      case 'subagent':
        flushText(t);
        if (ev.state === 'start') t.lines.push(`- **${ev.label || ev.role}** started${ev.step ? ': ' + ev.step : ''}`);
        else if (ev.state === 'skipped') t.lines.push(`- **${ev.label || ev.role}** skipped: ${ev.reason || ''}`);
        else t.lines.push(`- **${ev.label || ev.role}** done${ev.seconds != null ? ` (${ev.seconds} s)` : ''}${ev.summary ? ': ' + String(ev.summary).replace(/\s+/g, ' ').slice(0, 300) : ''}`);
        return;
      case 'plan': flushText(t); t.lines.push('- plan: ' + (ev.steps || []).map((s) => `[${s.done ? 'x' : ' '}] ${s.text}`).join(' · ')); return;
      case 'file-done': flushText(t); t.lines.push(ev.ok ? `- changed \`${ev.path}\` (+${ev.added || 0} −${ev.removed || 0})` : `- **error** edit of \`${ev.path}\` failed: ${ev.error || ''}`); return;
      case 'command-request': flushText(t); t.lines.push('- wants to run: `' + ev.command + '`'); return;
      case 'error': flushText(t); t.lines.push('- **error** ' + (ev.message || '')); return;
      case 'done': {
        flushText(t);
        tasks.delete(ev.taskId);
        t.lines.push('', `**Result** (${Math.round((Date.now() - t.t0) / 1000)} s): ${String(ev.summary || '').trim()}`, '', '---', '');
        write(t);
        return;
      }
      default:
    }
  }

  function write(t) {
    try {
      const dir = path.join(t.root, '.local-coder');
      fs.mkdirSync(dir, { recursive: true });
      const d = new Date();
      const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const file = path.join(dir, `chat-${day}.md`);
      const head = fs.existsSync(file) ? '' : `# Local Coder chat ${day}\n\n`;
      fs.appendFileSync(file, head + t.lines.join('\n') + '\n');
    } catch (_) { /* a log must never break a task */ }
  }

  return { start, event, _tasks: tasks };
}

module.exports = { createChatLog };
