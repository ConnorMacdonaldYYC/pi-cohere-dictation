#!/bin/sh
# Exercise the real pinned backend without using the microphone.
set -eu
cd -- "$(dirname -- "$0")/.."
work=$(mktemp -d "${TMPDIR:-/tmp}/pi-cohere-smoke.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
phrase='This is a local dictation test. Please add the meeting notes to the project plan.'
say -v Samantha -o "$work/speech.aiff" "$phrase"
ffmpeg -hide_banner -loglevel error -i "$work/speech.aiff" -vn -ac 1 -ar 16000 -c:a pcm_s16le "$work/speech.wav"
result=$(HF_ENDPOINT=http://127.0.0.1:1 .venv/bin/python -I -B transcribe.py --audio "$work/speech.wav")
.venv/bin/python -I -B -c 'import json, sys; actual = json.loads(sys.argv[1])["text"]; print(actual); sys.exit(0 if actual == sys.argv[2] else "Unexpected transcript")' "$result" "$phrase"
