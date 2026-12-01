#!/bin/sh
# Build the source tarball PKGBUILD expects ("${pkgname}-${pkgver}.tar.gz").
#
# The Arch package ships the tree that `electron /usr/lib/kvm-console` runs, so
# only runtime files belong in it: compiled dist/, renderer sources, assets,
# package.json and the runtime dependency `ws`. Dev tooling, tests, docs,
# packaging files and the Windows-only vendor/win-tools binaries stay out — the
# Windows build bundles those itself.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
pkgver=$(sed -n 's/^pkgver=//p' "$here/PKGBUILD")
out="$here/kvm-console-${pkgver}.tar.gz"

cd "$root"
npm run build

stage=$(mktemp -d)
dest="$stage/kvm-console-${pkgver}"
mkdir -p "$dest/node_modules"

for path in src assets dist package.json LICENSE THIRD_PARTY_NOTICES.md README.md; do
  [ -e "$path" ] && cp -a "$path" "$dest/"
done
# ws is the only runtime dependency (src/main/vnc.ts).
cp -a node_modules/ws "$dest/node_modules/ws"

tar -czf "$out" -C "$stage" "kvm-console-${pkgver}"
rm -rf "$stage"
echo "wrote $out"
