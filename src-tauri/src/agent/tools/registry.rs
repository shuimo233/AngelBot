//! Tool registry — manages all available tools with dynamic dispatch
//!
//! Tools are stored as (Tool, Arc<dyn ToolHandler>) pairs:
//! - `Tool`: metadata/schema (name, description, JSON Schema)
//! - `ToolHandler`: execution logic (via dynamic dispatch, shared via Arc)
//!
//! Issue #47: Registry is wrapped in `Arc<Mutex<BTreeMap>>` for thread-safe
//! concurrent access and a stable tool-name order across registry views.

use super::tool::{Tool, ToolCall, ToolCategory, ToolExecutionContext, ToolHandler, ToolResult};
use crate::llm::ToolSchema;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// Host-produced rejection, before dispatch/approval. Handler errors use the
/// separate `Error: ...` envelope and must never be decoded as this receipt.
pub(crate) fn argument_rejection_output(
    registry: &ToolRegistry,
    call_id: &str,
    tool_name: &str,
    arguments: &Value,
    error: &str,
) -> String {
    let mut null_corrections = Vec::new();
    if let (Some(tool), Some(original)) = (registry.get(tool_name), arguments.as_object()) {
        let mut omitted = original.clone();
        if let Some(properties) = tool.parameters.get("properties").and_then(Value::as_object) {
            for (key, value) in original {
                let required = tool.parameters["required"]
                    .as_array()
                    .is_some_and(|keys| keys.iter().any(|field| field.as_str() == Some(key)));
                let property = properties.get(key).unwrap_or(&Value::Null);
                if value.is_null()
                    && !required
                    && property["nullable"] != true
                    && matches!(
                        property["type"].as_str(),
                        Some("string" | "number" | "integer" | "boolean" | "array" | "object")
                    )
                {
                    omitted.remove(key);
                    null_corrections.push(key.clone());
                }
            }
        }
        if !null_corrections.is_empty()
            && registry
                .validate_arguments(tool_name, &Value::Object(omitted))
                .is_err()
        {
            null_corrections.clear();
        }
    }
    serde_json::json!({
        "code": "HOST_ARGUMENTS_REJECTED", "dispatched": false,
        "call_id": call_id, "tool_name": tool_name,
        "null_corrections": null_corrections,
        "message": format!("Tool call for '{tool_name}' was not executed: {error}. Provide every required argument and retry the tool call.")
    }).to_string()
}

/// Resolve only a host rejection whose null fields were subsequently corrected
/// by a real success. Only schema-proven invalid optional nulls may differ;
/// explicitly nullable values (including clearing/filtering intent) are kept.
/// All other originally specified values must be equal;
/// no new keys/targets may be introduced. This changes completion diagnostics,
/// never arguments, permissions, dispatch, or unknown-effect recovery.
pub(crate) fn repairs_argument_rejection(
    call_id: &str,
    tool_name: &str,
    arguments: &Value,
    output: &str,
    corrected: &Value,
) -> bool {
    let Ok(receipt) = serde_json::from_str::<Value>(output) else {
        return false;
    };
    if call_id.is_empty()
        || receipt["code"] != "HOST_ARGUMENTS_REJECTED"
        || receipt["dispatched"] != false
        || receipt["call_id"] != call_id
        || receipt["tool_name"] != tool_name
    {
        return false;
    }
    let (Some(original), Some(corrected)) = (arguments.as_object(), corrected.as_object()) else {
        return false;
    };
    let Some(corrections) = receipt["null_corrections"].as_array() else {
        return false;
    };
    !corrections.is_empty()
        && corrections.iter().all(|key| {
            key.as_str()
                .is_some_and(|key| original.get(key) == Some(&Value::Null))
        })
        && original.iter().all(|(key, value)| {
            corrections.iter().any(|field| field.as_str() == Some(key))
                || corrected.get(key) == Some(value)
        })
        && corrected.keys().all(|key| original.contains_key(key))
}

fn same_arguments_except(original: &Value, retry: &Value, ignored: &str) -> bool {
    let (Some(original), Some(retry)) = (original.as_object(), retry.as_object()) else {
        return false;
    };
    let fixed_fields = |args: &serde_json::Map<String, Value>| {
        args.len() - usize::from(args.contains_key(ignored))
    };
    fixed_fields(original) == fixed_fields(retry)
        && original
            .iter()
            .all(|(key, value)| key == ignored || retry.get(key) == Some(value))
}

