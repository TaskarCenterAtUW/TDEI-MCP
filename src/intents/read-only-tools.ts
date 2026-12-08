/**
 * Semantic tools that change nothing on TDEI. They are advertised with
 * `readOnlyHint`; the `tdei` CLI demands `--yes` for every other tool, so a
 * tool missing from this list fails safe.
 */
export const SEMANTIC_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "tdei_find_datasets",
  "tdei_list_my_project_groups",
  "tdei_list_services",
  "tdei_get_my_identity",
  "tdei_my_project_group_roles",
  "tdei_list_jobs",
  "tdei_get_dataset_details",
  "tdei_compare_datasets",
  "tdei_get_tcat_qa_reports",
  "tdei_download_dataset",
  "tdei_list_feedbacks",
  "tdei_get_feedback_summary",
  "tdei_download_feedbacks",
  "tdei_get_pm_tiles_url",
  "tdei_get_metrics",
  "tdei_list_versions",
  "tdei_get_system_info",
  // Pure pre-check: a synchronous tag-quality calculation (no job, no write), only reports whether incline tags exist.
  "tdei_check_dataset_incline",
]);
