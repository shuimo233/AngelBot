//! Knowledge Graph — entity extraction, storage, and traversal.
//! Issue #37 Phase 4: Enables entity-relationship reasoning during conversations.

use rusqlite::{params, Connection};

/// Insert or update a knowledge node (entity).
pub fn upsert_node(
    conn: &Connection,
    id: &str,
    entity_type: &str,
    label: &str,
    properties: Option<&str>,
) -> Result<(), String> {
    let now = chrono::Utc::now().timestamp();
    conn.execute(
        "INSERT OR REPLACE INTO knowledge_nodes (id, entity_type, label, properties, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![id, entity_type, label, properties, now],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

/// Insert a relationship edge between two nodes.
pub fn insert_edge(
    conn: &Connection,
    source_id: &str,
    target_id: &str,
    predicate: &str,
    weight: f64,
) -> Result<(), String> {
    let id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().timestamp();
    conn.execute(
        "INSERT OR IGNORE INTO knowledge_edges (id, source_id, target_id, predicate, weight, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![id, source_id, target_id, predicate, weight, now],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

/// Extract entities from text using simple heuristic (Noun phrase detection).
/// Returns list of (entity, entity_type) pairs for the LLM to refine.
pub fn heuristic_extract(text: &str) -> Vec<(String, String)> {
    let mut entities = Vec::new();
    // Simple extraction: detect capitalized words, quoted phrases, known patterns
    for word in text.split_whitespace() {
        let cleaned = word.trim_matches(|c: char| !c.is_alphanumeric() && c != '-' && c != '_');
        if cleaned.len() >= 2 && cleaned.chars().next().map_or(false, |c| c.is_uppercase()) {
            entities.push((cleaned.to_string(), "topic".to_string()));
        }
    }
    // Detect quoted phrases as entities
    let mut in_quote = false;
    let mut current_quote = String::new();
    for ch in text.chars() {
        if ch == '"' || ch == '\u{201C}' || ch == '\u{201D}' {
            if in_quote && !current_quote.is_empty() {
                entities.push((current_quote.clone(), "topic".to_string()));
                current_quote.clear();
            }
            in_quote = !in_quote;
        } else if in_quote {
            current_quote.push(ch);
        }
    }
    entities
}

pub(crate) struct GraphMatch {
    pub description: String,
    pub hop: u8,
}

/// Follow stored outgoing edges from a literal label match. The seed is hop 0.
pub(crate) fn related_nodes(
    conn: &Connection,
    entity: &str,
    max_hops: u8,
) -> Result<Vec<GraphMatch>, String> {
    if entity.trim().is_empty() {
        return Ok(Vec::new());
    }
    let read_error = |_| "无法读取知识图谱。".to_owned();
    let mut statement = conn
        .prepare_cached(
            "WITH RECURSIVE walk(id, kind, label, source_kind, source_label, predicate, hop) AS (
             SELECT id, entity_type, label, NULL, NULL, NULL, 0
             FROM knowledge_nodes WHERE instr(lower(label), lower(?1)) > 0
             UNION
             SELECT n.id, n.entity_type, n.label, w.kind, w.label, e.predicate, w.hop+1
             FROM walk w JOIN knowledge_edges e ON e.source_id=w.id
             JOIN knowledge_nodes n ON n.id=e.target_id WHERE w.hop < ?2
         )
         SELECT DISTINCT kind, label, source_kind, source_label, predicate, hop
         FROM walk ORDER BY hop, source_label, predicate, label, source_kind, kind",
        )
        .map_err(read_error)?;
    let rows = statement
        .query_map(params![entity, max_hops], |row| {
            let kind: String = row.get(0)?;
            let label: String = row.get(1)?;
            let description = match row.get::<_, Option<String>>(4)? {
                Some(predicate) => {
                    let source_kind: String = row.get(2)?;
                    let source_label: String = row.get(3)?;
                    format!("[{source_kind}] {source_label} → {predicate} → [{kind}] {label}")
                }
                None => format!("[{kind}] {label}"),
            };
            Ok(GraphMatch {
                description,
                hop: row.get(5)?,
            })
        })
        .map_err(read_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(read_error)
}

/// Automatic context includes matching entities and their direct neighbours.
pub(crate) fn get_graph_context(conn: &Connection, query: &str) -> Result<Option<String>, String> {
    let matches = related_nodes(conn, query, 1)?;
    if matches.is_empty() {
        return Ok(None);
    }
    let mut context = String::from("## 知识图谱上下文\n以下是与当前对话相关的知识图谱节点：");
    for item in matches {
        context.push('\n');
        context.push_str(&item.description);
    }
    Ok(Some(context))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn graph_context_and_traversal_follow_the_stored_relationship_direction() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(include_str!("migrations/012_knowledge_graph.sql"))
            .unwrap();
        for (id, kind, label) in [
            ("a", "person", "Ada"),
            ("b", "tool", "Rust"),
            ("c", "project", "AngelBot"),
            ("d", "project", "100%_local"),
        ] {
            upsert_node(&conn, id, kind, label, None).unwrap();
        }
        insert_edge(&conn, "a", "b", "uses", 1.0).unwrap();
        insert_edge(&conn, "b", "c", "builds", 1.0).unwrap();

        let context = get_graph_context(&conn, "ada").unwrap().unwrap();
        assert!(context.contains("[person] Ada → uses → [tool] Rust"));
        assert!(!context.contains("AngelBot"));
        let matches = related_nodes(&conn, "ada", 2).unwrap();
        assert_eq!(matches.len(), 3);
        assert_eq!(matches[2].hop, 2);
        assert_eq!(
            matches[2].description,
            "[tool] Rust → builds → [project] AngelBot"
        );
        assert!(get_graph_context(&conn, "missing").unwrap().is_none());
        assert!(get_graph_context(&conn, " ").unwrap().is_none());
        assert_eq!(related_nodes(&conn, "%_", 1).unwrap().len(), 1);
        assert!(related_nodes(&conn, "\0Ada", 1).unwrap().is_empty());
        assert!(related_nodes(&conn, &"a".repeat(50_001), 1)
            .unwrap()
            .is_empty());

        conn.execute("UPDATE knowledge_nodes SET label=x'fe' WHERE id='b'", [])
            .unwrap();
        assert!(get_graph_context(&conn, "Ada").is_err());
    }

    #[test]
    fn test_heuristic_extract_capitalized() {
        let entities = heuristic_extract("I talked to Alice about Python and Docker");
        // Should detect Alice, Python, Docker
        assert!(!entities.is_empty());
    }

    #[test]
    fn test_heuristic_extract_quoted() {
        let entities = heuristic_extract("The project \"AngelBot\" uses Rust and Tauri");
        let has_angelbot = entities.iter().any(|(name, _)| name == "AngelBot");
        assert!(has_angelbot);
    }
}