fn repairs_precondition(name: &str, original: &Value, output: &str, retry: &Value) -> bool {
    // Only native handlers produce this unwrapped receipt. Ordinary handler
    // errors and forwarded MCP text use the Error: envelope.
    let Ok(receipt) = serde_json::from_str::<Value>(output) else {
        return false;
    };
    if receipt["code"] != "TOOL_PRECONDITION_REJECTED" || receipt["tool_name"] != name {
        return false;
    }
    receipt["argument"].as_str().is_some_and(|key| {
        original
            .get(key)
            .zip(retry.get(key))
            .is_some_and(|(before, after)| before != after)
            && same_arguments_except(original, retry, key)
    })
}

/// The caller supplies a later successful receipt, never a dispatch or proposal.
/// Shared by live task facts and durable transcript projection.
pub(crate) fn operation_repair_matches(
    failed_name: &str,
    failed_id: &str,
    failed_args: &Value,
    failed_output: &str,
    succeeded_name: &str,
    succeeded_args: &Value,
) -> bool {
    // Compaction metrics describe the current context, not an operation target.
    // A later host-proven reduction repairs an earlier preparation failure even
    // when the context grew meanwhile. Keep the failed receipt, and do not apply
    // this exception to model calls, malformed metrics, or unknown outcomes.
    let recovered_compaction = failed_name == "context_compaction"
        && failed_id
            .strip_prefix("context-compaction-")
            .is_some_and(|suffix| {
                suffix
                    .parse::<usize>()
                    .is_ok_and(|value| value.to_string() == suffix)
            })
        && failed_output.starts_with("Context compaction failed: ")
        && failed_args.as_object().is_some_and(|args| {
            args.len() == 1 && args.get("before_tokens").and_then(Value::as_u64).is_some()
        })
        && succeeded_args.as_object().is_some_and(|args| {
            args.len() == 2
                && args
                    .get("before_tokens")
                    .and_then(Value::as_u64)
                    .zip(args.get("after_tokens").and_then(Value::as_u64))
                    .is_some_and(|(before, after)| after < before)
        });
    failed_name == succeeded_name
        && !ToolResult::is_result_unknown(false, failed_output)
        && (recovered_compaction
            || failed_args == succeeded_args
            || (failed_name == "run_project_command"
                && failed_args["command"].is_string()
                && same_arguments_except(failed_args, succeeded_args, "timeout_seconds"))
            || repairs_precondition(failed_name, failed_args, failed_output, succeeded_args)
            || repairs_argument_rejection(
                failed_id,
                failed_name,
                failed_args,
                failed_output,
                succeeded_args,
            ))
}

/// Result of executing a tool
#[derive(Debug, Clone)]
pub struct ToolExecResult {
    pub result: ToolResult,
    pub call_id: String,
    /// Issue #082: signals that the remainder of the tool batch should be skipped.
    pub terminate_batch: bool,
}

/// Global registry for all available tools.
///
/// Wrapped in `Arc<Mutex<BTreeMap>>` for thread-safe access and stable name order.
/// Cloning the registry only clones the Arc pointer (cheap).
#[derive(Clone, Default)]
pub struct ToolRegistry {
    entries: Arc<Mutex<BTreeMap<String, ToolEntry>>>,
    confirmed_project_root: Option<Arc<Path>>,
}

struct ToolEntry {
    tool: Tool,
    handler: Arc<dyn ToolHandler>,
    uses_workspace_root: bool,
}

impl ToolRegistry {
    /// Create an empty registry. Foreground surfaces use this constructor so
    /// installation has one explicit, auditable entry point.
    pub fn empty() -> Self {
        Self::default()
    }

    pub fn new() -> Self {
        let mut registry = Self::empty();
        super::handlers::register_builtin_handlers(&mut registry);
        registry
    }

    /// Register a new tool with its handler.
    pub fn register(&mut self, tool: Tool, handler: Arc<dyn ToolHandler>) {
        self.insert(tool, handler, false);
    }

