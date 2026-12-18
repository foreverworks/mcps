#!/usr/bin/env bash
# Starts a built image target and proves it does what its stage exists for.
# One source of truth: ci.yml (every pull request) and image.yml (before a
# publish) both call this, with the image they just built loaded into Docker.
#
#   .github/scripts/image-start-check.sh <target> <image>
#
# <target> is a stage of the Dockerfile: image, printer, anafspv, devices or rag.
# Every target must start the server entrypoint (`docker run -i <image> bnr`,
# over stdio) and answer MCP's `initialize` and `tools/list`, which every server
# does with no credentials; the stages that add programs also run each of them.
set -euo pipefail

target="${1:?usage: image-start-check.sh <image|printer|anafspv|devices|rag> <image>}"
image="${2:?usage: image-start-check.sh <image|printer|anafspv|devices|rag> <image>}"

# Runs a program of the image in place of its entrypoint.
run() {
  local program="$1"
  shift
  echo "+ $program $*"
  docker run --rm --entrypoint "$program" "$image" "$@"
}

# Starts the bnr server (it needs nothing besides Node) over stdio, asks it to
# initialize and list its tools, and fails unless both answer.
start_server() {
  local out
  echo "+ docker run -i $image bnr  (initialize, tools/list)"
  out="$(
    {
      printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"image-start-check","version":"0"}}}'
      printf '%s\n' '{"jsonrpc":"2.0","method":"notifications/initialized"}'
      printf '%s\n' '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
      # Stdin stays open until both answers are in: a closed stdin ends the server.
      sleep 5
    } | timeout 30 docker run --rm -i "$image" bnr 2>/dev/null || true
  )"
  grep -q '"serverInfo"' <<<"$out" || {
    echo "The server did not answer initialize. Output was:" >&2
    echo "$out" >&2
    return 1
  }
  grep -q '"tools":\[{"name"' <<<"$out" || {
    echo "The server did not answer tools/list. Output was:" >&2
    echo "$out" >&2
    return 1
  }
  echo "The server started and listed its tools."
}

# Starts the rag extractor sidecar (`rag-extractor`, the rag package's second entry point) from the image, and
# fails unless /healthz answers and /tools, asked with the token, lists the parsers it found.
start_extractor() {
  local dir id out
  dir="$(mktemp -d)"
  printf 'check-token\n' >"$dir/token"
  chmod 0644 "$dir/token"
  echo "+ docker run -d $image rag-extractor  (healthz, tools)"
  id="$(docker run -d --rm -e RAG_EXTRACT_PORT=8081 -e RAG_EXTRACT_HOST=0.0.0.0 -e RAG_EXTRACT_TOKEN_FILE=/run/extract-token -v "$dir/token:/run/extract-token:ro" "$image" rag-extractor)"
  out=""
  for _ in $(seq 1 20); do
    out="$(docker exec "$id" node -e 'fetch("http://127.0.0.1:8081/tools",{headers:{authorization:"Bearer check-token"}}).then(async(r)=>{if(!r.ok)process.exit(1);console.log(await r.text())}).catch(()=>process.exit(1))' 2>/dev/null || true)"
    [ -n "$out" ] && break
    sleep 1
  done
  docker stop "$id" >/dev/null 2>&1 || true
  rm -rf "$dir"
  grep -q '"pdftotext"' <<<"$out" || {
    echo "The extractor did not answer /tools. Output was:" >&2
    echo "$out" >&2
    return 1
  }
  echo "The extractor started and listed its tools."
}

start_server

case "$target" in
  image) ;;
  printer)
    run pdftoppm -v
    run pdfinfo -v
    ;;
  anafspv)
    run java -version
    ;;
  devices)
    run ssh -V
    run incus --version
    run jq --version
    run bash --version
    run setsid --version
    run awk -W version
    run tar --version
    run unzip -v
    # run_flow runs Maestro on the broker: its Java runtime and the program itself, which prints its version.
    run java -version
    # With its analytics off, as the broker runs it: a check must not report to Maestro's vendor either.
    echo "+ maestro --version"
    docker run --rm -e MAESTRO_CLI_NO_ANALYTICS=true -e MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true --entrypoint maestro "$image" --version
    ;;
  rag)
    start_extractor
    run pdftotext -v
    run ocrmypdf --version
    run tesseract --version
    run pandoc --version
    # The language data the server asks for must be installed, not only the program.
    langs="$(docker run --rm --entrypoint tesseract "$image" --list-langs)"
    for lang in eng ron osd; do
      grep -qx "$lang" <<<"$langs" || {
        echo "tesseract has no $lang data. Languages were:" >&2
        echo "$langs" >&2
        exit 1
      }
    done
    ;;
  *)
    echo "Unknown target: $target" >&2
    exit 64
    ;;
esac
