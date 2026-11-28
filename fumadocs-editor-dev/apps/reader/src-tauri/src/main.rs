#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use keyring::Entry;
use rand::RngCore;
use std::io::{Read, Write};
use std::process::Stdio;
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, fs, net::{TcpListener, TcpStream}, path::{Path, PathBuf}, process::{Child, Command}, sync::Mutex, thread, time::Duration};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;

const APP_SETTINGS_FILE: &str = "settings.json";
const KEYRING_SERVICE: &str = "com.bookgraph.reader";
const KEYRING_ACCOUNT: &str = "translation-api-key";
const DEFAULT_TRANSLATION_BASE_URL: &str = "https://api.mwapi.dev";
const DEFAULT_TRANSLATION_MODEL: &str = "claude-haiku-5-5";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct AppSettings {
    version: u8,
    onboarding_completed: bool,
    display_name: String,
    provider: String,
    provider_base_url: String,
    model: String,
    target_language: String,
    #[serde(default)]
    profile_image_path: Option<String>,
    library_root: Option<String>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            version: 1,
            onboarding_completed: false,
            display_name: String::new(),
            provider: "openai".to_owned(),
            provider_base_url: String::new(),
            model: String::new(),
            target_language: "vi".to_owned(),
            profile_image_path: None,
            library_root: None,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CredentialStatus {
    configured: bool,
    masked_suffix: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LibraryBook {
    id: String,
    title: String,
    folder_name: String,
    status: String,
    document_id: Option<String>,
    section_count: Option<usize>,
    progress_percent: Option<u8>,
    reason: Option<String>,
    #[serde(flatten)]
    display: BookDisplay,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct BookDisplay {
    #[serde(skip)]
    title: Option<String>,
    authors: Vec<String>,
    editors: Vec<String>,
    cover_image_path: Option<String>,
    cover_status: Option<String>,
    metadata_status: Option<String>,
    metadata_error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LibraryInventory {
    library_name: Option<String>,
    books: Vec<LibraryBook>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase", deserialize = "snake_case"))]
struct MinerUBatchView {
    batch_id: String,
    start_page: u32,
    end_page: u32,
    filename: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct MinerUPreparationView {
    book_id: String,
    title: String,
    workspace_path: String,
    upload_directory: String,
    downloads_directory: String,
    normalized_directory: String,
    batches: Vec<MinerUBatchView>,
}

#[derive(Deserialize)]
struct MinerUManifest {
    doc_id: String,
    title: String,
    batches: Vec<MinerUBatchView>,
}

#[derive(Default)]
struct DesktopState {
    open_books: Mutex<HashMap<String, BookTarget>>,
    book_workspaces: Mutex<HashMap<String, PathBuf>>,
    reader_server: Mutex<Option<Child>>,
    reader_mcp_server: Mutex<Option<Child>>,
    reader_bridge_server: Mutex<Option<Child>>,
    reader_api: Mutex<Option<ReaderApiConfig>>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ReaderApiConfig {
    base_url: String,
    translation_action_token: String,
    bridge_url: String,
    bridge_capability_token: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BookTarget {
    doc_id: String,
    section_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    api_base_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    translation_action_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bridge_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bridge_capability_token: Option<String>,
}

fn app_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|error| format!("Unable to resolve app data: {error}"))
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join(APP_SETTINGS_FILE))
}

fn read_settings(app: &AppHandle) -> Result<AppSettings, String> {
    let path = settings_path(app)?;
    if !path.exists() { return Ok(AppSettings::default()); }
    let raw = fs::read_to_string(&path).map_err(|error| format!("Unable to read settings: {error}"))?;
    serde_json::from_str(&raw).map(preserve_legacy_connection).map_err(|_| "BookGraph settings are invalid. Remove settings.json and try again.".to_owned())
}

fn write_settings(app: &AppHandle, settings: &AppSettings) -> Result<(), String> {
    let path = settings_path(app)?;
    let parent = path.parent().ok_or_else(|| "Unable to resolve settings folder.".to_owned())?;
    fs::create_dir_all(parent).map_err(|error| format!("Unable to create app data folder: {error}"))?;
    let temporary = path.with_extension("json.tmp");
    let data = serde_json::to_vec_pretty(settings).map_err(|error| format!("Unable to serialize settings: {error}"))?;
    fs::write(&temporary, data).map_err(|error| format!("Unable to write settings: {error}"))?;
    fs::rename(temporary, path).map_err(|error| format!("Unable to finalize settings: {error}"))
}

fn credential_entry() -> Result<Entry, String> {
    Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT).map_err(|error| format!("Secure credential store is unavailable: {error}"))
}

fn credential_status() -> Result<CredentialStatus, String> {
    let entry = credential_entry()?;
    match entry.get_password() {
        Ok(value) if !value.trim().is_empty() => Ok(CredentialStatus { configured: true, masked_suffix: Some(value.chars().rev().take(4).collect::<String>().chars().rev().collect()) }),
        Ok(_) | Err(keyring::Error::NoEntry) => Ok(CredentialStatus { configured: false, masked_suffix: None }),
        Err(error) => Err(format!("Unable to read secure credential store: {error}")),
    }
}

fn canonical_directory(path: &Path) -> Result<PathBuf, String> {
    let canonical = path.canonicalize().map_err(|_| "Selected folder is no longer accessible.".to_owned())?;
    if !canonical.is_dir() { return Err("Please select a folder.".to_owned()); }
    Ok(canonical)
}

fn folder_id(path: &Path) -> String {
    // Opaque, process-local mapping. The webview never receives a filesystem path.
    format!("book-{:x}", stable_hash(&path.to_string_lossy()))
}

fn stable_hash(value: &str) -> u64 {
    let mut hash = 0xcbf29ce484222325_u64;
    for byte in value.as_bytes() { hash = (hash ^ u64::from(*byte)).wrapping_mul(0x100000001b3); }
    hash
}

fn library_display(folder: &Path) -> BookDisplay {
    let path = folder.join("book-metadata.json");
    let Some(value) = fs::read_to_string(&path).ok().and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok()) else { return BookDisplay::default(); };
    let names = |key: &str| value.get(key).and_then(|v| v.as_array()).map(|items| items.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect()).unwrap_or_default();
    let cover_version = value.get("version").and_then(|v| v.as_u64()).unwrap_or(1);
    let cover = (cover_version >= 2).then(|| value.get("cover_path").and_then(|v| v.as_str())).flatten().and_then(|relative| {
        let candidate = folder.join(relative).canonicalize().ok()?;
        let root = folder.canonicalize().ok()?;
        if candidate.starts_with(root) && candidate.is_file() { Some(candidate.to_string_lossy().into_owned()) } else { None }
    });
    let mut metadata_status = value.get("ai_status").and_then(|v| v.as_str()).map(str::to_owned);
    // Older versions used the PDF's first page as a cover, which can be a back cover or an illustration.
    let cover_review = value.get("cover_review_version").and_then(|v| v.as_u64()).unwrap_or(1);
    if cover_version < 2 || cover_review < 3 { metadata_status = None; }
    // Parsing/OCR can add front-page evidence after the first metadata attempt.
    if let Some(metadata_time) = fs::metadata(&path).ok().and_then(|v| v.modified().ok()) {
        let newer = fs::read_dir(folder.join("sources/parsed")).ok().map(|entries| entries.filter_map(Result::ok).any(|entry| {
            fs::metadata(entry.path().join("document.json")).ok().and_then(|v| v.modified().ok()).map(|time| time > metadata_time).unwrap_or(false)
        })).unwrap_or(false);
        if newer && metadata_status.as_deref() != Some("ready") { metadata_status = None; }
    }
    BookDisplay {
        title: value.get("title").and_then(|v| v.as_str()).filter(|v| !v.trim().is_empty()).map(str::to_owned),
        authors: names("authors"), editors: names("editors"), cover_image_path: cover,
        cover_status: value.get("cover_status").and_then(|v| v.as_str()).map(str::to_owned),
        metadata_status, metadata_error: value.get("error").and_then(|v| v.as_str()).map(str::to_owned),
    }
}

fn document_metadata(folder: &Path) -> Option<(String, String)> {
    let parsed = folder.join("sources").join("parsed");
    let entries = fs::read_dir(parsed).ok()?;
    let mut documents = entries.filter_map(Result::ok).filter_map(|entry| {
        let metadata = entry.path().join("document.json");
        let raw = fs::read_to_string(metadata).ok()?;
        let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
        Some((value.get("doc_id")?.as_str()?.to_owned(), value.get("title")?.as_str()?.to_owned()))
    });
    let first = documents.next()?;
    if documents.next().is_some() { return None; }
    Some(first)
}

fn first_section_id(folder: &Path, doc_id: &str) -> Option<String> {
    let index = folder.join("sources").join("sections").join(doc_id).join("sections.jsonl");
    let line = fs::read_to_string(index).ok()?.lines().next()?.to_owned();
    let value: serde_json::Value = serde_json::from_str(&line).ok()?;
    value.get("id")?.as_str().map(str::to_owned)
}

fn reading_progress_percent(folder: &Path, doc_id: &str) -> Option<u8> {
    let path = folder.join("reading_plans").join(format!("{doc_id}.json"));
    let raw = fs::read_to_string(path).ok()?;
    let plan: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let section_ids = plan.get("section_ids")?.as_array()?;
    let total = section_ids.len();
    if total == 0 { return None; }
    let completed = plan.get("completed")?.as_array()?;
    let completed_ids: std::collections::HashSet<&str> = completed.iter().filter_map(serde_json::Value::as_str).collect();
    let count = section_ids.iter().filter_map(serde_json::Value::as_str).filter(|id| completed_ids.contains(id)).count();
    Some(((count * 100) / total).min(100) as u8)
}

#[tauri::command]
fn get_app_settings(app: AppHandle) -> Result<AppSettings, String> { read_settings(&app) }

fn preserve_legacy_connection(mut settings: AppSettings) -> AppSettings {
    if settings.provider == "antigravity" {
        settings.provider = "openai-compatible".to_owned();
        let base = settings.provider_base_url.trim().trim_end_matches('/').trim_end_matches("/chat/completions");
        settings.provider_base_url = if base.is_empty() { "http://127.0.0.1:8045/v1".to_owned() }
            else if base.ends_with("/v1") { base.to_owned() } else { format!("{base}/v1") };
        return settings;
    }
    // Existing keys keep their original gateway; never migrate them to an official host.
    if matches!(settings.provider.as_str(), "openai-compatible" | "anthropic-compatible") {
        if settings.provider_base_url.trim().is_empty() { settings.provider_base_url = DEFAULT_TRANSLATION_BASE_URL.to_owned(); }
        if settings.model.trim().is_empty() { settings.model = DEFAULT_TRANSLATION_MODEL.to_owned(); }
    }
    settings
}

fn provider_base<'a>(provider: &str, base: &'a str) -> Result<&'a str, String> {
    if provider == "openai" { return Ok("https://api.openai.com/v1"); }
    if provider == "anthropic" { return Ok("https://api.anthropic.com"); }
    if provider == "gemini" { return Ok("https://generativelanguage.googleapis.com/v1beta/openai"); }
    if !matches!(provider, "openai-compatible" | "anthropic-compatible") {
        return Err("Choose OpenAI, Anthropic, Google Gemini or another API gateway.".to_owned());
    }
    let base = base.trim().trim_end_matches('/');
    if base.is_empty() { return Err("Enter your gateway Base URL.".to_owned()); }
    let url = tauri::Url::parse(base).map_err(|_| "Enter a valid HTTP(S) Base URL.".to_owned())?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none()
        || !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
        return Err("Enter an HTTP(S) Base URL without credentials or query parameters.".to_owned());
    }
    Ok(base)
}