    pub(crate) fn register_workspace_tool(&mut self, tool: Tool, handler: Arc<dyn ToolHandler>) {
        self.insert(tool, handler, true);
    }

    pub(crate) fn bind_project_root(&mut self, root: PathBuf) {
        self.confirmed_project_root = Some(root.into());
    }

    fn insert(&mut self, tool: Tool, handler: Arc<dyn ToolHandler>, uses_workspace_root: bool) {
        let mut guard = self.entries.lock().unwrap();
        guard.insert(
            tool.name.clone(),
            ToolEntry {
                tool,
                handler,
                uses_workspace_root,
            },
        );
    }

    /// Issue #095: Register a batch of extension tools.
    pub fn register_extension(&mut self, tools: Vec<(Tool, Arc<dyn ToolHandler>)>) {
        let mut guard = self.entries.lock().unwrap();
        for (tool, handler) in tools {
            guard.insert(
                tool.name.clone(),
                ToolEntry {
                    tool,
                    handler,
                    uses_workspace_root: false,
                },
            );
        }
    }

    /// Get a tool by name (cloned for thread-safety)
    pub fn get(&self, name: &str) -> Option<Tool> {
        let guard = self.entries.lock().unwrap();
        guard.get(name).map(|e| {
            let mut tool = e.tool.clone();
            if is_side_effect_tool(&tool.name) {
                tool.requires_confirmation = true;
            }
            tool
        })
    }

    /// Check if a tool exists
    pub fn contains(&self, name: &str) -> bool {
        let guard = self.entries.lock().unwrap();
        guard.contains_key(name)
    }

    /// Remove a capability from a freshly assembled foreground surface. Its
    /// schema, prompt guidance and handler disappear together.
    pub(crate) fn unregister(&mut self, name: &str) {
        self.entries.lock().unwrap().remove(name);
    }

    /// Host guidance only; keeps the existing handler, schema and approval
    /// identity intact instead of changing untrusted MCP discovery metadata.
    pub(crate) fn append_prompt_snippet(&mut self, name: &str, note: &str) {
        if let Some(entry) = self.entries.lock().unwrap().get_mut(name) {
            entry.tool.prompt_snippet = Some(match entry.tool.prompt_snippet.take() {
                Some(existing) => format!("{existing}\n{note}"),
                None => note.to_owned(),
            });
        }
    }

    /// Get all tool schemas for LLM function calling
    pub fn get_schemas(&self) -> Vec<Value> {
        let guard = self.entries.lock().unwrap();
        guard
            .values()
            .map(|entry| entry.tool.to_function_schema())
            .collect()
    }

    /// Snapshot tool schemas in stable name order for prompts and model requests.
    pub(crate) fn get_provider_schemas(&self, enhanced: bool) -> Vec<ToolSchema> {
        let guard = self.entries.lock().unwrap();
        guard
            .values()
            .map(|entry| entry.tool.to_provider_schema(enhanced))
            .collect()
    }

    /// Issue #095: Get all tools filtered by category.
    pub fn get_by_category(&self, category: ToolCategory) -> Vec<Tool> {
        let guard = self.entries.lock().unwrap();
        guard
            .values()
            .filter(|e| e.tool.category == category)
            .map(|e| {
                let mut tool = e.tool.clone();
                if is_side_effect_tool(&tool.name) {
                    tool.requires_confirmation = true;
                }
                tool
            })
            .collect()
    }

    /// Issue #095: Get all core tools (always loaded).
    pub fn get_core_tools(&self) -> Vec<Tool> {
        self.get_by_category(ToolCategory::Core)
    }

    /// Issue #095: Get all extension tools (loaded on demand).
    pub fn get_extension_tools(&self) -> Vec<Tool> {
        self.get_by_category(ToolCategory::Extension)
    }

    /// Issue #095: Get all platform tools (Windows-specific).
    pub fn get_platform_tools(&self) -> Vec<Tool> {
        self.get_by_category(ToolCategory::Platform)
    }

    /// Issue #104: Collect all non-empty prompt snippets from available tools.
    /// These are injected into the system prompt to guide the LLM on *when*
    /// to use each tool (distinct from the schema which tells it *how*).
    pub fn get_prompt_snippets(&self) -> Vec<(String, String)> {
        let guard = self.entries.lock().unwrap();
        guard
            .values()
            .filter_map(|e| {
                e.tool
                    .prompt_snippet
                    .as_ref()
                    .map(|s| (e.tool.name.clone(), s.clone()))
            })
            .collect()
    }

