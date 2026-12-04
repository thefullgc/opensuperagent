#!/usr/bin/env bash
# Prepare the Linux bwrap CI job: AppArmor userns profile when that restriction
# is on, and a delegated cgroup the test user can write memory.max into.
# This script does not set kernel.apparmor_restrict_unprivileged_userns=0.
set -euo pipefail

install_apparmor_profile() {
  local sysctl=/proc/sys/kernel/apparmor_restrict_unprivileged_userns
  if [[ ! -f "$sysctl" ]]; then
    echo "apparmor userns sysctl is absent; the user-namespace trial decides"
    return 0
  fi
  local value
  value="$(cat "$sysctl")"
  echo "kernel.apparmor_restrict_unprivileged_userns=${value}"
  if [[ "$value" != "1" ]]; then
    return 0
  fi
  if ! command -v apparmor_parser >/dev/null 2>&1; then
    sudo apt-get update
    sudo apt-get install -y apparmor
  fi
  sudo tee /etc/apparmor.d/bwrap >/dev/null <<'EOF'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,

  include if exists <local/bwrap>
}
EOF
  sudo apparmor_parser -r /etc/apparmor.d/bwrap
}

probe_cgroup() {
  local root="$1"
  local dir="${root}/osa-ci-probe-$$"
  if ! mkdir "$dir" 2>/dev/null; then
    return 1
  fi
  if ! echo max > "${dir}/memory.max" 2>/dev/null; then
    rmdir "$dir" 2>/dev/null || true
    return 1
  fi
  if ! /bin/sh -c 'printf %s "$$" > "$0/cgroup.procs"' "$dir"; then
    rmdir "$dir" 2>/dev/null || true
    return 1
  fi
  rmdir "$dir"
}

setup_cgroup() {
  local cg_rel current parent
  cg_rel="$(awk -F: '$1==0 {print $3; exit}' /proc/self/cgroup)"
  current="/sys/fs/cgroup${cg_rel}"
  parent="$(dirname "$current")"
  echo "cgroup current=${current} parent=${parent}"
  if probe_cgroup "$parent"; then
    echo "cgroup parent ready: ${parent}"
    return 0
  fi
  echo "sibling probe failed; delegating ${parent}" >&2
  sudo mkdir -p "${parent}/init"
  if [[ -f "${parent}/cgroup.procs" ]]; then
    while read -r pid; do
      [[ -n "${pid}" ]] || continue
      echo "$pid" | sudo tee "${parent}/init/cgroup.procs" >/dev/null || true
    done < "${parent}/cgroup.procs"
  fi
  echo "+memory +cpu +pids" | sudo tee "${parent}/cgroup.subtree_control" >/dev/null || true
  sudo chown "$(id -u):$(id -g)" "$parent" || true
  if probe_cgroup "$parent"; then
    echo "cgroup parent ready after delegation: ${parent}"
    return 0
  fi
  sudo mkdir -p /sys/fs/cgroup/opensuperagent
  echo "+memory +cpu +pids" | sudo tee /sys/fs/cgroup/opensuperagent/cgroup.subtree_control >/dev/null || true
  sudo chown -R "$(id -u):$(id -g)" /sys/fs/cgroup/opensuperagent
  probe_cgroup /sys/fs/cgroup/opensuperagent
  echo "cgroup opensuperagent root ready"
}

install_apparmor_profile
setup_cgroup
