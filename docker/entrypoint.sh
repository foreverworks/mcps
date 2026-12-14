#!/bin/sh
# Starts one MCP server in the container. The server is named by the first
# argument or, without one, by MCP_SERVER, and must be a folder of /app/servers
# that has been built. It runs from its own folder, as `node dist/index.js` does
# everywhere else. Whatever follows the name goes to the server, and so does
# everything when the first argument starts with `-` (`--health`).
#
# `rag-extractor` is the rag server's extractor sidecar, the same package's second
# entry point (dist/extractor.js): run it from the `rag` image, which has the parsers.
#
# Two names are not servers: `relay`, the relay (packages/mcp-relay) that
# stands in, on a client's machine, for a server that runs on another, and
# `oauth-testbed`, a test authorization server and whoami server for trying
# OAuth sign-in (packages/oauth-testbed; `oauth-testbed issuer` or `whoami`).
#
#   docker run --env MCP_SERVER=bnr <image>
#   docker run <image> bnr
#   docker run --env MCP_SERVER=relay <image>
#
# exit-on-signal.mjs makes `docker stop` end the server at once; see there.
set -eu

apps=/app/servers
relay=/app/packages/mcp-relay
testbed=/app/packages/oauth-testbed

available() {
  {
    for dir in "$apps"/*/; do
      [ -f "${dir}dist/index.js" ] && basename "$dir"
    done
    [ -f "$apps/rag/dist/extractor.js" ] && echo rag-extractor
    [ -f "$relay/dist/index.js" ] && echo relay
    [ -f "$testbed/dist/index.js" ] && echo oauth-testbed
  } | tr '\n' ' '
}

case "${1:-}" in
  -* | "") name="${MCP_SERVER:-}" ;;
  *)
    name="$1"
    shift
    ;;
esac

if [ -z "$name" ]; then
  echo "Name the server to run, with MCP_SERVER or as the first argument. Available: $(available)" >&2
  exit 64
fi

# A name is a folder of servers/ (or the relay) and nothing else: no path, no dot.
found=
dir=
entry=index.js
case "$name" in
  *[!a-z0-9-]* | -*) ;;
  rag-extractor)
    if [ -f "$apps/rag/dist/extractor.js" ]; then
      found=yes
      dir="$apps/rag"
      entry=extractor.js
    fi
    ;;
  relay)
    if [ -f "$relay/dist/index.js" ]; then
      found=yes
      dir="$relay"
    fi
    ;;
  oauth-testbed)
    if [ -f "$testbed/dist/index.js" ]; then
      found=yes
      dir="$testbed"
    fi
    ;;
  *)
    if [ -f "$apps/$name/dist/index.js" ]; then
      found=yes
      dir="$apps/$name"
    fi
    ;;
esac
if [ -z "$found" ]; then
  echo "No server named \"$name\". Available: $(available)" >&2
  exit 64
fi

cd "$dir"
exec node --import /usr/local/lib/mcp/exit-on-signal.mjs "dist/$entry" "$@"