fn translation_connection(settings: &AppSettings) -> Result<(&str, &str, &str), String> {
    let provider = settings.provider.trim();
    let base = provider_base(provider, &settings.provider_base_url)?;
    let model = settings.model.trim();
    if model.is_empty() { return Err("Load models and choose one, or enter its API model ID.".to_owned()); }
    Ok((provider, base, model))
}

fn can_reuse_model_key(settings: &AppSettings, provider: &str, base: &str) -> bool {
    if settings.provider != provider { return false; }
    match (provider_base(&settings.provider, &settings.provider_base_url), provider_base(provider, base)) {
        (Ok(saved), Ok(requested)) => saved == requested,
        _ => false,
    }
}

#[derive(Deserialize, Serialize)]
struct ProviderModel { id: String, name: String }

#[tauri::command]
async fn list_provider_models(provider: String, base_url: String, api_key: String, app: AppHandle) -> Result<Vec<ProviderModel>, String> {
    provider_base(&provider, &base_url)?;
    let key = if api_key.trim().is_empty() {
        let settings = read_settings(&app)?;
        if !can_reuse_model_key(&settings, &provider, &base_url) {
            return Err("Enter the API key for your selected provider and address.".to_owned());
        }
        credential_entry()?.get_password().map_err(|_| "Enter your API key before loading models.".to_owned())?
    } else { api_key.trim().to_owned() };
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(not(debug_assertions))]
        let mut command = { let mut command = bookgraph_command(); command.arg("--desktop-list-models"); command };
        #[cfg(debug_assertions)]
        let mut command = {
            let mut command = Command::new("uv");
            command.arg("--directory").arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../bookgraph"))
                .args(["run", "--extra", "http", "python", "-m", "bookgraph.model_catalog"]);
            command
        };
        let payload = serde_json::to_vec(&serde_json::json!({"provider": provider, "base_url": base_url, "api_key": key}))
            .map_err(|_| "Unable to prepare model-list request.".to_owned())?;
        let mut child = command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped())
            .spawn().map_err(|_| "Unable to start model discovery.".to_owned())?;
        child.stdin.take().ok_or_else(|| "Unable to send model-list request.".to_owned())?
            .write_all(&payload).map_err(|_| "Unable to send model-list request.".to_owned())?;
        let output = child.wait_with_output().map_err(|_| "Unable to read model list.".to_owned())?;
        let value: serde_json::Value = serde_json::from_slice(&output.stdout).map_err(|_| "Model discovery returned an invalid result.".to_owned())?;
        if !output.status.success() {
            return Err(value.get("error").and_then(|value| value.as_str()).unwrap_or("Unable to load models.").to_owned());
        }
        serde_json::from_value(value.get("models").cloned().unwrap_or(serde_json::Value::Null))
            .map_err(|_| "Model discovery returned an invalid model list.".to_owned())
    }).await.map_err(|_| "Model discovery could not finish.".to_owned())?
}

