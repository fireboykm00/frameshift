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
"$python" -m pytest -q backend/tests
FRAMESHIFT_PYTHON="$python" node tests/smoke.ts