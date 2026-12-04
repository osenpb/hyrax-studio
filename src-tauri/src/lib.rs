mod commands;
mod connimport;
mod creating;
mod db;
mod dropping;
mod edit;
mod engines;
mod er;
mod export;
mod files;
mod import;
mod kv;
mod manual_tx;
mod mcp;
mod models;
mod mongo;
mod ops;
mod postgres;
mod profiles;
mod relational;
mod review;
mod schema;
mod schema_diff;
mod scripts;
mod tablecmp;
mod secrets;
mod sessions;
mod sqlcheck;
mod sqlite;
mod sqlscan;
mod tunnel;
mod viewkeys;
#[cfg(test)]
mod testing;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(sessions::Sessions::default())
        .manage(manual_tx::Transactions::default())
        .manage(files::ApprovedPaths::default())
        .setup(|app| {
            use tauri::Manager;
            let dir = app.path().app_config_dir()?;
            app.manage(std::sync::Arc::new(mcp::channel::Gateway::new(dir)));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            engines::engine_catalog,
            commands::list_profiles,
            commands::save_profile,
            commands::delete_profile,
            commands::reset_app_data,
            commands::test_connection,
            commands::connect_profile,
            commands::disconnect,
            commands::reconnect_profile,
            commands::disconnect_profile,
            commands::set_read_only,
            commands::cancel_query,
            commands::list_databases,
            commands::completion_schema,
            commands::list_schemas,
            commands::list_relations,
            commands::list_columns,
            commands::table_data,
            commands::count_rows,
            commands::run_sql,
            commands::export_table,
            commands::export_sql,
            commands::preview_changes,
            commands::apply_changes,
            commands::run_sql_dry,
            commands::check_sql,
            commands::tx_begin,
            commands::tx_run,
            commands::tx_finish,
            commands::tx_cancel,
            commands::search_objects,
            commands::search_database_relations,
            commands::er_graph,
            commands::design_review,
            commands::schema_compare,
            commands::ops_view,
            commands::ops_signal,
            commands::table_structure,
            commands::object_ddl,
            commands::completion_fks,
            commands::import_rows,
            commands::drop_object,
            commands::drop_database,
            commands::create_database,
            commands::import_connections_preview,
            commands::pick_sqlite_file,
            commands::kv_connect,
            commands::kv_disconnect,
            commands::kv_databases,
            commands::kv_scan,
            commands::kv_key_info,
            commands::kv_value,
            commands::kv_set_read_only,
            commands::kv_read_only,
            commands::kv_apply,
            commands::kv_command,
            commands::kv_bulk_preview,
            commands::kv_command_help,
            commands::kv_geo_positions,
            commands::kv_subscribe,
            commands::kv_pubsub_poll,
            commands::kv_unsubscribe,
            commands::kv_publish,
            commands::kv_export,
            commands::kv_import_preview,
            commands::kv_import,
            commands::kv_search_indexes,
            commands::kv_search,
            commands::kv_server_summary,
            commands::kv_clients,
            commands::kv_kill_client,
            commands::kv_slowlog,
            commands::kv_analyze_keys,
            commands::kv_stream_groups,
            commands::kv_stream_consumers,
            commands::kv_stream_pending,
            commands::kv_bulk_delete,
            commands::open_text_file,
            commands::save_text_file,
            commands::save_image_file,
            commands::compare_tables,
            commands::get_scripts_dir,
            commands::choose_scripts_dir,
            commands::list_scripts,
            commands::read_script,
            commands::write_script,
            commands::delete_script,
            commands::mongo_set_read_only,
            commands::mongo_insert,
            commands::mongo_replace,
            commands::mongo_delete,
            commands::mongo_preview_many,
            commands::mongo_delete_many,
            commands::mongo_update_many,
            commands::mongo_drop_collection,
            commands::mongo_drop_database,
            commands::mongo_create_index,
            commands::mongo_drop_index,
            commands::mongo_import,
            commands::mongo_connect,
            commands::mongo_disconnect,
            commands::mongo_list_databases,
            commands::mongo_aggregate,
            commands::mongo_create_collection,
            commands::mongo_list_collections,
            commands::mongo_find,
            commands::mongo_count,
            commands::mongo_estimated_count,
            commands::mongo_shell,
            commands::mongo_indexes,
            commands::mongo_export,
            commands::mongo_explain_find,
            commands::mongo_collection_stats,
            mcp::commands::mcp_grant,
            mcp::commands::mcp_needs_consent,
            mcp::commands::mcp_info,
            mcp::commands::mcp_revoke,
            mcp::commands::mcp_status,
            mcp::commands::mcp_write_access,
            commands::connection_write_access,
            mcp::commands::mcp_audit,
        ])
        .run(tauri::generate_context!())
        .expect("error al iniciar Hyrax");
}
