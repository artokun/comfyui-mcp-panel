# Release checklist

- Before publishing: the registry scan steps in CI pass on the exact commit that ships.
- After publishing: compare the registry's findings with `docs/registry-scan-exception.md`.
- A new registry flag is only closed when a check exists that fails on the flagged version and passes on the fix.
