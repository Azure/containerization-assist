#!/usr/bin/env bash
# Start one image on a random loopback port and check the seeded HTML.
set -euo pipefail

case "${1:-}" in
  eshop) image=pilot857/eshop:3bf1454; port=5106; ready=/ ;;
  petclinic) image=pilot857/petclinic:72f5a82; port=8080; ready=/owners/find ;;
  *) echo "Usage: bash check.sh {eshop|petclinic}" >&2; exit 2 ;;
esac

work=$(mktemp -d)
container=''
cleanup() {
  if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null; fi
  rm -f "$work/response"
  rmdir "$work"
}
trap cleanup EXIT
container=$(docker run --pull=never --detach --cap-drop=ALL --security-opt=no-new-privileges \
  --publish "127.0.0.1::$port" "$image")
base="http://$(docker port "$container" "$port/tcp")"
if ! curl --retry 30 --retry-all-errors --retry-delay 1 --max-time 5 -fsS "$base$ready" -o /dev/null; then
  docker logs "$container" >&2
  exit 1
fi

check_page() {
  local path=$1 status marker
  shift
  status=$(curl --max-time 10 -sS -o "$work/response" -w '%{http_code}' "$base$path")
  echo "GET $path: HTTP $status"
  [[ "$status" == 200 ]]
  for marker in "$@"; do grep -F -- "$marker" "$work/response"; done
}

if [[ "$1" == eshop ]]; then
  check_page / '.NET Bot Black Sweatshirt' 'Prism White T-Shirt'
else
  check_page '/owners?lastName=Davis' 'href="/owners/2">Betty Davis' 'href="/owners/4">Harold Davis'
  check_page /owners/2 'Betty Davis' '638 Cardinal Ave.' 'Basil'
fi