    /// Get the number of registered tools
    pub fn len(&self) -> usize {
        let guard = self.entries.lock().unwrap();
        guard.len()
    }

    /// Check if registry is empty
    pub fn is_empty(&self) -> bool {
        let guard = self.entries.lock().unwrap();
        guard.is_empty()
    }

    /// Validate the minimum JSON-schema contract before a call is confirmed or
    /// executed. This keeps malformed provider payloads from becoming a
    /// misleading approval request (for example `write_file({})`).
    pub fn validate_arguments(&self, name: &str, arguments: &Value) -> Result<(), String> {
        let guard = self
            .entries
            .lock()
            .map_err(|_| "tool registry is unavailable".to_string())?;
        let entry = guard
            .get(name)
            .ok_or_else(|| format!("tool '{}' was not found", name))?;
        let object = arguments
            .as_object()
            .ok_or_else(|| "arguments must be a JSON object".to_string())?;
        let schema = &entry.tool.parameters;
        let required = schema
            .get("required")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut missing = Vec::new();
        for field in required.iter().filter_map(Value::as_str) {
            let valid = object.get(field).is_some_and(|value| !value.is_null());
            if !valid {
                missing.push(field.to_string());
            }
        }
        if !missing.is_empty() {
            return Err(format!(
                "missing required argument(s): {}",
                missing.join(", ")
            ));
        }

        let properties = schema.get("properties").and_then(Value::as_object);
        if schema.get("additionalProperties") == Some(&Value::Bool(false)) {
            if let Some(properties) = properties {
                let unexpected: Vec<_> = object
                    .keys()
                    .filter(|key| !properties.contains_key(*key))
                    .cloned()
                    .collect();
                if !unexpected.is_empty() {
                    return Err(format!("unexpected argument(s): {}", unexpected.join(", ")));
                }
            }
        }

        if let Some(properties) = properties {
            for (name, value) in object {
                let Some(property) = properties.get(name) else {
                    continue;
                };
                if let Some(expected) = property.get("type").and_then(Value::as_str) {
                    let type_matches = match expected {
                        "string" => value.is_string(),
                        "integer" => value.is_i64() || value.is_u64(),
                        "number" => value.is_number(),
                        "boolean" => value.is_boolean(),
                        "array" => value.is_array(),
                        "object" => value.is_object(),
                        _ => true,
                    };
                    if !type_matches {
                        return Err(format!("argument '{}' must be a {}", name, expected));
                    }
                }
                if let Some(allowed) = property.get("enum").and_then(Value::as_array) {
                    if !allowed.contains(value) {
                        return Err(format!(
                            "argument '{}' is not allowed by the tool enum",
                            name
                        ));
                    }
                }
                if let (Some(min), Some(text)) = (
                    property.get("minLength").and_then(Value::as_u64),
                    value.as_str(),
                ) {
                    if text.chars().count() < min as usize {
                        return Err(format!("argument '{}' must not be empty", name));
                    }
                }
            }
        }
        Ok(())
    }

    /// Execute a tool by name with the given arguments, call_id, and work_dir.
    ///
    /// Safe to call from multiple threads concurrently (Issue #47).
    /// The mutex is locked only briefly to look up the handler.
    pub fn execute(
        &self,
        tool_call: &ToolCall,
        call_id: &str,
        work_dir: &std::path::Path,
    ) -> ToolExecResult {
        self.execute_with_context(
            tool_call,
            call_id,
            work_dir,
            &ToolExecutionContext::new(call_id, super::tool::ToolCancellation::new()),
        )
    }

