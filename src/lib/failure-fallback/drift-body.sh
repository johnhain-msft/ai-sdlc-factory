entry="- ${now} — [run](${RUN_URL}) — correlation id \`${correlation}\` — failing command: not determined (see the run)"
publication="${PUBLICATION_ERROR:-}"
if [ -n "$publication" ]; then
  publication="$(printf '%s' "$publication" | sed -z 's/[[:cntrl:]][[:cntrl:]]*/ /g;s/\x60/\x27/g;s/^[[:space:]]*//;s/[[:space:]]*$//')"
  if [ "${#publication}" -gt 600 ]; then publication="${publication:0:599}…"; fi
  publication="${publication//|/\\|}"
fi
body="$(
  printf '<!-- sdlc-gate-failure:v1 workflow=%s target=%s -->\n' "$WORKFLOW_ID" "$subject"
  printf 'The `%s` workflow failed for `%s`. The escalation script of the factory could not open this issue, so the zero-install fallback did, with `gh` and `jq` alone; the run says why.\n\n' "$WORKFLOW_ID" "$subject"
  printf '| | |\n|---|---|\n'
  printf '| Workflow | `%s` |\n' "$WORKFLOW_ID"
  printf '| Target repository | `%s` |\n' "$subject"
  printf '| Failing command | not determined (see the run) |\n'
  if [ -n "$publication" ]; then printf '| Publication error | `%s` |\n' "$publication"; fi
  printf '| Run | %s |\n' "$RUN_URL"
  printf '| Correlation id | `%s` |\n' "$correlation"
  printf '| Last failure | %s |\n' "$now"
  printf '| Occurrences | %s |\n\n' "$occurrences"
  printf '## History\n'
  if [ -n "$history" ]; then printf '%s\n' "$history"; fi
  printf '%s\n\n' "$entry"
  printf 'A second failure of the same workflow on the same target repository updates this issue instead of opening another. Close it once the cause is fixed.\n'
)"
