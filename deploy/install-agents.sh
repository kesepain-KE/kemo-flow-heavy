#!/bin/sh
set -eu
cd "$(/usr/bin/dirname "$0")"
exec ./runtime/node ./tools/install-agents.mjs
