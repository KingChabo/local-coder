#!/usr/bin/env bash
# Creates the Ollama models Local Coder uses.
# The main models get a plain ChatML template WITHOUT Ollama's qwen3-coder parser:
# that parser swallows the <tool_call> XML, and the app needs the raw text to stream edits live.
set -euo pipefail
cd "$(dirname "$0")"

need() { ollama list | awk '{print $1}' | grep -qx "$1"; }

for m in qwen2.5-coder:1.5b nomic-embed-text:latest; do
  need "$m" || ollama pull "$m"
done

make_raw() { # name, source (ollama tag or .gguf path)
  local name=$1 src=$2 from
  if [[ $src == *.gguf ]]; then from=$(readlink -f "$src"); else from=$(ollama show "$src" --modelfile | awk '/^FROM /{print $2; exit}'); fi
  {
    echo "FROM $from"
    printf 'TEMPLATE """%s\n"""\n' "$(cat ollama/template.txt)"
    printf 'PARAMETER stop <|im_start|>\nPARAMETER stop <|im_end|>\nPARAMETER stop <|endoftext|>\n'
    printf 'PARAMETER repeat_penalty 1.05\nPARAMETER top_k 20\nPARAMETER top_p 0.8\nPARAMETER temperature 0.2\n'
  } > "ollama/Modelfile.$name"
  ollama create "$name" -f "ollama/Modelfile.$name"
}

if [[ -f models/reap25b-Q4_K_M.gguf ]] || need local-coder-reap:latest; then
  need local-coder-reap:latest || make_raw local-coder-reap models/reap25b-Q4_K_M.gguf
else
  echo "REAP model missing. Download (15 GB):"
  echo "  curl -L -o models/reap25b-Q4_K_M.gguf https://huggingface.co/bartowski/cerebras_Qwen3-Coder-REAP-25B-A3B-GGUF/resolve/main/cerebras_Qwen3-Coder-REAP-25B-A3B-Q4_K_M.gguf"
fi
ollama list
