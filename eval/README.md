# Local coding-quality eval

Compares local Ollama models on (1) a deterministic HumanEval+ subset and (2) 8 Godot 4 GDScript tasks.
Greedy decoding (temperature 0, seed 0, num_ctx 8192, num_thread 6). Plain Python 3 + Godot headless, no pip.

    python3 eval/eval.py --model local-coder-reap          # full run, unloads model at the end
    python3 eval/eval.py --model local-coder-30b --suite gdscript --gd-ids health,pickup
    python3 eval/eval.py --compare eval/results/a.json eval/results/b.json

- HumanEval+: every 4th task (0,4,...,160 = 41 tasks) from `data/HumanEvalPlus.jsonl.gz` (EvalPlus v0.1.10, gitignored).
  Both the dataset's base `check()` and the EvalPlus plus-inputs (base+plus inputs, expected outputs from the
  canonical solution, float tolerance) are run; "plus" = passes everything. Subprocess `python3 -I`, 10 s timeout, temp dir.
- GDScript (`gdscript_tasks.py`): per task A) parse via `godot --headless --check-only --script`, B) behaviour test
  (SceneTree script with asserts), C) regex: required Godot 4 constructs, banned Godot 3 syntax. Pass = all applicable.
- Results: `results/<model>-<date>.json` (incl. raw responses), logs in `results/*.log`.
- Run one model at a time (CPU only); switch models by unloading first (the script does it on exit).
