#!/bin/sh
# Axod keeps this inert Pi alive as the Session's real pane. The finite probes it
# starts connect directly to axod; no socket, descriptor or input is forwarded here.
set -eu
: "${AXO_FIXTURE_ROOT:?}" "${AXO_SESSION_ID:?}"
job="$AXO_FIXTURE_ROOT/$AXO_SESSION_ID"
while [ -d "$AXO_FIXTURE_ROOT" ]; do
  if [ -f "$job.request" ]; then
    mv "$job.request" "$job.running"
    status=0
    (
      export AXO_FIXTURE_REQUEST="$job.running"
      if [ -n "${AXO_FIXTURE_XCTEST:-}" ]; then
        # rules_swift builds a standalone runner, not an XCTest plug-in.
        unset TEST_TOTAL_SHARDS TEST_SHARD_INDEX TEST_SHARD_STATUS_FILE XML_OUTPUT_FILE
        export TESTBRIDGE_TEST_ONLY='testSessionPTYWorker$'
        "$AXO_FIXTURE_XCTEST"
      else
        "${AXO_FIXTURE_APP:?}" --self-test
      fi
    ) >"$job.log" 2>&1 || status=$?
    rm -f "$job.running"
    printf '%s\n' "$status" >"$job.status.tmp"
    mv "$job.status.tmp" "$job.status"
  fi
  /bin/sleep 0.05
done
