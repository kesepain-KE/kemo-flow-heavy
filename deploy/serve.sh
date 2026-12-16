#!/bin/sh
set -eu
cd "$(/usr/bin/dirname "$0")"
exec ./bin/kemo serve --repo-root . --config config/kemo.toml "$@"
