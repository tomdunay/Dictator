mod dictation;
pub mod engine;
pub mod pipeline;
mod files;
mod models;
mod nlu;
mod rewrite;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            files::fs_read,
            files::fs_write,
            files::convert_with_libreoffice,
            files::startup_file,
            dictation::dictation_start,
            dictation::dictation_stop,
            dictation::audio_devices,
            dictation::dictation_context,
            nlu::nlu_process,
            nlu::cloud_key_status,
            nlu::cloud_key_set,
            rewrite::rewrite_text,
            rewrite::rewrite_cancel,
            models::models_list,
            models::model_download,
            models::model_delete,
            models::hardware_info,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Dictator")
        .run(|_app, event| {
            if let tauri::RunEvent::Exit = event {
                nlu::shutdown_server();
            }
        });
}
