#!/usr/bin/env python3
"""Local coding-quality eval: HumanEval+ subset (every 4th task) + GDScript/Godot 4 tasks, against Ollama.
Usage: python3 eval.py --model local-coder-reap [--suite humaneval|gdscript|all] [--limit N] [--he-ids 0,4] [--gd-ids health,pickup]
       python3 eval.py --compare results/a.json results/b.json
"""
import argparse, gzip, json, os, pickle, re, shutil, subprocess, sys, tempfile, time, urllib.request, datetime

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
OLLAMA = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434")
GODOT = os.path.expanduser("~/.local/bin/godot")
DATA = os.path.join(HERE, "data", "HumanEvalPlus.jsonl.gz")
HE_SYSTEM = "You are an expert Python programmer. Return only the complete function in one ```python block."
GD_SYSTEM = "You are an expert Godot 4 GDScript programmer. Return only the complete file in one ```gdscript block."
OPTS = {"num_thread": 6, "num_ctx": 8192, "temperature": 0, "seed": 0, "num_predict": 2048}

def http(path, body, timeout=1800):
    req = urllib.request.Request(OLLAMA + path, json.dumps(body).encode(), {"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)

def unload(model):
    try: http("/api/generate", {"model": model, "keep_alive": 0}, 120)
    except Exception as e: print("unload failed", e)

def chat(model, system, user):
    t = time.time()
    r = http("/api/chat", {"model": model, "stream": False, "keep_alive": "10m", "options": OPTS,
                           "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}]})
    return r["message"]["content"], r.get("eval_count", 0), r.get("eval_duration", 0), time.time() - t

def extract(text, langs):
    blocks = re.findall(r"```([A-Za-z0-9_+-]*)[ \t]*\n(.*?)```", text, re.S)
    pref = [b for l, b in blocks if l.lower() in langs]
    if pref: return max(pref, key=len)
    if blocks: return max((b for _, b in blocks), key=len)
    m = re.search(r"```[A-Za-z0-9_+-]*[ \t]*\n(.*)", text, re.S)  # unterminated block
    return m.group(1) if m else text

# ---------------- HumanEval+ ----------------
RUNNER = r'''
import sys, pickle, copy, math, json
mode, src_path, out_path = sys.argv[1:4]
payload = pickle.load(open(src_path, "rb"))
ns = {}
exec(payload["code"], ns)
fn = ns[payload["entry"]]
if mode == "ref":
    outs = []
    for a in payload["inputs"]:
        outs.append(fn(*copy.deepcopy(a)))
    pickle.dump(outs, open(out_path, "wb")); sys.exit(0)
def close(a, b, atol):
    if isinstance(a, bool) or isinstance(b, bool): return a == b
    if isinstance(b, float) or isinstance(a, float):
        try: return math.isclose(a, b, rel_tol=1e-6, abs_tol=max(atol, 1e-6)) if atol else a == b or math.isclose(a, b, rel_tol=1e-9, abs_tol=1e-9)
        except Exception: return False
    if isinstance(b, (list, tuple)) and isinstance(a, (list, tuple)):
        return type(a) == type(b) and len(a) == len(b) and all(close(x, y, atol) for x, y in zip(a, b))
    return a == b and type(a) == type(b)
exp = pickle.load(open(payload["exp"], "rb"))
for i, (a, e) in enumerate(zip(payload["inputs"], exp)):
    got = fn(*copy.deepcopy(a))
    if not close(got, e, payload["atol"]):
        print("MISMATCH input#%d: %r -> %r (expected %r)" % (i, str(a)[:80], str(got)[:80], str(e)[:80])); sys.exit(1)
print("OK")
'''

def run_py(mode, payload, out_path, timeout=10):
    d = tempfile.mkdtemp(prefix="he_")
    try:
        open(os.path.join(d, "runner.py"), "w").write(RUNNER)
        pickle.dump(payload, open(os.path.join(d, "p.pkl"), "wb"))
        p = subprocess.run(["python3", "-I", "runner.py", mode, "p.pkl", out_path], cwd=d, capture_output=True, text=True, timeout=timeout)
        return p.returncode == 0, (p.stdout + p.stderr).strip().splitlines()[-1:] or [""]
    except subprocess.TimeoutExpired:
        return False, ["TIMEOUT"]
    finally:
        shutil.rmtree(d, ignore_errors=True)

def load_he():
    return [json.loads(l) for l in gzip.open(DATA, "rt")]

def he_check(task, completion):
    """Runs BOTH the base `check()` test and the EvalPlus plus-inputs (expected outputs from canonical solution)."""
    code = extract(completion, ("python", "py"))
    if f"def {task['entry_point']}" not in code:  # model returned body only
        code = task["prompt"] + code
    else:  # keep imports/helpers from the prompt header
        hdr = "\n".join(l for l in task["prompt"].splitlines() if l.startswith(("import ", "from ")))
        code = hdr + "\n" + code
    d = tempfile.mkdtemp(prefix="heb_")
    try:  # base tests via dataset's check()
        prog = code + "\n\n" + task["test"] + f"\n\ncheck({task['entry_point']})\n"
        open(os.path.join(d, "t.py"), "w").write(prog)
        try:
            p = subprocess.run(["python3", "-I", "t.py"], cwd=d, capture_output=True, text=True, timeout=10)
            base_ok, msg = p.returncode == 0, (p.stderr.strip().splitlines() or [""])[-1]
        except subprocess.TimeoutExpired:
            base_ok, msg = False, "TIMEOUT"
        plus_ok, pmsg = False, "skipped (base failed)"
        if base_ok:
            exp_path = os.path.join(d, "exp.pkl")
            inputs = task["base_input"] + task["plus_input"]
            ok, m = run_py("ref", {"code": task["prompt"] + task["canonical_solution"], "entry": task["entry_point"], "inputs": inputs}, exp_path, 60)
            if not ok: plus_ok, pmsg = False, "ref-failed " + m[0]
            else:
                plus_ok, m = run_py("cand", {"code": code, "entry": task["entry_point"], "inputs": inputs, "exp": exp_path, "atol": task["atol"] or 0}, "-", 10)
                pmsg = m[0]
        return base_ok, plus_ok, (msg if not base_ok else pmsg)
    finally:
        shutil.rmtree(d, ignore_errors=True)

# ---------------- GDScript ----------------
def godot(proj, args, timeout=60):
    try:
        p = subprocess.run([GODOT, "--headless", "--path", proj] + args, capture_output=True, text=True, timeout=timeout, cwd=proj)
        return p.stdout + p.stderr
    except subprocess.TimeoutExpired:
        return "TIMEOUT"

def gd_check(task, completion):
    import gdscript_tasks as G
    code = extract(completion, ("gdscript", "gd"))
    res = {"parse": False, "syntax": False, "behavior": None, "notes": []}
    for pat, name in G.BANNED:
        if re.search(pat, code, re.M): res["notes"].append("banned: " + name)
    for pat in task["must"]:
        if not re.search(pat, code, re.M): res["notes"].append("missing: " + pat)
    res["syntax"] = not res["notes"]
    d = tempfile.mkdtemp(prefix="gd_")
    try:
        open(os.path.join(d, "project.godot"), "w").write('config_version=5\n[application]\nconfig/name="eval"\n')
        open(os.path.join(d, "cand.gd"), "w").write(code)
        out = godot(d, ["--check-only", "--script", "res://cand.gd"])
        res["parse"] = not re.search(r"SCRIPT ERROR|Parse Error|Failed to load|TIMEOUT", out)
        if not res["parse"]:
            res["notes"].append("parse: " + next((l.strip() for l in out.splitlines() if "Error" in l), out[:120]))
        elif task.get("test"):
            open(os.path.join(d, "test.gd"), "w").write(task["test"])
            out = godot(d, ["--script", "res://test.gd"], 60)
            m = re.search(r"EVAL_RESULT (PASS|FAIL.*)", out)
            res["behavior"] = bool(m and m.group(1) == "PASS")
            if not res["behavior"]:
                res["notes"].append("behavior: " + (m.group(1) if m else "no result: " + " | ".join(l for l in out.splitlines() if "ERROR" in l)[:200]))
        res["pass"] = res["parse"] and res["syntax"] and res["behavior"] is not False
    finally:
        shutil.rmtree(d, ignore_errors=True)
    return res

# ---------------- main ----------------
def run(args):
    import gdscript_tasks as G
    model = args.model
    out = {"model": model, "date": datetime.date.today().isoformat(), "options": OPTS, "humaneval": [], "gdscript": []}
    toks = []; t0 = time.time()
    def track(n, dur, wall, label):
        if dur: toks.append((n, dur))
        print(f"  [{label}] {n} tok, {n/(dur/1e9) if dur else 0:.1f} tok/s, {wall:.0f}s", flush=True)
    if args.suite in ("humaneval", "all"):
        ids = [int(x) for x in args.he_ids.split(",")] if args.he_ids else list(range(0, 164, 4))
        if args.limit: ids = ids[:args.limit]
        tasks = load_he()
        for i in ids:
            t = tasks[i]; print(f"HumanEval/{i} {t['entry_point']}", flush=True)
            txt, n, dur, wall = chat(model, HE_SYSTEM, t["prompt"]); track(n, dur, wall, "gen")
            b, p, msg = he_check(t, txt)
            print(f"  base={'PASS' if b else 'FAIL'} plus={'PASS' if p else 'FAIL'} {msg if not p else ''}", flush=True)
            out["humaneval"].append({"id": f"HumanEval/{i}", "base": b, "plus": p, "msg": msg, "tokens": n, "response": txt})
    if args.suite in ("gdscript", "all"):
        ids = args.gd_ids.split(",") if args.gd_ids else [t["id"] for t in G.TASKS]
        for t in G.TASKS:
            if t["id"] not in ids: continue
            print(f"GD {t['id']}", flush=True)
            txt, n, dur, wall = chat(model, GD_SYSTEM, t["prompt"] + G.SUFFIX); track(n, dur, wall, "gen")
            r = gd_check(t, txt); r.update(id=t["id"], tokens=n, response=txt)
            print(f"  parse={r['parse']} syntax={r['syntax']} behavior={r['behavior']} {r['notes']}", flush=True)
            out["gdscript"].append(r)
    out["wall_seconds"] = round(time.time() - t0, 1)
    tn = sum(a for a, _ in toks); td = sum(b for _, b in toks)
    out["mean_tok_s"] = round(tn / (td / 1e9), 2) if td else 0
    he = out["humaneval"]; gd = out["gdscript"]
    out["summary"] = {
        "he_n": len(he), "he_base_pass": sum(x["base"] for x in he), "he_plus_pass": sum(x["plus"] for x in he),
        "he_failures": [x["id"] for x in he if not x["plus"]],
        "gd_n": len(gd), "gd_pass": sum(x["pass"] for x in gd), "gd_parse": sum(x["parse"] for x in gd),
        "gd_failures": {x["id"]: x["notes"] for x in gd if not x["pass"]}}
    path = os.path.join(HERE, "results", f"{model}-{out['date']}{args.tag}.json")
    json.dump(out, open(path, "w"), indent=1)
    print("saved", path); print(json.dumps(out["summary"], indent=1), "tok/s", out["mean_tok_s"], "wall", out["wall_seconds"])
    unload(model)

def compare(paths):
    rs = [json.load(open(p)) for p in paths]
    rows = [("metric",) + tuple(r["model"] for r in rs)]
    f = lambda k: tuple(k(r) for r in rs)
    rows += [("HumanEval base pass",) + f(lambda r: f"{r['summary']['he_base_pass']}/{r['summary']['he_n']}"),
             ("HumanEval+ pass@1",) + f(lambda r: f"{r['summary']['he_plus_pass']}/{r['summary']['he_n']}"),
             ("GDScript pass",) + f(lambda r: f"{r['summary']['gd_pass']}/{r['summary']['gd_n']}"),
             ("GDScript parse ok",) + f(lambda r: f"{r['summary']['gd_parse']}/{r['summary']['gd_n']}"),
             ("mean tok/s",) + f(lambda r: str(r["mean_tok_s"])),
             ("wall time (s)",) + f(lambda r: str(r["wall_seconds"]))]
    w = [max(len(row[i]) for row in rows) for i in range(len(rows[0]))]
    for row in rows: print("  ".join(c.ljust(w[i]) for i, c in enumerate(row)))
    for r in rs:
        print(r["model"], "HE+ fails:", r["summary"]["he_failures"], "GD fails:", r["summary"]["gd_failures"])

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--model"); ap.add_argument("--suite", default="all")
    ap.add_argument("--limit", type=int, default=0); ap.add_argument("--he-ids", default=""); ap.add_argument("--gd-ids", default="")
    ap.add_argument("--tag", default=""); ap.add_argument("--compare", nargs="+")
    a = ap.parse_args()
    compare(a.compare) if a.compare else run(a)
