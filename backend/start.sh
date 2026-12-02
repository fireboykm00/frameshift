#!/bin/sh
set -eu
cd "$(dirname -- "$0")/.."
if [ -n "${FRAMESHIFT_PYTHON:-}" ]; then
  python=$FRAMESHIFT_PYTHON
elif [ -x .venv/bin/python ]; then
  python=.venv/bin/python
else
  python=python3
fi
exec "$python" -m uvicorn app.main:app --app-dir backend --host 127.0.0.1 --port "${PORT:-8000}"