#!/usr/bin/env bash
# Publishes the current build to https://jimit805.github.io/PestoLink-Online/ (the gh-pages
# branch of the fork) so friends can test the dashboard. Run from the repo root.
set -euo pipefail
npm test >/dev/null
VITE_BUILD_NUMBER=$(git rev-list --count HEAD) npm run build >/dev/null
rev=$(git rev-parse --short HEAD)
tmp=$(mktemp -d)
cp -r dist/. "$tmp/"
touch "$tmp/.nojekyll"
cd "$tmp"
git init -q -b gh-pages
git add -A
git -c user.name="$(git -C "$OLDPWD" config user.name || echo publisher)" -c user.email="$(git -C "$OLDPWD" config user.email || echo publisher@localhost)" \
  commit -q -m "Test site from dashboard @ $rev"
GIT_TERMINAL_PROMPT=0 timeout 120 git push -q -f "$(git -C "$OLDPWD" remote get-url origin)" gh-pages
cd - >/dev/null && rm -rf "$tmp"
echo "Published $rev"
