set -euo pipefail
label="sdlc-gate-failure"
subject="${__SUBJECT__}"
title="[sdlc-failure] ${WORKFLOW_ID} (${subject})"
now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
shape='^[A-Za-z0-9][A-Za-z0-9._:/+=-]{0,127}$'
correlation="${CORRELATION_ID:-}"
if ! [[ "$correlation" =~ $shape ]]; then correlation="run-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT:-1}"; fi
existing=""
page=1
while [ "$page" -le 100 ]; do
  batch="$(gh api "repos/${GITHUB_REPOSITORY}/issues?state=open&labels=${label}&per_page=100&page=${page}")"
  existing="$(jq -c --arg title "$title" '[.[] | select(.title == $title and (has("pull_request") | not))] | first // empty' <<<"$batch")"
  if [ -n "$existing" ] || [ "$(jq 'length' <<<"$batch")" -lt 100 ]; then break; fi
  page=$((page + 1))
done
if [ -z "$existing" ] && [ "$page" -gt 100 ]; then
  echo "more than 10000 open issues carry the label ${label} and none is '${title}': no issue is opened, because it may be further down the list" >&2
  exit 1
fi
history=""
count=0
if [ -n "$existing" ]; then
  number="$(jq -r '.number' <<<"$existing")"
  earlier="$(jq -r '.body // ""' <<<"$existing")"
__PRECHECK__
  history="$(printf '%s\n' "$earlier" | sed -n '/^## History$/,$p' | grep '^- ' | tail -n 19 || true)"
  count="$(printf '%s\n' "$earlier" | sed -n 's/^| Occurrences | \([0-9][0-9]*\) |$/\1/p' | tail -n 1)"
  if [ -z "$count" ]; then count="$(printf '%s\n' "$history" | grep -c '^- ' || true)"; fi
fi
occurrences=$((count + 1))