#[tauri::command]
fn save_app_settings(app: AppHandle, settings: AppSettings) -> Result<AppSettings, String> {
    if settings.display_name.trim().is_empty() { return Err("Display name is required.".to_owned()); }
    if settings.target_language != "vi" { return Err("Only Vietnamese is supported in this release.".to_owned()); }
    translation_connection(&settings)?;
    let mut stored = settings;
    stored.library_root = match stored.library_root {
        Some(path) => Some(canonical_directory(Path::new(&path))?.to_string_lossy().into_owned()),
        None => None,
    };
    write_settings(&app, &stored)?;
    Ok(stored)
}

#[tauri::command]
fn get_credential_status() -> Result<CredentialStatus, String> { credential_status() }

#[tauri::command]
fn get_reader_api_config(state: State<DesktopState>) -> Result<Option<ReaderApiConfig>, String> {
    state.reader_api.lock().map(|api| api.clone()).map_err(|_| "Unable to access reader endpoint.".to_owned())
}

#[tauri::command]
fn save_translation_api_key(api_key: String) -> Result<CredentialStatus, String> {
    let key = api_key.trim();
    if key.is_empty() { return Err("API key is required.".to_owned()); }
    credential_entry()?.set_password(key).map_err(|error| format!("Unable to save API key securely: {error}"))?;
    credential_status()
}

#[tauri::command]
fn delete_translation_api_key() -> Result<CredentialStatus, String> {
    let entry = credential_entry()?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => credential_status(),
        Err(error) => Err(format!("Unable to remove API key: {error}")),
    }
}

fn mineru_credential_entry() -> Result<Entry, String> {
    Entry::new(KEYRING_SERVICE, "mineru-api-token")
        .map_err(|_| "Secure credential store is unavailable.".to_owned())
}

#[tauri::command]
fn get_mineru_credential_status() -> Result<CredentialStatus, String> {
    match mineru_credential_entry()?.get_password() {
        Ok(value) if !value.trim().is_empty() => Ok(CredentialStatus {
            configured: true,
            masked_suffix: Some(value.chars().rev().take(4).collect::<String>().chars().rev().collect()),
        }),
        Ok(_) | Err(keyring::Error::NoEntry) => Ok(CredentialStatus { configured: false, masked_suffix: None }),
        Err(_) => Err("Unable to read the saved MinerU token.".to_owned()),
    }
}

#[tauri::command]
fn save_mineru_token(token: String) -> Result<CredentialStatus, String> {
    let token = token.trim();
    if token.is_empty() || token.chars().any(char::is_whitespace) {
        return Err("Enter a valid MinerU API token.".to_owned());
    }
    mineru_credential_entry()?.set_password(token)
        .map_err(|_| "Unable to save the MinerU token securely.".to_owned())?;
    get_mineru_credential_status()
}

#[tauri::command]
fn delete_mineru_token() -> Result<(), String> {
    match mineru_credential_entry()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err("Unable to remove the MinerU token.".to_owned()),
    }
}

#[tauri::command]
async fn import_mineru_step(app: AppHandle, workspace_path: String, retry: bool) -> Result<serde_json::Value, String> {
    let workspace = canonical_directory(Path::new(&workspace_path))?;
    let library = read_settings(&app)?.library_root.ok_or_else(|| "Choose a library first.".to_owned())?;
    if workspace.parent() != Some(canonical_directory(Path::new(&library))?.as_path()) {
        return Err("Select a book in your current library.".to_owned());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let token = mineru_credential_entry()?.get_password()
            .map_err(|_| "Connect your MinerU API token first.".to_owned())?;
        #[cfg(not(debug_assertions))]
        let mut command = { let mut command = bookgraph_command(); command.arg("--desktop-mineru-step"); command };
        #[cfg(debug_assertions)]
        let mut command = {
            let mut command = Command::new("uv");
            command.arg("--directory").arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../bookgraph"))
                .args(["run", "--extra", "parsers", "python", "-m", "bookgraph.mineru_cloud"]);
            command
        };
        let payload = serde_json::to_vec(&serde_json::json!({"workspace": workspace, "token": token, "retry": retry}))
            .map_err(|_| "Unable to prepare MinerU request.".to_owned())?;
        let mut child = command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped())
            .spawn().map_err(|_| "Unable to start MinerU import.".to_owned())?;
        child.stdin.take().ok_or_else(|| "Unable to send MinerU request.".to_owned())?
            .write_all(&payload).map_err(|_| "Unable to send MinerU request.".to_owned())?;
        let output = child.wait_with_output().map_err(|_| "Unable to read MinerU progress.".to_owned())?;
        let value: serde_json::Value = serde_json::from_slice(&output.stdout)
            .map_err(|_| "MinerU import returned an invalid response.".to_owned())?;
        if !output.status.success() {
            return Err(value.get("error").and_then(|v| v.as_str()).unwrap_or("MinerU import failed. Try again.").to_owned());
        }
        Ok(value)
    }).await.map_err(|_| "MinerU import could not finish.".to_owned())?
}

