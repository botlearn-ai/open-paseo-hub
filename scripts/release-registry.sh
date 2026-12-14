#!/usr/bin/env bash
set -euo pipefail

# ECR tags are immutable except latest and Cosign signature envelopes. Build only
# the SHA tag first, so a retry after any subsequent failure reuses that image.
repository=open/open-paseo-hub
lookup() {
  local tag="$1" result
  result="$(aws ecr batch-get-image --repository-name "$repository" --image-ids "imageTag=$tag" --output json)"
  if jq -e '.failures | length > 0' <<< "$result" > /dev/null; then
    jq -e 'all(.failures[]; .failureCode == "ImageNotFound")' <<< "$result" > /dev/null || return 1
    return
  fi
  jq -er '.images[0].imageId.imageDigest' <<< "$result"
}

put_tag() {
  local tag="$1" existing manifest
  existing="$(lookup "$tag")"
  if [[ "$existing" == "$RELEASE_DIGEST" ]]; then return; fi
  if [[ -n "$existing" && "$tag" != latest ]]; then
    echo "Immutable tag $tag already points to another digest" >&2
    exit 1
  fi
  manifest="$(aws ecr batch-get-image --repository-name "$repository" --image-ids "imageDigest=$RELEASE_DIGEST" --query 'images[0].imageManifest' --output text)"
  test "$manifest" != None
  aws ecr put-image --repository-name "$repository" --image-tag "$tag" --image-manifest "$manifest" > /dev/null
  test "$(lookup "$tag")" = "$RELEASE_DIGEST"
}

case "${1:?Operation required}" in
  discover)
    digest="$(lookup "${SHA_TAG:?}")"
    printf 'digest=%s\n' "$digest" >> "${GITHUB_OUTPUT:?}"
    ;;
  version) put_tag "${RELEASE_TAG:?}" ;;
  latest)
    # The release job is serialized. A queued older run may finish after a newer
    # commit, but it must never move latest backwards.
    latest_sha="$(git ls-remote origin refs/heads/main | cut -f1)"
    if [[ "$latest_sha" == "${GITHUB_SHA:?}" ]]; then
      put_tag latest
      printf 'promoted=true\n' >> "${GITHUB_OUTPUT:?}"
    else
      printf 'promoted=false\n' >> "${GITHUB_OUTPUT:?}"
      echo "Main advanced to $latest_sha; leaving latest unchanged."
    fi
    ;;
  *) echo "Unknown registry operation" >&2; exit 1 ;;
esac
