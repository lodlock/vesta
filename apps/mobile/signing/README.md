# Release certificate pin

`release-cert.sha256` (not yet present) holds the **public** SHA-256 fingerprint
of the permanent LODNARB release certificate. Release builds verify the APK's
actual signer against it and fail closed while it is missing.

This directory never holds a keystore, a password or any other secret. Owner
setup: `docs/RELEASING.md`.
