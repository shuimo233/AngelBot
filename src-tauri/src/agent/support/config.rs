//! Agent configuration — personality, profile, preferences, and memory context
//!
//! This bundles everything needed to build a personalized system prompt.
//! Maps to the pi ecosystem pattern: SOUL.md (personality) + USER.md (profile/preferences).

/// Display labels only, with no recursive, script or high-priority macro evaluation.
pub fn expand_persona_labels(text: &str, persona_name: &str, user_name: &str) -> String {
    let persona_name = if persona_name.trim().is_empty() {
        "AngelBot"
    } else {
        persona_name
    };
    let user_name = if user_name.trim().is_empty() {
        "用户"
    } else {
        user_name
    };
    let persona_name: String = persona_name.chars().take(128).collect();
    let user_name: String = user_name.chars().take(128).collect();
    text.split_inclusive("}}")
        .map(|part| {
            if let Some(prefix) = part.strip_suffix("{{char}}") {
                format!("{}{}", prefix, persona_name)
            } else if let Some(prefix) = part.strip_suffix("{{user}}") {
                format!("{}{}", prefix, user_name)
            } else {
                part.to_owned()
            }
        })
        .collect()
}

/// Personality trait dimensions (-5 to +5)
#[derive(Debug, Clone)]
pub struct PersonalityTraits {
    /// 语气: -5 = 温柔, +5 = 冷淡
    pub tone: i32,
    /// 回复详略: -5 = 简洁, +5 = 详尽
    pub verbosity: i32,
    /// 正式度: -5 = 正式, +5 = 随意
    pub formality: i32,
    /// 幽默感: -5 = 无趣, +5 = 幽默
    pub humor: i32,
    /// 互动主动性: -5 = 以回应为主, +5 = 主动接话
    pub dependence: i32,
    /// 边界感: -5 = 保持距离, +5 = 亲密
    pub intimacy: i32,
    /// 讲解节奏: -5 = 聚焦卡点, +5 = 循序渐进
    pub patience: i32,
}

impl Default for PersonalityTraits {
    fn default() -> Self {
        Self {
            tone: 0,
            verbosity: 0,
            formality: 0,
            humor: 0,
            dependence: 0,
            intimacy: 0,
            patience: 5,
        }
    }
}

/// User profile from the profile table
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct UserProfile {
    pub name: String,
    pub preferences: String,
    pub habits: String,
    pub background: String,
}

impl UserProfile {
    pub(crate) fn is_empty(&self) -> bool {
        self.name.is_empty()
            && self.preferences.is_empty()
            && self.habits.is_empty()
            && self.background.is_empty()
    }
}

/// User communication preferences (mirrors types.ts UserPreferences)
#[derive(Debug, Clone)]
pub struct UserPreferences {
    /// Preferred response length: "short", "medium", or "long"
    pub response_length: String,
    /// Preferred response language: "auto", "zh-CN", or "en-US"
    pub response_language: String,
    /// Whether replies may use long-term memory context.
    pub use_long_term_memory: bool,
    /// User's interests
    pub interests: Vec<String>,
    /// Topics to avoid
    pub avoid_topics: Vec<String>,
    /// Words the user dislikes
    pub disliked_words: Vec<String>,
    /// User's pet peeves
    pub pet_peeves: Vec<String>,
    /// Whether evolution/learning is enabled
    pub evolution_enabled: bool,
}

impl Default for UserPreferences {
    fn default() -> Self {
        Self {
            response_length: String::new(),
            response_language: "auto".to_string(),
            use_long_term_memory: true,
            interests: Vec::new(),
            avoid_topics: Vec::new(),
            disliked_words: Vec::new(),
            pet_peeves: Vec::new(),
            evolution_enabled: true,
        }
    }
}

/// A memory context snippet to inject into the system prompt
#[derive(Debug, Clone)]
pub struct MemoryContext {
    /// Stable source for an attributable document in this request.
    pub knowledge_id: Option<String>,
    /// Memory category: fact, preference, event, knowledge, personality
    pub category: String,
    /// The memory content
    pub content: String,
    /// Importance score (1-10)
    pub importance: i32,
}

