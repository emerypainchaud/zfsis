#!/bin/bash
# Cargo runner for dev builds: re-sign the freshly built binary with the stable
# local identity before executing it. Without this, every rebuild carries a fresh
# ad-hoc signature, macOS treats it as a different app, and the keychain refuses
# the stored sudo password — forcing re-entry on every launch.
# Release bundles are signed by tauri build via signingIdentity in tauri.conf.json.
IDENTITY="ZFSIS Local Code Signing"

if security find-identity -v -p codesigning | grep -q "$IDENTITY"; then
  codesign -f -s "$IDENTITY" "$1" 2>/dev/null || true
fi

exec "$@"
