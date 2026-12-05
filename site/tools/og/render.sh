#!/bin/sh
# Renders assets/og-en.png and og-zh.png (1200×630) from the templates make.mjs writes; needs Google Chrome.
cd "$(dirname "$0")" || exit 1
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
node make.mjs || exit 1
for l in en zh; do
 "$CHROME" --headless=new --hide-scrollbars --force-device-scale-factor=1 --window-size=1200,630 --allow-file-access-from-files \
  --virtual-time-budget=500 --screenshot="../../src/assets/og-$l.png" "file://$PWD/og-$l.html" 2>/dev/null
done
rm -f og-en.html og-zh.html
