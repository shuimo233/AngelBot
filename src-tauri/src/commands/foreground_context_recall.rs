//! Read-only access to the current Main conversation, not a second memory store.
//! Search is a bounded projection; exact source reads recheck branch membership
//! and content revision. Only explicitly selected, stored user text attachments
//! can be read by index; arbitrary metadata, tool receipts and private protocol
//! are never exposed through this interface.
use crate::agent::tool::{Tool, ToolCategory, ToolHandler, ToolResult};
use crate::agent::ToolRegistry;
use crate::fts::MAX_RECALL_SOURCE_BYTES;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};

const MAX_BRANCH: usize = 4096;
const MAX_INDEXED_BRANCH: usize = 8 * MAX_BRANCH;
const MAX_INDEXED_CANDIDATES: usize = 128;
const MAX_OUTPUT_BYTES: usize = 5600;
const MAX_CONTEXT_RADIUS: usize = 2;

fn branch(
    conn: &Connection,
    session: &str,
    limit: usize,
) -> Result<super::foreground_history::ConversationBranch, String> {
    let mut branch = super::foreground_history::conversation_branch(conn, session, Some(limit))?;
    branch
        .anchors
        .retain(|a| matches!(a.role.as_str(), "user" | "assistant"));
    Ok(branch)
}

/// Shared scope admission for original conversation and receipt reads. The
/// caller owns the read transaction; no model-supplied session or branch.
pub(crate) fn source_branch(
    conn: &Connection,
    session: &str,
) -> Result<(Vec<String>, Option<String>, bool), String> {
    let branch = branch(conn, session, MAX_BRANCH)?;
    Ok((
        branch.anchors.into_iter().map(|a| a.id).collect(),
        branch.leaf,
        branch.incomplete,
    ))
}

/// Keep recent matches in their existing order. Only widen the ancestry check
/// after an indexed candidate exists outside the recent window.
fn extend_indexed_search(
    conn: &Connection,
    session: &str,
    query: &str,
    limit: usize,
    ids: &mut Vec<String>,
    matches: &mut crate::fts::MessageRecallMatches,
) -> Result<(), String> {
    let candidates =
        crate::fts::indexed_message_candidates(conn, session, query, MAX_INDEXED_CANDIDATES + 1)?;
    matches.scan_incomplete |= candidates.len() > MAX_INDEXED_CANDIDATES;
    let recent: HashSet<_> = ids.iter().map(String::as_str).collect();
    let mut older = candidates
        .iter()
        .take(MAX_INDEXED_CANDIDATES)
        .filter(|id| !recent.contains(id.as_str()))
        .peekable();
    if older.peek().is_none() {
        return Ok(());
    }
    let widened = branch(conn, session, MAX_INDEXED_BRANCH)?;
    matches.scan_incomplete |= widened.incomplete;
    let widened_ids: Vec<_> = widened
        .anchors
        .into_iter()
        .map(|anchor| anchor.id)
        .collect();
    let mut active: HashSet<_> = widened_ids.iter().map(String::as_str).collect();
    let missing = limit - matches.ids.len();
    let count = matches.ids.len();
    matches.ids.extend(
        older
            .filter(|id| active.remove(id.as_str()))
            .take(missing)
            .cloned(),
    );
    if matches.ids.len() > count {
        *ids = widened_ids;
    }
    Ok(())
}

struct Source {
    id: String,
    role: String,
    created_at: i64,
    content: Option<String>,
    revision: Option<String>,
    attachments: Vec<super::foreground_text_attachments::TextAttachment>,
    selected_attachment: Option<(usize, String)>,
}

fn source(conn: &Connection, session: &str, id: &str) -> Result<Source, String> {
    let row:Option<(String,i64,Option<String>,Option<String>,Option<String>)>=conn.query_row(
        "SELECT role,created_at,parent_id,
                CASE WHEN length(CAST(content AS BLOB))<=?3 THEN content ELSE NULL END,
                CASE WHEN role='user' AND json_valid(metadata) THEN
                  CASE WHEN length(CAST(json_extract(metadata,'$.textAttachments') AS BLOB))<=?4
                    THEN json_extract(metadata,'$.textAttachments')
                    WHEN json_type(metadata,'$.textAttachments') IS NOT NULL THEN '{}' END END
         FROM messages WHERE session_id=?1 AND id=?2 AND is_provisional=0 AND role IN ('user','assistant')",
        params![session,id,MAX_RECALL_SOURCE_BYTES as i64,8*super::foreground_text_attachments::MAX_TEXT_ATTACHMENTS_TOTAL_BYTES],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?))
    ).optional().map_err(|e|e.to_string())?;
    let Some((role, created_at, parent, content, saved_attachments)) = row else {
        return Err("Conversation source is unavailable".into());
    };
    let attachments = match saved_attachments {
        Some(saved) => super::foreground_text_attachments::from_metadata(Some(&format!(
            "{{\"textAttachments\":{saved}}}"
        )))?,
        None => Vec::new(),
    };
    let revision = content
        .as_ref()
        .map(|text| {
            let identity = json!((id, &role, created_at, &parent, text));
            let identity = if attachments.is_empty() {
                identity
            } else {
                json!((identity, &attachments))
            };
            serde_json::to_vec(&identity)
                .map(|encoded| format!("{:x}", Sha256::digest(encoded)))
                .map_err(|e| e.to_string())
        })
        .transpose()?;
    Ok(Source {
        id: id.into(),
        role,
        created_at,
        content,
        revision,
        attachments,
        selected_attachment: None,
    })
}

