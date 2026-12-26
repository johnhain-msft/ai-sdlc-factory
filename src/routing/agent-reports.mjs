/**
 * The outputs with which an agent says that it could not do its task, by the names that gh-aw gives them in `output_types`; missing_tool and missing_data are the older
 * names of the last two. In a real run finalize_poll_state looks for them, and in a dry run, where that job does not run, a post-step of the agent job does.
 */
export const COULD_NOT_DO_IT = ["report_incomplete", "missing_tool", "missing_data", "report_missing_tool", "report_missing_data"];
