//! Knowledge extension - knowledge graph tools
//!
//! Tools:
//! - extract_entities: Extract entities from text
//! - traverse_graph: Traverse the knowledge graph

use crate::agent::tool::{Tool, ToolCategory, ToolHandler, ToolResult};
use crate::agent::ToolRegistry;
use crate::knowledge_graph::related_nodes;
use rusqlite::Connection;
use std::path::Path;
use std::sync::{Arc, Mutex};

// ─── Handlers ─────────────────────────────────────────────────────────────────

pub struct ExtractEntitiesHandler;

impl ToolHandler for ExtractEntitiesHandler {
    fn name(&self) -> &str {
        "extract_entities"
    }
    fn execute(&self, arguments: &serde_json::Value, _work_dir: &Path) -> ToolResult {
        let text = arguments.get("text").and_then(|t| t.as_str()).unwrap_or("");
        if text.is_empty() {
            return ToolResult::success("extract_entities", "未发现实体。");
        }
        ToolResult::success(
            "extract_entities",
            format!(
                "从文本中提取实体: 请分析以下文本中的关键实体（人物、主题、项目、事件）：\n{}",
                text
            ),
        )
    }
}

pub struct TraverseGraphHandler {
    db: Arc<Mutex<Connection>>,
}

impl ToolHandler for TraverseGraphHandler {
    fn name(&self) -> &str {
        "traverse_graph"
    }
    fn execute(&self, arguments: &serde_json::Value, _work_dir: &Path) -> ToolResult {
        let Some(entity) = arguments
            .get("entity")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|entity| !entity.is_empty())
        else {
            return ToolResult::error(self.name(), "请输入起始实体名称。");
        };
        let hops = match arguments.get("hops").map(serde_json::Value::as_u64) {
            None => 2,
            Some(Some(hops @ 1..=3)) => hops as u8,
            _ => return ToolResult::error(self.name(), "遍历跳数必须是 1 到 3 的整数。"),
        };
        let db = match self.db.lock() {
            Ok(db) => db,
            Err(error) => return ToolResult::error(self.name(), format!("数据库不可用: {error}")),
        };
        let nodes = match related_nodes(&db, entity, hops) {
            Ok(nodes) => nodes,
            Err(error) => return ToolResult::error(self.name(), error),
        };
        if nodes.is_empty() {
            return ToolResult::success(
                self.name(),
                format!("未找到与 '{entity}' 相关的知识图谱节点。"),
            );
        }
        let lines: Vec<_> = nodes
            .into_iter()
            .map(|node| format!("{} (hop {})", node.description, node.hop))
            .collect();
        ToolResult::success(self.name(), lines.join("\n"))
    }
}

// ─── Registration ──────────────────────────────────────────────────────────────

pub fn register(registry: &mut ToolRegistry, db: Arc<Mutex<Connection>>) {
    registry.register(
        Tool::new(
            "extract_entities",
            "从文本中提取关键实体（人物、主题、项目、事件），用于构建知识图谱。",
            serde_json::json!({"type":"object","properties":{"text":{"type":"string","description":"要分析的文本"}},"required":["text"]}),
        ).with_category(ToolCategory::Extension),
        Arc::new(ExtractEntitiesHandler),
    );
    registry.register(
        Tool::new(
            "traverse_graph",
            "遍历知识图谱，查找与指定实体相关的节点和关系。用于理解实体之间的关联。",
            serde_json::json!({"type":"object","properties":{"entity":{"type":"string","description":"起始实体名称"},"hops":{"type":"integer","minimum":1,"maximum":3,"default":2,"description":"遍历跳数"}},"required":["entity"]}),
        ).with_category(ToolCategory::Extension),
        Arc::new(TraverseGraphHandler { db }),
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::ToolCall;
    use serde_json::json;

    #[test]
    fn traverse_graph_tool_honors_depth_and_distinguishes_no_matches_from_failure() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::migrate(&conn).unwrap();
        for label in ["Source", "Neighbour", "Distant", "Last"] {
            crate::knowledge_graph::upsert_node(&conn, label, "topic", label, None).unwrap();
        }
        for (from, to) in [
            ("Source", "Neighbour"),
            ("Neighbour", "Distant"),
            ("Distant", "Last"),
        ] {
            crate::knowledge_graph::insert_edge(&conn, from, to, "links", 1.0).unwrap();
        }
        let db = Arc::new(Mutex::new(conn));
        let mut registry = ToolRegistry::empty();
        register(&mut registry, Arc::clone(&db));
        let run = |args| {
            registry
                .execute(
                    &ToolCall::new("traverse_graph".into(), args),
                    "fixture-call",
                    Path::new("."),
                )
                .result
        };

        let first = run(json!({"entity": "Source", "hops": 1}));
        assert!(first.success && first.content.contains("Neighbour (hop 1)"));
        assert!(!first.content.contains("Distant"));
        let default = run(json!({"entity": "Source"}));
        assert!(default.success && default.content.contains("Distant (hop 2)"));
        assert!(!default.content.contains("Last"));
        assert!(run(json!({"entity": "Source", "hops": 3}))
            .content
            .contains("Last (hop 3)"));
        for invalid in [
            json!({"entity":"   "}),
            json!({"entity":"Source","hops":0}),
            json!({"entity":"Source","hops":4}),
            json!({"entity":"Source","hops":"2"}),
        ] {
            assert!(!run(invalid).success);
        }
        let empty = run(json!({"entity":"unknown"}));
        assert!(empty.success && empty.content.contains("未找到"));
        db.lock()
            .unwrap()
            .execute("DROP TABLE knowledge_edges", [])
            .unwrap();
        let unavailable = run(json!({"entity":"Source"}));
        assert!(!unavailable.success);
        assert!(unavailable.content.contains("知识图谱"));
    }
}
