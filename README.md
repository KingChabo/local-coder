# Local Coder

A fully offline, Cursor-like code editor with a built-in coding AI that runs on your own PC (CPU is enough).
Electron + Monaco + xterm, models via [Ollama](https://ollama.com) (optional llama.cpp backend).

![Live view: the AI's edits replayed line by line](docs/screenshots/live-view.png)

| Home | Live view (dark) | Setup check |
|---|---|---|
| ![Home](docs/screenshots/home.png) | ![Live view, dark theme](docs/screenshots/live-view-dark.png) | ![Setup check](docs/screenshots/setup-check.png) |

<sub>Screenshots from a demo project with synthetic AI events.</sub>

**Features**
- Editor with tabs, file tree, syntax colours for every language Monaco knows (+ GDScript), terminal, Git panel
- AI chat and agent mode: reads, writes and edits files with tools; every change is shown live as a green/red diff
  and can be kept or discarded per change, per file, or rolled back to a checkpoint
- **Live view**: watch the AI type code character by character across all files of a task
- **Team mode**: planner → one fresh-context helper per step (one at a time) → reviewer; keeps the model's context short and fast
- Ghost-text autocomplete (FIM), project search by meaning (embeddings), problem checks for many languages
  (Godot headless run, Python, JS/TS, C/C++, Rust, Go, Java, shell …)
- **Run** button that detects the project type (Godot, npm, cargo, go, CMake/Make, Maven/Gradle, dotnet, Python, static web, single files)
- Commands the AI wants to run always need your approval (or an allow-list you control)

**Quick start**
```bash
npm install
./setup-models.sh        # pulls/creates the Ollama models (see the script for sizes)
./local-coder.sh [project-dir]
./install-launcher.sh    # optional: desktop entry + `local-coder` command
```
Tested on Linux with Ollama, Electron 45, Node 22+. Architecture and contracts: [ARCHITECTURE.md](ARCHITECTURE.md).
German user guide: [ANLEITUNG.md](ANLEITUNG.md).

**Tests**: `npm test` (unit), `node scripts/e2e.js` (end-to-end under `xvfb-run`, needs the models).