    /// Execute a tool with runtime-owned cancellation and deadline metadata.
    ///
    /// The registry is the common enforcement point so cancelled calls cannot
    /// start a handler merely because a caller forgot to check first.
    pub fn execute_with_context(
        &self,
        tool_call: &ToolCall,
        call_id: &str,
        work_dir: &std::path::Path,
        context: &ToolExecutionContext,
    ) -> ToolExecResult {
        if context.is_cancelled() {
            return ToolExecResult {
                result: ToolResult::error(&tool_call.name, "工具执行已取消"),
                call_id: call_id.to_string(),
                terminate_batch: true,
            };
        }
        if context.is_expired() {
            return ToolExecResult {
                result: ToolResult::error(&tool_call.name, "工具执行截止时间已过"),
                call_id: call_id.to_string(),
                terminate_batch: true,
            };
        }
        if let Err(error) = self.validate_arguments(&tool_call.name, &tool_call.arguments) {
            return ToolExecResult {
                result: ToolResult::error(
                    &tool_call.name,
                    format!("工具参数不合法，未执行: {error}"),
                ),
                call_id: call_id.to_string(),
                terminate_batch: false,
            };
        }
        let (handler, uses_workspace_root) = {
            let guard = self.entries.lock().unwrap();
            match guard.get(&tool_call.name) {
                Some(entry) => (Arc::clone(&entry.handler), entry.uses_workspace_root),
                None => {
                    return ToolExecResult {
                        result: ToolResult::error(
                            &tool_call.name,
                            format!("工具 '{}' 未找到", tool_call.name),
                        ),
                        call_id: call_id.to_string(),
                        terminate_batch: false,
                    };
                }
            }
        };

        // A turn can wait on a model or confirmation after its tool surface
        // was built. Check its bound root before preparing or dispatching I/O.
        let work_dir = match self
            .confirmed_project_root
            .as_deref()
            .filter(|_| uses_workspace_root)
        {
            Some(root) => {
                if let Err(message) = crate::commands::file::validate_confirmed_project_root(root) {
                    return ToolExecResult {
                        result: ToolResult::error(&tool_call.name, message),
                        call_id: call_id.to_string(),
                        terminate_batch: false,
                    };
                }
                root
            }
            None => work_dir,
        };

        // Issue #093: Call prepare_arguments to preprocess args
        let arguments = match handler.prepare_arguments(&tool_call.arguments, work_dir) {
            Ok(args) => args,
            Err(err_msg) => {
                return ToolExecResult {
                    result: ToolResult::error(&tool_call.name, err_msg),
                    call_id: call_id.to_string(),
                    terminate_batch: false,
                };
            }
        };

        // Execute without holding the lock (handler may do I/O / DB work)
        let result = handler.execute_with_context(&arguments, work_dir, context);
        // Issue #082: propagate terminate_batch from handler result
        let terminate_batch_flag = result.terminate_batch;
        ToolExecResult {
            result,
            call_id: call_id.to_string(),
            terminate_batch: terminate_batch_flag,
        }
    }
}

/// Returns true when the given tool is considered a "side effect" for the
/// purposes of guard accounting. Re-exported from `crate::agent::guards`
/// so the runner and the guard system share one source of truth.
pub fn is_side_effect_tool(name: &str) -> bool {
    matches!(
        name,
        "write_file"
            | "edit_file"
            | "create_directory"
            | "organize_workspace_item"
            | "run_project_command"
            | "create_automation"
            | "schedule_reminder"
            | "cancel_reminder"
            | "pause_automation"
            | "stop_automation_run"
            | "import_skill_from_github"
            | "open_trusted_app"
            | "open_windows_setting"
            | "reveal_workspace_item"
            | "prepare_message_draft"
            | "set_trusted_app_text"
            | "operate_trusted_app_control"
            | "click_trusted_app_image"
            | "materialize_delegated_change"
            | "delegate_network_exploration"
            | "delegate_codex_change"
    ) || name.starts_with("mcp_")
}

/// Argument-sensitive approval admission shared by the runner and persisted
/// confirmation resolver. Structural observation remains a read-only tool;
/// disclosing window pixels follows the user's normal operation permission.
pub(crate) fn requires_argument_confirmation(name: &str, arguments: &Value) -> bool {
    name == "observe_trusted_app_window"
        && arguments.get("mode").and_then(Value::as_str) == Some("image")
}

