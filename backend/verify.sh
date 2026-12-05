#!/bin/sh
set -eu
cd "$(dirname -- "$0")/.."
if [ -n "${FRAMESHIFT_PYTHON:-}" ]; then
  "$FRAMESHIFT_PYTHON" -m pytest -q backend/tests
  exec node tests/smoke.ts
fi
set -- --with-requirements specs/requirements.txt
if [ -n "${FRAMESHIFT_TEST_ONNX:-}" ]; then
  set -- "$@" --with-requirements specs/requirements-ai.txt
fi
exec uv run --no-project --python 3.12 "$@" sh -c '
  python -m pytest -q backend/tests && FRAMESHIFT_PYTHON="$(command -v python)" node tests/smoke.ts
'