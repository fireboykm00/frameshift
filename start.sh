#!/bin/sh
set -eu
cd "$(dirname -- "$0")"

usage() {
  printf 'Usage: sh start.sh\nInstalls FrameShift dependencies and the verified AI Zoom model, then starts the local app.\nSee INSTALLATION.md for system prerequisites.\n'
}

case ${1:-} in
  --ai) shift ;;  # Kept for older instructions; setup is automatic now.
  -h|--help)
    usage
    exit 0
    ;;
esac
if [ "$#" -ne 0 ]; then
  usage >&2
  exit 2
fi

if ! command -v uv >/dev/null 2>&1; then
  printf 'FrameShift needs uv. See INSTALLATION.md.\n' >&2
  exit 1
fi

if [ -f package.json ]; then
  for tool in node pnpm; do
    if ! command -v "$tool" >/dev/null 2>&1; then
      printf 'FrameShift needs %s. See INSTALLATION.md.\n' "$tool" >&2
      exit 1
    fi
  done
  if ! node -e 'const [major,minor]=process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 18) ? 0 : 1)'; then
    printf 'FrameShift needs Node.js 22.18 or newer.\n' >&2
    exit 1
  fi
  case $(pnpm --version) in
    12.*) ;;
    *) printf 'FrameShift needs pnpm 12. See INSTALLATION.md.\n' >&2; exit 1 ;;
  esac
  pnpm install --frozen-lockfile
  pnpm --filter @frameshift/ui build
elif [ ! -f ui/dist/index.html ]; then
  printf 'FrameShift UI is missing. Extract the complete archive before launching.\n' >&2
  exit 1
fi

if ! "${FRAMESHIFT_FFMPEG:-ffmpeg}" -hide_banner -encoders 2>/dev/null | grep -Eq '[[:space:]]libx264[[:space:]]'; then
  printf 'FFmpeg with libx264 is needed for H.264 recording. See INSTALLATION.md.\n' >&2
fi

set -- --with-requirements specs/requirements.txt
model_ready=0
if [ -n "${FRAMESHIFT_MODEL:-}" ]; then
  if [ -r "$FRAMESHIFT_MODEL" ] && [ -f "$FRAMESHIFT_MODEL" ]; then
    model_ready=1
  else
    printf 'FRAMESHIFT_MODEL is not a readable file; AI Zoom will be unavailable.\n' >&2
  fi
elif sh setup-ai.sh; then
  model_ready=1
else
  printf 'Could not install the verified model; starting without AI Zoom. See INSTALLATION.md.\n' >&2
fi

if [ "$model_ready" -eq 1 ]; then
  if uv run --no-project --python 3.12 "$@" --with-requirements specs/requirements-ai.txt \
    python -c 'from onnxruntime import get_available_providers; assert "CPUExecutionProvider" in get_available_providers()'; then
    set -- "$@" --with-requirements specs/requirements-ai.txt
  else
    printf 'Could not prepare the ONNX CPU runtime; starting without AI Zoom. See INSTALLATION.md.\n' >&2
  fi
fi

port=${PORT:-8000}
printf '\nOpen FrameShift at http://127.0.0.1:%s\nPress Ctrl+C to stop.\n\n' "$port"
exec uv run --no-project --python 3.12 "$@" \
  python -m uvicorn app.main:app --app-dir backend --host 127.0.0.1 --port "$port" --no-access-log
