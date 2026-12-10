#!/usr/bin/env bash
# Rebuilds the website images in landing/assets/ from the dashboard screenshots in
# docs/screenshots/, which apps/admin/e2e/readme-screenshots.spec.ts takes at 2x of 1440x900.
# Run it after those screenshots change, and check the crops still frame their subject.
# Needs ImageMagick 7 (magick) and cwebp.
set -euo pipefail
cd "$(dirname "$0")/.."
src=docs/screenshots
out=landing/assets
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# The hero: the app window cut out of its backdrop, with transparent rounded corners.
magick "$src/hero.png" -crop 2142x1416+129+113 +repage \
  \( +clone -alpha extract -fill black -colorize 100 -fill white -draw 'roundrectangle 0,0 2141,1415 27,27' \) \
  -alpha off -compose CopyOpacity -composite "$tmp/hero.png"

# The feature rows show the part of the page they are about, so the dashboard text stays readable.
magick "$src/calls.png" -crop 2336x806+528+168 +repage "$tmp/calls.png"             # the first three calls and the incoming call
magick "$src/calls.png" -crop 704x372+2128+178 +repage "$tmp/calls-card.png"         # the incoming-call card to its border, for narrow screens
magick "$src/automation.png" -crop 1690x1352+1160+380 +repage "$tmp/automation.png" # the flow canvas
magick "$src/profiles.png" -crop 1572x1003+524+470 +repage "$tmp/profiles.png"      # four numbers and their status

for w in 1600 800; do
  cwebp -quiet -q 82 -alpha_q 90 -resize "$w" 0 "$tmp/hero.png" -o "$out/hero-$w.webp"
  for n in automation profiles; do
    cwebp -quiet -q 82 -resize "$w" 0 "$tmp/$n.png" -o "$out/$n-$w.webp"
  done
done
# The calls list spans the page width, so it keeps the crop's full resolution.
cwebp -quiet -q 82 "$tmp/calls.png" -o "$out/calls-2336.webp"
cwebp -quiet -q 82 -resize 1168 0 "$tmp/calls.png" -o "$out/calls-1168.webp"
cwebp -quiet -q 82 "$tmp/calls-card.png" -o "$out/calls-card.webp"
