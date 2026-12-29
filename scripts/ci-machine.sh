#!/usr/bin/env bash
# Prints free memory, swap and disk of a build machine, and its largest process, until it is stopped.
# Names of programs only: a command line can hold a password.
while :; do
  free -m | awk -v disk="$(df -BG --output=avail . | tail -1 | tr -d ' ')" -v top="$(ps -eo rss=,comm= --sort=-rss | head -1 | awk '{printf "%s %d MB", $2, $1 / 1024}')" \
    '/^Mem:/ {total = $2; free = $7} /^Swap:/ {swap = $3} END {printf "[machine] memory free %d of %d MB, swap used %d MB, disk free %s, largest %s\n", free, total, swap, disk, top}'
  sleep "${1:-30}"
done
