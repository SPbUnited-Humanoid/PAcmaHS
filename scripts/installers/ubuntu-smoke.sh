#!/usr/bin/env bash
# Run only in the disposable Ubuntu container created by ci-smoke-package.sh.
set -euo pipefail
[[ -e /.dockerenv && -f /tmp/pacmahs.deb ]] || { echo 'Expected the isolated DEB test container.' >&2; exit 1; }
if [[ $EUID -eq 0 ]]; then
    [[ $(dpkg-deb -f /tmp/pacmahs.deb Architecture) == amd64 ]] || { echo 'Expected an amd64 DEB.' >&2; exit 1; }
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq
    apt-get install -y --no-install-recommends /tmp/pacmahs.deb
    apt-get install -y --no-install-recommends dbus-x11 xvfb xauth xdotool
    useradd --create-home smoke
    exec runuser -u smoke -- dbus-run-session -- xvfb-run -a bash "$0"
fi

for notice in licenses/cyclonedds-LICENSE licenses/cyclonedds-NOTICE.md \
    third-party/Booster-LICENSE.txt third-party/NUSim-LICENSE.txt; do
    [[ -s /usr/lib/PAcmaHS/$notice ]] || { echo "Missing installed notice: $notice" >&2; exit 1; }
done
reader=/usr/bin/pacmahs-k1-sdk-reader
if ! protocol=$("$reader" --protocol-version) || [[ $protocol != 1 ]]; then
    echo 'Missing or incompatible Ubuntu K1 reader.' >&2; exit 1
fi
GDK_BACKEND=x11 /usr/bin/pacmahs &
pid=$!
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true' EXIT
visible() {
    kill -0 "$pid" 2>/dev/null && xdotool search --onlyvisible --all --pid "$pid" --name '^PAcmaHS$' >/dev/null
}
for _ in {1..80}; do
    if visible; then
        sleep 5
        visible || { echo 'Installed PAcmaHS window disappeared.' >&2; exit 1; }
        echo 'Installed Ubuntu app opened a visible PAcmaHS window.'
        exit 0
    fi
    kill -0 "$pid" 2>/dev/null || break
    sleep .25
done
echo 'The installed Ubuntu app did not show a window.' >&2
exit 1