#[tauri::command]
async fn select_profile_image(app: AppHandle) -> Result<Option<String>, String> {
    let selected = app.dialog().file().add_filter("Image", &["png", "jpg", "jpeg", "webp"]).blocking_pick_file();
    let Some(path) = selected else { return Ok(None); };
    let selected_path = path.as_path().ok_or_else(|| "Selected image path is unavailable.".to_owned())?;
    let canonical = selected_path.canonicalize().map_err(|_| "Selected image is no longer accessible.".to_owned())?;
    if !canonical.is_file() { return Err("Please select an image file.".to_owned()); }
    Ok(Some(canonical.to_string_lossy().into_owned()))
}

#[tauri::command]
async fn select_book_pdf(app: AppHandle) -> Result<Option<String>, String> {
    let selected = app.dialog().file()
        .set_directory(default_dialog_directory(&app)?)
        .add_filter("PDF", &["pdf"]).blocking_pick_file();
    let Some(path) = selected else { return Ok(None); };
    let selected_path = path.as_path().ok_or_else(|| "Selected PDF path is unavailable.".to_owned())?;
    let canonical = selected_path.canonicalize().map_err(|_| "Selected PDF is no longer accessible.".to_owned())?;
    if !canonical.is_file() || canonical.extension().and_then(|extension| extension.to_str()).map(|extension| extension.eq_ignore_ascii_case("pdf")) != Some(true) {
        return Err("Please select a PDF file.".to_owned());
    }
    Ok(Some(canonical.to_string_lossy().into_owned()))
}

#[tauri::command]
async fn select_library_root(app: AppHandle) -> Result<Option<String>, String> {
    let selected = app.dialog().file()
        .set_directory(default_dialog_directory(&app)?)
        .blocking_pick_folder();
    let Some(path) = selected else { return Ok(None); };
    let selected_path = path.as_path().ok_or_else(|| "Selected folder path is unavailable.".to_owned())?;
    let canonical = canonical_directory(selected_path)?;
    Ok(Some(canonical.to_string_lossy().into_owned()))
}

fn default_dialog_directory(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().document_dir().ok().filter(|path| path.is_dir())
        .or_else(|| app.path().home_dir().ok().filter(|path| path.is_dir()))
        .ok_or_else(|| "Unable to locate your Documents or Home folder.".to_owned())
}

/// Installed builds use the bundled service and never depend on the developer checkout.
fn bookgraph_command() -> Command {
    #[cfg(not(debug_assertions))]
    {
        let executable = std::env::current_exe().expect("Application executable is unavailable");
        let name = if cfg!(windows) { "bookgraph-service.exe" } else { "bookgraph-service" };
        #[allow(unused_mut)]
        let mut command = Command::new(executable.with_file_name(name));
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // Keep the local service console hidden.
        }
        command
    }
    #[cfg(debug_assertions)]
    {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../bookgraph");
        let mut command = Command::new("uv");
        command.arg("--directory").arg(root).args([
            "run", "--extra", "parsers", "--extra", "http", "--extra", "mcp", "bookgraph",
        ]);
        command
    }
}

fn run_mineru_assist(arguments: &[String]) -> Result<String, String> {
    let output = bookgraph_command()
        .args(arguments)
        .output()
        .map_err(|error| format!("Unable to start BookGraph: {error}"))?;
    if output.status.success() {
        return Ok(String::from_utf8_lossy(&output.stdout).into_owned());
    }
    let details = String::from_utf8_lossy(&output.stderr);
    Err(if details.trim().is_empty() { "BookGraph could not prepare this PDF.".to_owned() } else { format!("BookGraph could not prepare this PDF: {}", details.trim()) })
}

#[tauri::command]
fn mineru_workspace_info(workspace_path: PathBuf) -> Result<MinerUPreparationView, String> {
    let workspace_path = canonical_directory(&workspace_path)?;
    let manifest_path = workspace_path.join("mineru").join("manifest.json");
    let manifest: MinerUManifest = serde_json::from_str(&fs::read_to_string(&manifest_path)
        .map_err(|error| format!("Unable to read MinerU setup: {error}"))?)
        .map_err(|_| "BookGraph created an invalid MinerU setup.".to_owned())?;
    Ok(MinerUPreparationView {
        book_id: manifest.doc_id,
        title: manifest.title,
        workspace_path: workspace_path.to_string_lossy().into_owned(),
        upload_directory: workspace_path.join("mineru/upload-batches").to_string_lossy().into_owned(),
        downloads_directory: workspace_path.join("mineru/downloads").to_string_lossy().into_owned(),
        normalized_directory: workspace_path.join("mineru/normalized").to_string_lossy().into_owned(),
        batches: manifest.batches,
    })
}

#[tauri::command]
async fn prepare_mineru_book(app: AppHandle, pdf_path: String, title: String) -> Result<MinerUPreparationView, String> {
    tauri::async_runtime::spawn_blocking(move || prepare_mineru_book_inner(app, pdf_path, title))
        .await.map_err(|_| "PDF preparation could not finish.".to_owned())?
}

fn prepare_mineru_book_inner(app: AppHandle, pdf_path: String, title: String) -> Result<MinerUPreparationView, String> {
    let settings = read_settings(&app)?;
    let library_root = settings.library_root.ok_or_else(|| "Choose a library folder first.".to_owned())?;
    let output = run_mineru_assist(&[
        "mineru-assist".to_owned(), "prepare".to_owned(), library_root, pdf_path,
        "--title".to_owned(), title,
    ])?;
    let workspace_line = output.lines().find_map(|line| line.strip_prefix("workspace: "))
        .ok_or_else(|| "BookGraph did not return the new workspace location.".to_owned())?;
    // Cache local title evidence before the Library's automatic AI enrichment.
    let _ = run_mineru_assist(&["book-metadata".to_owned(), workspace_line.to_owned()]);
    mineru_workspace_info(PathBuf::from(workspace_line))
}

#[tauri::command]
fn get_mineru_workspace_info(book_id: String, state: State<DesktopState>) -> Result<MinerUPreparationView, String> {
    let path = state.book_workspaces.lock().map_err(|_| "Unable to access library state.".to_owned())?
        .get(&book_id).cloned().ok_or_else(|| "Book is unavailable. Rescan your library and try again.".to_owned())?;
    mineru_workspace_info(path)
}

