#!/usr/bin/env bash
# Releases one deployable: bumps the semantic version in the manifest that owns it, re-pins the
# kubernetes/ manifests to the new tag, and checks the result. Nothing is committed or tagged here.
#
#   scripts/release.sh leave-service 1.1.0
#   scripts/release.sh frontend 1.2.0
#
# Then follow the printed steps (branch, PR, and the annotated tag after the merge). See
# docs/versioning.md.
set -euo pipefail
cd "$(dirname "$0")/.."

REGISTRY="ghcr.io/microservices-happens"
SEMVER='^[0-9]+\.[0-9]+\.[0-9]+$'

usage() {
    echo "usage: scripts/release.sh <deployable> <major.minor.patch>" >&2
    echo "deployables: $(ls -d services/*/ functions/*/ 2>/dev/null | xargs -n1 basename | tr '\n' ' ')frontend" >&2
    exit 2
}

[ $# -eq 2 ] || usage
name="$1"
next="$2"

[[ $next =~ $SEMVER ]] || {
    echo "release: '$next' is not a semantic version (major.minor.patch)" >&2
    exit 1
}

if [ -f "services/$name/pom.xml" ]; then
    manifest="services/$name/pom.xml"
elif [ -f "functions/$name/pom.xml" ]; then
    manifest="functions/$name/pom.xml"
elif [ "$name" = "frontend" ]; then
    manifest="frontend/package.json"
else
    echo "release: no manifest for '$name' (services/<name>, functions/<name> or frontend)" >&2
    usage
fi

read_version() {
    if [ "${1##*.}" = "json" ]; then
        sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' "$1" | head -n 1
    else
        # The project version: the <version> after </parent>, not the parent's.
        awk '/<\/parent>/ { after = 1 }
             after && match($0, /<version>[^<]+<\/version>/) {
                 print substr($0, RSTART + 9, RLENGTH - 19)
                 exit
             }' "$1"
    fi
}

current="$(read_version "$manifest")"

[ -n "$current" ] || {
    echo "release: could not read the current version from $manifest" >&2
    exit 1
}

if [ "$current" = "$next" ]; then
    echo "release: $name is already at $current" >&2
    exit 1
fi

# Pure-bash semantic-version comparison, so it works on Git-Bash and WSL alike.
version_gt() {
    local IFS=.
    local -a left=($1) right=($2)
    local i
    for i in 0 1 2; do
        if ((10#${left[i]:-0} > 10#${right[i]:-0})); then return 0; fi
        if ((10#${left[i]:-0} < 10#${right[i]:-0})); then return 1; fi
    done
    return 1
}
version_gt "$next" "$current" || {
    echo "release: $next is not greater than the current $current" >&2
    exit 1
}

# 1. The manifest that owns the version for this deployable.
if [ "${manifest##*.}" = "json" ]; then
    sed -i "s|\"version\": \"$current\"|\"version\": \"$next\"|" "$manifest"
else
    sed -i "s|<version>$current</version>|<version>$next</version>|" "$manifest"
fi
echo "release: $name $current -> $next ($manifest)"

# 2. Every image reference in kubernetes/ moves with it (the CQRS pairs share one image).
updated=0
while IFS= read -r file; do
    sed -i "s|$REGISTRY/$name:$current|$REGISTRY/$name:$next|g" "$file"
    echo "release: re-pinned $file"
    updated=$((updated + 1))
done < <(grep -rl "$REGISTRY/$name:$current" kubernetes/ || true)

if [ "$updated" -eq 0 ]; then
    echo "release: no kubernetes/ manifest referenced $REGISTRY/$name:$current" >&2
    echo "release: add the deployment first, then re-run (see scripts/verify-versions.sh)" >&2
    exit 1
fi

# 3. Prove the result before anyone commits it.
bash scripts/verify-versions.sh

cat <<EOF

release: $name is at $next locally. Next steps:
  git switch -c release/$name-$next
  git add -A && git commit -m "chore(release): $name $next"
  # open the PR; after it is merged, tag the merged commit:
  git fetch origin
  git tag -a $name/v$next -m "$name $next" origin/main
  git push origin $name/v$next
EOF
