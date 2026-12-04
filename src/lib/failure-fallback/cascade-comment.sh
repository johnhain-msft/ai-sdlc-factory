if [ -n "$existing" ] && { [ "$count" -eq 0 ] || [ "$comment_total" -gt 0 ]; }; then
  # the body is not this step's to edit: it holds no count of earlier failures, so the script of the factory wrote it, or something else has been written to the issue since, so the
  # count that this step keeps in the body would no longer be the count of the issue. The script records a later failure by a comment and leaves the body alone, and so does this step
  comment="$(
    printf 'Another failure was recorded for this issue. A job of the `%s` workflow failed before the factory could record it, so the zero-install fallback did, with `gh` and `jq` alone; the run says why.\n\n' "$WORKFLOW_ID"
    printf '| | |\n|---|---|\n'
    printf '| Workflow | `%s` |\n' "$WORKFLOW_ID"
    printf '| Subject | `%s` |\n' "$subject"
    printf '| Correlation id | `%s` |\n' "$correlation"
    printf '| Target | %s |\n' "$revision"
    printf '| Run | %s |\n' "$RUN_URL"
    printf '| When | %s |\n' "$now"
    printf '| Reason | `not determined (see the run)` |\n'
  )"
  gh api -X POST "repos/${GITHUB_REPOSITORY}/issues/${number}/comments" -f body="$comment" >/dev/null
  echo "commented on issue #${number}: ${title}"
  exit 0
fi
