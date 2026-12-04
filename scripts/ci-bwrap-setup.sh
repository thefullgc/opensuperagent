#!/usr/bin/env bash
# Prepare the Linux bwrap CI job and optionally exec the test command inside
# a cgroup the backend can enter.
#
# Does not set kernel.apparmor_restrict_unprivileged_userns=0.
#
# GitHub-hosted runners place the job in a systemd service cgroup. Creating a
# sibling under system.slice, or turning on subtree_control by hand on that
# service cgroup, does not yield a usable domain: migration fails with EIO
# (cgroup.type becomes "domain invalid"). A transient scope with Delegate=yes
# and DelegateSubgroup=init is the layout systemd will actually delegate.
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
    echo "probe ${root}: cgroup.type=$(cat "${dir}/cgroup.type" 2>/dev/null || echo missing)" >&2
    rmdir "$dir" 2>/dev/null || true
    return 1
  fi
  if ! err="$(/bin/sh -c 'printf %s "$$" > "$0/cgroup.procs"' "$dir" 2>&1)"; then
    echo "probe ${root}: migrate failed: ${err}" >&2
    echo "probe ${root}: cgroup.type=$(cat "${dir}/cgroup.type" 2>/dev/null || echo missing)" >&2
    rmdir "$dir" 2>/dev/null || true
    return 1
  fi
  rmdir "$dir"
}

describe_cgroup() {
  local current parent
  current="$(self_cgroup_dir)"
  parent="$(dirname "${current}")"
  echo "cgroup current=${current}"
  echo "cgroup parent=${parent} type=$(cat "${parent}/cgroup.type" 2>/dev/null || echo missing) subtree=$(cat "${parent}/cgroup.subtree_control" 2>/dev/null || echo missing)"
  echo "cgroup self type=$(cat "${current}/cgroup.type" 2>/dev/null || echo missing) controllers=$(cat "${current}/cgroup.controllers" 2>/dev/null || echo missing) subtree=$(cat "${current}/cgroup.subtree_control" 2>/dev/null || echo missing)"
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

# Turn $1 into an inner node: processes live in $1/init, controllers are
# enabled on $1, and this user can create sibling leaves. Only safe when $1
# is already a delegated domain (a systemd scope with Delegate=yes). Doing
# this to the hosted service cgroup yields "domain invalid" children.
delegate_current() {
  local current="$1"
  local init="${current}/init"
  local available enable controller
  sudo mkdir -p "${init}"
  if ! drain_into "${current}" "${init}"; then
    echo "could not move every process out of ${current}" >&2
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
  local node
  for node in \
    "${current}" \
    "${current}/cgroup.procs" \
    "${current}/cgroup.subtree_control" \
    "${init}" \
    "${init}/cgroup.procs"
  do
    sudo chown "$(id -u):$(id -g)" "${node}" || true
  done
  echo "delegated ${current} (${enable}) leaf=$(self_cgroup_dir)"
}

# Run "$@" once this process can create a sibling cgroup and enter it.
# If the parent is already delegated, exec in place. Otherwise ask systemd
# for a transient scope and re-enter this script with --inside.
run_in_delegated_cgroup() {
  local current parent script
  current="$(self_cgroup_dir)"
  parent="$(dirname "${current}")"
  describe_cgroup
  if probe_cgroup "${parent}"; then
    echo "cgroup parent ready: ${parent}"
    exec "$@"
  fi
  if ! command -v systemd-run >/dev/null 2>&1; then
    echo "cgroup parent is not delegated and systemd-run is unavailable" >&2
    return 1
  fi
  script="$(readlink -f "$0")"
  echo "starting systemd scope Delegate=yes DelegateSubgroup=init" >&2
  # No --pipe: it cannot be combined with --scope. No sudo --preserve-env:
  # this sudo refuses it. PATH is passed explicitly so setup-node stays visible.
  # Stdio stays attached because systemd-run --scope runs the command itself.
  exec sudo systemd-run --scope --collect \
    -p Delegate=yes \
    -p DelegateSubgroup=init \
    -p MemoryAccounting=yes \
    -p CPUAccounting=yes \
    -p TasksAccounting=yes \
    --uid="$(id -u)" \
    --gid="$(id -g)" \
    --working-directory="${PWD}" \
    /usr/bin/env "PATH=${PATH}" "HOME=${HOME:-}" "USER=${USER:-}" "LOGNAME=${LOGNAME:-${USER:-}}" \
    /bin/bash "${script}" --inside -- "$@"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  if [[ "${1:-}" == "--inside" ]]; then
    shift
    if [[ "${1:-}" == "--" ]]; then
      shift
    fi
    describe_cgroup
    current="$(self_cgroup_dir)"
    parent="$(dirname "${current}")"
    if probe_cgroup "${parent}"; then
      echo "cgroup parent ready: ${parent}"
      exec "$@"
    fi
    # The scope itself is the delegation root. Its parent (system.slice) is
    # not writable. Move into a leaf and enable controllers here.
    echo "delegating scope ${current}" >&2
    delegate_current "${current}"
    describe_cgroup
    probe_cgroup "${current}"
    echo "cgroup scope ready: ${current}"
    exec "$@"
  fi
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
  describe_cgroup
  parent="$(dirname "$(self_cgroup_dir)")"
  if probe_cgroup "${parent}"; then
    echo "cgroup parent ready: ${parent}"
    exit 0
  fi
  echo "parent is not delegated; re-run with --exec" >&2
  exit 1
fi