#[tauri::command]
fn open_mineru_web() -> Result<(), String> {
    open::that("https://mineru.net/OpenSourceTools/Extractor")
        .map_err(|error| format!("Unable to open MinerU Web: {error}"))
}

#[tauri::command]
fn open_mineru_token_page() -> Result<(), String> {
    open::that("https://mineru.net/apiManage/token")
        .map_err(|_| "Unable to open MinerU API management.".to_owned())
}

#[tauri::command]
fn open_local_folder(path: String) -> Result<(), String> {
    let folder = canonical_directory(Path::new(&path))?;
    open::that(folder).map_err(|error| format!("Unable to open folder: {error}"))
}

#[tauri::command]
fn organize_mineru_results(workspace_path: String) -> Result<Vec<String>, String> {
    let workspace = canonical_directory(Path::new(&workspace_path))?;
    let workspace_arg = workspace.to_string_lossy().into_owned();
    let output = run_mineru_assist(&["mineru-assist".to_owned(), "organize".to_owned(), workspace_arg.clone()])?;
    let batches = output.strip_prefix("organized MinerU results: ").unwrap_or("").split(", ").filter(|item| !item.is_empty()).map(str::to_owned).collect::<Vec<_>>();
    run_mineru_assist(&["mineru-assist".to_owned(), "build".to_owned(), workspace_arg])?;
    Ok(batches)
}

#[tauri::command]
fn create_library_folder(parent_path: String, folder_name: String) -> Result<String, String> {
    let parent = canonical_directory(Path::new(&parent_path))?;
    let name = folder_name.trim();
    if name.is_empty() || name == "." || name == ".." || Path::new(name).file_name().and_then(|part| part.to_str()) != Some(name) {
        return Err("Library name must be a single folder name.".to_owned());
    }
    let library_root = parent.join(name);
    if library_root.exists() { return Err("A folder with that name already exists.".to_owned()); }
    fs::create_dir(&library_root).map_err(|error| format!("Unable to create library folder: {error}"))?;
    Ok(library_root.to_string_lossy().into_owned())
}

#[tauri::command]
fn scan_library(app: AppHandle, state: State<DesktopState>) -> Result<LibraryInventory, String> {
    let settings = read_settings(&app)?;
    let Some(root) = settings.library_root else { return Ok(LibraryInventory { library_name: None, books: Vec::new() }); };
    let root = canonical_directory(Path::new(&root))?;
    let library_name = root.file_name().and_then(|name| name.to_str()).map(str::to_owned);
    let mut targets = state.open_books.lock().map_err(|_| "Unable to access library state.".to_owned())?;
    let mut workspaces = state.book_workspaces.lock().map_err(|_| "Unable to access library state.".to_owned())?;
    targets.clear();
    workspaces.clear();
    let mut books = Vec::new();
    for entry in fs::read_dir(&root).map_err(|error| format!("Unable to read library folder: {error}"))? {
        let entry = match entry { Ok(entry) => entry, Err(_) => continue };
        let path = entry.path();
        if !path.is_dir() || entry.file_name().to_string_lossy().starts_with('.') { continue; }
        let folder_name = entry.file_name().to_string_lossy().into_owned();
        let display = library_display(&path);
        let id = folder_id(&path);
        workspaces.insert(id.clone(), path.clone());
        let manifest = path.join("bookgraph.toml");
        let Some((doc_id, title)) = document_metadata(&path) else {
            let (status, reason) = if manifest.exists() { ("not_prepared", "BookGraph workspace is missing a single reader-ready document.") } else { ("invalid", "This folder does not contain a BookGraph workspace.") };
            books.push(LibraryBook { id, title: display.title.clone().unwrap_or_else(|| folder_name.clone()), folder_name, status: status.to_owned(), document_id: None, section_count: None, progress_percent: None, reason: Some(reason.to_owned()), display });
            continue;
        };
        let title = display.title.clone().unwrap_or(title);
        let Some(section_id) = first_section_id(&path, &doc_id) else {
            books.push(LibraryBook { id, title, folder_name, status: "not_prepared".to_owned(), document_id: Some(doc_id), section_count: None, progress_percent: None, reason: Some("No readable sections were found for this document.".to_owned()), display });
            continue;
        };
        let section_count = fs::read_to_string(path.join("sources").join("sections").join(&doc_id).join("sections.jsonl")).map(|raw| raw.lines().count()).ok();
        targets.insert(id.clone(), BookTarget {
            doc_id: doc_id.clone(),
            section_id,
            api_base_url: None,
            translation_action_token: None,
            bridge_url: None,
            bridge_capability_token: None,
        });
        let progress_percent = reading_progress_percent(&path, &doc_id);
        books.push(LibraryBook { id, title, folder_name, status: "ready".to_owned(), document_id: Some(doc_id), section_count, progress_percent, reason: None, display });
    }
    books.sort_by(|left, right| left.title.to_lowercase().cmp(&right.title.to_lowercase()));
    Ok(LibraryInventory { library_name, books })
}

#[tauri::command]
fn remove_book(book_id: String, app: AppHandle, state: State<DesktopState>) -> Result<(), String> {
    let workspace = state.book_workspaces.lock().map_err(|_| "Unable to access library state.".to_owned())?
        .get(&book_id).cloned().ok_or_else(|| "Book is unavailable. Rescan your library and try again.".to_owned())?;
    let settings = read_settings(&app)?;
    let root = canonical_directory(Path::new(settings.library_root.as_deref().ok_or_else(|| "Choose a library folder first.".to_owned())?))?;
    let workspace = workspace.canonicalize().map_err(|_| "Book workspace is no longer available.".to_owned())?;
    if workspace.parent() != Some(root.as_path()) {
        return Err("Only an immediate book workspace inside your library can be removed.".to_owned());
    }
    trash::delete(&workspace).map_err(|error| format!("Unable to move this book to Trash: {error}"))?;
    state.open_books.lock().map_err(|_| "Unable to update library state.".to_owned())?.remove(&book_id);
    state.book_workspaces.lock().map_err(|_| "Unable to update library state.".to_owned())?.remove(&book_id);
    Ok(())
}

