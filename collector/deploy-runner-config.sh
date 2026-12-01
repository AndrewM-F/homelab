#!/usr/bin/env bash
# Deploy collector/gitlab-runner.toml to the gitlab LXC without breaking the runners.
#
#   collector/deploy-runner-config.sh <lxc-vmid>          # from the Proxmox host
#   collector/deploy-runner-config.sh <lxc-vmid> --dry-run
#
# The committed file carries `<RUNNER_TOKEN_FROM_GITLAB>` placeholders on purpose, and deploying it
# verbatim overwrites the four real tokens. The runner then answers 403 Forbidden on every
# POST /api/v4/jobs/request, and every queued job sits there until someone notices: that happened on
# 2026-12-01 and cost a full nightly run.
#
# So this refuses to push a file that still holds a placeholder, lints the file inside the container
# before touching the live one, keeps a timestamped copy of what it replaces, and reloads gracefully
# (which does not disturb running jobs).
#
# After a token reset, patch the tokens into the live file on the box, not into git:
#
#   pct exec <vmid> -- vi /etc/gitlab-runner/config.toml
#   pct exec <vmid> -- systemctl reload gitlab-runner
set -euo pipefail
say() { printf '%s\n' "$*"; }

vmid=${1:?"usage: $0 <lxc-vmid> [--dry-run]"}
dry=false
case ${2:-} in
  '') ;;
  --dry-run) dry=true ;;
  *) say "usage: $0 <lxc-vmid> [--dry-run]"; exit 2 ;;
esac

source_file=$(cd "$(dirname "$0")" && pwd)/gitlab-runner.toml
target=/etc/gitlab-runner/config.toml
[ -f "$source_file" ] || { say "refusing: $source_file is missing"; exit 1; }

# The one check that matters: placeholders in the file that is about to become the live config.
if grep -q '<RUNNER_TOKEN_FROM_GITLAB>' "$source_file"; then
  say "refusing: $source_file still holds runner token placeholders."
  say "  Deploying it would overwrite the four real tokens and the runners would answer 403"
  say "  on every job request. Patch the tokens into the live file on the box instead:"
  say "    pct exec $vmid -- vi $target"
  exit 1
fi

# Lint inside the container, against the file as it would arrive, before replacing the live one.
staged="/tmp/gitlab-runner.toml.$$"
pct push "$vmid" "$source_file" "$staged"
if ! pct exec "$vmid" -- gitlab-runner lint --config "$staged" >/dev/null; then
  pct exec "$vmid" -- rm -f "$staged"
  say "refusing: gitlab-runner lint rejected $source_file"
  exit 1
fi

if [ "$dry" = true ]; then
  pct exec "$vmid" -- rm -f "$staged"
  say "dry run: $source_file lints clean and carries real tokens; nothing replaced"
  exit 0
fi

stamp=$(date -u +%Y%m%dT%H%M%SZ)
pct exec "$vmid" -- bash -c "cp -a '$target' '$target.$stamp' && mv '$staged' '$target' && chmod 0600 '$target'"
pct exec "$vmid" -- systemctl reload gitlab-runner
say "deployed to $vmid; previous config kept at $target.$stamp"
say "check: pct exec $vmid -- journalctl -u gitlab-runner -n 20 | grep -E '403|ERROR'"
