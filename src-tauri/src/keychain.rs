//! Secure credential storage via OS Keychain (Windows Credential Manager / macOS Keychain / Linux Secret Service)
//!
//! Provides a typed wrapper around tauri-plugin-keyring-store for storing API keys securely.
//!
//! Uses the KeyringExt trait to access the plugin state from AppHandle.

use crate::llm::DEEPSEEK_DEFAULT_MODEL;
use serde::{Deserialize, Serialize};
use tauri_plugin_keyring_store::KeyringExt;

/// Keychain account names
pub const KEYCHAIN_ACCOUNT_API_KEY: &str = "api_key";
pub const KEYCHAIN_ACCOUNT_PROVIDER: &str = "api_provider";
pub const KEYCHAIN_ACCOUNT_MODEL: &str = "api_model";
const KEYCHAIN_ACCOUNT_MODEL_CREDENTIALS: &str = "model_api_credentials";
const MODEL_CREDENTIAL_REF_PREFIX: &str = "keychain:profile:slot:";
const MODEL_CREDENTIAL_SLOTS: [&str; 2] = ["model_api_credentials_a", "model_api_credentials_b"];
pub(crate) const UNBOUND_MODEL_CREDENTIAL_REF: &str = "keychain:profile:unbound";
const WEB_SEARCH_ACCOUNT_PREFIX: &str = "web_search_";

fn desktop_e2e_mode() -> bool {
    #[cfg(feature = "desktop-e2e")]
    {
        return true;
    }

    #[cfg(not(feature = "desktop-e2e"))]
    false
}

fn channel_account(connection_id: &str) -> String {
    format!("channel_{}_credential", connection_id)
}

fn web_search_account(provider: &str) -> String {
    format!("{WEB_SEARCH_ACCOUNT_PREFIX}{provider}_api_key")
}

/// Store a Web Search provider key separately from the model-provider key.
/// The key is deliberately never mirrored to SQLite.
pub fn write_web_search_key(
    app: &tauri::AppHandle,
    provider: &str,
    api_key: &str,
) -> Result<(), String> {
    if api_key.trim().is_empty() {
        return Err("该联网搜索服务需要 API Key。".to_string());
    }
    if desktop_e2e_mode() {
        let _ = (app, provider);
        return Ok(());
    }
    app.keyring()
        .store
        .set_password(&web_search_account(provider), api_key)
        .map_err(|error| format!("Failed to store Web Search credential: {error}"))
}

pub fn read_web_search_key(app: &tauri::AppHandle, provider: &str) -> Result<String, String> {
    if desktop_e2e_mode() {
        let _ = (app, provider);
        return Ok(String::new());
    }
    app.keyring()
        .store
        .get_password(&web_search_account(provider))
        .map_err(|error| format!("Failed to read Web Search credential: {error}"))
        .map(|key| key.unwrap_or_default())
}

/// Remove only the credential belonging to the currently configured Web
/// Search provider. Looking up the account first makes an already-removed key
/// a successful, idempotent cleanup rather than an obstacle to revocation.
pub fn delete_web_search_key(app: &tauri::AppHandle, provider: &str) -> Result<(), String> {
    if desktop_e2e_mode() {
        let _ = (app, provider);
        return Ok(());
    }
    let account = web_search_account(provider);
    let store = &app.keyring().store;
    match store
        .get_password(&account)
        .map_err(|error| format!("无法读取联网搜索凭据：{error}"))?
    {
        Some(_) => store
            .delete(&account)
            .map_err(|error| format!("无法删除联网搜索凭据：{error}")),
        None => Ok(()),
    }
}

/// Store a channel secret in the OS keychain. The secret is never mirrored to SQLite.
pub fn write_channel_credential(
    app: &tauri::AppHandle,
    connection_id: &str,
    secret: &str,
) -> Result<(), String> {
    if secret.trim().is_empty() {
        return Err("Channel credential cannot be empty".to_string());
    }
    if desktop_e2e_mode() {
        let _ = (app, connection_id);
        return Ok(());
    }
    app.keyring()
        .store
        .set_password(&channel_account(connection_id), secret)
        .map_err(|e| format!("Failed to store channel credential: {}", e))
}

pub fn delete_channel_credential(
    app: &tauri::AppHandle,
    connection_id: &str,
) -> Result<(), String> {
    if desktop_e2e_mode() {
        let _ = (app, connection_id);
        return Ok(());
    }
    let _ = app.keyring().store.delete(&channel_account(connection_id));
    Ok(())
}

