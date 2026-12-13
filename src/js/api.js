// Thin wrapper around the Tauri IPC bridge.
const tauri = window.__TAURI__;

if (!tauri) {
    console.error("Tauri bridge is not available. Start the app through Tauri.");
}

export const invoke = (command, args = {}) => tauri.core.invoke(command, args);

export const listen = (event, handler) => tauri.event.listen(event, handler);

export const convertFileSrc = (path) => tauri.core.convertFileSrc(path);

export const appWindow = tauri.window.getCurrentWindow();

export const tauriDialog = tauri.dialog;
