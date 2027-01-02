#!/bin/bash
# convert.sh FRAME_DIR LAST_FRAME OUTPUT.mp4 : the lake's fisheye PNG frames -> equirectangular VR180 video (side by side).
# Needs xmap.pgm and ymap.pgm (Rscript make_maps.R . 4096). Reads the frames only; refuses to overwrite.
set -euo pipefail
cd "$(dirname "$0")"
[ ! -e "$3" ] || { echo "Refusing to overwrite $3" >&2; exit 2; }
nice -n 19 ffmpeg -v warning -framerate 90 -start_number 1 -i "$1/frames_%04d.png" \
  -loop 1 -framerate 90 -i xmap.pgm -loop 1 -framerate 90 -i ymap.pgm \
  -filter_complex "[0:v]scale=8192:4096:flags=lanczos,format=gbrp[v];[v][1:v][2:v]remap,scale=4096:2048:flags=area:out_color_matrix=bt709,format=yuv420p10le,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709[o]" \
  -map "[o]" -frames:v "$2" -c:v libx265 -preset slow -crf 18 -tag:v hvc1 -movflags +faststart "$3"