#[tauri::command]
async fn enrich_book_metadata(book_id: String, force: Option<bool>, app: AppHandle, state: State<'_, DesktopState>) -> Result<serde_json::Value, String> {
    let workspace = state.book_workspaces.lock().map_err(|_| "Unable to access library state.".to_owned())?.get(&book_id).cloned().ok_or_else(|| "Book workspace is unavailable. Rescan the library.".to_owned())?;
    let settings = read_settings(&app)?;
    translation_connection(&settings)?;
    let api_key = credential_entry()?.get_password().map_err(|_| "Add your AI API key in BookGraph settings to fill book details.".to_owned())?;
    tauri::async_runtime::spawn_blocking(move || {
        let (provider, base, model) = translation_connection(&settings)?;
        let mut command = bookgraph_command();
        command.arg("book-metadata").arg(workspace).arg("--ai")
            .env("BOOKGRAPH_TRANSLATION_API_KEY", api_key)
            .env("BOOKGRAPH_TRANSLATION_PROVIDER", provider)
            .env("BOOKGRAPH_TRANSLATION_BASE_URL", base)
            .env("BOOKGRAPH_TRANSLATION_MODEL", model);
        if force.unwrap_or(false) { command.arg("--force"); }
        let output = command.output().map_err(|error| format!("Unable to start book details: {error}"))?;
        if !output.status.success() { return Err("Unable to fill book details. Check the book workspace and retry.".to_owned()); }
        serde_json::from_slice(&output.stdout).map_err(|_| "Book details returned an invalid response.".to_owned())
    }).await.map_err(|error| format!("Book details could not finish: {error}"))?
}

fn reader_command(
    workspace: &Path,
    settings: &AppSettings,
    api_key: &str,
    translation_action_token: &str,
    port: u16,
) -> Result<Command, String> {
    let (provider, base, model) = translation_connection(settings)?;
    let mut command = bookgraph_command();
    command.arg("serve-http")
        .arg(workspace).arg("--host").arg("127.0.0.1").arg("--port").arg(port.to_string())
        .args(["--allowed-origin", "http://localhost:5173", "--allowed-origin", "http://127.0.0.1:5173", "--allowed-origin", "tauri://localhost", "--allowed-origin", "http://tauri.localhost", "--allowed-origin", "https://tauri.localhost"])
        // Credentials and action capability are passed only to the owned Python sidecar.
        .env("BOOKGRAPH_TRANSLATION_API_KEY", api_key)
        .env("BOOKGRAPH_TRANSLATION_ACTION_TOKEN", translation_action_token)
        .env("BOOKGRAPH_TRANSLATION_PROVIDER", provider)
        .env("BOOKGRAPH_TRANSLATION_BASE_URL", base)
        .env("BOOKGRAPH_TRANSLATION_MODEL", model);
    Ok(command)
}

fn reader_mcp_command(workspace: &Path, token: &str, port: u16) -> Command {
    let mut command = bookgraph_command();
    command.arg("serve-reader-mcp").arg(workspace)
        .args(["--host", "127.0.0.1", "--port"]).arg(port.to_string())
        .args(["--path", "/mcp"])
        .env("BOOKGRAPH_READER_MCP_TOKEN", token);
    command
}

fn reader_bridge_command(
    workspace: &Path, bridge_token: &str, mcp_url: &str, mcp_token: &str, port: u16,
) -> Command {
    let mut command = bookgraph_command();
    command.arg("serve-reader-bridge").arg(workspace)
        .args(["--host", "127.0.0.1", "--port"]).arg(port.to_string())
        .env("BOOKGRAPH_READER_BRIDGE_TOKEN", bridge_token)
        .env("BOOKGRAPH_READER_MCP_URL", mcp_url)
        .env("BOOKGRAPH_READER_MCP_TOKEN", mcp_token);
    command
}

fn reader_mcp_ready(address: std::net::SocketAddr, token: &str) -> bool {
    let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_millis(100)) else {
        return false;
    };
    if stream.set_read_timeout(Some(Duration::from_millis(100))).is_err()
        || stream.set_write_timeout(Some(Duration::from_millis(100))).is_err()
    {
        return false;
    }
    let request = format!(
        "GET /mcp HTTP/1.1\r\nHost: {address}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut response = [0_u8; 64];
    let Ok(read) = stream.read(&mut response) else {
        return false;
    };
    std::str::from_utf8(&response[..read])
        .ok()
        .is_some_and(|line| line.starts_with("HTTP/1.") && line.contains(" 405 "))
}

fn reader_services_ready(
    api_address: std::net::SocketAddr,
    mcp_address: std::net::SocketAddr,
    mcp_token: &str,
    bridge_address: std::net::SocketAddr,
) -> bool {
    TcpStream::connect_timeout(&api_address, Duration::from_millis(100)).is_ok()
        && reader_mcp_ready(mcp_address, mcp_token)
        && TcpStream::connect_timeout(&bridge_address, Duration::from_millis(100)).is_ok()
}

