#!/usr/bin/env bash
set -euo pipefail
exec bash "$(dirname "$0")/../ci-smoke-package.sh" "${1:?pass artifact directory}" --preview
