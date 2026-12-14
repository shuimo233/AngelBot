//! Model provider configuration.
//!
//! Non-secret fields are stored in `app_config.json`; credentials are stored
//! only in the OS keychain. Environment variables override persisted values.

use crate::keychain::ApiCredentials;
use crate::llm::{ModelAuthMode, ModelProtocol, ProviderConfig};
use serde::{Deserialize, Serialize};
#[cfg(not(feature = "desktop-e2e"))]
use sha2::{Digest, Sha256};
use std::fs;
use std::path::PathBuf;

const CONFIG_FILE_NAME: &str = "app_config.json";
static MODEL_CONFIG_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiProviderConfig {
    pub provider: String,
    pub model: String,
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
    pub max_tokens: u32,
    pub temperature: f64,
    #[serde(default)]
    pub has_api_key: bool,
    #[serde(default = "default_credential_source")]
    pub credential_source: String,
    #[serde(default)]
    pub protocol: Option<ModelProtocol>,
    #[serde(default)]
    pub auth_mode: ModelAuthMode,
    #[serde(default)]
    pub credential_ref: Option<String>,
    #[serde(default)]
    pub plan_connected: bool,
    #[serde(default)]
    pub plan_enabled: bool,
    #[serde(default)]
    pub plan_account_label: Option<String>,
    #[serde(default)]
    pub plan_status_error: Option<String>,
    #[serde(default)]
    pub reasoning: crate::llm::ThinkingCapability,
    #[serde(default)]
    pub fast_mode_supported: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredApiProviderConfig {
    provider: String,
    model: String,
    base_url: String,
    max_tokens: u32,
    temperature: f64,
    #[serde(default)]
    protocol: Option<ModelProtocol>,
    #[serde(default)]
    auth_mode: ModelAuthMode,
    #[serde(default)]
    credential_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_api_connection: Option<SavedApiConnection>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SavedApiConnection {
    provider: String,
    base_url: String,
    #[serde(default)]
    protocol: Option<ModelProtocol>,
    credential_ref: Option<String>,
}

impl SavedApiConnection {
    fn matches(&self, provider: &str, base_url: &str) -> bool {
        !ambiguous_legacy_api_target(&self.provider, &self.base_url, self.protocol)
            && same_api_target(&self.provider, &self.base_url, provider, base_url)
    }
}

fn default_credential_source() -> String {
    "none".to_string()
}

impl Default for ApiProviderConfig {
    fn default() -> Self {
        Self {
            provider: "anthropic".into(),
            model: crate::llm::provider_presets::DEFAULT_CLAUDE.into(),
            base_url: "https://api.anthropic.com".into(),
            api_key: String::new(),
            max_tokens: 4096,
            temperature: 0.7,
            has_api_key: false,
            credential_source: default_credential_source(),
            protocol: None,
            auth_mode: ModelAuthMode::ApiKey,
            credential_ref: None,
            plan_connected: false,
            plan_enabled: false,
            plan_account_label: None,
            plan_status_error: None,
            reasoning: Default::default(),
            fast_mode_supported: false,
        }
    }
}

impl From<&ApiProviderConfig> for StoredApiProviderConfig {
    fn from(value: &ApiProviderConfig) -> Self {
        Self {
            provider: value.provider.trim().to_string(),
            model: value.model.trim().to_string(),
            base_url: value.base_url.trim().to_string(),
            max_tokens: value.max_tokens,
            temperature: value.temperature,
            protocol: value.protocol,
            auth_mode: value.auth_mode,
            credential_ref: value.credential_ref.clone(),
            last_api_connection: None,
        }
    }
}

impl From<StoredApiProviderConfig> for ApiProviderConfig {
    fn from(value: StoredApiProviderConfig) -> Self {
        Self {
            provider: value.provider,
            model: value.model,
            base_url: value.base_url,
            max_tokens: value.max_tokens,
            temperature: value.temperature,
            protocol: value.protocol,
            auth_mode: value.auth_mode,
            credential_ref: value.credential_ref,
            ..Self::default()
        }
    }
}

#[cfg(any(test, feature = "desktop-e2e"))]
fn desktop_e2e_config_dir(data_root: PathBuf, manual: bool, pid: u32) -> PathBuf {
    if manual {
        data_root.join("model-config")
    } else {
        std::env::temp_dir().join(format!("angelbot-desktop-e2e-config-{pid}"))
    }
}

pub fn get_config_dir() -> PathBuf {
    #[cfg(test)]
    if let Some(root) = std::env::var_os("ANGELBOT_PRIVATE_VERIFY_CONFIG_DIR") {
        let dir = PathBuf::from(root);
        assert!(
            dir.is_absolute(),
            "verification config root must be absolute"
        );
        return dir;
    }
    #[cfg(feature = "desktop-e2e")]
    {
        let dir = desktop_e2e_config_dir(
            crate::app_data_dir(),
            crate::manual_desktop_acceptance(),
            std::process::id(),
        );
        return dir;
    }

    #[cfg(not(feature = "desktop-e2e"))]
    let dir = crate::profile_storage::config_directory();
    #[cfg(not(feature = "desktop-e2e"))]
    dir
}

pub fn get_config_path() -> PathBuf {
    get_config_dir().join(CONFIG_FILE_NAME)
}

fn config_access() -> Result<(PathBuf, Option<fs::File>), String> {
    #[cfg(test)]
    if std::env::var_os("ANGELBOT_PRIVATE_VERIFY_CONFIG_DIR").is_some() {
        return Ok((get_config_path(), None));
    }
    #[cfg(feature = "desktop-e2e")]
    return Ok((get_config_path(), None));
    #[cfg(not(feature = "desktop-e2e"))]
    crate::profile_storage::borrow_config()
        .map(|(directory, guard)| (directory.join(CONFIG_FILE_NAME), Some(guard)))
        .map_err(|_| "资料正在迁移或需要恢复，未读取或修改模型配置。".into())
}

#[derive(Default)]
pub(crate) struct ModelConfigSnapshot {
    config: ApiProviderConfig,
    legacy_key: Option<String>,
    last_api_connection: Option<SavedApiConnection>,
    persisted: bool,
}

fn parse_model_config(content: &str) -> Result<ModelConfigSnapshot, String> {
    #[derive(Deserialize)]
    struct ConfigFile {
        #[serde(flatten)]
        stored: StoredApiProviderConfig,
        #[serde(default)]
        api_key: Option<String>,
    }
    let parsed: ConfigFile =
        serde_json::from_str(content).map_err(|_| "模型配置格式无效，请在模型设置中修复。")?;
    let last_api_connection = parsed.stored.last_api_connection.clone();
    Ok(ModelConfigSnapshot {
        config: parsed.stored.into(),
        legacy_key: parsed.api_key.and_then(|key| {
            let key = key.trim();
            (!key.is_empty()).then(|| key.to_owned())
        }),
        last_api_connection,
        persisted: true,
    })
}

fn load_model_file(path: &std::path::Path) -> Result<ModelConfigSnapshot, String> {
    match read_model_file(path)? {
        Some(content) => parse_model_config(&content),
        None => Ok(ModelConfigSnapshot::default()),
    }
}

fn read_model_file(path: &std::path::Path) -> Result<Option<String>, String> {
    match fs::read_to_string(path) {
        Ok(content) => Ok(Some(content)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("无法读取模型配置，请在模型设置中修复。".into()),
    }
}

pub(crate) fn lock_model_config() -> Result<std::sync::MutexGuard<'static, ()>, String> {
    MODEL_CONFIG_LOCK
        .lock()
        .map_err(|_| "模型配置暂不可用。".into())
}

impl ModelConfigSnapshot {
    pub(crate) fn load() -> Result<Self, String> {
        #[cfg(feature = "desktop-e2e")]
        if !crate::manual_desktop_acceptance() {
            return Ok(Self::default());
        }
        let (path, _guard) = config_access()?;
        load_model_file(&path)
    }
}

pub fn save_config_to_file(config: &ApiProviderConfig) -> Result<(), String> {
    let (path, _guard) = config_access()?;
    save_model_file(&path, config)
}

fn save_model_file(path: &std::path::Path, config: &ApiProviderConfig) -> Result<(), String> {
    save_model_file_with_previous_api(path, config, None)
}

fn save_model_file_with_previous_api(
    path: &std::path::Path,
    config: &ApiProviderConfig,
    previous_api: Option<SavedApiConnection>,
) -> Result<(), String> {
    use std::io::Write;
    let mut stored = StoredApiProviderConfig::from(config);
    if config.auth_mode != ModelAuthMode::ApiKey {
        stored.last_api_connection = previous_api;
    }
    let json = serde_json::to_string_pretty(&stored)
        .map_err(|error| format!("serialize model config: {error}"))?;
    let parent = path.parent().ok_or("模型配置位置无效")?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("create model config directory: {error}"))?;
    let mut file = tempfile::NamedTempFile::new_in(parent)
        .map_err(|error| format!("prepare model config: {error}"))?;
    file.write_all(json.as_bytes())
        .and_then(|_| file.as_file().sync_all())
        .map_err(|error| format!("write model config: {error}"))?;
    file.persist(path)
        .map_err(|error| format!("save model config: {}", error.error))?;
    Ok(())
}

fn api_key_from_environment(provider: &str) -> Option<String> {
    #[cfg(feature = "desktop-e2e")]
    {
        let _ = provider;
        return None;
    }

    #[cfg(not(feature = "desktop-e2e"))]
    {
        let read = |key: &str| {
            std::env::var(key)
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        };
        let dedicated =
            crate::llm::provider_presets::remote(provider).and_then(|preset| read(preset.key));
        // Preserve the historical fallback only where it was already defined.
        // A generic key must not follow a switch to a newly added service.
        dedicated.or_else(|| match provider {
            "google" => read("GOOGLE_API_KEY").or_else(|| read("ANGELBOT_API_KEY")),
            "ollama" => None,
            "anthropic" | "openai" | "groq" | "deepseek" | "azure" | "custom" => {
                read("ANGELBOT_API_KEY")
            }
            _ => None,
        })
    }
}

pub(crate) fn provider_requires_key(provider: &str) -> bool {
    provider != "ollama"
}

fn normalized_api_endpoint(provider: &str, url: &str) -> Option<reqwest::Url> {
    let default_url = crate::llm::get_default_base_url(provider);
    let address = if url.trim().is_empty() {
        default_url.as_str()
    } else {
        url.trim()
    };
    let mut endpoint = reqwest::Url::parse(address).ok()?;
    if !matches!(endpoint.scheme(), "http" | "https")
        || !endpoint.username().is_empty()
        || endpoint.password().is_some()
        || endpoint.fragment().is_some()
    {
        return None;
    }
    let path = endpoint.path().trim_end_matches('/').to_owned();
    endpoint.set_path(&path);
    Some(endpoint)
}

fn same_api_target(
    stored_provider: &str,
    stored_url: &str,
    provider: &str,
    base_url: &str,
) -> bool {
    stored_provider.trim() == provider.trim()
        && normalized_api_endpoint(provider, base_url).is_some_and(|requested| {
            normalized_api_endpoint(stored_provider, stored_url).as_ref() == Some(&requested)
        })
}

fn ambiguous_legacy_api_target(
    provider: &str,
    base_url: &str,
    protocol: Option<ModelProtocol>,
) -> bool {
    // Older builds silently used OpenAI for this combination. The stored
    // URL cannot establish which endpoint an existing key was meant for.
    protocol.is_none() && same_api_target("openai", "https://api.deepseek.com", provider, base_url)
}

fn matching_environment_key(
    effective: Option<&ProviderConfig>,
    provider: &str,
    base_url: &str,
) -> Option<String> {
    let config = effective?;
    (!config.api_key.is_empty()
        && same_api_target(&config.provider, &config.base_url, provider, base_url))
    .then(|| config.api_key.clone())
}

pub(crate) fn resolve_api_probe_key(
    app: Option<&tauri::AppHandle>,
    provider: &str,
    base_url: &str,
    entered_key: Option<String>,
) -> Result<Option<String>, String> {
    if !provider_requires_key(provider) {
        return Ok(None);
    }
    if let Some(key) = entered_key.filter(|key| !key.trim().is_empty()) {
        return Ok(Some(key));
    }
    let _config_guard = lock_model_config()?;
    let loaded = ModelConfigSnapshot::load()?;
    loaded
        .probe_key(
            provider,
            base_url,
            loaded.effective().as_ref(),
            |reference| {
                app.map_or(Ok(ApiCredentials::default()), |app| {
                    crate::keychain::read_credentials_for_ref(app, reference)
                })
            },
        )
        .map(Some)
}

#[cfg(any(test, feature = "desktop-e2e"))]
fn desktop_e2e_model_config(
    manual: bool,
    load: impl FnOnce() -> Result<ApiProviderConfig, String>,
) -> Option<ApiProviderConfig> {
    if manual {
        load().ok().filter(|config| {
            config.provider == "openai"
                && config.auth_mode == ModelAuthMode::ChatgptPlan
                && !config.model.trim().is_empty()
                && config
                    .credential_ref
                    .as_deref()
                    .is_some_and(|value| !value.trim().is_empty())
        })
    } else {
        Some(ApiProviderConfig::default())
    }
}

/// Load non-secret provider configuration plus a provider-matched environment
/// key. Keychain credentials are resolved by the model factory.
pub(crate) fn load_api_config_internal() -> Result<Option<ProviderConfig>, String> {
    Ok(ModelConfigSnapshot::load()?.effective())
}

impl ModelConfigSnapshot {
    fn saved_api_connection(&self) -> Option<SavedApiConnection> {
        if !self.persisted {
            return None;
        }
        if self.config.auth_mode == ModelAuthMode::ApiKey {
            Some(SavedApiConnection {
                provider: self.config.provider.clone(),
                base_url: self.config.base_url.clone(),
                protocol: self.config.protocol,
                credential_ref: self.config.credential_ref.clone(),
            })
        } else {
            self.last_api_connection.clone()
        }
    }

    fn probe_key(
        &self,
        provider: &str,
        base_url: &str,
        effective: Option<&ProviderConfig>,
        read: impl FnOnce(Option<&str>) -> Result<ApiCredentials, String>,
    ) -> Result<String, String> {
        if let Some(key) = matching_environment_key(effective, provider, base_url) {
            return Ok(key);
        }
        if let Some(saved) = self
            .saved_api_connection()
            .filter(|saved| saved.matches(provider, base_url))
        {
            let credentials = read(saved.credential_ref.as_deref())?;
            if !credentials.is_empty()
                && (credentials.provider.is_empty() || credentials.provider == provider)
            {
                return Ok(credentials.api_key);
            }
        }
        Err("请为此 API 地址填写密钥。".into())
    }

    pub(crate) fn effective(&self) -> Option<ProviderConfig> {
        let file = self.config.clone();
        #[cfg(feature = "desktop-e2e")]
        let file = desktop_e2e_model_config(crate::manual_desktop_acceptance(), || Ok(file))?;
        let config = ProviderConfig {
            provider: file.provider,
            model: file.model,
            base_url: file.base_url,
            api_key: String::new(),
            max_tokens: file.max_tokens,
            temperature: file.temperature,
            protocol: file.protocol,
            auth_mode: file.auth_mode,
            credential_ref: file.credential_ref,
        };
        #[cfg(not(any(feature = "desktop-e2e", feature = "desktop-trial")))]
        let config = apply_environment(
            config,
            |name| std::env::var(name).ok(),
            api_key_from_environment,
        );
        Some(config)
    }

    pub(crate) fn credentials(
        &self,
        runtime: &ProviderConfig,
        app: &tauri::AppHandle,
    ) -> Result<ApiCredentials, String> {
        self.credentials_with(
            runtime,
            || crate::keychain::read_credentials_for_ref(app, runtime.credential_ref.as_deref()),
            |value| crate::keychain::write_credentials(app, value),
            || save_config_to_file(&self.config),
        )
    }

    fn credentials_with(
        &self,
        runtime: &ProviderConfig,
        read: impl FnOnce() -> Result<ApiCredentials, String>,
        write: impl FnOnce(&ApiCredentials) -> Result<(), String>,
        scrub_file: impl FnOnce() -> Result<(), String>,
    ) -> Result<ApiCredentials, String> {
        if runtime.auth_mode != ModelAuthMode::ApiKey
            || !runtime.api_key.is_empty()
            || !provider_requires_key(&runtime.provider)
            || !self.persisted
            || self.config.auth_mode != ModelAuthMode::ApiKey
            || !self
                .saved_api_connection()
                .is_some_and(|saved| saved.matches(&runtime.provider, &runtime.base_url))
        {
            return Ok(ApiCredentials::default());
        }
        let existing = read().map_err(|_| "无法读取已保存的模型凭据。")?;
        let Some(legacy_key) = self.legacy_key.as_ref().filter(|_| {
            self.config.auth_mode == ModelAuthMode::ApiKey
                && runtime.provider == self.config.provider
        }) else {
            return Ok(existing);
        };
        let credentials = if existing.is_empty() {
            let migrated = ApiCredentials {
                provider: self.config.provider.clone(),
                model: self.config.model.clone(),
                api_key: legacy_key.clone(),
            };
            write(&migrated).map_err(|_| "无法将旧模型凭据保存到系统凭据库，原配置已保留。")?;
            migrated
        } else {
            if existing.api_key != *legacy_key || existing.provider != self.config.provider {
                return Ok(existing);
            }
            existing
        };
        scrub_file().map_err(|_| "已保存模型凭据，但无法清理旧配置文件中的明文。")?;
        Ok(credentials)
    }
}

#[cfg(not(feature = "desktop-e2e"))]
fn apply_environment(
    mut file: ProviderConfig,
    read: impl Fn(&str) -> Option<String>,
    read_key: impl Fn(&str) -> Option<String>,
) -> ProviderConfig {
    let first = |names: &[&str]| names.iter().find_map(|name| read(name));
    if let Some(provider) = first(&["ANGELBOT_API_PROVIDER", "ANGELBOT_PROVIDER", "LLM_PROVIDER"]) {
        if file.provider != provider {
            file.protocol = None;
            file.auth_mode = ModelAuthMode::ApiKey;
            file.credential_ref = None;
            file.base_url = crate::llm::get_default_base_url(&provider);
            file.provider = provider;
        }
    }
    if let Some(model) = first(&["ANGELBOT_API_MODEL", "ANGELBOT_MODEL", "LLM_MODEL"]) {
        file.model = model;
    }
    let base_override = first(&["ANGELBOT_API_BASE_URL", "ANGELBOT_BASE_URL", "LLM_BASE_URL"]);
    if let Some(base_url) = &base_override {
        file.base_url = base_url.clone();
    }
    if let Some(max_tokens) = read("ANGELBOT_MAX_TOKENS").and_then(|value| value.parse().ok()) {
        file.max_tokens = max_tokens;
    }
    if let Some(temperature) = read("ANGELBOT_TEMPERATURE").and_then(|value| value.parse().ok()) {
        file.temperature = temperature;
    }
    // A provider key has a known destination only at the provider's default
    // endpoint or at an endpoint explicitly selected by the environment.
    let environment_declares_target = base_override.as_deref().is_some_and(|base| {
        !base.trim().is_empty() && normalized_api_endpoint(&file.provider, base).is_some()
    });
    if file.auth_mode == ModelAuthMode::ApiKey
        && (environment_declares_target
            || same_api_target(&file.provider, "", &file.provider, &file.base_url))
    {
        if let Some(api_key) = read_key(&file.provider) {
            file.credential_ref = Some(format!(
                "keychain:environment:{:x}",
                Sha256::digest(api_key.as_bytes())
            ));
            file.api_key = api_key;
        }
    }
    file
}

pub fn load_full_config(app: &tauri::AppHandle) -> Result<ApiProviderConfig, String> {
    let _config_guard = lock_model_config()?;
    let snapshot = ModelConfigSnapshot::load()?;
    let Some(runtime) = snapshot.effective() else {
        return Ok(ApiProviderConfig {
            provider: "openai".into(),
            model: String::new(),
            base_url: String::new(),
            auth_mode: ModelAuthMode::ChatgptPlan,
            ..ApiProviderConfig::default()
        });
    };
    let reasoning = crate::llm::thinking_capability(&runtime);
    let fast_mode_supported = crate::llm::fast_mode_supported(&runtime);
    if runtime.auth_mode != ModelAuthMode::ApiKey {
        let (plan, plan_status_error) = if runtime.auth_mode == ModelAuthMode::ChatgptPlan {
            match crate::llm::chatgpt_auth::status(app) {
                Ok(status) => (Some(status), None),
                Err(error) => (None, Some(error)),
            }
        } else {
            (None, None)
        };
        let matches = plan
            .as_ref()
            .is_some_and(|status| status.credential_ref == runtime.credential_ref);
        return Ok(ApiProviderConfig {
            provider: runtime.provider,
            model: runtime.model,
            base_url: runtime.base_url,
            max_tokens: runtime.max_tokens,
            temperature: runtime.temperature,
            protocol: runtime.protocol,
            auth_mode: runtime.auth_mode,
            credential_ref: runtime.credential_ref,
            plan_connected: matches && plan.as_ref().is_some_and(|status| status.connected),
            plan_enabled: matches
                && plan
                    .as_ref()
                    .is_some_and(|status| status.plan_enabled && !status.needs_sign_in),
            plan_account_label: plan
                .filter(|_| matches)
                .and_then(|status| status.account_label),
            plan_status_error,
            reasoning,
            fast_mode_supported,
            credential_source: if runtime.auth_mode == ModelAuthMode::ChatgptPlan {
                "chatgpt_plan".into()
            } else {
                "none".into()
            },
            ..ApiProviderConfig::default()
        });
    }
    let credentials = snapshot.credentials(&runtime, app)?;

    let env_has_key = !runtime.api_key.is_empty();
    let keychain_matches = !credentials.api_key.is_empty()
        && (credentials.provider.is_empty() || credentials.provider == runtime.provider);
    Ok(ApiProviderConfig {
        provider: runtime.provider,
        model: runtime.model,
        base_url: runtime.base_url,
        api_key: String::new(),
        max_tokens: runtime.max_tokens,
        temperature: runtime.temperature,
        protocol: runtime.protocol,
        auth_mode: runtime.auth_mode,
        credential_ref: runtime.credential_ref,
        has_api_key: env_has_key || keychain_matches,
        reasoning,
        fast_mode_supported,
        credential_source: if env_has_key {
            "environment".into()
        } else if keychain_matches {
            "keychain".into()
        } else {
            "none".into()
        },
        ..ApiProviderConfig::default()
    })
}

pub fn save_full_config(app: &tauri::AppHandle, config: &ApiProviderConfig) -> Result<(), String> {
    let provider = config.provider.trim();
    let model = config.model.trim();
    let base_url = config.base_url.trim();
    if provider.is_empty() || model.is_empty() {
        return Err("Model provider and model are required".into());
    }
    if matches!(provider, "custom" | "azure") && base_url.is_empty() {
        return Err("API address is required for this provider".into());
    }

    let profile = ProviderConfig {
        provider: provider.into(),
        model: model.into(),
        base_url: base_url.into(),
        api_key: config.api_key.clone(),
        protocol: config.protocol,
        auth_mode: config.auth_mode,
        credential_ref: config.credential_ref.clone(),
        max_tokens: config.max_tokens,
        temperature: config.temperature,
    };
    profile.validate_connection()?;
    let _config_guard = lock_model_config()?;
    let (path, _storage_guard) = config_access()?;
    // An explicit save may repair invalid JSON. Other read failures must abort
    // before touching the credential store.
    let stored = read_model_file(&path)?
        .and_then(|text| parse_model_config(&text).ok())
        .unwrap_or_default();
    let mut saved = config.clone();
    let effective = stored.effective();
    if let Some(effective) = &effective {
        preserve_environment_overrides(&mut saved, &stored.config, effective);
    }
    let previous_api = stored.saved_api_connection();
    let stored_config = &stored.config;
    if saved.auth_mode != config.auth_mode {
        return save_model_file_with_previous_api(&path, &saved, previous_api);
    }
    if config.auth_mode == ModelAuthMode::ChatgptPlan {
        let status = crate::llm::chatgpt_auth::status(app)?;
        if !status.connected
            || !status.plan_enabled
            || status.credential_ref != config.credential_ref
        {
            return Err("Sign in to ChatGPT and authorize plan access before saving".into());
        }
        return save_model_file_with_previous_api(&path, &saved, previous_api);
    }
    if saved.auth_mode == ModelAuthMode::None {
        saved.api_key.clear();
        saved.credential_ref = if stored_config.auth_mode == ModelAuthMode::None
            && stored_config.provider == saved.provider
            && stored_config.protocol == saved.protocol
            && stored_config.base_url == saved.base_url
        {
            stored_config.credential_ref.clone()
        } else {
            None
        }
        .or_else(|| Some(format!("keychain:public:{}", uuid::Uuid::new_v4())));
        return save_model_file_with_previous_api(&path, &saved, previous_api);
    }

    let stage = stage_api_credentials(
        config,
        &mut saved,
        &stored,
        previous_api.as_ref(),
        effective.as_ref(),
        |reference| crate::keychain::read_credentials_for_ref(app, reference),
    )?;
    publish_api_profile(
        saved,
        previous_api
            .as_ref()
            .and_then(|saved| saved.credential_ref.as_deref()),
        stage.as_ref(),
        |reference, credentials| {
            crate::keychain::write_bound_credentials(app, reference, credentials)
        },
        |config| save_model_file(&path, config),
    )
}

fn stage_api_credentials(
    requested: &ApiProviderConfig,
    saved: &mut ApiProviderConfig,
    stored: &ModelConfigSnapshot,
    previous_api: Option<&SavedApiConnection>,
    effective: Option<&ProviderConfig>,
    read: impl FnOnce(Option<&str>) -> Result<ApiCredentials, String>,
) -> Result<Option<ApiCredentials>, String> {
    let provider = requested.provider.trim();
    let entered_key = requested.api_key.trim();
    let environment_key =
        matching_environment_key(effective, provider, &requested.base_url).is_some();
    let same_requested_target =
        previous_api.is_some_and(|api| api.matches(provider, &requested.base_url));
    let same_published_target =
        previous_api.is_some_and(|api| api.matches(&saved.provider, &saved.base_url));
    let reuse_saved_key = same_requested_target && same_published_target;
    let needs_key = provider_requires_key(provider) && !environment_key;
    if entered_key.is_empty() && needs_key && !reuse_saved_key {
        return Err("请为此 API 地址填写密钥。".into());
    }

    let retain_legacy = same_published_target
        && stored.config.auth_mode == ModelAuthMode::ApiKey
        && stored.legacy_key.is_some();
    let mut existing = ApiCredentials::default();
    if entered_key.is_empty() && (retain_legacy || (needs_key && reuse_saved_key)) {
        existing = read(previous_api.and_then(|api| api.credential_ref.as_deref()))?;
        if let Some(legacy) = stored.legacy_key.as_ref().filter(|_| retain_legacy) {
            if existing.is_empty() {
                existing.api_key = legacy.clone();
                existing.provider = stored.config.provider.clone();
            } else if existing.api_key != *legacy {
                return Err(
                    "旧配置中的凭据与系统凭据库不一致，请明确输入要保存的 API Key。".into(),
                );
            }
        }
    }
    let existing_matches = !existing.is_empty()
        && (existing.provider.is_empty() || existing.provider == saved.provider.trim());
    if entered_key.is_empty() && (needs_key || retain_legacy) && !existing_matches {
        return Err("请为此 API 地址填写密钥。".into());
    }

    saved.credential_ref = previous_api.filter(|_| same_published_target).map_or_else(
        || Some(crate::keychain::UNBOUND_MODEL_CREDENTIAL_REF.to_owned()),
        |api| api.credential_ref.clone(),
    );
    let new_key = if !entered_key.is_empty() {
        Some(entered_key)
    } else if existing_matches && (retain_legacy || saved.credential_ref.is_none()) {
        Some(existing.api_key.as_str())
    } else {
        None
    };
    if ambiguous_legacy_api_target(&saved.provider, &saved.base_url, saved.protocol) {
        saved.protocol = Some(ModelProtocol::OpenaiChatCompletions);
    }
    Ok(new_key.map(|api_key| ApiCredentials {
        provider: saved.provider.trim().to_owned(),
        model: saved.model.trim().to_owned(),
        api_key: api_key.to_owned(),
    }))
}

fn publish_api_profile(
    mut saved: ApiProviderConfig,
    active_reference: Option<&str>,
    credentials: Option<&ApiCredentials>,
    stage: impl FnOnce(&str, &ApiCredentials) -> Result<(), String>,
    publish: impl FnOnce(&ApiProviderConfig) -> Result<(), String>,
) -> Result<(), String> {
    if let Some(credentials) = credentials {
        // Only the config file publishes the new reference. If the process
        // stops here or replacement fails, readers still select the old slot.
        let reference = crate::keychain::next_model_credential_ref(active_reference)?;
        stage(&reference, credentials)?;
        saved.credential_ref = Some(reference);
    }
    publish(&saved)
}

fn preserve_environment_overrides(
    draft: &mut ApiProviderConfig,
    stored: &ApiProviderConfig,
    effective: &ProviderConfig,
) {
    // Settings display the effective values. Persist only edits; an unchanged
    // overlay must stop taking effect when its environment variable is removed.
    if !draft.api_key.trim().is_empty()
        || draft.provider != effective.provider
        || draft.auth_mode != effective.auth_mode
        || draft.protocol != effective.protocol
    {
        return;
    }
    if draft.provider != stored.provider {
        if draft.model != effective.model || draft.base_url != effective.base_url {
            return;
        }
        draft.provider = stored.provider.clone();
        draft.auth_mode = stored.auth_mode;
        draft.protocol = stored.protocol;
        draft.credential_ref = stored.credential_ref.clone();
    }
    if draft.model == effective.model {
        draft.model = stored.model.clone();
    }
    if draft.base_url == effective.base_url {
        draft.base_url = stored.base_url.clone();
    }
    if draft.max_tokens == effective.max_tokens {
        draft.max_tokens = stored.max_tokens;
    }
    if draft.temperature == effective.temperature {
        draft.temperature = stored.temperature;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_preset_preserves_existing_user_models_and_keeps_keys_bound_to_one_target() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(CONFIG_FILE_NAME);
        let mut config = ApiProviderConfig::default();
        assert_eq!(config.model, "claude-sonnet-4-6");
        config.model = "claude-sonnet-4-20250514".into();
        save_model_file(&path, &config).unwrap();
        assert_eq!(load_model_file(&path).unwrap().config.model, config.model);

        for id in [
            "moonshot",
            "qwen",
            "doubao",
            "zhipu",
            "siliconflow",
            "minimax",
            "xai",
            "mistral",
            "openrouter",
            "together",
        ] {
            let preset = crate::llm::provider_presets::remote(id).unwrap();
            config.provider = id.to_string();
            config.base_url = preset.url.to_owned();
            config.model = preset.model.to_owned();
            config.protocol = Some(ModelProtocol::OpenaiChatCompletions);
            config.api_key = "fixture-private".to_string();
            config.credential_ref = Some(format!("fixture:{id}"));
            save_model_file(&path, &config).unwrap();
            assert!(!fs::read_to_string(&path)
                .unwrap()
                .contains("fixture-private"));
            let loaded = load_model_file(&path).unwrap();
            assert_eq!(loaded.config.model, config.model);
            assert_eq!(loaded.config.protocol, config.protocol);
            let key = loaded
                .probe_key(id, &format!("{}/", preset.url), None, |reference| {
                    assert_eq!(reference, config.credential_ref.as_deref());
                    Ok(ApiCredentials {
                        provider: id.to_owned(),
                        api_key: config.api_key.clone(),
                        model: config.model.clone(),
                    })
                })
                .unwrap();
            assert_eq!(key, config.api_key);
            for (other, url) in [
                ("openai", preset.url),
                (id, "https://relay.invalid/v1"),
                (id, "https://api.together.xyz/v1"),
            ] {
                assert!(loaded
                    .probe_key(other, url, None, |_| panic!("foreign key read"))
                    .is_err());
            }
        }
    }

    #[test]
    fn api_key_publication_binds_the_key_to_the_saved_snapshot_across_failure_and_retry() {
        use crate::keychain::{read_model_credentials, write_model_credentials};
        use std::{cell::RefCell, collections::HashMap};

        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(CONFIG_FILE_NAME);
        let vault = RefCell::new(HashMap::<String, String>::new());
        let a = ApiProviderConfig {
            provider: "openai".into(),
            base_url: "https://endpoint-a.example/v1".into(),
            ..ApiProviderConfig::default()
        };
        let b = ApiProviderConfig {
            base_url: "https://endpoint-b.example/v1".into(),
            ..a.clone()
        };
        let credentials = |api_key: &str| ApiCredentials {
            provider: a.provider.clone(),
            model: a.model.clone(),
            api_key: api_key.into(),
        };
        let read = |reference: Option<&str>| {
            read_model_credentials(reference, |account| {
                Ok(vault.borrow().get(account).cloned())
            })
        };
        let stage = |reference: &str, credentials: &ApiCredentials| {
            write_model_credentials(reference, credentials, |account, data| {
                vault.borrow_mut().insert(account.into(), data.into());
                Ok(())
            })
        };
        let publish = |config: &ApiProviderConfig| save_model_file(&path, config);
        let read_active = || {
            let stored = load_model_file(&path).unwrap();
            let key = stored
                .probe_key(&stored.config.provider, &stored.config.base_url, None, read)
                .unwrap();
            (stored.config.base_url, key)
        };

        publish_api_profile(
            a.clone(),
            None,
            Some(&credentials("old-key")),
            stage,
            publish,
        )
        .unwrap();
        let old = load_model_file(&path).unwrap();
        let old_reference = old.config.credential_ref.as_deref().unwrap();
        let old_bytes = fs::read(&path).unwrap();
        assert!(publish_api_profile(
            b.clone(),
            Some(old_reference),
            Some(&credentials("unwritten-key")),
            |_, _| Err("vault unavailable".into()),
            |_| panic!("configuration must not publish before the vault write"),
        )
        .is_err());
        assert_eq!(fs::read(&path).unwrap(), old_bytes);

        let interrupted = RefCell::new(None::<ApiProviderConfig>);
        assert!(publish_api_profile(
            b.clone(),
            Some(old_reference),
            Some(&credentials("failed-key")),
            stage,
            |prepared| {
                // Stop after the durable vault write. Keep the vault and file
                // intact, as they would be after an interrupted process.
                interrupted.replace(Some(prepared.clone()));
                Err("atomic replacement interrupted".into())
            },
        )
        .is_err());
        assert_eq!(fs::read(&path).unwrap(), old_bytes);
        assert_eq!(read_active(), (a.base_url.clone(), "old-key".into()));

        let retry = RefCell::new(None::<ApiProviderConfig>);
        publish_api_profile(
            b.clone(),
            Some(old_reference),
            Some(&credentials("new-key")),
            stage,
            |prepared| {
                retry.replace(Some(prepared.clone()));
                Ok(())
            },
        )
        .unwrap();
        // A concurrent writer can replace the inactive slot while the file
        // still references A. If the first writer publishes later, its
        // unreadable reference must never resolve to the retry's credential.
        assert_eq!(read_active(), (a.base_url.clone(), "old-key".into()));
        let interrupted = interrupted.into_inner().unwrap();
        publish(&interrupted).unwrap();
        let stale = load_model_file(&path).unwrap();
        assert_eq!(stale.config.base_url, b.base_url);
        assert!(read(stale.config.credential_ref.as_deref()).is_err());

        publish(&retry.into_inner().unwrap()).unwrap();
        assert_eq!(read_active(), (b.base_url, "new-key".into()));
        assert_eq!(read(Some(old_reference)).unwrap().api_key, "old-key");
        assert!(!fs::read_to_string(&path).unwrap().contains("new-key"));
    }

    #[test]
    fn switching_auth_mode_preserves_api_and_oauth_references_separately() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(CONFIG_FILE_NAME);
        let api_ref = crate::keychain::next_model_credential_ref(None).unwrap();
        let plan = ApiProviderConfig {
            auth_mode: ModelAuthMode::ChatgptPlan,
            credential_ref: Some("oauth-fixture".into()),
            ..ApiProviderConfig::default()
        };
        save_model_file_with_previous_api(
            &path,
            &plan,
            Some(SavedApiConnection {
                provider: "openai".into(),
                base_url: "https://api.openai.com/v1".into(),
                protocol: None,
                credential_ref: Some(api_ref.clone()),
            }),
        )
        .unwrap();
        let stored = load_model_file(&path).unwrap();
        assert_eq!(
            stored
                .saved_api_connection()
                .unwrap()
                .credential_ref
                .as_deref(),
            Some(api_ref.as_str())
        );
        assert_eq!(
            stored.config.credential_ref.as_deref(),
            Some("oauth-fixture")
        );
    }

    #[test]
    fn api_credentials_follow_the_normalized_saved_endpoint_for_save_and_probe() {
        let stored = ModelConfigSnapshot {
            config: ApiProviderConfig {
                provider: "openai".into(),
                base_url: "https://API-A.example:443/v1/".into(),
                credential_ref: Some("previous-api-binding".into()),
                ..ApiProviderConfig::default()
            },
            persisted: true,
            ..ModelConfigSnapshot::default()
        };
        let existing = |reference: Option<&str>| {
            assert_eq!(reference, Some("previous-api-binding"));
            Ok(ApiCredentials {
                provider: "openai".into(),
                model: "fixture".into(),
                api_key: "old-key".into(),
            })
        };
        let requested = ApiProviderConfig {
            base_url: "https://api-a.example/v1".into(),
            ..stored.config.clone()
        };
        let mut saved = requested.clone();
        let previous = stored.saved_api_connection();
        assert!(stage_api_credentials(
            &requested,
            &mut saved,
            &stored,
            previous.as_ref(),
            None,
            existing
        )
        .unwrap()
        .is_none());
        assert_eq!(
            saved.credential_ref.as_deref(),
            Some("previous-api-binding")
        );
        assert_eq!(
            stored
                .probe_key("openai", &requested.base_url, None, existing)
                .unwrap(),
            "old-key"
        );

        let mut requested = ApiProviderConfig {
            base_url: "https://api-b.example/v1".into(),
            ..requested
        };
        let mut saved = requested.clone();
        let no_saved_read = |_: Option<&str>| -> Result<ApiCredentials, String> {
            panic!("the new endpoint cannot read the saved credential")
        };
        // Defaults are a first-run form, not evidence of a previous binding.
        assert!(ModelConfigSnapshot::default()
            .probe_key("anthropic", "", None, no_saved_read)
            .is_err());
        assert!(stage_api_credentials(
            &requested,
            &mut saved,
            &stored,
            previous.as_ref(),
            None,
            no_saved_read
        )
        .is_err());
        assert!(stored
            .probe_key("openai", &requested.base_url, None, no_saved_read)
            .is_err());
        requested.api_key = "new-key".into();
        assert_eq!(
            stage_api_credentials(
                &requested,
                &mut saved,
                &stored,
                previous.as_ref(),
                None,
                no_saved_read
            )
            .unwrap()
            .unwrap()
            .api_key,
            "new-key"
        );
        assert_eq!(
            saved.credential_ref.as_deref(),
            Some(crate::keychain::UNBOUND_MODEL_CREDENTIAL_REF)
        );

        let mut effective = ProviderConfig {
            provider: "openai".into(),
            base_url: requested.base_url.clone(),
            ..ProviderConfig::default()
        };
        assert!(stored
            .credentials_with(
                &effective,
                || no_saved_read(None),
                |_| panic!(),
                || panic!()
            )
            .unwrap()
            .is_empty());
        effective.api_key = "environment-key".into();
        requested.api_key.clear();
        assert!(stage_api_credentials(
            &requested,
            &mut saved,
            &stored,
            previous.as_ref(),
            Some(&effective),
            no_saved_read
        )
        .unwrap()
        .is_none());
        assert_eq!(
            stored
                .probe_key(
                    "openai",
                    &requested.base_url,
                    Some(&effective),
                    no_saved_read
                )
                .unwrap(),
            "environment-key"
        );
        assert!(stored
            .probe_key(
                "openai",
                "https://api-c.example/v1",
                Some(&effective),
                no_saved_read
            )
            .is_err());
    }

    #[test]
    fn an_environment_only_save_never_enables_legacy_fallback_after_environment_removal() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(CONFIG_FILE_NAME);
        let requested = ApiProviderConfig {
            provider: "openai".into(),
            base_url: "https://environment-only.example/v1".into(),
            ..ApiProviderConfig::default()
        };
        let effective = ProviderConfig {
            provider: requested.provider.clone(),
            base_url: requested.base_url.clone(),
            api_key: "synthetic-environment-key".into(),
            ..ProviderConfig::default()
        };
        let no_vault_read = |reference: Option<&str>| {
            crate::keychain::read_model_credentials(reference, |_| {
                panic!("environment-only configuration must not read the old global key")
            })
        };
        let old = ModelConfigSnapshot {
            config: ApiProviderConfig {
                base_url: "https://legacy.example/v1".into(),
                ..requested.clone()
            },
            persisted: true,
            ..ModelConfigSnapshot::default()
        };
        for stored in [old, ModelConfigSnapshot::default()] {
            let previous = stored.saved_api_connection();
            let mut saved = requested.clone();
            assert!(stage_api_credentials(
                &requested,
                &mut saved,
                &stored,
                previous.as_ref(),
                Some(&effective),
                no_vault_read
            )
            .unwrap()
            .is_none());
            save_model_file(&path, &saved).unwrap();
            let reopened = load_model_file(&path).unwrap();
            assert_eq!(
                reopened.config.credential_ref.as_deref(),
                Some(crate::keychain::UNBOUND_MODEL_CREDENTIAL_REF)
            );
            assert!(reopened
                .probe_key("openai", &requested.base_url, None, no_vault_read)
                .is_err());
        }
    }

    #[test]
    fn historical_openai_deepseek_alias_requires_an_explicit_new_binding() {
        let stored = ModelConfigSnapshot {
            config: ApiProviderConfig {
                provider: "openai".into(),
                base_url: "https://api.deepseek.com".into(),
                ..ApiProviderConfig::default()
            },
            persisted: true,
            ..ModelConfigSnapshot::default()
        };
        let no_vault_read = |_: Option<&str>| -> Result<ApiCredentials, String> {
            panic!("historically rewritten endpoints cannot reuse a stored key")
        };
        assert!(stored
            .probe_key("openai", &stored.config.base_url, None, no_vault_read)
            .is_err());
        let mut requested = stored.config.clone();
        let mut saved = requested.clone();
        let previous = stored.saved_api_connection();
        assert!(stage_api_credentials(
            &requested,
            &mut saved,
            &stored,
            previous.as_ref(),
            None,
            no_vault_read
        )
        .is_err());
        requested.api_key = "synthetic-new-key".into();
        assert!(stage_api_credentials(
            &requested,
            &mut saved,
            &stored,
            previous.as_ref(),
            None,
            no_vault_read
        )
        .unwrap()
        .is_some());
        assert_eq!(saved.base_url, "https://api.deepseek.com");
        assert_eq!(saved.protocol, Some(ModelProtocol::OpenaiChatCompletions));
    }

    #[test]
    fn verification_config_root_isolated_from_user_settings() {
        const ROOT: &str = "ANGELBOT_PRIVATE_VERIFY_CONFIG_DIR";
        const PROBE: &str = "ANGELBOT_PRIVATE_VERIFY_CONFIG_PROBE";
        if std::env::var_os(PROBE).is_some() {
            let expected = PathBuf::from(std::env::var_os(ROOT).unwrap());
            assert!(
                get_config_dir() == expected,
                "verification must not resolve the ordinary model configuration directory"
            );
            let config = ApiProviderConfig {
                model: "owned-verification-model".into(),
                ..ApiProviderConfig::default()
            };
            save_config_to_file(&config).unwrap();
            assert_eq!(
                load_model_file(&get_config_path()).unwrap().config.model,
                config.model
            );
            #[cfg(not(feature = "desktop-e2e"))]
            {
                #[cfg(debug_assertions)]
                {
                    let state = crate::tests::test_app_state();
                    let url = "https://unconfigured-probe.example/v1";
                    for (command, args) in [
                        (
                            "test_api_connection",
                            serde_json::json!({"provider":"openai", "url":url}),
                        ),
                        (
                            "test_model_connection",
                            serde_json::json!({"config":{
                                "provider":"openai", "model":"fixture", "base_url":url,
                                "max_tokens":1024, "temperature":0.7, "credential_ref":"stale-ref"
                            }}),
                        ),
                    ] {
                        let response = crate::handle_dev_command(command, &args, &state);
                        assert_eq!(
                            response["error"], "请为此 API 地址填写密钥。",
                            "{command}: {response}"
                        );
                    }
                }
                fs::write(get_config_path(), "{ invalid-configuration").unwrap();
                assert!(load_api_config_internal().is_err());
                assert!(matches!(
                    crate::commands::foreground_model_factory::resolve_model_config(None),
                    Err(crate::commands::foreground_model_factory::ModelResolutionError::InvalidConfiguration)
                ));
                #[cfg(debug_assertions)]
                assert_eq!(
                    crate::handle_dev_command(
                        "load_api_config",
                        &serde_json::Value::Null,
                        &crate::tests::test_app_state()
                    )["ok"],
                    false
                );
                assert_eq!(
                    fs::read_to_string(get_config_path()).unwrap(),
                    "{ invalid-configuration"
                );
            }
            return;
        }
        let directory = tempfile::tempdir().unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "commands::api_config::tests::verification_config_root_isolated_from_user_settings",
                "--exact",
                "--nocapture",
            ])
            .env(ROOT, directory.path())
            .env(PROBE, "1")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn stored_config_never_serializes_api_key() {
        let config = ApiProviderConfig {
            api_key: "secret-value".into(),
            has_api_key: true,
            ..ApiProviderConfig::default()
        };
        let json = serde_json::to_string(&StoredApiProviderConfig::from(&config)).unwrap();
        assert!(!json.contains("secret-value"));
        // `auth_mode: "api_key"` is non-secret configuration, not a key field.
        let stored: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert!(stored.get("api_key").is_none());
        assert!(stored.get("has_api_key").is_none());
    }

    #[test]
    fn only_ollama_is_keyless() {
        assert!(!provider_requires_key("ollama"));
        assert!(provider_requires_key("anthropic"));
        assert!(provider_requires_key("custom"));
    }

    #[test]
    fn e2e_model_and_path_selection_keep_scripted_and_live_sources_separate() {
        let root = PathBuf::from("isolated-data");
        assert_eq!(
            desktop_e2e_config_dir(root.clone(), true, 123),
            root.join("model-config")
        );
        assert_eq!(
            desktop_e2e_config_dir(root, false, 123),
            std::env::temp_dir().join("angelbot-desktop-e2e-config-123")
        );
        let saved = ApiProviderConfig {
            provider: "openai".into(),
            model: "saved-fixture".into(),
            auth_mode: ModelAuthMode::ChatgptPlan,
            credential_ref: Some("opaque-handle".into()),
            ..ApiProviderConfig::default()
        };
        let loaded = desktop_e2e_model_config(true, || Ok(saved)).unwrap();
        assert_eq!(loaded.model, "saved-fixture");
        assert_eq!(loaded.auth_mode, ModelAuthMode::ChatgptPlan);
        assert_eq!(loaded.credential_ref.as_deref(), Some("opaque-handle"));
        assert!(desktop_e2e_model_config(true, || Err("unreadable".into())).is_none());
        assert!(desktop_e2e_model_config(true, || Ok(ApiProviderConfig::default())).is_none());
        let scripted = desktop_e2e_model_config(false, || {
            panic!("scripted E2E must never read the owner's profile")
        })
        .unwrap();
        assert_eq!(scripted.model, ApiProviderConfig::default().model);
    }

    #[test]
    fn legacy_config_defaults_to_existing_authentication_and_protocol() {
        let config: StoredApiProviderConfig = serde_json::from_value(serde_json::json!({
            "provider":"deepseek", "model":"fixture", "base_url":"https://api.deepseek.com",
            "max_tokens":4096, "temperature":0.7
        }))
        .unwrap();
        assert_eq!(config.auth_mode, ModelAuthMode::ApiKey);
        assert_eq!(config.protocol, None);
        assert_eq!(config.credential_ref, None);
        let mut invalid = serde_json::json!({ "provider":"openai", "model":"fixture", "base_url":"https://api.openai.com/v1", "max_tokens":4096, "temperature":0.7, "auth_mode":"unsupported_plan" });
        assert!(parse_model_config(&invalid.to_string()).is_err());
        invalid["auth_mode"] = serde_json::json!("chatgpt_plan");
        assert_eq!(
            parse_model_config(&invalid.to_string())
                .unwrap()
                .config
                .auth_mode,
            ModelAuthMode::ChatgptPlan
        );
    }

    #[test]
    fn legacy_model_credentials_are_preserved_on_store_failure_and_migrated_from_disk_values() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(CONFIG_FILE_NAME);
        assert_eq!(
            load_model_file(&path).unwrap().config.model,
            ApiProviderConfig::default().model
        );
        let raw = serde_json::json!({
            "provider": "openai", "model": "stored-model", "base_url": "https://stored.example/v1",
            "protocol": "openai_responses", "credential_ref": "stored-ref",
            "max_tokens": 1024, "temperature": 0.5, "api_key": "synthetic-legacy-key"
        })
        .to_string();
        fs::write(&path, &raw).unwrap();
        let snapshot = load_model_file(&path).unwrap();
        let runtime = ProviderConfig {
            provider: "openai".into(),
            model: "environment-model".into(),
            base_url: "https://stored.example/v1".into(),
            api_key: String::new(),
            ..ProviderConfig::default()
        };
        for failed_read in [true, false] {
            assert!(snapshot
                .credentials_with(
                    &runtime,
                    || if failed_read {
                        Err("store unavailable".into())
                    } else {
                        Ok(ApiCredentials::default())
                    },
                    |_| {
                        assert!(!failed_read);
                        Err("store unavailable".into())
                    },
                    || panic!("must retain the file on store failure"),
                )
                .is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), raw);
        }
        let migrated = snapshot
            .credentials_with(
                &runtime,
                || Ok(ApiCredentials::default()),
                |credential| {
                    assert_eq!(credential.model, "stored-model");
                    assert_eq!(credential.provider, "openai");
                    Ok(())
                },
                || save_model_file(&path, &snapshot.config),
            )
            .unwrap();
        assert_eq!(migrated.api_key, "synthetic-legacy-key");
        let scrubbed = load_model_file(&path).unwrap();
        assert!(scrubbed.legacy_key.is_none());
        assert_eq!(scrubbed.config.model, "stored-model");
        assert_eq!(scrubbed.config.base_url, "https://stored.example/v1");
        assert_eq!(
            scrubbed.config.protocol,
            Some(ModelProtocol::OpenaiResponses)
        );
        assert_eq!(
            scrubbed.config.credential_ref.as_deref(),
            Some("stored-ref")
        );
    }

    #[cfg(not(feature = "desktop-e2e"))]
    #[test]
    fn environment_key_does_not_follow_an_arbitrary_saved_base_url() {
        let custom_endpoint = ProviderConfig {
            provider: "openai".into(),
            base_url: "https://new-endpoint.example/v1".into(),
            api_key: String::new(),
            ..ProviderConfig::default()
        };
        let key = |_: &str| Some("synthetic-environment-key".into());
        let unbound = apply_environment(custom_endpoint.clone(), |_| None, key);
        assert!(unbound.api_key.is_empty());
        let explicit = apply_environment(
            custom_endpoint.clone(),
            |name| (name == "LLM_BASE_URL").then(|| custom_endpoint.base_url.clone()),
            key,
        );
        assert_eq!(explicit.api_key, "synthetic-environment-key");
        let standard = apply_environment(
            custom_endpoint,
            |name| (name == "ANGELBOT_API_PROVIDER").then(|| "anthropic".into()),
            key,
        );
        assert_eq!(standard.base_url, "https://api.anthropic.com");
        assert_eq!(standard.api_key, "synthetic-environment-key");
    }

    #[cfg(not(feature = "desktop-e2e"))]
    #[test]
    fn environment_overlay_keeps_priority_without_accessing_store_or_copying_overrides() {
        let stored = ApiProviderConfig::default();
        let runtime = apply_environment(
            ProviderConfig {
                provider: stored.provider.clone(),
                model: stored.model.clone(),
                base_url: stored.base_url.clone(),
                max_tokens: stored.max_tokens,
                temperature: stored.temperature,
                ..ProviderConfig::default()
            },
            |name| match name {
                "ANGELBOT_API_PROVIDER" => Some("openai".into()),
                "ANGELBOT_PROVIDER" => Some("deepseek".into()),
                "LLM_MODEL" => Some("environment-model".into()),
                "ANGELBOT_API_BASE_URL" => Some("https://environment.example/v1".into()),
                "ANGELBOT_MAX_TOKENS" => Some("2048".into()),
                _ => None,
            },
            |provider| (provider == "openai").then(|| "synthetic-env-key".into()),
        );
        assert_eq!(runtime.provider, "openai");
        assert_eq!(runtime.model, "environment-model");
        let snapshot = ModelConfigSnapshot::default();
        assert!(snapshot
            .credentials_with(
                &runtime,
                || panic!("environment is authoritative for this runtime"),
                |_| panic!("must not migrate over the environment"),
                || panic!("must not write an environment profile to disk"),
            )
            .unwrap()
            .is_empty());
        let mut draft = ApiProviderConfig {
            provider: runtime.provider.clone(),
            model: runtime.model.clone(),
            base_url: runtime.base_url.clone(),
            max_tokens: runtime.max_tokens,
            temperature: 0.4,
            ..ApiProviderConfig::default()
        };
        preserve_environment_overrides(&mut draft, &stored, &runtime);
        assert_eq!(draft.provider, stored.provider);
        assert_eq!(draft.model, stored.model);
        assert_eq!(draft.base_url, stored.base_url);
        assert_eq!(draft.max_tokens, stored.max_tokens);
        assert_eq!(draft.temperature, 0.4);
    }

    #[test]
    fn persisted_plan_config_keeps_only_nonsecret_identity_not_readiness() {
        let original = ApiProviderConfig {
            provider: "openai".into(),
            model: "fixture".into(),
            base_url: "https://api.openai.com/v1".into(),
            auth_mode: ModelAuthMode::ChatgptPlan,
            protocol: Some(ModelProtocol::OpenaiResponses),
            credential_ref: Some("opaque-fixture-ref".into()),
            api_key: "must-not-persist".into(),
            plan_enabled: true,
            plan_connected: true,
            ..ApiProviderConfig::default()
        };
        let json = serde_json::to_string(&StoredApiProviderConfig::from(&original)).unwrap();
        assert!(!json.contains("must-not-persist"));
        assert!(!json.contains("plan_enabled"));
        let restored = ApiProviderConfig::from(
            serde_json::from_str::<StoredApiProviderConfig>(&json).unwrap(),
        );
        assert_eq!(restored.credential_ref, original.credential_ref);
        assert_eq!(restored.auth_mode, ModelAuthMode::ChatgptPlan);
        assert!(!restored.plan_enabled);
        assert!(restored.api_key.is_empty());
    }
}
