#!/usr/bin/env bash
# Compatibility entrypoint for manual updates and CI from a full checkout.
set -eu
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec bash "$script_dir/../plugins/account-pool-balanced/scripts/upgrade-pool.sh" "$@"
