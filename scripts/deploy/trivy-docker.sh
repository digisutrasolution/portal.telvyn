#!/usr/bin/env bash
# Run the pinned Trivy release from its official image (CI runners have no Trivy install).
# Used as TELVYN_TRIVY by scripts/deploy/verify-image.ps1 and sbom.ps1 in
# .github/workflows/image-build-scan.yml. Scans LOCAL images through the Docker socket
# (--image-src docker); the working directory is mounted at the same path so --output
# paths inside it work unchanged. Never pushes or pulls application images.
set -euo pipefail
TRIVY_IMAGE="aquasec/trivy:0.76.2@sha256:8f6bb947dbc528902e11f2f5be52f7b519f6a39d5d148f41166f2040499768fb"
CACHE_DIR="${TRIVY_CACHE_DIR:-${HOME}/.cache/trivy}"
mkdir -p "${CACHE_DIR}"
exec docker run --rm \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "${CACHE_DIR}:/root/.cache/trivy" \
  -v "${PWD}:${PWD}" -w "${PWD}" \
  "${TRIVY_IMAGE}" "$@"
