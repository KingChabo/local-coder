# Renderer smoke checklist (manual)

Plain browser with mock: `python3 -m http.server 8765 --bind 127.0.0.1` in the project root, open
http://127.0.0.1:8765/renderer/index.html (mock-api.js installs a fake window.api).
In the real app (Electron, file://) the same list applies with the real backend.

- [ ] Starts without console errors; welcome screen shows Open Folder + recent projects
- [ ] Open a project: tree appears, folders expand lazily, click opens a tab, Ctrl+S clears the dirty dot
- [ ] Ctrl+P quick open (fuzzy), Ctrl+B sidebar, Ctrl+` bottom panel, Ctrl+L focus chat, Ctrl+I focus chat with selection
- [ ] .gd file has GDScript highlighting (keywords, $Node, %Unique, @export, # comments)
- [ ] Chat: Enter sends, Shift+Enter newline, @ mention popup, active-file/selection chips, Stop button while running
- [ ] Agent run: file tab opens, status bar "AI is editing path", tree row pulses with AI badge, green added lines, red struck-through removed zones, blinking caret
- [ ] After file-done: "+a -r [Accept file] [Reject file]" bar, per-hunk Accept/Reject bars, "N files changed" list in chat
- [ ] Accept/Reject (hunk, file, all) reloads the file from disk and clears decorations
- [ ] Command approval card: Run / Skip, output streams
- [ ] "Restore checkpoint" appears after a turn that changed files and asks for confirmation
- [ ] AI Activity tab logs events; clicking a path opens the file
- [ ] Autocomplete: ghost text appears after typing, Tab accepts, status bar shows latency, toggle works
- [ ] Terminal: + creates more terminals, typing works, resize refits
- [ ] Git panel: branch, Staged/Changes, stage/unstage, click opens diff tab, commit; "not a git repo" state
- [ ] Search panel: text search (Aa / regex), max 200 results, Build index shows progress
- [ ] Settings: dropdowns/free text, Save persists, health dots + reasons, llama.cpp server status
- [ ] Splitters resize and sizes survive a reload
- [ ] Errors always show a toast with the reason
