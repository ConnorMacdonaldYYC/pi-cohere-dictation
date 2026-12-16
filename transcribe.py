#!/usr/bin/env python3
"""Download the pinned public checkpoint, or transcribe a local WAV offline."""

import argparse
import contextlib
import json
import os
from pathlib import Path
import sys

MODEL = "mlx-community/cohere-transcribe-2.0-8bit"
REVISION = "062c60e1cbad7fdb2591235b569fb8ba6b709f8b"
HF_HOME = Path(__file__).resolve().parent / ".cache" / "huggingface"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--download", action="store_true", help="Download the pinned model, without using a token")
    action.add_argument("--audio", type=Path, help="Transcribe this local WAV without network access")
    parser.add_argument("--language", default="auto",
                        choices="auto ar de el en es fr it ja ko nl pl pt vi zh".split())
    args = parser.parse_args()

    os.environ.update(
        HF_HOME=str(HF_HOME),
        HF_HUB_CACHE=str(HF_HOME / "hub"),
        HF_XET_CACHE=str(HF_HOME / "xet"),
        HF_HUB_DISABLE_TELEMETRY="1",
        HF_HUB_DISABLE_IMPLICIT_TOKEN="1",
        HF_HUB_OFFLINE="0" if args.download else "1",
    )

    from huggingface_hub import snapshot_download
    from huggingface_hub.errors import LocalEntryNotFoundError

    try:
        with contextlib.redirect_stdout(sys.stderr):
            snapshot = snapshot_download(
                repo_id=MODEL, revision=REVISION, token=False,
                local_files_only=not args.download,
                allow_patterns=["*.json", "*.safetensors", "*.jinja"],
            )
            if args.download:
                print(f"Cached {MODEL}@{REVISION}\n{snapshot}", file=sys.stderr)
                return 0

            from mlx_audio.stt import load

            model = load(Path(snapshot), strict=True)
            result = model.generate(str(args.audio), language=args.language,
                                    transcript_mode="clean", word_timestamps=False)
        print(json.dumps({"text": result.text.strip()}, ensure_ascii=False))
        return 0
    except LocalEntryNotFoundError:
        print("Model not cached. Run ./setup.sh in the cohere-dictation extension directory.", file=sys.stderr)
        return 1
    except Exception as exc:
        print(f"{type(exc).__name__}: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
