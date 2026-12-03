#!/usr/bin/env bash
#
# Build and push the multi-platform image, then package and push the Helm chart.
# The image tag and the chart's appVersion are the same value, read from Chart.yaml.
#
# Usage:
#   REGISTRY=registry.example.com ./deploy-assets-oci.sh   # build and push both
#   PUSH=0 ./deploy-assets-oci.sh                          # build and package only
#
# Pushes:
#   ${REGISTRY}/${REPOSITORY}:<appVersion> and :latest     (linux/amd64 + linux/arm64)
#   oci://${REGISTRY}/${HELM_REPOSITORY}/kagent-pwa:<chart version>
#
# The Dockerfile cross-compiles with Go on the build platform, so no QEMU is involved. Log in
# first: docker login / helm registry login.
set -euo pipefail
cd "$(dirname "$0")"

REGISTRY="${REGISTRY:-myoci.example.com}"
REGISTRY="${REGISTRY%/}"
REPOSITORY="${REPOSITORY:-library/kagent-pwa}"
HELM_REPOSITORY="${HELM_REPOSITORY:-helm}"
PLATFORMS="${PLATFORMS:-linux/amd64,linux/arm64}"
BUILDER="${BUILDER:-default}"
PUSH="${PUSH:-1}"

chart="charts/kagent-pwa"

# helm, not yq: it is needed below anyway, and it reads the chart the way an install will.
appver="$(helm show chart "${chart}" | awk '$1 == "appVersion:" { gsub(/"/, "", $2); print $2 }')"
chartver="$(helm show chart "${chart}" | awk '$1 == "version:" { print $2 }')"
if [ -z "${appver}" ] || [ -z "${chartver}" ]; then
    echo "could not read version and appVersion from ${chart}/Chart.yaml" >&2
    exit 1
fi
echo "Application version: ${appver}"
echo "Chart version:       ${chartver}"

if ! docker buildx version >/dev/null 2>&1; then
    echo "docker buildx is required for multi-platform builds" >&2
    exit 1
fi

# The 'default' driver runs BuildKit inside dockerd, on the host's network stack (it sees
# /etc/hosts and the system CA trust store), which suits a registry reachable only through a
# host-side override. Multi-platform output from it needs the containerd image store
# (`docker info` shows `driver-type: io.containerd.snapshotter.v1`).
if ! docker buildx inspect "${BUILDER}" >/dev/null 2>&1; then
    echo "buildx builder '${BUILDER}' not found" >&2
    exit 1
fi

image="${REGISTRY}/${REPOSITORY}"
args=(build --builder "${BUILDER}" --platform "${PLATFORMS}" --build-arg "VERSION=${appver}"
    --tag "${image}:${appver}" --tag "${image}:latest")
if [ "${PUSH}" = "1" ]; then
    # A multi-platform result is a manifest list, which goes straight to the registry.
    args+=(--push)
else
    echo "==> PUSH=0: building and packaging only; nothing leaves this machine"
fi

echo "==> building ${image}:${appver} for ${PLATFORMS}"
docker buildx "${args[@]}" .

# Lint with the least a real install must set (a sign-in method), so a chart that cannot
# render is caught before it is published rather than by whoever installs it.
echo "==> packaging ${chart} ${chartver}"
helm lint "${chart}" --set local.enabled=true --set-string local.users=a:b \
    --set-string local.sessionKey=lint-only-session-key-0123456789abcdef >/dev/null

out="$(mktemp -d)"
trap 'rm -rf "${out}"' EXIT
helm package "${chart}" --destination "${out}" >/dev/null
package="${out}/kagent-pwa-${chartver}.tgz"

if [ "${PUSH}" = "1" ]; then
    helm push "${package}" "oci://${REGISTRY}/${HELM_REPOSITORY}"
    echo "==> pushed ${image}:${appver} and :latest"
    docker buildx imagetools inspect "${image}:${appver}"
    echo "==> pushed oci://${REGISTRY}/${HELM_REPOSITORY}/kagent-pwa:${chartver}"
    echo "    helm install REL oci://${REGISTRY}/${HELM_REPOSITORY}/kagent-pwa --version ${chartver} \\"
    echo "      --set image.repository=${image} -f my-values.yaml"
else
    echo "==> built ${image}:${appver}; packaged $(basename "${package}") ($(wc -c <"${package}") bytes), not pushed"
fi
