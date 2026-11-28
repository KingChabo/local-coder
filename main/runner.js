'use strict';
// Run button backend: find out how a project / file is started, run it in its own pty terminal, stop it.
// createRunner({ getRoot, settings, terminals, send, env?, pathDirs? }) -> { detect, run, stop, list, setProjectCommand, getProjectCommand }
// See ARCHITECTURE.md "v0.3 Run anything". Never installs anything: a missing toolchain yields available:false + installHint.
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');

const TOOL_CACHE_MS = 15000;
const ENTRY_DIR_SKIP = new Set(['node_modules', '.git', '.godot', '.venv', 'venv', '__pycache__', 'target', 'build', 'dist']);

// ---------------------------------------------------------------- install hints (Ubuntu), shown only, never executed

const RUSTUP = "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh";
const HINTS = {
  python3: 'sudo apt install python3',
  node: 'sudo apt install nodejs npm',
  npm: 'sudo apt install npm',
  deno: 'curl -fsSL https://deno.land/install.sh | sh',
  bun: 'curl -fsSL https://bun.sh/install | bash',
  npx: 'sudo apt install npm',
  bash: 'sudo apt install bash',
  gcc: 'sudo apt install build-essential',
  'g++': 'sudo apt install build-essential',
  make: 'sudo apt install build-essential',
  cmake: 'sudo apt install cmake',
  cargo: RUSTUP,
  rustc: RUSTUP,
  go: 'sudo apt install golang-go',
  java: 'sudo apt install default-jdk',
  javac: 'sudo apt install default-jdk',
  mvn: 'sudo apt install maven',
  gradle: 'sudo apt install gradle',
  dotnet: 'sudo apt install dotnet-sdk-8.0',
  'dotnet-script': 'dotnet tool install -g dotnet-script (needs: sudo apt install dotnet-sdk-8.0)',
  kotlinc: 'sudo snap install kotlin --classic',
  ruby: 'sudo apt install ruby-full',
  php: 'sudo apt install php-cli',
  perl: 'sudo apt install perl',
  lua: 'sudo apt install lua5.4',
  dart: 'sudo snap install dart --classic',
  swift: 'see https://www.swift.org/install/linux/ (swiftly)',
  zig: 'sudo snap install zig --classic --beta',
  runghc: 'sudo apt install ghc',
  elixir: 'sudo apt install elixir',
  Rscript: 'sudo apt install r-base',
  julia: 'curl -fsSL https://install.julialang.org | sh',
  scala: 'sudo apt install scala',
  nim: 'curl https://nim-lang.org/choosenim/init.sh -sSf | sh',
  crystal: 'sudo snap install crystal --classic',
  ocaml: 'sudo apt install ocaml',
  gfortran: 'sudo apt install gfortran',
  'xdg-open': 'sudo apt install xdg-utils',
  godot: 'download Godot 4 from https://godotengine.org/download/linux and put it at ~/.local/bin/godot',
};