/// Actions whose authority must never be inferred from a broad execution
/// preference. These operations change credentials, retained personal data,
/// install executable guidance, or write into an external application that
/// may sync immediately. They always need an exact, single-use user decision.
pub fn requires_immediate_confirmation(name: &str) -> bool {
    matches!(
        name,
        "delete_memory"
            | "forget_memory"
            | "remember_fact"
            | "update_memory"
            | "clear_channel_credential"
            | "save_channel_credential"
            | "import_skill_from_github"
            | "delegate_network_exploration"
            | "delegate_codex_change"
            | "materialize_delegated_change"
            | "prepare_message_draft"
            | "set_trusted_app_text"
            | "operate_trusted_app_control"
            | "click_trusted_app_image"
    )
}

#[cfg(test)]
mod tests {
    use super::{requires_immediate_confirmation, ToolRegistry};
    use crate::agent::tool::{
        Tool, ToolCall, ToolCancellation, ToolCategory, ToolExecutionContext, ToolHandler,
        ToolResult,
    };
    use crate::llm::ToolSchema;
    use serde_json::json;
    use std::path::Path;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    struct RecordingHandler {
        calls: Arc<AtomicUsize>,
    }

    impl ToolHandler for RecordingHandler {
        fn name(&self) -> &str {
            "recording_tool"
        }

        fn execute(&self, _arguments: &serde_json::Value, _work_dir: &Path) -> ToolResult {
            self.calls.fetch_add(1, Ordering::SeqCst);
            ToolResult::success("recording_tool", "executed")
        }
    }

