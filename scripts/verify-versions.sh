#!/usr/bin/env bash
# Versioning check (docs/versioning.md). Runs in `ci.yml` (job `versioning`) and locally:
# `bash scripts/verify-versions.sh`.
#
# Release versioning:
#   1. every deployable declares a plain semantic version (X.Y.Z) in its own manifest; a
#      -SNAPSHOT/-rc version cannot be pinned, so it cannot be deployed;
#   2. every image we run in kubernetes/ is pinned to exactly that version, and no manifest
#      references a floating tag (:main, :latest) or another version;
#   3. every deployable appears in kubernetes/, so nothing runs from an untracked tag.
#
# API and contract versioning:
#   4. every path in a published OpenAPI document is under /v<N>/ and N is the major of its
#      info.version (only /health and /.well-known/* are exempt);
#   5. every AsyncAPI channel address is an event type ending in .v<N>.
set -euo pipefail
cd "$(dirname "$0")/.."

REGISTRY="ghcr.io/microservices-happens"
SEMVER='^[0-9]+\.[0-9]+\.[0-9]+$'

failures=0
rows=""

fail() {
    printf 'versioning: %s\n' "$*" >&2
    failures=$((failures + 1))
}

# The project version of a service pom: the <version> after </parent>, not the parent's.
pom_version() {
    awk '/<\/parent>/ { after = 1 }
         after && match($0, /<version>[^<]+<\/version>/) {
             print substr($0, RSTART + 9, RLENGTH - 19)
             exit
         }' "$1"
}

json_version() {
    sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' "$1" | head -n 1
}

# The top-level info.version of a contract document.
spec_version() {
    sed -n 's/^  version: *//p' "$1" | head -n 1 | tr -d '\r"' | sed 's/[[:space:]]*$//'
}

# Every deployable: the image name we publish, and the manifest that owns its version.
deployables=()
for pom in services/*/pom.xml functions/*/pom.xml; do
    deployables+=("$(basename "$(dirname "$pom")")|$pom|pom")
done
deployables+=("frontend|frontend/package.json|json")

printf '%-24s %-10s %s\n' "deployable" "version" "pinned in kubernetes/"
for entry in "${deployables[@]}"; do
    IFS='|' read -r name manifest kind <<<"$entry"
    if [ "$kind" = "pom" ]; then
        version="$(pom_version "$manifest")"
    else
        version="$(json_version "$manifest")"
    fi

    if ! [[ $version =~ $SEMVER ]]; then
        fail "$name: '$version' in $manifest is not a released semantic version (X.Y.Z)"
        printf '%-24s %-10s %s\n' "$name" "${version:--}" "no"
        continue
    fi

    pinned="$(grep -rhoE "$REGISTRY/$name:[^[:space:]\"']+" kubernetes/ | sed "s|$REGISTRY/$name:||" | sort -u || true)"
    if [ -z "$pinned" ]; then
        fail "$name: version $version, but no kubernetes/ manifest deploys $REGISTRY/$name"
        printf '%-24s %-10s %s\n' "$name" "$version" "missing"
        continue
    fi

    for tag in $pinned; do
        case "$tag" in
            "$version") ;;
            main | latest)
                fail "$name: kubernetes/ pins the floating tag ':$tag'; pin :$version instead" ;;
            *)
                fail "$name: kubernetes/ pins ':$tag' but $manifest declares $version" ;;
        esac
    done

    count="$(grep -rlE "$REGISTRY/$name:" kubernetes/ | wc -l | tr -d ' ')"
    printf '%-24s %-10s %s (%s file(s))\n' "$name" "$version" "$pinned" "$count"
    rows="$rows| $name | $version | \`$pinned\` |"$'\n'
done


# -- API and contract versioning -------------------------------------------------------------
# The REST surface is URL-versioned, the OpenAPI document states the same major version, and every
# event type carries a .vN suffix in the routing key.
printf '\n'
for spec in contracts/openapi/*.yaml; do
    name="$(basename "$spec" .yaml)"
    info_version="$(spec_version "$spec")"
    api_major=""
    if [[ $info_version =~ $SEMVER ]]; then
        api_major="v${info_version%%.*}"
    else
        fail "$spec: info.version '$info_version' is not a semantic version"
    fi

    paths="$(tr -d '\r' <"$spec" | sed -n 's|^  \(/.*\):$|\1|p')"
    if [ -z "$paths" ]; then
        fail "$spec: no paths found (is the document a valid OpenAPI paths: block?)"
    fi
    for path in $paths; do
        case "$path" in
            /health | /health/* | /.well-known/*)
                continue ;; # infrastructure, not part of the versioned API
        esac
        path_major="${path#/}"
        path_major="${path_major%%/*}"
        if [ -n "$api_major" ] && [ "$path_major" != "$api_major" ]; then
            fail "$spec: path $path is not under /$api_major (info.version $info_version)"
        fi
    done
    printf '%-24s info.version=%-8s %s\n' "$name (openapi)" "$info_version" "$(printf '%s' "$paths" | tr '\n' ' ')"
done

asyncapi_version="$(spec_version contracts/asyncapi.yaml)"
if ! [[ $asyncapi_version =~ $SEMVER ]]; then
    fail "contracts/asyncapi.yaml: info.version '$asyncapi_version' is not a semantic version"
fi

events=0
while IFS= read -r address; do
    address="$(printf '%s' "$address" | tr -d '\r"' | sed 's/[[:space:]]*$//')"
    [ -n "$address" ] || continue
    events=$((events + 1))
    if ! [[ $address =~ ^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*){2,}\.v[0-9]+$ ]]; then
        fail "contracts/asyncapi.yaml: event type '$address' is not versioned (<context>.<entity>.<event>.vN)"
    fi
done < <(sed -n 's/^\( *\)address: //p' contracts/asyncapi.yaml)
printf '%-24s info.version=%-8s events=%s\n' "asyncapi" "$asyncapi_version" "$events"
if [ "$events" -eq 0 ]; then
    fail "contracts/asyncapi.yaml: no event channel addresses found"
fi


if [ "$failures" -ne 0 ]; then
    printf '\nversioning: %s problem(s). See docs/versioning.md and scripts/release.sh.\n' "$failures" >&2
    exit 1
fi

printf '\nversioning: every deployable is pinned consistently and the contracts are versioned\n'
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    {
        echo "### versioning"
        echo
        echo "| deployable | version | kubernetes/ pins |"
        echo "|---|---|---|"
        printf '%s' "$rows"
        echo
        echo '`scripts/verify-versions.sh`: manifests match their pom/package.json version, and every'
        echo 'OpenAPI path and event type carries the same major version as its contract declares.'
    } >>"$GITHUB_STEP_SUMMARY"
fi