/// API credentials stored in Keychain
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ApiCredentials {
    pub provider: String,
    pub model: String,
    pub api_key: String,
}

impl ApiCredentials {
    pub fn is_empty(&self) -> bool {
        self.api_key.is_empty()
    }

    pub fn is_valid(&self) -> bool {
        !self.provider.is_empty() && !self.api_key.is_empty()
    }
}

/// Read the api_key only from Keychain using app handle.
pub fn read_api_key(app: &tauri::AppHandle) -> Result<String, String> {
    read_credentials(app).map(|credentials| credentials.api_key)
}

/// Write the api_key only to Keychain using app handle.
pub fn write_api_key(app: &tauri::AppHandle, api_key: &str) -> Result<(), String> {
    if desktop_e2e_mode() {
        let _ = (app, api_key);
        return Ok(());
    }
    if api_key.is_empty() {
        return Ok(());
    }
    let mut credentials = read_credentials(app)?;
    credentials.api_key = api_key.to_owned();
    write_credentials(app, &credentials)
}

/// Read credentials from Keychain using app handle
pub fn read_credentials(app: &tauri::AppHandle) -> Result<ApiCredentials, String> {
    read_credentials_for_ref(app, None)
}

pub(crate) fn read_credentials_for_ref(
    app: &tauri::AppHandle,
    reference: Option<&str>,
) -> Result<ApiCredentials, String> {
    if desktop_e2e_mode() || reference == Some(UNBOUND_MODEL_CREDENTIAL_REF) {
        return Ok(ApiCredentials {
            provider: String::new(),
            model: String::new(),
            api_key: String::new(),
        });
    }

    let store = &app.keyring().store;
    read_model_credentials(reference, |account| {
        store
            .get_password(account)
            .map_err(|_| "无法读取已保存的模型凭据。".into())
    })
}

fn credential_slot(reference: Option<&str>) -> Result<Option<usize>, String> {
    let Some(binding) = reference.and_then(|value| value.strip_prefix(MODEL_CREDENTIAL_REF_PREFIX))
    else {
        return Ok(None);
    };
    let slot = binding.split_once(':').and_then(|(slot, id)| {
        uuid::Uuid::parse_str(id).ok()?;
        match slot {
            "0" => Some(0),
            "1" => Some(1),
            _ => None,
        }
    });
    slot.map(Some)
        .ok_or_else(|| "模型凭据引用格式无效。".into())
}

pub(crate) fn next_model_credential_ref(current: Option<&str>) -> Result<String, String> {
    let slot = credential_slot(current)?.map_or(0, |active| 1 - active);
    Ok(format!(
        "{MODEL_CREDENTIAL_REF_PREFIX}{slot}:{}",
        uuid::Uuid::new_v4()
    ))
}

#[derive(Serialize, Deserialize)]
struct BoundModelCredentials {
    reference: String,
    credentials: ApiCredentials,
}

pub(crate) fn read_model_credentials(
    reference: Option<&str>,
    read: impl Fn(&str) -> Result<Option<String>, String>,
) -> Result<ApiCredentials, String> {
    if reference == Some(UNBOUND_MODEL_CREDENTIAL_REF) {
        return Ok(ApiCredentials::default());
    }
    if let Some(slot) = credential_slot(reference)? {
        let stored: BoundModelCredentials = read(MODEL_CREDENTIAL_SLOTS[slot])?
            .and_then(|data| serde_json::from_str(&data).ok())
            .ok_or("找不到匹配的已保存模型凭据。")?;
        if Some(stored.reference.as_str()) != reference {
            return Err("找不到匹配的已保存模型凭据。".into());
        }
        return Ok(stored.credentials);
    }
    if let Some(data) = read(KEYCHAIN_ACCOUNT_MODEL_CREDENTIALS)? {
        return serde_json::from_str(&data).map_err(|_| "已保存的模型凭据格式无效。".into());
    }
    let api_key = read(KEYCHAIN_ACCOUNT_API_KEY)?.unwrap_or_default();
    if api_key.is_empty() {
        return Ok(ApiCredentials::default());
    }
    let provider = read(KEYCHAIN_ACCOUNT_PROVIDER)?.unwrap_or_default();
    let model = read(KEYCHAIN_ACCOUNT_MODEL)?.unwrap_or_default();

    Ok(ApiCredentials {
        provider,
        model,
        api_key,
    })
}

pub(crate) fn write_bound_credentials(
    app: &tauri::AppHandle,
    reference: &str,
    credentials: &ApiCredentials,
) -> Result<(), String> {
    if desktop_e2e_mode() {
        return Ok(());
    }
    write_model_credentials(reference, credentials, |account, data| {
        app.keyring()
            .store
            .set_password(account, data)
            .map_err(|_| "无法保存模型凭据。".into())
    })
}

