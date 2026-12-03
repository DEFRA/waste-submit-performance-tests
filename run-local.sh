#!/bin/sh
# Runs the suite in Docker Compose against a released image of waste-submit-reg-packaging-api,
# as the Check Pull Request workflow does. The settings in the README pass through, for example:
#   SERVICE_VERSION=0.14.0 DURATION=30s ./run-local.sh
#
# Exits with the suite's exit code, which follows k6's. Exits non-zero, without running k6, if the
# service or any other dependency fails to start. `docker compose up --exit-code-from development`
# isn't used because it exits 0 when development never starts.
set -eu

cd "$(dirname "$0")"

IMAGE="defradigital/waste-submit-reg-packaging-api:${SERVICE_VERSION:-latest}"

# The changelog the liquibase service applies must be the one the image was built from.
docker compose pull --quiet service
SERVICE_GIT_HASH=$(docker image inspect --format '{{ index .Config.Labels "git.hash" }}' "$IMAGE")
if [ -z "$SERVICE_GIT_HASH" ]; then
  echo "Error: $IMAGE has no git.hash label, so its changelog can't be found" >&2
  exit 1
fi
export SERVICE_GIT_HASH
echo "Service $IMAGE, built from commit $SERVICE_GIT_HASH"

docker compose run --build --quiet-pull --rm development
