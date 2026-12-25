# Release checklist

- Before publishing: the registry scan steps in CI pass on the exact commit that ships.
- After publishing: compare the registry's findings with `docs/registry-scan-exception.md`.
- A new registry flag is only closed when a check exists that fails on the flagged version and passes on the fix.
- The publish job stops unless CI has passed on the same commit. If it stops and CI is green, or turns green later, rerun the publish job. If CI is red, fix the cause first. Never bypass the check, and never start the publish job by hand to try it out: it really publishes. A manual start works only on `main`: on another branch it waits 30 minutes and then fails, because CI's push runs exist only for `main`.