    #[test]
    fn prompt_snippets_are_name_ordered_without_changing_tools_or_guidance() {
        let calls = Arc::new(AtomicUsize::new(0));
        let handler: Arc<dyn ToolHandler> = Arc::new(RecordingHandler {
            calls: calls.clone(),
        });
        let expected = vec![
            ("alpha".to_owned(), "原话 \"A\"\n第二行".to_owned()),
            (
                "middle".to_owned(),
                "Keep this guidance unchanged.".to_owned(),
            ),
            ("zeta".to_owned(), "Z guidance".to_owned()),
        ];
        let params = json!({
            "type": "object",
            "properties": {"path": {"type": "string", "description": "Project file"}}
        });
        let mut previous_views = None;
        for order in [[2, 0, 1], [1, 0, 2]] {
            let mut registry = ToolRegistry::empty();
            for index in order {
                let (name, snippet) = &expected[index];
                registry.register(
                    Tool::new(name, "test guidance", params.clone())
                        .with_prompt_snippet(snippet)
                        .with_confirmation(index == 2)
                        .with_category(if index == 1 {
                            ToolCategory::Extension
                        } else {
                            ToolCategory::Core
                        }),
                    handler.clone(),
                );
            }
            registry.register(
                Tool::new("without_guidance", "no snippet", json!({"type":"object"}))
                    .with_category(ToolCategory::Extension),
                handler.clone(),
            );
            assert_eq!(registry.get_prompt_snippets(), expected);
            let [plain, enhanced] = [false, true].map(|with_details| {
                registry
                    .get_provider_schemas(with_details)
                    .iter()
                    .map(ToolSchema::to_openai_format)
                    .collect::<Vec<_>>()
            });
            assert_eq!(plain, registry.get_schemas());
            let mut expected_enhanced = plain.clone();
            for schema in &mut expected_enhanced {
                if schema["function"]["name"] != "without_guidance" {
                    schema["function"]["description"] = json!(
                        "test guidance\n\n参数说明:\n- path: Project file（类型: string）(可选)"
                    );
                }
            }
            assert_eq!(enhanced, expected_enhanced);
            for schemas in [&plain, &enhanced] {
                assert_eq!(
                    schemas
                        .iter()
                        .map(|schema| schema["function"]["name"].as_str().unwrap())
                        .collect::<Vec<_>>(),
                    ["alpha", "middle", "without_guidance", "zeta"]
                );
            }
            let categories = [ToolCategory::Core, ToolCategory::Extension].map(|category| {
                registry
                    .get_by_category(category)
                    .into_iter()
                    .map(|tool| tool.name)
                    .collect::<Vec<_>>()
            });
            assert_eq!(categories[0], ["alpha", "zeta"]);
            assert_eq!(categories[1], ["middle", "without_guidance"]);
            let views = (plain, enhanced, categories);
            if let Some(previous) = &previous_views {
                assert_eq!(&views, previous);
            }
            previous_views = Some(views);
            assert_eq!(registry.len(), 4);
            for (index, (name, snippet)) in expected.iter().enumerate() {
                let tool = registry.get(name).unwrap();
                assert_eq!(&tool.name, name);
                assert_eq!(tool.prompt_snippet.as_ref(), Some(snippet));
                assert_eq!(tool.requires_confirmation, index == 2);
                assert!(Arc::ptr_eq(
                    &registry.entries.lock().unwrap().get(name).unwrap().handler,
                    &handler
                ));
            }
        }
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn protected_actions_always_require_an_exact_decision() {
        for name in [
            "delete_memory",
            "remember_fact",
            "save_channel_credential",
            "import_skill_from_github",
            "delegate_network_exploration",
            "delegate_codex_change",
            "materialize_delegated_change",
            "prepare_message_draft",
            "set_trusted_app_text",
            "operate_trusted_app_control",
            "click_trusted_app_image",
        ] {
            assert!(requires_immediate_confirmation(name), "{name}");
        }
        assert!(!requires_immediate_confirmation("write_file"));
        assert!(!requires_immediate_confirmation("open_trusted_app"));
        assert!(!requires_immediate_confirmation("mcp_send_email"));
    }

    #[test]
    fn write_file_requires_path_and_content_before_confirmation() {
        let registry = ToolRegistry::new();
        let error = registry
            .validate_arguments("write_file", &json!({}))
            .unwrap_err();
        assert!(error.contains("path"));
        assert!(error.contains("content"));

        assert!(registry
            .validate_arguments(
                "write_file",
                &json!({"path": "page.html", "content": "<main />"}),
            )
            .is_ok());
    }

    #[test]
    fn workspace_organization_is_confirmation_gated_and_schema_validated() {
        let registry = ToolRegistry::new();
        let tool = registry
            .get("organize_workspace_item")
            .expect("workspace organization tool should be registered");
        assert!(tool.requires_confirmation);
        assert!(registry
            .validate_arguments(
                "organize_workspace_item",
                &json!({
                    "operation": "move",
                    "source": "draft.txt",
                    "destination": "archive/draft.txt"
                }),
            )
            .is_ok());
        assert!(registry
            .validate_arguments(
                "organize_workspace_item",
                &json!({ "operation": "delete", "source": "draft.txt", "destination": "archive/draft.txt" }),
            )
            .is_err());
    }

    #[test]
    fn cancelled_context_rejects_a_tool_before_handler_lookup() {
        let registry = ToolRegistry::new();
        let cancellation = ToolCancellation::new();
        cancellation.cancel();
        let call = ToolCall::new("write_file".to_string(), json!({"path": "a.txt"}));

        let result = registry.execute_with_context(
            &call,
            "call-1",
            Path::new("."),
            &ToolExecutionContext::new("call-1", cancellation),
        );

        assert!(!result.result.success);
        assert!(result.result.content.contains("已取消"));
        assert!(result.terminate_batch);
    }

    #[test]
    fn direct_execution_validates_arguments_before_a_handler_can_act() {
        let calls = Arc::new(AtomicUsize::new(0));
        let mut registry = ToolRegistry::empty();
        registry.register(
            Tool::new(
                "recording_tool",
                "records a test-only side effect",
                json!({
                    "type": "object",
                    "properties": { "target": { "type": "string", "enum": ["ok"] } },
                    "required": ["target"],
                    "additionalProperties": false
                }),
            ),
            Arc::new(RecordingHandler {
                calls: calls.clone(),
            }),
        );

        for arguments in [
            json!({}),
            json!({"target":"unsupported"}),
            json!({"target":"Ok"}),
        ] {
            let invalid = registry.execute(
                &ToolCall::new("recording_tool".to_string(), arguments),
                "invalid-call",
                Path::new("."),
            );
            assert!(!invalid.result.success);
            assert!(invalid.result.content.contains("参数不合法"));
            assert_eq!(calls.load(Ordering::SeqCst), 0);
        }

        let valid = registry.execute(
            &ToolCall::new("recording_tool".to_string(), json!({ "target": "ok" })),
            "valid-call",
            Path::new("."),
        );
        assert!(valid.result.success);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }
}
