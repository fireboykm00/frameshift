#!/bin/sh
# Verify or download the pinned Qualcomm CPU-compatible export. start.sh calls this automatically.
set -eu
cd "$(dirname -- "$0")"

revision=fe119b62b7cb27c3fa5fd3d992122f8e5a3a52c4
sha=bea98dff749104082449888501454b85a05ace135c89249599caec7ef2dace23
url="https://huggingface.co/qualcomm/Real-ESRGAN-General-x4v3/resolve/$revision/Real-ESRGAN-General-x4v3.onnx"
target=models/realesr-general-x4v3.onnx

if command -v sha256sum >/dev/null 2>&1; then
  set -- sha256sum
elif command -v shasum >/dev/null 2>&1; then
  set -- shasum -a 256
else
  printf 'Optional AI setup needs sha256sum or shasum.\n' >&2
  exit 1
fi

verify() {
  file=$1
  shift
  digest=$("$@" < "$file") || return 1
  [ "${digest%% *}" = "$sha" ]
}

if [ -f "$target" ] && verify "$target" "$@"; then
  printf 'Already installed and verified: %s\n' "$target"
  exit 0
fi
if ! command -v curl >/dev/null 2>&1; then
  printf 'Optional AI setup needs curl to download the model.\n' >&2
  exit 1
fi
if [ -d "$target" ]; then
  printf 'Cannot install: %s is a directory.\n' "$target" >&2
  exit 1
fi

mkdir -p models
tmp=$(mktemp models/.realesr-general-x4v3.XXXXXX.onnx)
trap 'rm -f "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
curl --disable --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
  --connect-timeout 10 --max-time 90 --retry 2 --output "$tmp" "$url"
if ! verify "$tmp" "$@"; then
  printf 'Model checksum mismatch; %s was not changed.\n' "$target" >&2
  exit 1
fi
# Same-directory rename so the launcher never sees a partial download.
mv -f "$tmp" "$target"
printf 'Installed and verified: %s\n' "$target"
