revision="not determined"
if [[ "${UPSTREAM_SHA:-}" =~ ^[0-9a-f]{40}$ ]]; then revision="\`${UPSTREAM_SHA}\`"; fi
entry="- ${now} — [run](${RUN_URL}) — correlation id \`${correlation}\` — upstream revision: ${revision}"
body="$(
  printf '<!-- sdlc-failure:v1 workflow=%s subject=%s -->\n' "$WORKFLOW_ID" "$subject"
  printf 'The `%s` workflow failed for `%s`. A job of it failed before the factory could record the failure, so the zero-install fallback did, with `gh` and `jq` alone; the run says why.\n\n' "$WORKFLOW_ID" "$subject"
  printf '| | |\n|---|---|\n'
  printf '| Workflow | `%s` |\n' "$WORKFLOW_ID"
  printf '| Downstream repository | `%s` |\n' "$subject"
  printf '| Upstream revision | %s |\n' "$revision"
  printf '| Run | %s |\n' "$RUN_URL"
  printf '| Correlation id | `%s` |\n' "$correlation"
  printf '| Last failure | %s |\n' "$now"
  printf '| Occurrences | %s |\n\n' "$occurrences"
  printf '## History\n'
  if [ -n "$history" ]; then printf '%s\n' "$history"; fi
  printf '%s\n\n' "$entry"
  printf 'A second failure of the same workflow on the same downstream repository updates this issue instead of opening another. Close it once the cause is fixed.\n'
)"