/// A low-priority, learned interaction preference. These constraints never
/// describe or modify the user's selected persona.
#[derive(Debug, Clone)]
pub struct AdaptiveConstraint {
    pub key: String,
    pub value: String,
    pub scope: String,
    pub confidence: f64,
    pub explicit: bool,
    /// Timestamp of verified user wording, separate from its effective date.
    pub source_created_at: Option<i64>,
    /// Original message insertion order breaks ties between same-second quotes.
    pub(crate) source_order: Option<i64>,
}

/// Bounded, text-only guidance from a locally installed SKILL.md.
/// This is deliberately not an executable extension: skills can describe how
/// to approach a task, but they cannot add tools or run code by themselves.
#[derive(Debug, Clone)]
pub struct SkillPromptInstruction {
    pub id: String,
    pub name: String,
    pub description: String,
    pub instructions: String,
}

/// Complete agent configuration for personalized system prompts
#[derive(Debug, Clone)]
pub struct AgentConfig {
    /// Persona/character name (e.g. "傲娇学妹")
    pub persona_name: String,
    /// Character greeting/opening line
    pub persona_greeting: String,
    /// Free-form description of the persona
    pub persona_description: String,
    pub interaction_habits: String,
    pub dialogue_examples: String,
    /// User-confirmed persona context; never user facts or tool authority.
    pub persona_supplement: String,
    /// 7-dimension personality traits
    pub traits: PersonalityTraits,
    /// User profile (name, background, etc.)
    pub profile: Option<UserProfile>,
    /// Communication preferences
    pub preferences: UserPreferences,
    /// Relevant memories to inject as context
    pub relevant_memories: Vec<MemoryContext>,
    /// At least one optional source failed on this turn. This never changes tool access.
    pub memory_context_incomplete: bool,
    /// Bounded saved global rules, loaded independently of query similarity
    /// and conversation compaction. JSON data with source IDs and omissions.
    pub saved_constraint_context: Option<String>,
    /// Background interaction preferences learned from repeated behaviour.
    /// Explicit user settings always take precedence.
    pub adaptive_constraints: Vec<AdaptiveConstraint>,
    /// Eligible saved defaults not included in the bounded working projection.
    pub adaptive_constraints_omitted: usize,
    /// Host-verified, task-selected explicit candidates; never a completeness claim.
    pub adaptive_constraints_task_matches: usize,
    /// Installed skill guidance, loaded from AngelBot's managed local store.
    pub skill_instructions: Vec<SkillPromptInstruction>,
    /// Core memory blocks (persistent identity/context, Issue #25)
    pub core_memories: Vec<CoreMemoryBlock>,
    /// Knowledge graph context (Issue #37 Phase 4)
    pub knowledge_graph_context: Option<String>,
    /// Context summary from auto-compression (injected into system prompt)
    pub context_summary: Option<String>,
    /// Stable user-facing workspace envelope. This is separate from session
    /// history so personal and project context can never be conflated.
    pub workspace_context: Option<String>,
    /// Current work directory for file operations
    pub work_dir: Option<std::path::PathBuf>,
    /// Tool error recovery settings (Issue #48)
    pub tool_error_recovery: ToolErrorRecovery,
    /// Whether to enhance tool descriptions with extra context (Issue #52)
    pub enhanced_tool_descriptions: bool,
}

/// Tool error recovery configuration (Issue #48)
#[derive(Debug, Clone)]
pub struct ToolErrorRecovery {
    /// Maximum retry attempts per tool (default: 2)
    pub max_retries: usize,
    /// Maximum failed tool calls per turn before aborting (default: 3)
    pub max_failures_per_turn: usize,
    /// Whether to append recovery hints to error messages
    pub include_recovery_hints: bool,
}

impl Default for ToolErrorRecovery {
    fn default() -> Self {
        Self {
            max_retries: 2,
            max_failures_per_turn: 3,
            include_recovery_hints: true,
        }
    }
}

/// Core memory block for persistent AI identity and user context.
#[derive(Debug, Clone)]
pub struct CoreMemoryBlock {
    pub block_type: String, // human | persona | context | rules
    pub label: String,
    pub content: String,
    pub importance: i32,
}

