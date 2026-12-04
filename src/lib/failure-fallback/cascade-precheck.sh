  # a run is recorded once: the script of the factory names it in the body of the issue that it opens, and in a comment of an issue that exists
  names_run() {
    local rest="$1"
    while [ -n "$RUN_URL" ] && [[ "$rest" == *"$RUN_URL"* ]]; do
      rest="${rest#*"$RUN_URL"}"
      case "$rest" in [0-9]*) ;; *) return 0 ;; esac
    done
    return 1
  }
  if names_run "$earlier"; then echo "this run is already recorded in issue #${number}"; exit 0; fi
  comment_total=0
  comment_page=1
  while [ "$comment_page" -le 100 ]; do
    comments="$(gh api "repos/${GITHUB_REPOSITORY}/issues/${number}/comments?per_page=100&page=${comment_page}")"
    written="$(jq -r '.[] | .body // ""' <<<"$comments")"
    size="$(jq 'length' <<<"$comments")"
    if names_run "$written"; then echo "this run is already recorded in issue #${number}"; exit 0; fi
    comment_total=$((comment_total + size))
    if [ "$size" -lt 100 ]; then break; fi
    comment_page=$((comment_page + 1))
  done
