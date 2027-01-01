// Every refusal of the move helpers carries a stable code, so the CLI printer can show it (a bare `failed: Error` says nothing). The
// messages hold no row values and no ids.
export type MoveErrorCode =
  | 'row_unparsable'
  | 'row_too_deep'
  | 'row_not_object'
  | 'json_too_deep'
  | 'table_not_included'
  | 'user_map_one_to_many'
  | 'user_map_many_to_one'
  | 'constraint_unreadable'
  | 'lists_out_of_date'
  | 'active_runs'
  | 'secret_left'
  | 'owner_not_in_people'
  | 'workspace_not_found'
  | 'data_tables_differ'
  | 'data_role_unavailable'
  | 'data_changed'
  | 'workspace_not_suspended'
  | 'export_dir_not_empty'
  | 'export_damaged'
  | 'export_not_suspended'
  | 'fingerprint_differs'
  | 'slug_taken'
  | 'key_taken'
  | 'schema_taken'
  | 'role_taken'
  | 'id_exists'
  | 'unknown_kek'
  | 'key_foreign_workspace'
  | 'person_refused'
  | 'email_only_match'
  | 'login_lacks_right'
  | 'replay_failed'
  | 'load_failed'
  | 'verify_failed'
  | 'fk_cycle'
  | 'bad_arguments'
  | 'files_list_invalid'
  | 'files_source_missing'
  | 'files_conflict'
  | 'files_store_failed'
  | 'files_write_failed'
  | 'files_verify_failed'
  | 'manifest_hash_differs'
  | 'workspace_differs'
  | 'not_suspended'
  | 'keys_not_unwrapped'
  | 'overdue_differs'
  | 'views_failed'
  | 'session_file'
  | 'resume_failed';

export class MoveError extends Error {
  constructor(
    readonly code: MoveErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'MoveError';
  }
}
