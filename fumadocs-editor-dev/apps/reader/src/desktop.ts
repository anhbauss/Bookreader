import { convertFileSrc, invoke, isTauri } from "@tauri-apps/api/core";
import { setRuntimeApiBaseUrl } from "./api";

export type TranslationProvider = "openai" | "anthropic" | "openai-compatible" | "anthropic-compatible" | "gemini";

export type AppSettings = {
  version: 1;
  onboardingCompleted: boolean;
  displayName: string;
  provider: TranslationProvider;
  providerBaseUrl: string;
  model: string;
  targetLanguage: "vi";
  profileImagePath: string | null;
  libraryRoot: string | null;
};

export type ProviderModel = { id: string; name: string };

export type ReaderApiConfig = {
  bridgeUrl: string | null;
  bridgeCapabilityToken: string | null;
};

export type CredentialStatus = {
  configured: boolean;
  maskedSuffix: string | null;
};

export type LibraryBook = {
  id: string;
  title: string;
  folderName: string;
  authors?: string[];
  editors?: string[];
  coverImagePath?: string | null;
  coverStatus?: "unchecked" | "selected" | "no_match" | "no_candidate" | "failed" | null;
  metadataStatus?: "not_requested" | "running" | "ready" | "needs_review" | "failed" | null;
  metadataError?: string | null;
  status: "ready" | "not_prepared" | "invalid" | "unavailable";
  documentId: string | null;
  sectionCount: number | null;
  progressPercent: number | null;
  reason: string | null;
};

export type LibraryInventory = {
  libraryName: string | null;
  books: LibraryBook[];
};

export type MinerUBatch = {
  batchId: string;
  startPage: number;
  endPage: number;
  filename: string;
};

export type MinerUPreparation = {
  bookId: string;
  title: string;
  workspacePath: string;
  uploadDirectory: string;
  downloadsDirectory: string;
  normalizedDirectory: string;
  batches: MinerUBatch[];
};

export type MinerUProgress = {
  status: "uploaded" | "running" | "downloaded" | "ready" | "failed";
  message: string;
  completedBatches: number;
  totalBatches: number;
};

export type DesktopApi = {
  getAppSettings(): Promise<AppSettings>;
  saveAppSettings(settings: AppSettings): Promise<AppSettings>;
  getCredentialStatus(): Promise<CredentialStatus>;
  listProviderModels(provider: TranslationProvider, baseUrl: string, apiKey: string): Promise<ProviderModel[]>;
  saveTranslationApiKey(apiKey: string): Promise<CredentialStatus>;
  deleteTranslationApiKey(): Promise<CredentialStatus>;
  selectProfileImage(): Promise<string | null>;
  selectLibraryRoot(): Promise<string | null>;
  createLibraryFolder(parentPath: string, folderName: string): Promise<string>;
  selectBookPdf(): Promise<string | null>;
  prepareMinerUBook(pdfPath: string, title: string): Promise<MinerUPreparation>;
  getMinerUCredentialStatus(): Promise<CredentialStatus>;
  saveMinerUToken(token: string): Promise<CredentialStatus>;
  deleteMinerUToken(): Promise<void>;
  importMinerUStep(workspacePath: string, retry?: boolean): Promise<MinerUProgress>;
  openLocalFolder(path: string): Promise<void>;
  organizeMinerUResults(workspacePath: string): Promise<string[]>;
  openMinerUWeb(): Promise<void>;
  openMinerUTokenPage(): Promise<void>;
  getMinerUWorkspaceInfo(bookId: string): Promise<MinerUPreparation>;
  scanLibrary(): Promise<LibraryInventory>;
  removeBook(bookId: string): Promise<void>;
  enrichBookMetadata(bookId: string, force?: boolean): Promise<{ doc_id: string; ai_status: string; error: string | null }>;
  openBook(bookId: string): Promise<{ docId: string; sectionId: string; bridgeUrl?: string | null; bridgeCapabilityToken?: string | null }>;
  getReaderApiConfig(): Promise<ReaderApiConfig>;
  backToLibrary(): Promise<void>;
};

type TauriInvoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

type TauriWindow = Window & {
  __BOOKGRAPH_DESKTOP__?: DesktopApi;
  __TAURI__?: { core?: { invoke: TauriInvoke } };
};

const DEFAULT_SETTINGS: AppSettings = {
  version: 1,
  onboardingCompleted: false,
  displayName: "",
  provider: "openai",
  providerBaseUrl: "",
  model: "",
  targetLanguage: "vi",
  profileImagePath: null,
  libraryRoot: null,
};

