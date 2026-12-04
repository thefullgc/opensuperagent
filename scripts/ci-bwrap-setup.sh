#!/usr/bin/env bash
# Prepare the Linux bwrap CI job.
# Loads the AppArmor userns profile when that restriction is on, and makes a
# delegated cgroup the test process can actually enter.
# Does not set kernel.apparmor_restrict_unprivileged_userns=0.
#
# Hosted runners place the job in a systemd service cgroup (for example
# system.slice/hosted-compute-agent.service). Migrating into a sibling under
# system.slice, or into /sys/fs/cgroup/opensuperagent, returns EIO. Delegation
# has to happen inside the job cgroup: move every process into a leaf, enable
# controllers on the now-empty parent, then run the tests from that leaf.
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

self_cgroup_dir() {
  local rel
  rel="$(awk -F: '$1==0 {print $3; exit}' /proc/self/cgroup)"
  printf '%s\n' "/sys/fs/cgroup${rel}"
}

# Same migration the bwrap backend uses: the shell moves itself, then exits.
probe_cgroup() {
  local root="$1"
  local dir="${root}/osa-ci-probe-$$"
  local err
  if ! err="$(mkdir "$dir" 2>&1)"; then
    echo "probe ${root}: mkdir failed: ${err}" >&2
    return 1
  fi
  if ! err="$(echo max > "${dir}/memory.max" 2>&1)"; then
    echo "probe ${root}: memory.max failed: ${err}" >&2
    rmdir "$dir" 2>/dev/null || true
    return 1
  fi
  if ! err="$(/bin/sh -c 'printf %s "$$" > "$0/cgroup.procs"' "$dir" 2>&1)"; then
    echo "probe ${root}: migrate failed: ${err}" >&2
    rmdir "$dir" 2>/dev/null || true
    return 1
  fi
  rmdir "$dir"
}

# cgroup.procs is a cgroupfs file: st_size stays 0 even when it lists pids.
cgroup_procs_empty() {
  [[ -z "$(cat "$1/cgroup.procs")" ]]
}

drain_into() {
  local src="$1"
  local dest="$2"
  local round pid
  for round in 1 2 3 4 5 6 7 8; do
    if cgroup_procs_empty "${src}"; then
      return 0
    fi
    while read -r pid; do
      [[ -n "${pid}" ]] || continue
      echo "${pid}" | sudo tee "${dest}/cgroup.procs" >/dev/null || true
    done < "${src}/cgroup.procs"
  done
  cgroup_procs_empty "${src}"
}

# Enable controllers on $1 after it has no member processes.
delegate_current() {
  local current="$1"
  local init="${current}/init"
  local available enable controller
  sudo mkdir -p "${init}"
  if ! drain_into "${current}" "${init}"; then
    echo "could not move every process out of ${current}" >&2
    echo "remaining:" >&2
    cat "${current}/cgroup.procs" >&2 || true
    return 1
  fi
  available="$(cat "${current}/cgroup.controllers" 2>/dev/null || true)"
  enable=""
  for controller in memory cpu pids; do
    if [[ " ${available} " == *" ${controller} "* ]]; then
      enable+="+${controller} "
    fi
  done
  if [[ "${enable}" != *"+memory"* ]]; then
    echo "memory is not delegable from ${current} (controllers: ${available:-none})" >&2
    return 1
  fi
  if ! printf '%s\n' "${enable}" | sudo tee "${current}/cgroup.subtree_control" >/dev/null; then
    echo "failed to enable controllers on ${current}: ${enable}" >&2
    return 1
  fi
  sudo chown "$(id -u):$(id -g)" "${current}"
  echo "delegated ${current} (${enable}) leaf=$(self_cgroup_dir)"
}

run_in_delegated_cgroup() {
  local current parent
  current="$(self_cgroup_dir)"
  parent="$(dirname "${current}")"
  echo "cgroup current=${current} parent=${parent}"
  if probe_cgroup "${parent}"; then
    echo "cgroup parent ready: ${parent}"
    exec "$@"
  fi
  echo "parent is not a usable delegation root; delegating ${current}" >&2
  if delegate_current "${current}" && probe_cgroup "${current}"; then
    echo "cgroup self-delegated: ${current}"
    exec "$@"
  fi
  if ! command -v systemd-run >/dev/null 2>&1; then
    echo "cgroup delegation failed and systemd-run is unavailable" >&2
    return 1
  fi
  echo "cgroup fs delegation failed; retrying under systemd-run --scope Delegate=yes" >&2
  # systemd-run --scope executes in this environment and moves the command
  # into a scope whose parent has controllers. Do not pass --wait: some
  # systemd builds reject it together with --scope, and --scope already
  # waits for the command.
  exec sudo --preserve-env systemd-run --scope --collect --pipe --quiet \
    -p Delegate=yes \
    -p MemoryAccounting=yes \
    --uid="$(id -u)" \
    --gid="$(id -g)" \
    --working-directory="${PWD}" \
    "$@"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  install_apparmor_profile
  if [[ "${1:-}" == "--exec" ]]; then
    shift
    if [[ "${1:-}" == "--" ]]; then
      shift
    fi
    if [[ "$#" -eq 0 ]]; then
      echo "ci-bwrap-setup.sh --exec requires a command" >&2
      exit 2
    fi
    run_in_delegated_cgroup "$@"
  fi
  # Without --exec, only prepare the hierarchy for this process's parent
  # when it is already delegated. Hosted runners must use --exec so the
  # tests are the process that sits in the new leaf.
  current="$(self_cgroup_dir)"
  parent="$(dirname "${current}")"
  echo "cgroup current=${current} parent=${parent}"
  if probe_cgroup "${parent}"; then
    echo "cgroup parent ready: ${parent}"
    exit 0
  fi
  echo "parent is not delegated; re-run with --exec so tests start in the leaf" >&2
  exit 1
fi
