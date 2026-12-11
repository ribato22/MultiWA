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

# The hero: the inbox window (inbox.png, the README's hero before the call rings) cut out of its backdrop, with
# transparent rounded corners.
magick "$src/inbox.png" -crop 2142x1416+129+113 +repage \
  \( +clone -alpha extract -fill black -colorize 100 -fill white -draw 'roundrectangle 0,0 2141,1415 27,27' \) \
  -alpha off -compose CopyOpacity -composite "$tmp/hero.png"
cwebp -quiet -q 82 -alpha_q 90 "$tmp/hero.png" -o "$out/hero-2142.webp"
for w in 1600 800; do
  cwebp -quiet -q 82 -alpha_q 90 -resize "$w" 0 "$tmp/hero.png" -o "$out/hero-$w.webp"
done
# Phones get the conversation alone: the chat pane from its header to the reply, at a size that stays readable.
magick "$src/inbox.png" -crop 640x537+1118+343 +repage "$tmp/hero-chat.png"
cwebp -quiet -q 82 "$tmp/hero-chat.png" -o "$out/hero-chat-640.webp"

# The four feature cards show 1052x680 of the page they are about (526x340 on screen), each at about 0.7 of the
# screenshot, so their text reads the same size. The page fades out at the bottom of each card.
magick "$src/calls.png" -crop 1440x931+560+462 +repage -resize '1052x680!' "$tmp/calls.png"      # four calls and their state
magick "$src/settings.png" \( -clone 0 -crop 1144x970+556+488 +repage \) \( -clone 0 -crop 356x970+2476+488 +repage \) \
  -delete 0 +append -resize '1052x680!' "$tmp/team.png"                                          # names and roles, without the empty middle
magick "$src/profiles.png" -crop 1500x970+560+510 +repage -resize '1052x680!' "$tmp/numbers.png" # four numbers and their status
magick "$src/automation.png" -crop 1550x1002+1270+380 +repage -resize '1052x680!' "$tmp/automation.png" # the flow canvas

for n in calls team numbers automation; do
  cwebp -quiet -q 82 "$tmp/$n.png" -o "$out/$n-1052.webp"
  cwebp -quiet -q 82 -resize 526 0 "$tmp/$n.png" -o "$out/$n-526.webp"
done
