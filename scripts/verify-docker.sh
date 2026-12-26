#!/usr/bin/env bash
set -euo pipefail

image=${1:?Usage: verify-docker.sh IMAGE}
version=$(node -p "require('./package.json').version")
[[ "$(docker run --rm "$image" --version)" == "opensuperagent $version" ]]

container=$(docker run -d -p 127.0.0.1::7420 "$image")
cleanup() {
  if [[ $? != 0 ]]; then docker logs "$container" >&2; fi
  docker rm -fv "$container" >/dev/null
}
trap cleanup EXIT

# Probe the published port so a container listening only on loopback fails CI.
url="http://$(docker port "$container" 7420/tcp)"
curl -fsS --retry 15 --retry-delay 1 --retry-connrefused --retry-all-errors \
  --max-time 3 "$url/health" | node -e '
    const health = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    console.log(health);
    if (!health.ok || !health.web) process.exit(1);
  '
curl -fsS --max-time 5 "$url/" | grep 'id="root"'
