#!/usr/bin/env bash
# 使用本地合成色块生成测试文件。依赖 ImageMagick、FFmpeg、ffprobe。
set -euo pipefail
root=$(mktemp -d)
trap 'rm -r -- "$root"' EXIT
export MEDIA_SAMPLES="$root"
convert -size 64x48 xc:skyblue -depth 8 "$root/a.png"
for ext in jpg gif webp tiff ico; do convert "$root/a.png" "$root/a.$ext"; done
convert "$root/a.png" -type TrueColor "BMP3:$root/a.bmp"
cp "$root/a.jpg" "$root/b.jpeg"
cp "$root/a.tiff" "$root/b.tif"
echo '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><rect width="48" height="48" fill="blue"/></svg>' >"$root/a.svg"
node --input-type=module -e 'import sharp from "sharp"; const dir=process.env.MEDIA_SAMPLES; await sharp(dir+"/a.png").avif().toFile(dir+"/a.avif")'
ffmpeg -v error -f lavfi -i testsrc=size=64x48:rate=2 -t 1 -plays 0 -f apng "$root/a.apng"
ffmpeg -v error -f lavfi -i testsrc2=size=160x120:rate=8 -t 2 -c:v libx264 -threads 1 -pix_fmt yuv420p "$root/a.mp4"
ffmpeg -v error -i "$root/a.mp4" -c copy "$root/a.mov"
ffmpeg -v error -i "$root/a.mp4" -c:v libvpx-vp9 -threads 1 -b:v 90k "$root/a.webm"
node test/browser.mjs