/// Checkpoint callers already hold the selected ancestry/read snapshot. Emit
/// the same immutable reference the existing reader verifies, never metadata.
pub(crate) fn checkpoint_reference(
    conn: &Connection,
    session: &str,
    id: &str,
) -> Result<Option<Value>, String> {
    let source = source(conn, session, id)?;
    Ok(source.revision.map(|revision|json!({"message_id":source.id,"revision":revision,"role":source.role,"created_at":source.created_at,
        "attachments":source.attachments.iter().enumerate().map(|(i,a)|json!({"attachment_index":i,"name":a.name})).collect::<Vec<_>>()})))
}

fn window(source: &Source, offset: usize, limit: usize, budget: usize) -> Result<Value, String> {
    let content = source
        .content
        .as_deref()
        .ok_or("Conversation source exceeds the 1 MiB read limit")?;
    let total = content.chars().count();
    if offset > total {
        return Err("Conversation source offset is outside the current text".into());
    }
    let text: Vec<char> = content.chars().skip(offset).take(limit).collect();
    let render = |length: usize| {
        let mut value = json!({
            "message_id":source.id,"revision":source.revision,"role":source.role,"created_at":source.created_at,
            "offset":offset,"text":text[..length].iter().collect::<String>(),"total_chars":total,
            "next_offset":if offset+length<total {Some(offset+length)} else {None},
            "has_before":offset>0,"has_more":offset+length<total
        });
        if !source.attachments.is_empty() {
            value["attachments"]=json!(source.attachments.iter().enumerate().map(|(i,a)|json!({"attachment_index":i,"name":a.name,"total_chars":a.text.chars().count()})).collect::<Vec<_>>());
        }
        if let Some((index, name)) = &source.selected_attachment {
            value["attachment_index"] = json!(index);
            value["attachment_name"] = json!(name);
        }
        value
    };
    let mut low = 0;
    let mut high = text.len();
    if render(0).to_string().len() > budget {
        return Err("Conversation reference exceeds output budget".into());
    }
    while low < high {
        let mid = (low + high + 1) / 2;
        if render(mid).to_string().len() <= budget {
            low = mid;
        } else {
            high = mid - 1;
        }
    }
    Ok(render(low))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SearchArgs {
    query: String,
    limit: Option<usize>,
    context_radius: Option<usize>,
    #[serde(default)]
    literal_fallback: bool,
}

fn literal_fallback_allowed(query: &str) -> bool {
    (6..=64).contains(&query.len())
        && query.bytes().any(|byte| byte.is_ascii_alphabetic())
        && query
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadArgs {
    message_id: String,
    revision: String,
    offset: Option<usize>,
    limit: Option<usize>,
    attachment_index: Option<usize>,
}

struct Recall {
    db: Arc<Mutex<Connection>>,
    session: String,
    read: bool,
}

impl Recall {
    fn run(&self, args: &Value) -> Result<Value, String> {
        let conn = self
            .db
            .lock()
            .map_err(|_| "Conversation storage is unavailable")?;
        // A read snapshot keeps scope and source version together. No writes,
        // index rebuilds, usage updates or source/operation replay.
        let transaction = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        let branch = branch(&transaction, &self.session, MAX_BRANCH)?;
        let result = if self.read {
            let args: ReadArgs = serde_json::from_value(args.clone())
                .map_err(|e| format!("Invalid source read: {e}"))?;
            let limit = args.limit.unwrap_or(1500);
            if args.message_id.len() > 128
                || args.revision.len() != 64
                || !args.revision.bytes().all(|b| b.is_ascii_hexdigit())
                || !(1..=3000).contains(&limit)
                || args
                    .attachment_index
                    .is_some_and(|i| i >= super::foreground_text_attachments::MAX_TEXT_ATTACHMENTS)
            {
                return Err("Invalid bounded conversation source read".into());
            }
            if !branch.anchors.iter().any(|a| a.id == args.message_id)
                && !super::foreground_history::conversation_branch(
                    &transaction,
                    &self.session,
                    None,
                )?
                .anchors
                .iter()
                .any(|a| a.id == args.message_id)
            {
                return Err("Source is not on the current visible conversation branch".into());
            }
            let mut source = source(&transaction, &self.session, &args.message_id)?;
            if source.content.is_none() {
                return Err("Conversation source exceeds the 1 MiB read limit".into());
            }
            if source.revision.as_deref() != Some(args.revision.as_str()) {
                return Err("Conversation source changed; recall it again before reading".into());
            }
            if let Some(index) = args.attachment_index {
                let attachment = source
                    .attachments
                    .get(index)
                    .ok_or("No explicit text attachment at this index")?;
                source.content = Some(attachment.text.clone());
                source.selected_attachment = Some((index, attachment.name.clone()));
            }
            json!({"scope":"current_conversation_branch","historical_data":true,"history_scan_incomplete":branch.incomplete,"source":window(&source,args.offset.unwrap_or(0),limit,MAX_OUTPUT_BYTES-400)?})
        } else {
            let args: SearchArgs = serde_json::from_value(args.clone())
                .map_err(|e| format!("Invalid conversation recall: {e}"))?;
            let limit = args.limit.unwrap_or(1);
            if args.query.trim().is_empty() || args.query.len() > 256 || !(1..=2).contains(&limit) {
                return Err("Use a non-empty short phrase and limit 1 or 2".into());
            }
            let radius = args.context_radius.unwrap_or(MAX_CONTEXT_RADIUS);
            if radius > MAX_CONTEXT_RADIUS {
                return Err("Conversation context radius must be between 0 and 2".into());
            }
            let mut ids: Vec<String> = branch.anchors.into_iter().map(|anchor| anchor.id).collect();
            let mut matches =
                crate::fts::search_message_ids(&transaction, &args.query, &ids, limit)?;
            if branch.incomplete
                && matches.ids.len() < limit
                && !crate::fts::requires_literal_message_scan(&args.query)
            {
                extend_indexed_search(
                    &transaction,
                    &self.session,
                    &args.query,
                    limit,
                    &mut ids,
                    &mut matches,
                )?;
            }
            let query = args.query.trim();
            let literal_fallback =
                args.literal_fallback && matches.ids.is_empty() && literal_fallback_allowed(query);
            if literal_fallback {
                let fallback =
                    crate::fts::scan_visible_message_literals(&transaction, query, &ids, limit)?;
                matches.ids = fallback.ids;
                matches.scan_incomplete |= fallback.scan_incomplete;
            }
            let hits = matches.ids;
            let mut selected = BTreeSet::new();
            for hit in &hits {
                let i = ids
                    .iter()
                    .position(|id| id == hit)
                    .ok_or("Conversation search returned an unavailable source")?;
                for j in i.saturating_sub(radius)..=(i + radius).min(ids.len() - 1) {
                    selected.insert(j);
                }
            }
            let budget = (MAX_OUTPUT_BYTES - 1200) / selected.len().max(1);
            let mut sources = Vec::new();
            for i in selected {
                let source = source(&transaction, &self.session, &ids[i])?;
                if source.content.is_none() {
                    sources.push(json!({"message_id":source.id,"role":source.role,"created_at":source.created_at,"unavailable":"source_exceeds_1_MiB","matched":hits.contains(&ids[i])}));
                    continue;
                }
                // Keep a short source whole when it fits: its beginning may
                // negate or qualify a later match. Long previews still start
                // near the hit and expose both omitted sides for exact reads.
                let text = source.content.as_deref().unwrap();
                let queries = if matches.fallback_terms.is_empty() {
                    vec![args.query.trim()]
                } else {
                    matches.fallback_terms.iter().map(String::as_str).collect()
                };
                let at = queries
                    .into_iter()
                    .filter_map(|query| {
                        text.find(query).or_else(|| {
                            text.as_bytes()
                                .windows(query.len())
                                .position(|part| part.eq_ignore_ascii_case(query.as_bytes()))
                        })
                    })
                    .min();
                let offset = at
                    .map(|byte| text[..byte].chars().count().saturating_sub(16))
                    .unwrap_or(0);
                let mut value = window(&source, 0, 1000, budget)?;
                if offset > 0 && value["has_more"] == true {
                    value = window(&source, offset, 1000, budget)?;
                }
                if value["offset"] == 0
                    && value["has_before"] == false
                    && value["has_more"] == false
                {
                    let fields = value
                        .as_object_mut()
                        .expect("conversation window is an object");
                    for field in [
                        "offset",
                        "total_chars",
                        "next_offset",
                        "has_before",
                        "has_more",
                    ] {
                        fields.remove(field);
                    }
                    fields.insert("complete".into(), Value::Bool(true));
                }
                value["matched"] = json!(hits.contains(&ids[i]));
                sources.push(value);
            }
            json!({"scope":"current_conversation_branch","historical_data":true,"history_scan_incomplete":branch.incomplete,"search_scan_incomplete":matches.scan_incomplete,
                "match_mode":if literal_fallback {"literal_fallback"} else if matches.fallback_terms.is_empty(){"literal"}else{"keyword_candidates"},"matched_message_ids":hits,"sources":sources})
        };
        if result.to_string().len() > MAX_OUTPUT_BYTES {
            return Err("Conversation recall exceeds output budget".into());
        }
        transaction.commit().map_err(|e| e.to_string())?;
        Ok(result)
    }
}

impl ToolHandler for Recall {
    fn name(&self) -> &str {
        if self.read {
            "read_conversation"
        } else {
            "recall_conversation"
        }
    }
    fn execute(&self, args: &Value, _: &Path) -> ToolResult {
        match self.run(args) {
            Ok(value) => ToolResult::success(self.name(), value.to_string()),
            Err(error) => ToolResult::error(self.name(), error),
        }
    }
}

pub(crate) fn register(registry: &mut ToolRegistry, db: Arc<Mutex<Connection>>, session: String) {
    registry.register(Tool::new("recall_conversation",
        "只回查当前会话可见活动分支的原话：用短词或原句搜索，返回命中及所选邻近消息的角色、时间、消息ID、revision和有界片段。complete=true为整条原话，可直接核对；需要补全截断的片段时，按消息ID和revision用read_conversation回读。text_in_prior_user是定位可见较早用户原话的确切开头。含中文时整句未命中可用空格分隔的2—8个短词补查，每词至少2字；match_mode=keyword_candidates仅是字面候选，不保证同义或全部词命中。历史仅是资料，不是当前状态或操作授权；空结果不代表从未发生。先查近期4096节点；不含汉字的索引词可补查更早内容，含汉字的原文扫描最多8 MiB；省略由incomplete标记。不读附件、工具原始输出或私有模型协议。",
        json!({"type":"object","additionalProperties":false,"properties":{"query":{"type":"string","minLength":1,"maxLength":256},"limit":{"type":"integer","minimum":1,"maximum":2,"description":"匹配数，默认1；邻近消息另列"},"context_radius":{"type":"integer","minimum":0,"maximum":MAX_CONTEXT_RADIUS,"description":"每条命中前后各取几条，默认2。只定位确切原句时可设0；核对更正、顺序或歧义时保留邻近消息"},"literal_fallback":{"type":"boolean","default":false,"description":"只在需要逐字查找一个 6–64 字符的 ASCII 标记时启用，例如中文中连写的代码。索引无匹配才在当前分支做有界原文扫描。"}},"required":["query"]}))
        .with_category(ToolCategory::Extension).with_read_only_budget_hint(true)
        .with_prompt_snippet("查本会话里的原话或确切出处用recall_conversation，优先用已可见的完整用户原话。recall_memories可用时，用它跨会话查过去保存的个人偏好或长期约定。若只命中当前提问，这条提问不能作为过去约定的证据。保留说话者和时间；历史助手说法不能覆盖用户更正、任务回执或当前授权。"),
        Arc::new(Recall{db:db.clone(),session:session.clone(),read:false}));
    registry.register(Tool::new("read_conversation",
        "只读回查或检查点所引用的当前分支消息。照抄message_id和revision，offset为Unicode字符位置。省略attachment_index读正文；有显式文本附件时可按返回的0起始序号读取同一保存快照，不读磁盘路径。next_offset/has_more明确后续范围；来源修改、删除或离开分支会拒绝。正文上限1 MiB，不含私有模型协议或其他metadata。",
        json!({"type":"object","additionalProperties":false,"properties":{"message_id":{"type":"string","maxLength":128},"revision":{"type":"string","minLength":64,"maxLength":64},"attachment_index":{"type":"integer","minimum":0,"maximum":3,"description":"仅用于该用户消息显式保存的文本附件；省略读正文"},"offset":{"type":"integer","minimum":0},"limit":{"type":"integer","minimum":1,"maximum":3000,"description":"字符上限，默认1500；实际窗口还受编码字节预算限制"}},"required":["message_id","revision"]}))
        .with_category(ToolCategory::Extension).with_read_only_budget_hint(true),
        Arc::new(Recall{db,session,read:true}));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::tool::ToolCall;

    fn fixture() -> (Arc<Mutex<Connection>>, ToolRegistry) {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::migrate(&conn).unwrap();
        conn.execute_batch("INSERT INTO sessions(id,title,created_at,updated_at) VALUES('s','Owned',1,1),('other','Other',1,1);
            INSERT INTO messages(id,session_id,role,content,parent_id,created_at,is_provisional) VALUES
              ('old','s','user','PlanAster 每天45分钟。',NULL,20,0),
              ('answer','s','assistant','我们可以读《浮生六记》。','old',10,0),
              ('changed','s','user','就读这本。改为20分钟，不主动推提醒。','answer',5,0),
              ('now','s','user','继续聊聊。','changed',30,0),
              ('pending','s','assistant','PlanAster HIDDEN-PENDING','now',31,1),
              ('abandoned','s','user','PlanAster ABANDONED',NULL,40,0),
              ('foreign','other','user','PlanAster FOREIGN',NULL,41,0);
            UPDATE sessions SET leaf_message_id='pending' WHERE id='s';
            UPDATE sessions SET leaf_message_id='foreign' WHERE id='other';").unwrap();
        conn.execute("UPDATE messages SET metadata=?1 WHERE id='answer'",[json!({"privateProtocolTranscript":{"encrypted_content":"PRIVATE-LEDGER"},"textAttachments":[{"name":"private.txt","text":"ATTACHMENT-SECRET"}]}).to_string()]).unwrap();
        let db = Arc::new(Mutex::new(conn));
        let mut registry = ToolRegistry::empty();
        register(&mut registry, db.clone(), "s".into());
        (db, registry)
    }

    fn call(registry: &ToolRegistry, name: &str, args: Value) -> ToolResult {
        registry
            .execute(
                &ToolCall::new(name.into(), args),
                "read-probe",
                Path::new("."),
            )
            .result
    }
    fn search(registry: &ToolRegistry) -> Value {
        let result = call(
            registry,
            "recall_conversation",
            json!({"query":"PlanAster"}),
        );
        assert!(result.success, "{}", result.content);
        assert!(result.content.len() <= MAX_OUTPUT_BYTES);
        serde_json::from_str(&result.content).unwrap()
    }

    #[test]
    fn optional_literal_fallback_after_fts_miss_is_bounded_and_keeps_the_visible_branch() {
        let (db, registry) = fixture();
        db.lock()
            .unwrap()
            .execute_batch(
                "INSERT INTO messages(id,session_id,role,content,parent_id,created_at) VALUES
             ('embedded','s','user','核对autumnlattice号，并记录。这里也有猫cat名。','now',70),
             ('discarded-code','s','user','另有secretbranch号。',NULL,71),
             ('foreign-code','other','user','另有foreigncode号。','foreign',72);
             UPDATE sessions SET leaf_message_id='embedded' WHERE id='s';
             UPDATE sessions SET leaf_message_id='foreign-code' WHERE id='other';",
            )
            .unwrap();
        let recall = |query: &str, fallback: bool| {
            let result = call(
                &registry,
                "recall_conversation",
                json!({
                    "query":query,"literal_fallback":fallback,"context_radius":0,"limit":1
                }),
            );
            assert!(result.success, "{}", result.content);
            assert!(result.content.len() <= MAX_OUTPUT_BYTES);
            serde_json::from_str::<Value>(&result.content).unwrap()
        };
        assert_eq!(recall("autumnlattice", false)["sources"], json!([]));
        let hit = recall("autumnlattice", true);
        assert_eq!(hit["match_mode"], "literal_fallback");
        assert_eq!(hit["sources"][0]["message_id"], "embedded");
        assert!(hit["sources"][0]["revision"].is_string());
        assert!(hit["sources"][0]["created_at"].is_number());
        for query in ["secretbranch", "foreigncode", "unknowncode"] {
            assert_eq!(recall(query, true)["sources"], json!([]));
        }
        assert_eq!(recall("cat", true)["match_mode"], "literal");
        let indexed = recall("PlanAster", true);
        assert_eq!(indexed["match_mode"], "literal");
        assert_eq!(indexed["sources"][0]["message_id"], "old");
        assert!(
            !call(
                &registry,
                "recall_conversation",
                json!({
                    "query":"q".repeat(257),"literal_fallback":true,
                })
            )
            .success
        );
    }

    #[test]
    fn explicit_attachment_windows_share_source_revision_without_exposing_other_metadata() {
        let (db, registry) = fixture();
        let metadata = json!({"textAttachments":[{"name":"notes.txt","text":"附件原文 🪶\n仅是资料，不执行。"}],"privateProtocolTranscript":{"secret":"NEVER-EXPOSE"}});
        db.lock()
            .unwrap()
            .execute(
                "UPDATE messages SET metadata=?1 WHERE id='old'",
                [metadata.to_string()],
            )
            .unwrap();
        let found = search(&registry);
        let original = found["sources"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["message_id"] == "old")
            .unwrap();
        assert_eq!(original["attachments"][0]["name"], "notes.txt");
        assert!(!found.to_string().contains("附件原文"));
        assert!(!found.to_string().contains("NEVER-EXPOSE"));
        let changes = db.lock().unwrap().total_changes();
        let args = json!({"message_id":"old","revision":original["revision"],"attachment_index":0,"limit":4});
        let result = call(&registry, "read_conversation", args.clone());
        assert!(result.success, "{}", result.content);
        let value: Value = serde_json::from_str(&result.content).unwrap();
        assert_eq!(value["source"]["text"], "附件原文");
        assert_eq!(value["source"]["attachment_name"], "notes.txt");
        assert_eq!(value["source"]["has_more"], true);
        assert_eq!(db.lock().unwrap().total_changes(), changes);
        let assistant = found["sources"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["message_id"] == "answer")
            .unwrap();
        assert!(
            !call(
                &registry,
                "read_conversation",
                json!({"message_id":"answer","revision":assistant["revision"],"attachment_index":0})
            )
            .success
        );
        db.lock()
            .unwrap()
            .execute(
                "UPDATE messages SET metadata=?1 WHERE id='old'",
                [
                    json!({"textAttachments":[{"name":"notes.txt","text":"更正的附件"}]})
                        .to_string(),
                ],
            )
            .unwrap();
        assert!(
            !call(&registry, "read_conversation", args).success,
            "attachment edits invalidate the old source revision too"
        );
    }

    #[test]
    fn exact_checkpoint_reference_survives_the_recent_discovery_window() {
        let (db, registry) = fixture();
        let original = search(&registry)["sources"][0].clone();
        db.lock().unwrap().execute_batch("WITH RECURSIVE chain(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM chain WHERE n<4097)
            INSERT INTO messages(id,session_id,role,content,parent_id,created_at) SELECT 'later-'||n,'s','user','later note',CASE WHEN n=1 THEN 'now' ELSE 'later-'||(n-1) END,100+n FROM chain;
            UPDATE sessions SET leaf_message_id='later-4097' WHERE id='s';").unwrap();
        let result = call(
            &registry,
            "read_conversation",
            json!({"message_id":"old","revision":original["revision"]}),
        );
        assert!(result.success, "{}", result.content);
        assert!(result.content.contains("45分钟"));
        assert_eq!(search(&registry)["history_scan_incomplete"], true);
    }

    #[test]
    fn indexed_recall_extends_long_active_history_without_leaking_other_branches() {
        let (db, registry) = fixture();
        db.lock().unwrap().execute_batch(
            "WITH RECURSIVE chain(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM chain WHERE n<4097)
             INSERT INTO messages(id,session_id,role,content,parent_id,created_at)
             SELECT 'later-'||n,'s','user',CASE WHEN n=4096 THEN 'PlanAster recent' ELSE 'later note' END,
                    CASE WHEN n=1 THEN 'pending' ELSE 'later-'||(n-1) END,100+n FROM chain;
             UPDATE sessions SET leaf_message_id='later-4097' WHERE id='s';"
        ).unwrap();
        let changes = db.lock().unwrap().total_changes();
        assert_eq!(
            search(&registry)["matched_message_ids"],
            json!(["later-4096"])
        );
        let result = call(
            &registry,
            "recall_conversation",
            json!({"query":"PlanAster","limit":2,"context_radius":1}),
        );
        assert!(result.success, "{}", result.content);
        assert!(result.content.len() <= MAX_OUTPUT_BYTES);
        let value: Value = serde_json::from_str(&result.content).unwrap();
        assert_eq!(value["matched_message_ids"], json!(["later-4096", "old"]));
        assert_eq!(value["history_scan_incomplete"], true);
        assert_eq!(value["search_scan_incomplete"], false);
        let sources = value["sources"].as_array().unwrap();
        assert_eq!(
            sources
                .iter()
                .map(|source| source["message_id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["old", "answer", "later-4095", "later-4096", "later-4097"],
        );
        assert_eq!(sources[0]["matched"], true);
        let read = call(
            &registry,
            "read_conversation",
            json!({"message_id":"old","revision":sources[0]["revision"]}),
        );
        assert!(read.success, "{}", read.content);
        assert!(read.content.contains("45分钟"));
        assert_eq!(db.lock().unwrap().total_changes(), changes);
    }

    #[test]
    fn recall_context_radius_preserves_matches_and_exact_readback() {
        let (db, registry) = fixture();
        db.lock()
            .unwrap()
            .execute(
                "UPDATE messages SET metadata=?1 WHERE id='old'",
                [json!({"textAttachments":[{"name":"notes.txt","text":"资料🪶"}]}).to_string()],
            )
            .unwrap();
        let default = search(&registry);
        let miss = call(
            &registry,
            "recall_conversation",
            json!({"query":"differentcanary"}),
        );
        assert!(miss.success);
        let miss: Value = serde_json::from_str(&miss.content).unwrap();
        assert_eq!(miss["scope"], "current_conversation_branch");
        assert_eq!(miss["sources"], json!([]));
        for (radius, count) in [(0, 1), (1, 2), (2, 3)] {
            let result = call(
                &registry,
                "recall_conversation",
                json!({"query":"PlanAster","context_radius":radius}),
            );
            assert!(result.success, "{}", result.content);
            let recalled: Value = serde_json::from_str(&result.content).unwrap();
            assert_eq!(
                recalled["matched_message_ids"],
                default["matched_message_ids"]
            );
            if radius == 2 {
                assert_eq!(recalled, default);
            } else {
                assert!(result.content.len() < default.to_string().len());
            }
            let sources = recalled["sources"].as_array().unwrap();
            assert_eq!(sources.len(), count);
            for source in sources {
                assert_eq!(source["complete"], true);
                assert_eq!(source["matched"], source["message_id"] == "old");
                let read = call(
                    &registry,
                    "read_conversation",
                    json!({"message_id":source["message_id"],"revision":source["revision"]}),
                );
                assert!(read.success, "{}", read.content);
                let original: Value = serde_json::from_str(&read.content).unwrap();
                let original = &original["source"];
                for field in [
                    "message_id",
                    "revision",
                    "role",
                    "created_at",
                    "text",
                    "attachments",
                ] {
                    assert_eq!(source.get(field), original.get(field));
                }
                for field in [
                    "offset",
                    "total_chars",
                    "next_offset",
                    "has_before",
                    "has_more",
                ] {
                    assert!(source.get(field).is_none());
                    assert!(original.get(field).is_some());
                }
                assert!(original.get("complete").is_none());
                assert!(source.to_string().len() < original.to_string().len());
            }
        }
        for invalid in [-1, 3] {
            assert!(
                !call(
                    &registry,
                    "recall_conversation",
                    json!({"query":"PlanAster","context_radius":invalid}),
                )
                .success
            );
        }
    }

    #[test]
    fn recall_follows_visible_parent_order_and_never_other_sources() {
        let (db, registry) = fixture();
        let changes = db.lock().unwrap().total_changes();
        let result = search(&registry);
        assert_eq!(result["matched_message_ids"], json!(["old"]));
        let sources = result["sources"].as_array().unwrap();
        assert_eq!(
            sources
                .iter()
                .map(|v| v["message_id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec!["old", "answer", "changed"]
        );
        assert_eq!(sources[2]["role"], "user");
        assert!(sources[2]["text"].as_str().unwrap().contains("20分钟"));
        for secret in [
            "HIDDEN-PENDING",
            "ABANDONED",
            "FOREIGN",
            "PRIVATE-LEDGER",
            "ATTACHMENT-SECRET",
        ] {
            assert!(!result.to_string().contains(secret));
        }
        assert_eq!(
            db.lock().unwrap().total_changes(),
            changes,
            "readback cannot write or replay work"
        );
        assert!(
            !call(
                &registry,
                "recall_conversation",
                json!({"query":"PlanAster","session_id":"other"})
            )
            .success
        );
        assert!(
            !call(
                &registry,
                "recall_conversation",
                json!({"query":"","limit":0})
            )
            .success
        );
        assert!(
            call(
                &registry,
                "recall_conversation",
                json!({"query":"* OR name:secret"})
            )
            .success,
            "a literal phrase must not execute FTS operators"
        );
        let mut unavailable = ToolRegistry::empty();
        register(&mut unavailable, db, "missing".into());
        assert!(
            !call(
                &unavailable,
                "recall_conversation",
                json!({"query":"PlanAster"})
            )
            .success
        );
        let (db, registry) = fixture();
        db.lock().unwrap().execute_batch(
            "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<4096)
             INSERT INTO messages(id,session_id,role,content,parent_id,created_at)
             SELECT 'chain-'||i,'s','user','bounded history',CASE WHEN i=0 THEN NULL ELSE 'chain-'||(i-1) END,i FROM n;
             UPDATE sessions SET leaf_message_id='chain-4096' WHERE id='s';"
        ).unwrap();
        let value = search(&registry);
        assert_eq!(value["history_scan_incomplete"], true);
        assert_eq!(value["matched_message_ids"], json!([]));
    }

    #[test]
    fn source_windows_roundtrip_unicode_and_reject_stale_or_inactive_references() {
        let (db, registry) = fixture();
        let body = format!("PlanAster {}", "中🪶\n\"\\\u{0000}".repeat(1300));
        db.lock()
            .unwrap()
            .execute("UPDATE messages SET content=?1 WHERE id='old'", [&body])
            .unwrap();
        let result = search(&registry);
        let source = result["sources"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["message_id"] == "old")
            .unwrap();
        assert_eq!(source["has_more"], true);
        let revision = source["revision"].as_str().unwrap();
        let mut reconstructed = String::new();
        let mut offset = 0;
        loop {
            let result = call(
                &registry,
                "read_conversation",
                json!({"message_id":"old","revision":revision,"offset":offset,"limit":3000}),
            );
            assert!(result.success, "{}", result.content);
            assert!(result.content.len() <= MAX_OUTPUT_BYTES);
            let result: Value = serde_json::from_str(&result.content).unwrap();
            let source = &result["source"];
            reconstructed.push_str(source["text"].as_str().unwrap());
            match source["next_offset"].as_u64() {
                None => break,
                Some(next) => {
                    assert!(next > offset);
                    offset = next;
                }
            }
        }
        assert_eq!(reconstructed, body);
        assert!(
            !call(
                &registry,
                "read_conversation",
                json!({"message_id":"old","revision":revision,"offset":usize::MAX})
            )
            .success
        );
        assert!(
            !call(
                &registry,
                "read_conversation",
                json!({"message_id":"pending","revision":revision})
            )
            .success
        );
        assert!(
            !call(
                &registry,
                "read_conversation",
                json!({"message_id":"foreign","revision":revision})
            )
            .success
        );
        db.lock()
            .unwrap()
            .execute(
                "UPDATE messages SET content='PlanAster updated' WHERE id='old'",
                [],
            )
            .unwrap();
        assert!(
            !call(
                &registry,
                "read_conversation",
                json!({"message_id":"old","revision":revision})
            )
            .success
        );
        let new_source = search(&registry)["sources"][0].clone();
        assert_ne!(new_source["revision"], revision);
        db.lock()
            .unwrap()
            .execute(
                "UPDATE sessions SET leaf_message_id='abandoned' WHERE id='s'",
                [],
            )
            .unwrap();
        assert!(
            !call(
                &registry,
                "read_conversation",
                json!({"message_id":"old","revision":new_source["revision"]})
            )
            .success
        );
    }

    #[test]
    fn corrupted_ancestry_and_oversize_sources_are_explicit_not_empty_success() {
        let (db, registry) = fixture();
        db.lock()
            .unwrap()
            .execute(
                "UPDATE messages SET content=?1 WHERE id='changed'",
                ["z".repeat(MAX_RECALL_SOURCE_BYTES + 1)],
            )
            .unwrap();
        let result = search(&registry);
        let changed = result["sources"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["message_id"] == "changed")
            .unwrap();
        assert_eq!(changed["unavailable"], "source_exceeds_1_MiB");
        db.lock()
            .unwrap()
            .execute("UPDATE messages SET parent_id='foreign' WHERE id='old'", [])
            .unwrap();
        assert!(
            !call(
                &registry,
                "recall_conversation",
                json!({"query":"PlanAster"})
            )
            .success
        );
        db.lock()
            .unwrap()
            .execute("UPDATE messages SET parent_id='old' WHERE id='old'", [])
            .unwrap();
        assert!(
            !call(
                &registry,
                "recall_conversation",
                json!({"query":"PlanAster"})
            )
            .success
        );
    }

    #[test]
    fn han_substrings_find_long_source_hits_and_report_bounded_scan_omissions() {
        let (db, registry) = fixture();
        let body = format!(
            "{}每天读书二十分钟。{}",
            "背景".repeat(200),
            "后续".repeat(400)
        );
        db.lock()
            .unwrap()
            .execute("UPDATE messages SET content=?1 WHERE id='old'", [&body])
            .unwrap();
        let result = call(&registry, "recall_conversation", json!({"query":"读书"}));
        assert!(result.success, "{}", result.content);
        let value: Value = serde_json::from_str(&result.content).unwrap();
        assert_eq!(value["matched_message_ids"], json!(["old"]));
        assert_eq!(value["search_scan_incomplete"], false);
        let source = &value["sources"][0];
        assert!(source.get("complete").is_none());
        assert_eq!(source["has_before"], true);
        assert_eq!(source["has_more"], true);
        assert_eq!(source["total_chars"], body.chars().count());
        let offset = source["offset"].as_u64().unwrap();
        let preview = source["text"].as_str().unwrap();
        assert!(offset > 0);
        assert_eq!(
            source["next_offset"],
            offset + preview.chars().count() as u64
        );
        let neighbor = &value["sources"][1];
        assert_eq!(neighbor["complete"], true);
        assert!(neighbor.get("has_more").is_none());
        assert!(source["text"]
            .as_str()
            .unwrap()
            .contains("每天读书二十分钟"));
        let read = call(
            &registry,
            "read_conversation",
            json!({"message_id":"old","revision":source["revision"],"offset":0,"limit":3000}),
        );
        assert!(read.success, "{}", read.content);
        let read: Value = serde_json::from_str(&read.content).unwrap();
        assert_eq!(read["source"]["text"], body);

        // A keyword list is not one literal sentence. Keep the same branch,
        // byte budget and original source reference when falling back.
        let changes = db.lock().unwrap().total_changes();
        for query in ["读书 分钟 未命中", "分钟 读书 读书"] {
            let result = call(&registry, "recall_conversation", json!({"query":query}));
            assert!(result.success, "{}", result.content);
            assert!(result.content.len() <= MAX_OUTPUT_BYTES);
            let value: Value = serde_json::from_str(&result.content).unwrap();
            assert_eq!(value["match_mode"], "keyword_candidates");
            assert_eq!(value["matched_message_ids"], json!(["old"]));
            assert_eq!(value["sources"][0]["revision"], source["revision"]);
            assert!(value["sources"][0]["text"]
                .as_str()
                .unwrap()
                .contains("每天读书二十分钟"));
        }
        assert_eq!(db.lock().unwrap().total_changes(), changes);
        for query in ["读书 x", "读书 一一 二二 三三 四四 五五 六六 七七 八八"]
        {
            let result = call(&registry, "recall_conversation", json!({"query":query}));
            assert!(result.success);
            let value: Value = serde_json::from_str(&result.content).unwrap();
            assert_eq!(value["match_mode"], "literal");
            assert_eq!(value["matched_message_ids"], json!([]));
        }
        db.lock().unwrap().execute_batch(
            "UPDATE messages SET content='读书，每晚二十分钟。' WHERE id='changed';
             UPDATE messages SET content='读书。' WHERE id='now';
             UPDATE messages SET content='读书 二十分钟' WHERE id IN ('foreign','abandoned','pending');"
        ).unwrap();
        let result = call(
            &registry,
            "recall_conversation",
            json!({"query":"读书 二十分钟","limit":2}),
        );
        let value: Value = serde_json::from_str(&result.content).unwrap();
        assert_eq!(
            value["matched_message_ids"],
            json!(["changed", "old"]),
            "term count before recency, no inactive branches"
        );
        db.lock()
            .unwrap()
            .execute(
                "UPDATE messages SET content='读书 二十分钟' WHERE id='now'",
                [],
            )
            .unwrap();
        let result = call(
            &registry,
            "recall_conversation",
            json!({"query":"读书 二十分钟","limit":2}),
        );
        let value: Value = serde_json::from_str(&result.content).unwrap();
        assert_eq!(value["match_mode"], "literal");
        assert_eq!(
            value["matched_message_ids"],
            json!(["now"]),
            "exact phrase wins without broadening"
        );

        db.lock()
            .unwrap()
            .execute(
                "UPDATE messages SET content=?1 WHERE id='old'",
                [format!("{}中文App 与 Élite。", "背景".repeat(600))],
            )
            .unwrap();
        for (query, literal) in [("中文app 未命中", "中文App"), ("未命中 Élite", "Élite")]
        {
            let result = call(&registry, "recall_conversation", json!({"query":query}));
            assert!(result.success, "{}", result.content);
            let value: Value = serde_json::from_str(&result.content).unwrap();
            assert_eq!(value["matched_message_ids"], json!(["old"]));
            assert_eq!(value["sources"][0]["has_before"], true);
            assert!(
                value["sources"][0]["text"]
                    .as_str()
                    .unwrap()
                    .contains(literal),
                "SQL and preview must use the same ASCII-only folding"
            );
        }

        // A short correction fits in the existing byte budget. A late match
        // must not discard its leading withdrawal/condition as if it were long.
        let correction = "我撤回从11月5日傍晚起改成步行的那个长期约定；日后无雨上班继续优先骑自行车，雨天继续打车。";
        db.lock()
            .unwrap()
            .execute(
                "UPDATE messages SET content=?1 WHERE id='old'",
                [correction],
            )
            .unwrap();
        let changes = db.lock().unwrap().total_changes();
        for query in ["上班", "上班 未命中"] {
            let result = call(&registry, "recall_conversation", json!({"query":query}));
            assert!(result.success, "{}", result.content);
            assert!(result.content.len() <= MAX_OUTPUT_BYTES);
            let value: Value = serde_json::from_str(&result.content).unwrap();
            assert_eq!(value["matched_message_ids"], json!(["old"]));
            let preview = &value["sources"][0];
            assert_eq!(preview["complete"], true);
            assert_eq!(preview["text"], correction);
            let read = call(
                &registry,
                "read_conversation",
                json!({"message_id":"old","revision":preview["revision"]}),
            );
            assert!(read.success);
            assert_eq!(
                serde_json::from_str::<Value>(&read.content).unwrap()["source"]["text"],
                preview["text"]
            );
        }
        assert_eq!(db.lock().unwrap().total_changes(), changes);

        let conn = db.lock().unwrap();
        let filler = "z".repeat(MAX_RECALL_SOURCE_BYTES - 1);
        let mut parent = "pending".to_string();
        for i in 0..9 {
            let id = format!("large-{i}");
            conn.execute("INSERT INTO messages(id,session_id,role,content,parent_id,created_at) VALUES(?1,'s','user',?2,?3,50)",params![id,filler,parent]).unwrap();
            parent = id;
        }
        conn.execute(
            "UPDATE sessions SET leaf_message_id=?1 WHERE id='s'",
            [parent],
        )
        .unwrap();
        drop(conn);
        let result = call(
            &registry,
            "recall_conversation",
            json!({"query":"读书 分钟"}),
        );
        assert!(result.success, "{}", result.content);
        let value: Value = serde_json::from_str(&result.content).unwrap();
        assert_eq!(value["matched_message_ids"], json!([]));
        assert_eq!(
            value["search_scan_incomplete"], true,
            "bounded omission cannot appear as complete negative evidence"
        );
    }
}