// ---------------------------------------------------------------- helpers

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`; // shell quote
const extOf = (rel) => path.extname(rel).toLowerCase();

function isFile(p) { try { return fs.statSync(p).isFile(); } catch (_) { return false; } }
function isExec(p) { try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch (_) { return false; } }
function read(p) { try { return fs.readFileSync(p, 'utf8'); } catch (_) { return ''; } }
function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return null; } }

function freePort(start = 8000) {
  return new Promise((resolve) => {
    const tryPort = (port, left) => {
      const srv = net.createServer();
      srv.once('error', () => (left > 0 ? tryPort(port + 1, left - 1) : resolve(port)));
      srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(port)));
    };
    tryPort(start, 200);
  });
}

function createRunner({ getRoot, settings, terminals, send, env, pathDirs } = {}) {
  const baseEnv = () => env || process.env;
  const runs = new Map(); // runId -> info
  let nextRun = 1;
  const toolCache = new Map(); // bin -> { at, path|null }

  const getSettings = () => (settings && typeof settings.get === 'function' ? settings.get() : {});
  const emit = (ev) => { if (send) { try { send('run:event', ev); } catch (_) { /* UI gone */ } } };

  // ------------------------------------------------------------ toolchain lookup (cached PATH scan)

  function searchDirs() {
    if (pathDirs) return pathDirs;
    const home = os.homedir();
    const dirs = String(baseEnv().PATH || '').split(path.delimiter).filter(Boolean);
    for (const d of [path.join(home, '.local', 'bin'), path.join(home, '.cargo', 'bin'), path.join(home, '.deno', 'bin'), path.join(home, '.bun', 'bin'), '/usr/local/bin', '/usr/bin', '/bin']) {
      if (!dirs.includes(d)) dirs.push(d);
    }
    return dirs;
  }

  /** Absolute path of a program or null. */
  function which(bin) {
    const now = Date.now();
    const c = toolCache.get(bin);
    if (c && now - c.at < TOOL_CACHE_MS) return c.path;
    let found = null;
    if (bin === 'godot') {
      const gp = getSettings().godotPath;
      if (gp && isExec(gp)) found = gp;
    }
    if (!found) {
      for (const d of searchDirs()) {
        const p = path.join(d, bin);
        if (isExec(p)) { found = p; break; }
      }
    }
    toolCache.set(bin, { at: now, path: found });
    return found;
  }

  // ------------------------------------------------------------ saved project command

  const runJsonPath = (root) => path.join(root, '.localcoder', 'run.json');

  function getProjectCommand() {
    const root = getRoot();
    if (!root) return null;
    const j = readJson(runJsonPath(root));
    return j && typeof j.command === 'string' && j.command.trim() ? j.command.trim() : null;
  }

  function setProjectCommand(command) {
    const root = getRoot();
    if (!root) throw new Error('No project is open.');
    const file = runJsonPath(root);
    const cmd = command == null ? '' : String(command).trim();
    if (!cmd) {
      try { fs.unlinkSync(file); } catch (_) { /* nothing saved */ }
      try { fs.rmdirSync(path.dirname(file)); } catch (_) { /* not empty or gone */ }
      return null;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ command: cmd }, null, 2) + '\n');
    return cmd;
  }

  // ------------------------------------------------------------ plan construction

  /** tmp build dir for compiled languages (never inside the project). Stable per project+file. */
  const buildDir = (root, key) => path.join(os.tmpdir(), 'lc-run', crypto.createHash('sha1').update(root + '\0' + key).digest('hex').slice(0, 10));

  function mkPlan(root, { id, label, command, cwd, kind, needs = [], gui = false }) {
    const plan = { id, label, command, cwd: cwd || root, kind, available: true, gui: !!gui };
    for (const bin of needs) {
      if (!which(bin)) {
        plan.available = false;
        plan.missing = bin;
        plan.installHint = HINTS[bin] || `install ${bin}`;
        break;
      }
    }
    return plan;
  }

  const mkdirCmd = (d) => `mkdir -p ${q(d)}`;

  /** File-level plan by extension; null when the extension is unknown. `serve` = { port } for html. */
  function filePlan(root, rel, extra = {}) {
    const ext = extOf(rel);
    const abs = path.join(root, rel);
    const f = q(rel);
    const dir = buildDir(root, rel);
    const exe = path.join(dir, 'prog');
    const base = path.basename(rel);
    const id = 'file:' + rel;
    const P = (label, command, needs, gui = false) => mkPlan(root, { id, label, command, kind: 'file', needs, gui });
    const compiled = (label, compile, needs) => P(label, `${mkdirCmd(dir)} && ${compile} && ${q(exe)}`, needs);
    switch (ext) {
      case '.py': {
        const venv = path.join(root, '.venv', 'bin', 'python');
        if (isExec(venv)) return mkPlan(root, { id, label: `.venv/bin/python ${rel}`, command: `${q(venv)} ${f}`, kind: 'file' });
        return P(`python3 ${rel}`, `python3 ${f}`, ['python3']);
      }
      case '.js': case '.mjs': case '.cjs': return P(`node ${rel}`, `node ${f}`, ['node']);
      case '.ts': case '.tsx': case '.mts': {
        if (which('deno')) return P(`deno run ${rel}`, `deno run -A ${f}`, ['deno']);
        if (which('bun')) return P(`bun ${rel}`, `bun run ${f}`, ['bun']);
        if (which('npx')) return P(`npx tsx ${rel}`, `npx --yes tsx ${f}`, ['npx']);
        return P(`deno run ${rel}`, `deno run -A ${f}`, ['deno']);
      }
      case '.sh': case '.bash': return P(`bash ${rel}`, `bash ${f}`, ['bash']);
      case '.c': return compiled(`gcc ${rel}`, `gcc -O2 -o ${q(exe)} ${f} -lm`, ['gcc']);
      case '.cpp': case '.cc': case '.cxx': return compiled(`g++ ${rel}`, `g++ -std=c++20 -O2 -o ${q(exe)} ${f}`, ['g++']);
      case '.rs': return compiled(`rustc ${rel}`, `rustc -O -o ${q(exe)} ${f}`, ['rustc']);
      case '.go': return P(`go run ${rel}`, `go run ${f}`, ['go']);
      case '.java': return P(`java ${rel}`, `java ${f}`, ['java', 'javac']);
      case '.kt': return P(`kotlinc ${rel}`, `${mkdirCmd(dir)} && kotlinc ${f} -include-runtime -d ${q(exe + '.jar')} && java -jar ${q(exe + '.jar')}`, ['kotlinc', 'java']);
      case '.cs': return P(`dotnet-script ${rel}`, `dotnet-script ${f}`, ['dotnet-script']);
      case '.rb': return P(`ruby ${rel}`, `ruby ${f}`, ['ruby']);
      case '.php': return P(`php ${rel}`, `php ${f}`, ['php']);
      case '.pl': return P(`perl ${rel}`, `perl ${f}`, ['perl']);
      case '.lua': return P(`lua ${rel}`, `lua ${f}`, ['lua']);
      case '.dart': return P(`dart run ${rel}`, `dart run ${f}`, ['dart']);
      case '.swift': return P(`swift ${rel}`, `swift ${f}`, ['swift']);
      case '.zig': return P(`zig run ${rel}`, `zig run ${f}`, ['zig']);
      case '.hs': return P(`runghc ${rel}`, `runghc ${f}`, ['runghc']);
      case '.ex': case '.exs': return P(`elixir ${rel}`, `elixir ${f}`, ['elixir']);
      case '.r': return P(`Rscript ${rel}`, `Rscript ${f}`, ['Rscript']);
      case '.jl': return P(`julia ${rel}`, `julia ${f}`, ['julia']);
      case '.scala': return P(`scala ${rel}`, `scala ${f}`, ['scala']);
      case '.nim': return P(`nim r ${rel}`, `nim r ${f}`, ['nim']);
      case '.cr': return P(`crystal ${rel}`, `crystal run ${f}`, ['crystal']);
      case '.ml': return P(`ocaml ${rel}`, `ocaml ${f}`, ['ocaml']);
      case '.f90': case '.f95': case '.f': return compiled(`gfortran ${rel}`, `gfortran -O2 -o ${q(exe)} ${f}`, ['gfortran']);
      case '.html': case '.htm': {
        const port = extra.port || 8000;
        const dirRel = path.dirname(rel);
        const url = `http://127.0.0.1:${port}/${path.basename(rel)}`;
        return mkPlan(root, {
          id, label: `open ${base} in browser`, kind: 'file', gui: true, needs: ['python3', 'xdg-open'],
          cwd: path.join(root, dirRel),
          command: serveCommand(port, url),
        });
      }
      case '.gd': {
        // a GDScript file runs through its Godot project
        let d = path.dirname(abs);
        while (d.startsWith(root)) {
          if (isFile(path.join(d, 'project.godot'))) return godotPlan(root, d, id, 'file');
          if (d === root) break;
          d = path.dirname(d);
        }
        return null;
      }
      default: return null;
    }
  }

  function serveCommand(port, url) {
    return `(sleep 0.7; xdg-open ${q(url)} >/dev/null 2>&1) & python3 -m http.server ${port} --bind 127.0.0.1`;
  }

  function godotPlan(root, dir, id, kind) {
    const gp = getSettings().godotPath;
    const bin = which('godot') || gp || 'godot';
    const rel = path.relative(root, dir);
    return mkPlan(root, { id, label: rel ? `Godot game (${rel})` : 'Godot game', command: `${q(bin)} --path ${q(dir === root ? '.' : dir)}`, cwd: root, kind, needs: ['godot'], gui: true });
  }

  function cmakeExecutables(text) {
    const out = [];
    const re = /add_executable\s*\(\s*([A-Za-z0-9_.+-]+)/gi;
    let m;
    while ((m = re.exec(text))) if (!/^\$\{/.test(m[1])) out.push(m[1]);
    return out;
  }

  /** Entry-point file at the project root (single files in many languages). */
  function entryFile(root) {
    let names;
    try { names = fs.readdirSync(root).filter((n) => isFile(path.join(root, n))); } catch (_) { return null; }
    const known = names.filter((n) => filePlanExt(n));
    const stem = (n) => path.basename(n, path.extname(n)).toLowerCase();
    for (const s of ['main', 'index', 'app', 'program', 'run', 'start']) {
      const hit = known.find((n) => stem(n) === s && !['.html', '.htm'].includes(extOf(n)));
      if (hit) return hit;
    }
    const code = known.filter((n) => !['.html', '.htm', '.gd'].includes(extOf(n)));
    return code.length === 1 ? code[0] : null;
  }
  const FILE_EXTS = new Set(['.py', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.sh', '.bash', '.c', '.cpp', '.cc', '.cxx', '.rs', '.go', '.java', '.kt', '.cs', '.rb', '.php', '.pl', '.lua', '.dart', '.swift', '.zig', '.hs', '.ex', '.exs', '.r', '.jl', '.scala', '.nim', '.cr', '.ml', '.f90', '.f95', '.f', '.html', '.htm', '.gd']);
  const filePlanExt = (n) => FILE_EXTS.has(extOf(n));

  function findGodotDir(root) {
    if (isFile(path.join(root, 'project.godot'))) return root;
    // a project.godot one level down (e.g. repo/game/project.godot)
    try {
      for (const e of fs.readdirSync(root, { withFileTypes: true })) {
        if (e.isDirectory() && !ENTRY_DIR_SKIP.has(e.name) && !e.name.startsWith('.') && isFile(path.join(root, e.name, 'project.godot'))) return path.join(root, e.name);
      }
    } catch (_) { /* unreadable */ }
    return null;
  }

  // ------------------------------------------------------------ detect

  async function detect(relFile) {
    const root = getRoot();
    if (!root) return [];
    const plans = [];
    const push = (p) => { if (p && !plans.some((x) => x.id === p.id)) plans.push(p); };
    const has = (n) => fs.existsSync(path.join(root, n));

    // 1. saved command
    const saved = getProjectCommand();
    if (saved) push({ id: 'saved', label: saved.length > 48 ? saved.slice(0, 47) + '…' : saved, command: saved, cwd: root, kind: 'project', available: true, gui: false });

    // 2. project level
    const gd = findGodotDir(root);
    if (gd) push(godotPlan(root, gd, 'project:godot', 'project'));

    const pkg = has('package.json') ? readJson(path.join(root, 'package.json')) : null;
    if (pkg) {
      const scripts = (pkg.scripts && typeof pkg.scripts === 'object') ? pkg.scripts : {};
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      const web = deps.vite || deps.next || deps['react-scripts'] || deps.nuxt || deps['@sveltejs/kit'] || deps.astro;
      const hint = web ? ' (web dev server, open the URL it prints)' : '';
      if (scripts.dev) push(mkPlan(root, { id: 'project:npm-dev', label: 'npm run dev' + hint, command: 'npm run dev', kind: 'project', needs: ['npm'], gui: !!web }));
      if (scripts.start) push(mkPlan(root, { id: 'project:npm-start', label: 'npm start' + hint, command: 'npm start', kind: 'project', needs: ['npm'], gui: !!web }));
      if (!scripts.dev && !scripts.start && typeof pkg.main === 'string' && isFile(path.join(root, pkg.main))) {
        push(mkPlan(root, { id: 'project:node-main', label: `node ${pkg.main}`, command: `node ${q(pkg.main)}`, kind: 'project', needs: ['node'] }));
      }
    }
    if (has('Cargo.toml')) push(mkPlan(root, { id: 'project:cargo', label: 'cargo run', command: 'cargo run', kind: 'project', needs: ['cargo'] }));
    if (has('go.mod')) push(mkPlan(root, { id: 'project:go', label: 'go run .', command: 'go run .', kind: 'project', needs: ['go'] }));
    if (has('CMakeLists.txt')) {
      const d = buildDir(root, 'cmake');
      const exes = cmakeExecutables(read(path.join(root, 'CMakeLists.txt')));
      const build = `${mkdirCmd(d)} && cmake -S . -B ${q(d)} && cmake --build ${q(d)}`;
      const command = exes.length ? `${build} && ${q(path.join(d, exes[0]))}` : build;
      push(mkPlan(root, { id: 'project:cmake', label: exes.length ? `cmake build + run ${exes[0]}` : 'cmake build', command, kind: 'project', needs: ['cmake', 'make'] }));
    }
    const mk = ['Makefile', 'makefile', 'GNUmakefile'].find(has);
    if (mk) {
      const hasRun = /^run\s*:/m.test(read(path.join(root, mk)));
      push(mkPlan(root, { id: 'project:make', label: hasRun ? 'make run' : 'make', command: hasRun ? 'make run' : 'make', kind: 'project', needs: ['make'] }));
    }
    if (has('pom.xml')) push(mkPlan(root, { id: 'project:maven', label: 'mvn compile exec:java', command: 'mvn -q compile exec:java', kind: 'project', needs: ['mvn'] }));
    if (has('build.gradle') || has('build.gradle.kts')) {
      const wrapper = isExec(path.join(root, 'gradlew'));
      push(mkPlan(root, { id: 'project:gradle', label: 'gradle run', command: wrapper ? './gradlew run' : 'gradle run', kind: 'project', needs: wrapper ? [] : ['gradle'] }));
    }
    let csproj = null;
    try { csproj = fs.readdirSync(root).find((n) => /\.(cs|fs|vb)proj$/i.test(n) || /\.sln$/i.test(n)); } catch (_) { /* unreadable */ }
    if (csproj) push(mkPlan(root, { id: 'project:dotnet', label: 'dotnet run', command: 'dotnet run', kind: 'project', needs: ['dotnet'] }));

    const pyEntry = ['main.py', 'app.py', '__main__.py'].find((n) => isFile(path.join(root, n)));
    if (pyEntry) {
      const fp = filePlan(root, pyEntry);
      push({ ...fp, id: 'project:python', kind: 'project' });
    }
    if (isFile(path.join(root, 'index.html'))) {
      const port = await freePort(8000);
      const url = `http://127.0.0.1:${port}/`;
      push(mkPlan(root, { id: 'project:static', label: 'open index.html in browser', command: serveCommand(port, url), kind: 'project', needs: ['python3', 'xdg-open'], gui: true }));
    }
    if (!plans.some((p) => p.kind === 'project' && p.id !== 'saved')) {
      const entry = entryFile(root);
      if (entry) {
        const fp = filePlan(root, entry, { port: entry.endsWith('.html') ? await freePort(8000) : undefined });
        if (fp) push({ ...fp, id: 'project:entry', kind: 'project' });
      }
    }

    // 3. current file
    if (relFile) {
      const rel = String(relFile).replace(/\\/g, '/').replace(/^\.\//, '');
      const abs = path.resolve(root, rel);
      if (abs.startsWith(root + path.sep) && FILE_EXTS.has(extOf(rel))) {
        const fp = filePlan(root, rel, { port: /\.html?$/i.test(rel) ? await freePort(8000) : undefined });
        if (fp) push(fp);
      }
    }
    return plans;
  }

  // ------------------------------------------------------------ run / stop / list

  async function run(arg) {
    const root = getRoot();
    if (!root) throw new Error('No project is open.');
    let plan;
    if (arg && typeof arg === 'object') {
      const command = String(arg.command || '').trim();
      if (!command) throw new Error('Empty command.');
      let cwd = root;
      if (arg.cwd) {
        cwd = path.resolve(root, String(arg.cwd));
        if (cwd !== root && !cwd.startsWith(root + path.sep)) throw new Error('cwd must be inside the project.');
      }
      plan = { id: 'custom', label: command.length > 48 ? command.slice(0, 47) + '…' : command, command, cwd, kind: 'project', available: true };
    } else {
      const id = String(arg || '');
      const relFile = id.startsWith('file:') ? id.slice(5) : undefined;
      const all = await detect(relFile);
      plan = all.find((p) => p.id === id) || (id === '' ? all.find((p) => p.available) : null);
      if (!plan) throw new Error(`Unknown run plan: ${id || '(none)'}`);
      if (!plan.available) throw new Error(`${plan.missing} is not installed. ${plan.installHint || ''}`.trim());
    }
    const runId = nextRun++;
    const info = { runId, label: plan.label, command: plan.command, state: 'running', code: null, startedAt: Date.now(), termId: null, stopped: false };
    const title = '▶ ' + plan.label;
    const onExit = (code) => {
      info.state = 'exited';
      info.code = code;
      const line = info.stopped ? 'stopped' : `exited with code ${code}`;
      try { if (send) send('term:data', info.termId, `\r\n\x1b[2m[process ${line}]\x1b[0m\r\n`); } catch (_) { /* UI gone */ }
      emit({ type: 'exited', runId, termId: info.termId, label: plan.label, title, code, stopped: info.stopped });
    };
    const runEnv = { ...baseEnv() }; // GUI programs inherit DISPLAY / WAYLAND_DISPLAY from the app
    info.termId = terminals.spawn({ file: 'bash', args: ['-lc', plan.command], cwd: plan.cwd || root, env: runEnv, onExit });
    runs.set(runId, info);
    // keep the list short: forget old finished runs
    const done = [...runs.values()].filter((r) => r.state === 'exited');
    for (const r of done.slice(0, Math.max(0, done.length - 20))) runs.delete(r.runId);
    emit({ type: 'started', runId, termId: info.termId, label: plan.label, title, command: plan.command, code: null });
    return { runId, termId: info.termId };
  }

  function stop(runId) {
    const info = runs.get(Number(runId));
    if (!info || info.state !== 'running') return false;
    info.stopped = true;
    return terminals.stop ? terminals.stop(info.termId) : (terminals.kill(info.termId), true);
  }

  function stopAll() { for (const r of runs.values()) if (r.state === 'running') stop(r.runId); }

  function list() {
    return [...runs.values()].map((r) => ({ runId: r.runId, label: r.label, command: r.command, state: r.state, code: r.code, startedAt: r.startedAt, termId: r.termId }));
  }

  return { detect, run, stop, stopAll, list, setProjectCommand, getProjectCommand };
}

module.exports = { createRunner, HINTS };