fn stop_reader(child: &mut Child) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .creation_flags(0x08000000).status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn reader_capability_token() -> String {
    let mut bytes = [0_u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn start_reader_server(
    workspace: &Path, state: &DesktopState, settings: &AppSettings,
) -> Result<ReaderApiConfig, String> {
    let api_key = credential_entry()?.get_password().map_err(|error| match error {
        keyring::Error::NoEntry => "Add a translation API key in BookGraph settings before translating.".to_owned(),
        _ => format!("Unable to read the translation API key from secure storage: {error}"),
    })?;
    if api_key.trim().is_empty() {
        return Err("Add a translation API key in BookGraph settings before translating.".to_owned());
    }
    back_to_library_inner(state);
    let reserve_port = || -> Result<(std::net::SocketAddr, TcpListener), String> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|error| format!("Unable to reserve a local reader port: {error}"))?;
        let address = listener.local_addr().map_err(|error| error.to_string())?;
        Ok((address, listener))
    };
    let (api_address, api_listener) = reserve_port()?;
    let (mcp_address, mcp_listener) = reserve_port()?;
    let (bridge_address, bridge_listener) = reserve_port()?;
    drop(api_listener);
    drop(mcp_listener);
    drop(bridge_listener);
    let api = ReaderApiConfig {
        base_url: format!("http://{api_address}"),
        translation_action_token: reader_capability_token(),
        bridge_url: format!("http://{bridge_address}"),
        bridge_capability_token: reader_capability_token(),
    };
    let mcp_token = reader_capability_token();
    let mut api_child = reader_command(workspace, settings, &api_key, &api.translation_action_token, api_address.port())?
        .spawn().map_err(|error| format!("Unable to start the local BookGraph reader service: {error}"))?;
    let mut mcp_child = reader_mcp_command(workspace, &mcp_token, mcp_address.port()).spawn()
        .map_err(|error| format!("Unable to start the local BookGraph reader MCP service: {error}"))?;
    let mut bridge_child = reader_bridge_command(
        workspace, &api.bridge_capability_token, &format!("http://{mcp_address}/mcp"),
        &mcp_token, bridge_address.port(),
    ).spawn().map_err(|error| format!("Unable to start the local BookGraph chat service: {error}"))?;
    for _ in 0..300 {
        if api_child.try_wait().map_err(|error| error.to_string())?.is_some()
            || mcp_child.try_wait().map_err(|error| error.to_string())?.is_some()
            || bridge_child.try_wait().map_err(|error| error.to_string())?.is_some() {
            stop_reader(&mut api_child);
            stop_reader(&mut mcp_child);
            stop_reader(&mut bridge_child);
            return Err("A local BookGraph reader service exited before it was ready.".to_owned());
        }
        if reader_services_ready(api_address, mcp_address, &mcp_token, bridge_address) {
            *state.reader_server.lock().map_err(|_| "Unable to access reader server state.".to_owned())? = Some(api_child);
            *state.reader_mcp_server.lock().map_err(|_| "Unable to access reader MCP state.".to_owned())? = Some(mcp_child);
            *state.reader_bridge_server.lock().map_err(|_| "Unable to access reader bridge state.".to_owned())? = Some(bridge_child);
            *state.reader_api.lock().map_err(|_| "Unable to access reader endpoint.".to_owned())? = Some(api.clone());
            return Ok(api);
        }
        thread::sleep(Duration::from_millis(100));
    }
    stop_reader(&mut api_child);
    stop_reader(&mut mcp_child);
    stop_reader(&mut bridge_child);
    Err("The local BookGraph reader services did not start in time.".to_owned())
}
#[tauri::command]
fn open_book(book_id: String, app: AppHandle, state: State<DesktopState>) -> Result<BookTarget, String> {
    let mut target = state.open_books.lock().map_err(|_| "Unable to access library state.".to_owned())?.get(&book_id).cloned().ok_or_else(|| "Book is unavailable. Rescan your library and try again.".to_owned())?;
    let workspace = state.book_workspaces.lock().map_err(|_| "Unable to access library state.".to_owned())?.get(&book_id).cloned().ok_or_else(|| "Book workspace is unavailable. Rescan your library and try again.".to_owned())?;
    let settings = read_settings(&app)?;
    let api = start_reader_server(&workspace, &state, &settings)?;
    target.api_base_url = Some(api.base_url);
    target.translation_action_token = Some(api.translation_action_token);
    target.bridge_url = Some(api.bridge_url);
    target.bridge_capability_token = Some(api.bridge_capability_token);
    Ok(target)
}

fn back_to_library_inner(state: &DesktopState) {
    if let Ok(mut api) = state.reader_api.lock() { *api = None; }
    for service in [&state.reader_server, &state.reader_mcp_server, &state.reader_bridge_server] {
        if let Ok(mut child) = service.lock() {
            if let Some(mut process) = child.take() { stop_reader(&mut process); }
        }
    }
}

#[tauri::command]
fn back_to_library(state: State<DesktopState>) { back_to_library_inner(&state); }


#[cfg(target_os = "linux")]
fn integrate_appimage() -> Result<(), String> {
    let Some(image) = std::env::var_os("APPIMAGE") else { return Ok(()); };
    let image = PathBuf::from(image).canonicalize().map_err(|e| e.to_string())?;
    let image = image.to_string_lossy();
    if image.contains(['\n', '\r']) { return Err("Unsupported AppImage path".to_owned()); }
    let data = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/share")))
        .ok_or_else(|| "User data directory is unavailable".to_owned())?;
    let icons = data.join("icons/hicolor/512x512/apps");
    let applications = data.join("applications");
    fs::create_dir_all(&icons).map_err(|e| e.to_string())?;
    fs::create_dir_all(&applications).map_err(|e| e.to_string())?;
    let icon = include_bytes!("../icons/icon.png");
    let icon_path = icons.join("bookgraph-desktop.png");
    if fs::read(&icon_path).ok().as_deref() != Some(icon.as_slice()) {
        fs::write(&icon_path, icon).map_err(|e| e.to_string())?;
    }
    let escaped = image.replace('\\', "\\\\").replace('"', "\\\"")
        .replace('`', "\\`").replace('$', "\\$").replace('%', "%%");
    let entry = format!("[Desktop Entry]\nType=Application\nName=BookGraph\nExec=\"{escaped}\"\nIcon=bookgraph-desktop\nTerminal=false\nCategories=Education;\nStartupWMClass=bookgraph-desktop\nStartupNotify=true\n");
    let desktop = applications.join("bookgraph-desktop.desktop");
    if fs::read_to_string(&desktop).ok().as_deref() != Some(entry.as_str()) {
        fs::write(desktop, entry).map_err(|e| e.to_string())?;
        let _ = Command::new("update-desktop-database").arg(&applications).status();
    }
    let _ = Command::new("gtk-update-icon-cache").args(["-f", "-t"])
        .arg(data.join("icons/hicolor")).status();
    Ok(())
}

