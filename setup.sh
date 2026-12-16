#!/bin/sh
set -eu
cd -- "$(dirname -- "$0")"
root=$(pwd -P)
export UV_CACHE_DIR="$root/.cache/uv"
export UV_PYTHON_CACHE_DIR="$root/.cache/python-downloads"
export UV_PYTHON_INSTALL_DIR="$root/.cache/python"
export UV_PROJECT_ENVIRONMENT="$root/.venv"
uv --no-config sync --locked --python 3.12
exec .venv/bin/python -I -B transcribe.py --download