impl Default for AgentConfig {
    fn default() -> Self {
        Self {
            persona_name: String::new(),
            persona_greeting: String::new(),
            persona_description: String::new(),
            interaction_habits: String::new(),
            dialogue_examples: String::new(),
            persona_supplement: String::new(),
            traits: PersonalityTraits::default(),
            profile: None,
            preferences: UserPreferences::default(),
            relevant_memories: Vec::new(),
            memory_context_incomplete: false,
            saved_constraint_context: None,
            adaptive_constraints: Vec::new(),
            adaptive_constraints_omitted: 0,
            adaptive_constraints_task_matches: 0,
            skill_instructions: Vec::new(),
            core_memories: Vec::new(),
            knowledge_graph_context: None,
            context_summary: None,
            workspace_context: None,
            work_dir: None,
            tool_error_recovery: ToolErrorRecovery::default(),
            enhanced_tool_descriptions: false,
        }
    }
}

/// Trait labels for Chinese description conversion
/// Corresponds to src/lib/presets.ts TRAIT_LABELS; use adjectives here so
/// intensity prefixes also read naturally in the prompt.
const TRAIT_LABELS: [(&str, &str, &str); 7] = [
    ("tone", "温柔", "冷淡"),
    ("verbosity", "简洁", "详尽"),
    ("formality", "正式", "随意"),
    ("humor", "无趣", "幽默"),
    ("dependence", "克制", "主动"),
    ("intimacy", "保持距离", "亲密"),
    ("patience", "直接", "耐心"),
];

impl PersonalityTraits {
    /// Convert traits to a natural Chinese description string
    /// Mirrors src/lib/evolution.ts traitsToDescription()
    pub fn to_description(&self) -> String {
        let values: [(&str, i32); 7] = [
            ("tone", self.tone),
            ("verbosity", self.verbosity),
            ("formality", self.formality),
            ("humor", self.humor),
            ("dependence", self.dependence),
            ("intimacy", self.intimacy),
            ("patience", self.patience),
        ];

        let parts: Vec<String> = values
            .iter()
            .filter_map(|(key, value)| {
                if *value == 0 {
                    return None;
                }
                let labels = TRAIT_LABELS.iter().find(|(k, _, _)| k == key)?;
                let label = if *value > 0 { labels.2 } else { labels.1 };
                let abs_val = value.abs();

                let intensity = if abs_val >= 4 {
                    format!("非常{}", label)
                } else if abs_val >= 2 {
                    label.to_string()
                } else {
                    format!("稍微{}", label)
                };

                Some(intensity)
            })
            .collect();

        if parts.is_empty() {
            "中性".to_string()
        } else {
            parts.join("，")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persona_labels_expand_once_without_evaluating_unknown_macros() {
        assert_eq!(
            expand_persona_labels("{{char}} 帮助 {{user}}；{{script}}", "Mira", ""),
            "Mira 帮助 用户；{{script}}"
        );
        assert_eq!(
            expand_persona_labels("{{char}} {{user}}", "{{user}}", "阿青"),
            "{{user}} 阿青"
        );
    }

    #[test]
    fn test_default_traits_neutral() {
        // Default traits have patience=5 (mirrors presets.ts default)
        let traits = PersonalityTraits::default();
        let desc = traits.to_description();
        assert_eq!(desc, "非常耐心");
        let direct = PersonalityTraits {
            patience: -5,
            ..traits
        };
        assert_eq!(direct.to_description(), "非常直接");

        // All-zero traits should give "中性"
        let neutral = PersonalityTraits {
            tone: 0,
            verbosity: 0,
            formality: 0,
            humor: 0,
            dependence: 0,
            intimacy: 0,
            patience: 0,
        };
        assert_eq!(neutral.to_description(), "中性");
    }

    #[test]
    fn test_tsundere_traits() {
        let traits = PersonalityTraits {
            tone: 3,
            verbosity: 2,
            formality: -2,
            humor: 1,
            dependence: 3,
            intimacy: 2,
            patience: 3,
        };
        let desc = traits.to_description();
        assert!(desc.contains("冷淡"));
        assert!(desc.contains("详尽"));
        assert!(desc.contains("主动"));
        assert!(desc.contains("正式"));
    }

    #[test]
    fn test_extreme_values() {
        let traits = PersonalityTraits {
            tone: 5,
            verbosity: -5,
            formality: 4,
            humor: -4,
            dependence: 2,
            intimacy: -2,
            patience: 0,
        };
        let desc = traits.to_description();
        assert!(desc.contains("非常冷淡"));
        assert!(desc.contains("非常简洁"));
    }
}
