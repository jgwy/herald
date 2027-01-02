# Source from deployment scripts. The generated file is also a systemd EnvironmentFile.
instance_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
instance_settings=$(node "$instance_dir/instance.mjs") || exit 1
while IFS= read -r setting; do export "$setting"; done <<< "$instance_settings"
PREFIX="${HERALD_INSTANCE:-herald}"