const browserSettingsKey = "bookgraph-desktop-settings";
const browserKeyStatusKey = "bookgraph-desktop-key-configured";

function browserStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function readBrowserSettings(): AppSettings {
  try {
    const raw = browserStorage()?.getItem(browserSettingsKey);
    if (!raw) return DEFAULT_SETTINGS;
    const candidate = JSON.parse(raw) as Partial<AppSettings>;
    return {
      ...DEFAULT_SETTINGS,
      ...candidate,
      libraryRoot: typeof candidate.libraryRoot === "string" ? candidate.libraryRoot : null,
      onboardingCompleted: candidate.onboardingCompleted === true,
      displayName: typeof candidate.displayName === "string" ? candidate.displayName : "",
      provider: String(candidate.provider) === "antigravity" ? "openai-compatible" : candidate.provider === "gemini" || candidate.provider === "anthropic" || candidate.provider === "openai" || candidate.provider === "anthropic-compatible" || candidate.provider === "openai-compatible" ? candidate.provider : "openai",
      providerBaseUrl: typeof candidate.providerBaseUrl === "string" ? candidate.providerBaseUrl : String(candidate.provider) === "antigravity" ? "http://127.0.0.1:8045/v1" : "",
      model: typeof candidate.model === "string" ? candidate.model : "",
      profileImagePath: typeof candidate.profileImagePath === "string" ? candidate.profileImagePath : null,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function writeBrowserSettings(settings: AppSettings): AppSettings {
  try {
    browserStorage()?.setItem(browserSettingsKey, JSON.stringify(settings));
  } catch {
    // Browser preview is intentionally best-effort. Desktop builds use native storage.
  }
  return settings;
}

function browserApi(): DesktopApi {
  return {
    async getAppSettings() { return readBrowserSettings(); },
    async saveAppSettings(settings) { return writeBrowserSettings(settings); },
    async listProviderModels() { throw new Error("Load models in the desktop application, or enter the model ID manually."); },
    async getCredentialStatus() {
      return { configured: browserStorage()?.getItem(browserKeyStatusKey) === "true", maskedSuffix: null };
    },
    async saveTranslationApiKey(apiKey) {
      if (!apiKey.trim()) throw new Error("API key is required.");
      // The browser preview deliberately never persists the API key.
      browserStorage()?.setItem(browserKeyStatusKey, "true");
      return { configured: true, maskedSuffix: apiKey.trim().slice(-4) || null };
    },
    async deleteTranslationApiKey() {
      browserStorage()?.removeItem(browserKeyStatusKey);
      return { configured: false, maskedSuffix: null };
    },
    async selectProfileImage() {
      throw new Error("Profile image selection is available in the desktop application.");
    },
    async selectLibraryRoot() {
      throw new Error("Folder selection is available in the desktop application.");
    },
    async createLibraryFolder() {
      throw new Error("Creating a library folder is available in the desktop application.");
    },
    async selectBookPdf() { throw new Error("PDF selection is available in the desktop application."); },
    async prepareMinerUBook() { throw new Error("Book preparation is available in the desktop application."); },
    async getMinerUCredentialStatus() { return { configured: false, maskedSuffix: null }; },
    async saveMinerUToken() { throw new Error("Connect MinerU in the desktop application."); },
    async deleteMinerUToken() { throw new Error("Manage MinerU in the desktop application."); },
    async importMinerUStep() { throw new Error("Automatic import requires the desktop application."); },
    async openLocalFolder() { throw new Error("Opening a local folder is available in the desktop application."); },
    async organizeMinerUResults() { throw new Error("MinerU result organization is available in the desktop application."); },
    async openMinerUWeb() { throw new Error("MinerU Web is available in the desktop application."); },
    async openMinerUTokenPage() { window.open("https://mineru.net/apiManage/token", "_blank", "noopener,noreferrer"); },
    async getMinerUWorkspaceInfo() { throw new Error("MinerU workspace information is available in the desktop application."); },
    async scanLibrary() { return { libraryName: null, books: [] }; },
    async removeBook() { throw new Error("Removing a book requires the desktop application."); },
    async enrichBookMetadata() { throw new Error("AI book details require the desktop application."); },
    async openBook() { throw new Error("Opening a local BookGraph workspace requires the desktop application."); },
    async getReaderApiConfig() { return { bridgeUrl: null, bridgeCapabilityToken: null }; },
    async backToLibrary() {},
  };
}

function tauriApi(invoke: TauriInvoke): DesktopApi {
  return {
    getAppSettings: async () => {
      const settings = await invoke<AppSettings>("get_app_settings");
      // Restore the endpoint and approved action capability after refreshing a reader window.
      const readerApi = await invoke<{ baseUrl: string; translationActionToken: string } | null>("get_reader_api_config").catch(() => null);
      setRuntimeApiBaseUrl(readerApi?.baseUrl ?? null, readerApi?.translationActionToken);
      return settings;
    },
    saveAppSettings: (settings) => invoke<AppSettings>("save_app_settings", { settings }),
    getCredentialStatus: () => invoke<CredentialStatus>("get_credential_status"),
    listProviderModels: (provider, baseUrl, apiKey) => invoke<ProviderModel[]>("list_provider_models", { provider, baseUrl, apiKey }),
    saveTranslationApiKey: (apiKey) => invoke<CredentialStatus>("save_translation_api_key", { apiKey }),
    deleteTranslationApiKey: () => invoke<CredentialStatus>("delete_translation_api_key"),
    selectProfileImage: () => invoke<string | null>("select_profile_image"),
    selectLibraryRoot: () => invoke<string | null>("select_library_root"),
    createLibraryFolder: (parentPath, folderName) => invoke<string>("create_library_folder", { parentPath, folderName }),
    selectBookPdf: () => invoke<string | null>("select_book_pdf"),
    prepareMinerUBook: (pdfPath, title) => invoke<MinerUPreparation>("prepare_mineru_book", { pdfPath, title }),
    getMinerUCredentialStatus: () => invoke<CredentialStatus>("get_mineru_credential_status"),
    saveMinerUToken: (token) => invoke<CredentialStatus>("save_mineru_token", { token }),
    deleteMinerUToken: () => invoke<void>("delete_mineru_token"),
    importMinerUStep: (workspacePath, retry = false) => invoke<MinerUProgress>("import_mineru_step", { workspacePath, retry }),
    openLocalFolder: (path) => invoke<void>("open_local_folder", { path }),
    organizeMinerUResults: (workspacePath) => invoke<string[]>("organize_mineru_results", { workspacePath }),
    openMinerUWeb: () => invoke<void>("open_mineru_web"),
    openMinerUTokenPage: () => invoke<void>("open_mineru_token_page"),
    getMinerUWorkspaceInfo: (bookId) => invoke<MinerUPreparation>("get_mineru_workspace_info", { bookId }),
    scanLibrary: () => invoke<LibraryInventory>("scan_library"),
    removeBook: (bookId) => invoke<void>("remove_book", { bookId }),
    enrichBookMetadata: (bookId, force = false) => invoke("enrich_book_metadata", { bookId, force }),
    openBook: async (bookId) => {
      const target = await invoke<{
        docId: string;
        sectionId: string;
        apiBaseUrl?: string;
        translationActionToken?: string;
        bridgeUrl?: string | null;
        bridgeCapabilityToken?: string | null;
      }>("open_book", { bookId });
      setRuntimeApiBaseUrl(target.apiBaseUrl ?? null, target.translationActionToken);
      return target;
    },
    getReaderApiConfig: async () => {
      const config = await invoke<{ bridgeUrl?: unknown; bridgeCapabilityToken?: unknown } | null>("get_reader_api_config").catch(() => null);
      return {
        bridgeUrl: typeof config?.bridgeUrl === "string" ? config.bridgeUrl : null,
        bridgeCapabilityToken: typeof config?.bridgeCapabilityToken === "string" ? config.bridgeCapabilityToken : null,
      };
    },
    backToLibrary: async () => {
      await invoke<void>("back_to_library");
      setRuntimeApiBaseUrl(null);
    },
  };
}

export function desktopApi(): DesktopApi {
  const current = window as TauriWindow;
  if (current.__BOOKGRAPH_DESKTOP__) return current.__BOOKGRAPH_DESKTOP__;
  if (isTauri()) return tauriApi(invoke);
  const globalInvoke = current.__TAURI__?.core?.invoke;
  return globalInvoke ? tauriApi(globalInvoke) : browserApi();
}

export function isDesktopApp(): boolean {
  return isTauri() || Boolean((window as TauriWindow).__BOOKGRAPH_DESKTOP__);
}

export async function signOutDesktop(settings: AppSettings): Promise<AppSettings> {
  const api = desktopApi();
  await api.backToLibrary();
  await api.deleteTranslationApiKey();
  return api.saveAppSettings({ ...settings, onboardingCompleted: false });
}

export function localFileUrl(path: string): string {
  return isTauri() ? convertFileSrc(path) : path;
}