pub(crate) fn write_model_credentials(
    reference: &str,
    credentials: &ApiCredentials,
    write: impl FnOnce(&str, &str) -> Result<(), String>,
) -> Result<(), String> {
    let slot = credential_slot(Some(reference))?.ok_or("模型凭据引用格式无效。")?;
    let data = serde_json::to_string(&BoundModelCredentials {
        reference: reference.to_owned(),
        credentials: credentials.clone(),
    })
    .map_err(|_| "无法编码模型凭据。")?;
    write(MODEL_CREDENTIAL_SLOTS[slot], &data)
}

/// Write credentials to Keychain using app handle
pub fn write_credentials(app: &tauri::AppHandle, creds: &ApiCredentials) -> Result<(), String> {
    if desktop_e2e_mode() {
        let _ = (app, creds);
        return Ok(());
    }
    // Keep the identity and secret together so a partial write cannot pair a
    // newly entered key with a previous provider's endpoint.
    let data = serde_json::to_string(creds).map_err(|_| "无法编码模型凭据。")?;
    app.keyring()
        .store
        .set_password(KEYCHAIN_ACCOUNT_MODEL_CREDENTIALS, &data)
        .map_err(|_| "无法保存模型凭据。".into())
}

/// Delete credentials from Keychain
pub fn delete_credentials(app: &tauri::AppHandle) -> Result<(), String> {
    if desktop_e2e_mode() {
        let _ = app;
        return Ok(());
    }
    let store = &app.keyring().store;

    for account in [
        KEYCHAIN_ACCOUNT_API_KEY,
        KEYCHAIN_ACCOUNT_PROVIDER,
        KEYCHAIN_ACCOUNT_MODEL,
        KEYCHAIN_ACCOUNT_MODEL_CREDENTIALS,
        MODEL_CREDENTIAL_SLOTS[0],
        MODEL_CREDENTIAL_SLOTS[1],
    ] {
        if store
            .get_password(account)
            .map_err(|_| "无法读取已保存的模型凭据。")?
            .is_some()
        {
            store
                .delete(account)
                .map_err(|_| "无法删除已保存的模型凭据。")?;
        }
    }
    Ok(())
}

/// Check if Keychain has credentials stored
pub fn has_credentials(app: &tauri::AppHandle) -> Result<bool, String> {
    read_credentials(app).map(|credentials| !credentials.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_credential_record_is_authoritative_and_legacy_reads_fail_closed() {
        let legacy = |account: &str| match account {
            KEYCHAIN_ACCOUNT_API_KEY => Ok(Some("fixture-old-key".into())),
            KEYCHAIN_ACCOUNT_PROVIDER => Ok(Some("anthropic".into())),
            _ => Ok(None),
        };
        let old = read_model_credentials(None, legacy).unwrap();
        assert_eq!(old.provider, "anthropic");
        assert_eq!(old.api_key, "fixture-old-key");
        assert!(read_model_credentials(None, |account| {
            if account == KEYCHAIN_ACCOUNT_PROVIDER {
                Err("store temporarily unavailable".into())
            } else {
                legacy(account)
            }
        })
        .is_err());

        let modern = ApiCredentials {
            provider: "openai".into(),
            model: "fixture".into(),
            api_key: "fixture-new-key".into(),
        };
        let payload = serde_json::to_string(&modern).unwrap();
        let active = read_model_credentials(None, |account| {
            assert_eq!(account, KEYCHAIN_ACCOUNT_MODEL_CREDENTIALS);
            Ok(Some(payload.clone()))
        })
        .unwrap();
        assert_eq!(active.provider, modern.provider);
        assert_eq!(active.api_key, modern.api_key);
        assert!(read_model_credentials(None, |account| {
            assert_eq!(account, KEYCHAIN_ACCOUNT_MODEL_CREDENTIALS);
            Ok(Some("corrupt".into()))
        })
        .is_err());
    }

    #[test]
    fn test_api_credentials_is_empty() {
        let empty = ApiCredentials::default();
        assert!(empty.is_empty());
        assert!(!empty.is_valid());

        let valid = ApiCredentials {
            provider: "deepseek".to_string(),
            model: DEEPSEEK_DEFAULT_MODEL.to_string(),
            api_key: "sk-123".to_string(),
        };
        assert!(!valid.is_empty());
        assert!(valid.is_valid());
    }
}
