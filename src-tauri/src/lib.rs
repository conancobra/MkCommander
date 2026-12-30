//! MkCommander backend.

mod archive;
mod dialogs;
mod locales;
mod fs_ops;
mod mise;
mod preview;
mod remote;
mod rename;
mod search;
mod settings;
mod shell;
mod state;
mod sync;
mod terminal;
mod util;

use tauri::{Manager, PhysicalPosition, PhysicalSize, WindowEvent};

#[tauri::command]
fn cancel_operation(state: tauri::State<'_, state::AppState>, operation_id: String) {
    state.cancel(&operation_id);
}

fn restore_window(window: &tauri::WebviewWindow) {
    let saved = settings::load().window;
    if saved.width >= 320.0 && saved.height >= 200.0 {
        let _ = window.set_size(PhysicalSize::new(saved.width as u32, saved.height as u32));
    }
    let monitors = window.available_monitors().unwrap_or_default();
    let visible = monitors.iter().any(|monitor| {
        let origin = monitor.position();
        let size = monitor.size();
        saved.x + 80.0 > origin.x as f64
            && saved.x < (origin.x + size.width as i32) as f64 - 80.0
            && saved.y + 40.0 > origin.y as f64
            && saved.y < (origin.y + size.height as i32) as f64 - 40.0
    });
    if visible && saved.x != 0.0 && saved.y != 0.0 {
        let _ = window.set_position(PhysicalPosition::new(saved.x as i32, saved.y as i32));
    } else {
        let _ = window.center();
    }
    if saved.maximized {
        let _ = window.maximize();
    }
}

fn persist_window(window: &tauri::Window) {
    let mut settings = settings::load();
    if let Ok(position) = window.outer_position() {
        settings.window.x = position.x as f64;
        settings.window.y = position.y as f64;
    }
    if let Ok(size) = window.outer_size() {
        settings.window.width = size.width as f64;
        settings.window.height = size.height as f64;
    }
    settings.window.maximized = window.is_maximized().unwrap_or(false);
    let _ = settings::save(&settings);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(state::AppState::new())
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                restore_window(&window);
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { .. } = event {
                persist_window(window);
            }
        })
        .invoke_handler(tauri::generate_handler![
            fs_ops::list_local,
            fs_ops::list_drives,
            fs_ops::create_folder,
            fs_ops::create_empty_file,
            fs_ops::rename_path,
            fs_ops::copy_entries,
            fs_ops::move_entries,
            fs_ops::transfer_conflicts,
            fs_ops::delete_to_trash,
            fs_ops::delete_permanent,
            fs_ops::properties,
            fs_ops::create_empty_file_unique,
            fs_ops::path_exists,
            fs_ops::is_directory,
            fs_ops::parent_path,
            fs_ops::directory_size,
            fs_ops::files_equal,
            dialogs::pick_folder,
            dialogs::pick_file,
            dialogs::save_file,
            dialogs::home_directory,
            dialogs::intro_video_path,
            dialogs::file_stamp,
            search::search,
            search::search_cancel,
            cancel_operation,
            rename::multirename_preview,
            rename::multirename_apply,
            archive::archive_open,
            archive::archive_list,
            archive::archive_close,
            archive::archive_extract_entries,
            archive::archive_extract_entry_temp,
            archive::archive_extract_zip,
            archive::archive_create_zip,
            preview::preview_info,
            preview::is_text_file,
            preview::read_text_preview,
            preview::read_text_pair,
            shell::open_default,
            shell::open_shell,
            shell::open_with,
            shell::print_file,
            shell::open_properties,
            shell::create_shortcut,
            shell::clipboard_set_files,
            shell::clipboard_get_files,
            shell::reveal_in_explorer,
            shell::open_in_editor,
            shell::execute_shell_file,
            shell::system_beep,
            shell::open_url,
            mise::mise_status,
            mise::mise_search,
            mise::mise_run,
            mise::mise_cancel,
            mise::mise_install,
            mise::mise_path_install,
            mise::mise_open_site,
            terminal::terminal_open,
            terminal::terminal_write,
            terminal::terminal_resize,
            terminal::terminal_close,
            terminal::git_exec,
            terminal::install_git,
            terminal::git_context,
            sync::scan_local_files,
            sync::sync_copy_local,
            remote::remote_connect,
            remote::remote_disconnect,
            remote::remote_info,
            remote::remote_list,
            remote::remote_mkdir,
            remote::remote_rename,
            remote::remote_delete,
            remote::remote_download,
            remote::remote_upload,
            remote::remote_path_exists,
            remote::remote_download_file,
            remote::remote_upload_file,
            remote::remote_size,
            remote::remote_scan,
            remote::remote_sync_transfer,
            remote::remote_temp_path,
            remote::remote_join,
            remote::remote_parent_path,
            remote::remote_paths_equal,
            settings::settings_get,
            settings::settings_set,
            settings::profile_save,
            settings::profile_delete,
            settings::favorite_add,
            settings::favorite_remove,
            settings::last_connection_get,
            settings::last_connection_save,
            settings::directories_save,
            settings::language_save,
            locales::locale_list,
            locales::locale_read,
            locales::open_locale_editor,
        ])
        .run(tauri::generate_context!())
        .expect("error while running MkCommander");
}
