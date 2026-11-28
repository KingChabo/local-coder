#!/usr/bin/env python3
"""Benchmark Ollama models: time-to-first-token and tokens/s for FIM and chat."""
import json, sys, time, urllib.request

URL = "http://127.0.0.1:11434"

def stream(path, body):
    req = urllib.request.Request(URL + path, json.dumps(body).encode(), {"Content-Type": "application/json"})
    t0 = time.time(); ttft = None; final = None
    with urllib.request.urlopen(req, timeout=600) as r:
        for line in r:
            d = json.loads(line)
            piece = d.get("response") or d.get("message", {}).get("content", "")
            if piece and ttft is None:
                ttft = time.time() - t0
            if d.get("done"):
                final = d
    tps = final["eval_count"] / (final["eval_duration"] / 1e9)
    pps = final.get("prompt_eval_count", 0) / max(final.get("prompt_eval_duration", 1) / 1e9, 1e-9)
    return ttft, tps, pps, final.get("prompt_eval_count", 0), final["eval_count"]

PREFIX = "extends CharacterBody3D\n\n@export var speed := 5.0\n\nfunc _physics_process(delta: float) -> void:\n\tvar input := Input.get_vector(\"left\", \"right\", \"up\", \"down\")\n\t"
SUFFIX = "\n\tmove_and_slide()\n"
CHAT = "Write a Python function that parses a CSV file of (name, score) rows and returns the top 3 names by score. Include a short docstring."

def run(model, threads=None, fim=True):
    opts = {"temperature": 0, "num_ctx": 4096}
    if threads: opts["num_thread"] = threads
    # warm-up / load
    stream("/api/generate", {"model": model, "prompt": "hi", "options": {**opts, "num_predict": 1}, "keep_alive": "30m"})
    out = {"model": model, "threads": threads}
    if fim:
        r = [stream("/api/generate", {"model": model, "prompt": PREFIX, "suffix": SUFFIX, "raw": False,
                    "options": {**opts, "num_predict": 48}, "keep_alive": "30m"}) for _ in range(3)]
        out["fim_ttft_ms"] = round(min(x[0] for x in r) * 1000)
        out["fim_tps"] = round(max(x[1] for x in r), 1)
    t, tps, pps, pn, en = stream("/api/chat", {"model": model, "messages": [{"role": "user", "content": CHAT}],
                                 "options": {**opts, "num_predict": 200}, "keep_alive": "30m"})
    out.update(chat_ttft_ms=round(t * 1000), chat_tps=round(tps, 1), prompt_tps=round(pps, 1))
    print(json.dumps(out), flush=True)
    return out

if __name__ == "__main__":
    threads = int(sys.argv[2]) if len(sys.argv) > 2 else None
    run(sys.argv[1], threads, fim="embed" not in sys.argv[1])
