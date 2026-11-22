//! Foreground-owned tool-batch preparation.
//!
//! Confirmation and registry validation are foreground policy. They remain
//! outside `ExecutionKernel`, which only owns the model/batch control flow.

use crate::agent::registry::{
    is_side_effect_tool, requires_argument_confirmation, requires_immediate_confirmation,
    ToolRegistry,
};
use crate::agent::tool::{ToolCall as AgentToolCall, ToolExecutionMode};
use crate::llm::ToolCall as LlmToolCall;
use serde_json::Value;

/// The settlement disposition for a model-proposed call, in model order.
///
/// Event emission and audit persistence intentionally stay with the
/// foreground runner. This type makes the policy decision explicit before
/// scheduling, so a future foreground host can own those adapters without
/// exposing them to the kernel.
#[derive(Debug, Clone)]
pub(crate) enum ForegroundToolCallDisposition {
    Execute(AgentToolCall),
    Invalid { call: AgentToolCall, output: String },
    NeedsConfirmation { call: AgentToolCall, output: String },
}

impl ForegroundToolCallDisposition {
    pub(crate) fn call(&self) -> &AgentToolCall {
        match self {
            Self::Execute(call)
            | Self::Invalid { call, .. }
            | Self::NeedsConfirmation { call, .. } => call,
        }
    }

    pub(crate) fn runs_in_parallel(&self) -> bool {
        matches!(
            self,
            Self::Execute(call) if matches!(call.execution_mode, ToolExecutionMode::Parallel)
        )
    }

    pub(crate) fn confirmation_at_dispatch(
        &self,
        requires_confirmation: impl FnOnce(&str, &Value) -> bool,
    ) -> Option<Self> {
        let Self::Execute(call) = self else {
            return None;
        };
        if self.runs_in_parallel() || !requires_confirmation(&call.name, &call.arguments) {
            return None;
        }
        Some(Self::NeedsConfirmation {
            call: call.clone(),
            output: format!(
                "Confirmation required before executing side-effect tool '{}'.",
                call.name
            ),
        })
    }
}

/// A validated foreground batch. Permission is resolved at dispatch.
#[derive(Debug, Clone)]
pub(crate) struct ForegroundToolBatchPlan {
    dispositions: Vec<ForegroundToolCallDisposition>,
}

impl ForegroundToolBatchPlan {
    /// Run only consecutive independent calls together. Every other
    /// disposition occupies its own position in the model's batch.
    pub(crate) fn execution_groups(
        &self,
    ) -> impl Iterator<Item = &[ForegroundToolCallDisposition]> {
        self.dispositions
            .chunk_by(|left, right| left.runs_in_parallel() && right.runs_in_parallel())
    }
}

/// The foreground host boundary for validation, confirmation and scheduling.
pub(crate) struct ForegroundToolBatchHost<'a> {
    registry: &'a ToolRegistry,
}

impl<'a> ForegroundToolBatchHost<'a> {
    pub(crate) fn new(registry: &'a ToolRegistry) -> Self {
        Self { registry }
    }

    /// Validate calls and group only calls that can execute without an
    /// individual approval decision. Sequential calls are gated one at a time.
    pub(crate) fn prepare(&self, tool_calls: &[LlmToolCall]) -> ForegroundToolBatchPlan {
        let dispositions = tool_calls
            .iter()
            .map(|tool_call| {
                let tool = self.registry.get(&tool_call.name);
                let execution_mode = if is_side_effect_tool(&tool_call.name)
                    || requires_immediate_confirmation(&tool_call.name)
                    || requires_argument_confirmation(&tool_call.name, &tool_call.arguments)
                    || tool.as_ref().is_some_and(|tool| tool.requires_confirmation)
                {
                    ToolExecutionMode::Sequential
                } else {
                    tool.map(|tool| tool.execution_mode).unwrap_or_default()
                };
                let call = AgentToolCall {
                    name: tool_call.name.clone(),
                    arguments: tool_call.arguments.clone(),
                    id: Some(tool_call.id.clone()),
                    execution_mode,
                };
                if let Err(error) = self
                    .registry
                    .validate_arguments(&call.name, &call.arguments)
                {
                    ForegroundToolCallDisposition::Invalid {
                        output: crate::agent::registry::argument_rejection_output(
                            self.registry,
                            call.id.as_deref().unwrap_or_default(),
                            &call.name,
                            &call.arguments,
                            &error,
                        ),
                        call,
                    }
                } else {
                    ForegroundToolCallDisposition::Execute(call)
                }
            })
            .collect();
        ForegroundToolBatchPlan { dispositions }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn call(id: &str, name: &str) -> LlmToolCall {
        LlmToolCall {
            id: id.to_string(),
            name: name.to_string(),
            arguments: json!({}),
        }
    }

    #[test]
    fn invalid_calls_stay_ordered_and_do_not_reach_confirmation_policy() {
        let registry = ToolRegistry::new();
        let host = ForegroundToolBatchHost::new(&registry);
        let plan = host.prepare(&[
            call("first", "missing_tool"),
            call("second", "also_missing"),
        ]);

        let groups: Vec<_> = plan.execution_groups().collect();
        for group in &groups {
            assert!(group[0]
                .confirmation_at_dispatch(|_, _| panic!("invalid call reached approval policy"))
                .is_none());
        }
        assert!(matches!(
            groups.as_slice(),
            [[ForegroundToolCallDisposition::Invalid { call: first, .. }],
             [ForegroundToolCallDisposition::Invalid { call: second, .. }]]
            if first.id.as_deref() == Some("first") && second.id.as_deref() == Some("second")
        ));
    }

    #[test]
    fn parallel_calls_group_only_between_ordered_boundaries() {
        let mut registry = ToolRegistry::new();
        crate::agent::handlers::register_workspace_file_handlers(&mut registry);
        let host = ForegroundToolBatchHost::new(&registry);
        let read = |id| LlmToolCall {
            arguments: json!({"path": "report.txt"}),
            ..call(id, "read_file")
        };
        let write = LlmToolCall {
            arguments: json!({"path": "report.txt", "content": "report"}),
            ..call("write", "write_file")
        };
        let plan = host.prepare(&[
            read("read-before"),
            call("list-before", "list_workspace_items"),
            write,
            read("read-after"),
            call("list-after", "list_workspace_items"),
            call("invalid", "missing"),
            read("read-last"),
        ]);

        assert_eq!(
            plan.execution_groups()
                .map(|group| {
                    group
                        .iter()
                        .map(|item| item.call().id.as_deref().unwrap())
                        .collect::<Vec<_>>()
                })
                .collect::<Vec<_>>(),
            [
                vec!["read-before", "list-before"],
                vec!["write"],
                vec!["read-after", "list-after"],
                vec!["invalid"],
                vec!["read-last"],
            ],
        );
    }
}
