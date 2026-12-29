#!/usr/bin/env bash
# Prepares a GitHub machine (4 cores, 16 GB) for building the app. Only for such a throwaway machine:
# it writes into the home folder and adds swap space.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)

mkdir -p "$HOME/.gradle/init.d"
cp "$here/ci-native.init.gradle" "$HOME/.gradle/init.d/"
# Expo's default of 2 GB is too little to package a release.
cat >> "$HOME/.gradle/gradle.properties" <<'P'
org.gradle.jvmargs=-Xmx4096m -XX:MaxMetaspaceSize=1024m
kotlin.daemon.jvmargs=-Xmx2048m
org.gradle.workers.max=2
P

# A reserve, not the plan: with it a peak makes the build slower instead of ending the machine.
if [ "$(df -BG --output=avail / | tail -1 | tr -dc 0-9)" -ge 40 ]; then
  sudo fallocate -l 12G /lodnarb.swap && sudo chmod 600 /lodnarb.swap &&
    sudo mkswap /lodnarb.swap > /dev/null && sudo swapon /lodnarb.swap || echo "::warning::No extra swap space."
fi
free -m
