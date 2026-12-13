## Changed

- **Smaller Docker image** — the published image no longer carries npm's download cache.
- **Releases are tested more thoroughly** — the version and `latest` image tags are applied only after the amd64 image also passes the storage and shutdown-order checks and both image scans pass.