fn main() {
    // Register before GTK creates the first window so Wayland can resolve its app ID.
    #[cfg(target_os = "linux")]
    if let Err(error) = integrate_appimage() {
        eprintln!("Unable to register BookGraph desktop icon: {error}");
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        .manage(DesktopState::default())
        .invoke_handler(tauri::generate_handler![open_mineru_token_page, get_mineru_credential_status, save_mineru_token, delete_mineru_token, import_mineru_step, get_reader_api_config, get_app_settings, save_app_settings, get_credential_status, list_provider_models, save_translation_api_key, delete_translation_api_key, select_profile_image, select_book_pdf, select_library_root, prepare_mineru_book, get_mineru_workspace_info, open_mineru_web, open_local_folder, organize_mineru_results, create_library_folder, scan_library, remove_book, enrich_book_metadata, open_book, back_to_library])
        .build(tauri::generate_context!())
        .expect("error while building BookGraph desktop application")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                back_to_library(app.state::<DesktopState>());
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn official_connections_override_stale_gateway_addresses() {
        let mut settings = AppSettings::default();
        settings.model = "selected-model".to_owned();
        settings.provider_base_url = "https://old-gateway.invalid".to_owned();
        assert_eq!(translation_connection(&settings).unwrap(), ("openai", "https://api.openai.com/v1", "selected-model"));
        settings.provider = "anthropic".to_owned();
        assert_eq!(translation_connection(&settings).unwrap(), ("anthropic", "https://api.anthropic.com", "selected-model"));
    }

    #[test]
    fn old_gateway_credentials_keep_their_previous_connection() {
        let mut settings = AppSettings::default();
        settings.provider = "anthropic-compatible".to_owned();
        let settings = preserve_legacy_connection(settings);
        assert_eq!(settings.provider_base_url, DEFAULT_TRANSLATION_BASE_URL);
        assert_eq!(settings.model, DEFAULT_TRANSLATION_MODEL);
        assert!(can_reuse_model_key(&settings, "anthropic-compatible", DEFAULT_TRANSLATION_BASE_URL));
        assert!(!can_reuse_model_key(&settings, "anthropic", ""));
        assert!(!can_reuse_model_key(&settings, "anthropic-compatible", "https://other.invalid"));
        let mut custom = AppSettings::default();
        custom.provider = "openai-compatible".to_owned();
        custom.model = "model".to_owned();
        assert!(translation_connection(&custom).is_err());
    }

    #[test]
    fn reader_passes_credentials_and_action_capability_to_its_owned_port() {
        let mut settings = AppSettings::default();
        settings.provider = "anthropic-compatible".to_owned();
        settings.provider_base_url = "https://example.invalid/v1".to_owned();
        settings.model = "test-model".to_owned();
        let command = reader_command(
            Path::new("/tmp/test-book"),
            &settings,
            "test-canary-not-a-real-key",
            "test-action-capability",
            54321,
        ).unwrap();
        let env: HashMap<_, _> = command.get_envs().filter_map(|(key, value)| value.map(|value| (key.to_string_lossy().into_owned(), value.to_string_lossy().into_owned()))).collect();
        assert_eq!(env.get("BOOKGRAPH_TRANSLATION_API_KEY").map(String::as_str), Some("test-canary-not-a-real-key"));
        assert_eq!(env.get("BOOKGRAPH_TRANSLATION_ACTION_TOKEN").map(String::as_str), Some("test-action-capability"));
        assert_eq!(env.get("BOOKGRAPH_TRANSLATION_PROVIDER").map(String::as_str), Some("anthropic-compatible"));
        assert_eq!(env.get("BOOKGRAPH_TRANSLATION_BASE_URL").map(String::as_str), Some("https://example.invalid/v1"));
        assert_eq!(env.get("BOOKGRAPH_TRANSLATION_MODEL").map(String::as_str), Some("test-model"));
        let args: Vec<_> = command.get_args().map(|arg| arg.to_string_lossy().into_owned()).collect();
        assert!(args.windows(2).any(|pair| pair == ["--port", "54321"]));
        assert!(!args.iter().any(|arg| arg.contains("canary") || arg.contains("capability")));
    }

    #[test]
    fn reader_mcp_and_bridge_keep_capabilities_out_of_arguments() {
        let mcp = reader_mcp_command(Path::new("/tmp/test-book"), "mcp-capability", 54322);
        let bridge = reader_bridge_command(
            Path::new("/tmp/test-book"),
            "bridge-capability",
            "http://127.0.0.1:54322/mcp",
            "mcp-capability",
            54323,
        );
        let mcp_env: HashMap<_, _> = mcp
            .get_envs()
            .filter_map(|(key, value)| {
                value.map(|value| (key.to_string_lossy().into_owned(), value.to_string_lossy().into_owned()))
            })
            .collect();
        let bridge_env: HashMap<_, _> = bridge
            .get_envs()
            .filter_map(|(key, value)| {
                value.map(|value| (key.to_string_lossy().into_owned(), value.to_string_lossy().into_owned()))
            })
            .collect();
        assert_eq!(mcp_env.get("BOOKGRAPH_READER_MCP_TOKEN").map(String::as_str), Some("mcp-capability"));
        assert_eq!(bridge_env.get("BOOKGRAPH_READER_BRIDGE_TOKEN").map(String::as_str), Some("bridge-capability"));
        assert_eq!(bridge_env.get("BOOKGRAPH_READER_MCP_URL").map(String::as_str), Some("http://127.0.0.1:54322/mcp"));
        assert_eq!(bridge_env.get("BOOKGRAPH_READER_MCP_TOKEN").map(String::as_str), Some("mcp-capability"));
        for command in [&mcp, &bridge] {
            assert!(!command.get_args().any(|arg| {
                let arg = arg.to_string_lossy();
                arg.contains("capability") || arg.contains("127.0.0.1:54322/mcp")
            }));
        }
    }

    #[test]
    fn reader_mcp_readiness_requires_an_authenticated_http_endpoint() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0_u8; 512];
            let read = stream.read(&mut request).unwrap();
            let request = std::str::from_utf8(&request[..read]).unwrap();
            assert!(request.contains("Authorization: Bearer test-capability\r\n"));
            stream
                .write_all(b"HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n")
                .unwrap();
        });

        assert!(reader_mcp_ready(address, "test-capability"));
        server.join().unwrap();
    }

    #[test]
    fn gemini_is_an_official_google_connection() {
        let mut settings = AppSettings::default();
        settings.provider = "gemini".to_owned();
        settings.model = "gemini-text-model".to_owned();
        settings.provider_base_url = "http://localhost:8045".to_owned();
        assert_eq!(translation_connection(&settings).unwrap(), ("gemini", "https://generativelanguage.googleapis.com/v1beta/openai", "gemini-text-model"));
        assert!(!can_reuse_model_key(&settings, "openai-compatible", "http://localhost:8045"));
    }

    #[test]
    fn removed_proxy_preset_migrates_to_a_custom_gateway_not_google() {
        let mut settings = AppSettings::default();
        settings.provider = "antigravity".to_owned();
        settings.provider_base_url = "http://localhost:8045/gateway".to_owned();
        settings.model = "existing-model".to_owned();
        let saved = preserve_legacy_connection(settings);
        assert_eq!(saved.provider, "openai-compatible");
        assert_eq!(saved.provider_base_url, "http://localhost:8045/gateway/v1");
        assert_eq!(saved.model, "existing-model");
    }

    #[test]
    #[ignore = "requires the logged-in user's OS credential store"]
    fn credential_store_persists_across_new_entries() {
        let service = format!("com.bookgraph.reader.canary.{}", std::process::id());
        let entry = Entry::new(&service, "test-only").expect("credential entry");
        entry.set_password("test-canary-not-a-real-key").expect("save canary");
        let loaded = Entry::new(&service, "test-only").expect("new credential entry").get_password();
        entry.delete_credential().expect("delete canary");
        assert_eq!(loaded.expect("read canary from new entry"), "test-canary-not-a-real-key");
    }
}
