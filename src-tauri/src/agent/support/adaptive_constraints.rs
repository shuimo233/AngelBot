//! Durable interaction defaults with bounded, source-backed evidence.
//!
//! This module is the seam for adaptive constraints: callers either record
//! bounded preference evidence or read the active set for a session. Persona
//! stays separate. Explicit statements reuse this store without manufacturing
//! repeated observations; neither type grants action or permission authority.

use crate::agent::config::AdaptiveConstraint;
use crate::agent::evolution::NewMemory;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use sha2::{Digest, Sha256};

const MIN_EVIDENCE_COUNT: i32 = 2;
const MIN_CONFIDENCE: f64 = 0.7;
const LEASE_SECONDS: i64 = 90 * 24 * 60 * 60;
/// A resend, edit-and-resend, or copied message can trigger evolution more
/// than once while describing the exact same preference. It is still one
/// observation, not independent evidence.
const EVIDENCE_DEDUP_WINDOW_SECONDS: i64 = 24 * 60 * 60;
const RECURRING_PREFERENCE_MARKERS: &[&str] = &[
    "以后",
    "今后",
    "往后",
    "从现在起",
    "from now on",
    "in future",
    "in the future",
];

// Delayed reviews and imported history must not make an old statement look
// newer than a correction. Derive order from existing original evidence,
// including for records written before this rule; never rewrite the archive.
const PREFERENCE_SOURCES: &str = "WITH effective_preferences AS (
    SELECT id,scope,session_id,constraint_key,COALESCE(user_value,constraint_value) AS constraint_value,
           CASE WHEN user_value IS NOT NULL THEN 'explicit_user_preference' ELSE source END AS source,
           confidence,evidence_count,status,updated_at,expires_at,user_value
    FROM adaptive_constraints
), preference_sources AS (
    SELECT e.constraint_key, m.created_at, m.rowid AS source_order,
      ROW_NUMBER() OVER (PARTITION BY e.constraint_key ORDER BY m.created_at DESC,m.rowid DESC) AS rank
    FROM adaptive_constraint_evidence e JOIN messages m
      ON m.id=substr(e.source,length('explicit_user:')+1) AND e.session_id=m.session_id
    WHERE e.source LIKE 'explicit_user:%' AND m.role='user' AND m.is_provisional=0
      AND EXISTS (SELECT 1 FROM adaptive_constraints c WHERE c.constraint_key=e.constraint_key
                  AND c.scope='global' AND instr(m.content,c.constraint_value)>0)
)";

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LearnedPreference {
    pub id: String,
    pub content: String,
    pub ready: bool,
    pub explicit: bool,
    pub updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) source_created_at: Option<i64>,
    #[serde(skip)]
    source_order: Option<i64>,
}

impl LearnedPreference {
    pub(crate) fn source_position(&self) -> Option<(i64, i64)> {
        self.source_created_at.zip(self.source_order)
    }
}

/// Selected preference evidence. Save times are display provenance only, never
/// a substitute for the chronology of verified user statements.
pub(crate) struct PreferenceEvidence<'a> {
    pub(crate) reference: Option<String>,
    pub(crate) content: &'a str,
    pub(crate) source_position: Option<(i64, i64)>,
    pub(crate) saved_at: Option<i64>,
    pub(crate) status: &'static str,
}

pub(crate) fn render_preference_timeline(mut evidence: Vec<PreferenceEvidence<'_>>) -> Vec<String> {
    // Unverified records have no original time; keep them separate from the
    // verified chronology, even when their save times are newer.
    evidence.sort_by_key(|item| (item.source_position, item.saved_at));
    evidence
        .into_iter()
        .map(|item| {
            let source_time = item.source_position.map(|(time, _)| time);
            let time = source_time.or(item.saved_at);
            let timing = match time.and_then(|time| chrono::DateTime::from_timestamp(time, 0)) {
                Some(time) => format!(
                    "；{}：{}",
                    if source_time.is_some() {
                        "原话时间"
                    } else {
                        "保存时间"
                    },
                    time.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
                ),
                None => String::new(),
            };
            let prefix = item.reference.unwrap_or_default();
            let quote = serde_json::json!(item.content);
            format!("{prefix}{quote} (交流记录：{}{timing})", item.status)
        })
        .collect()
}

/// The projection is a bounded candidate pool, not a list of instructions.
/// Choose evidence before spending the opening budget. Guesses and weak
/// character matches remain available for explicit inspection.
pub(crate) fn render_opening_preference_timeline(
    records: &[AdaptiveConstraint],
    query: &str,
) -> String {
    if records.is_empty() || query.trim().is_empty() {
        return String::new();
    }
    let matcher = crate::fts::MemoryQuery::new(query);
    let mut matches = Vec::new();
    let mut defaults = Vec::new();
    for record in records.iter().filter(|r| r.explicit) {
        let text = record.value.trim().to_lowercase();
        let body = after_recurring_marker(&text).unwrap_or(&text);
        if matcher.direct_score(body).is_some() {
            matches.push(record);
        } else if [
            "叫我",
            "称呼我",
            "回复先",
            "回答先",
            "每个回答",
            "每条回复",
            "所有回答",
            "所有回复",
            "call me ",
            "every answer ",
            "every reply ",
        ]
        .iter()
        .any(|prefix| body.starts_with(prefix))
        {
            // Unqualified address and reply defaults still work on greetings.
            defaults.push(record);
        }
    }
    let evidence = matches
        .into_iter()
        .chain(defaults)
        .take(3)
        .map(|record| {
            let source_position = record.source_created_at.zip(record.source_order);
            let status = if source_position.is_some() {
                "用户明确表达"
            } else {
                "已保存的显式偏好，未核实原话"
            };
            PreferenceEvidence {
                reference: None,
                content: &record.value,
                source_position,
                saved_at: None,
                status,
            }
        })
        .collect();
    render_preference_timeline(evidence).join("\n")
}

pub(crate) struct PreferenceLookup {
    pub records: Vec<LearnedPreference>,
    /// Candidate relevance only; this never changes the record's provenance.
    pub partial: bool,
}

/// Owner-facing recent habits, including observations that have not yet
/// accumulated enough independent evidence to influence a reply.
pub(crate) fn learned_preferences(conn: &Connection) -> Result<Vec<LearnedPreference>, String> {
    find_learned_preferences(conn, "", 50).map(|lookup| lookup.records)
}

/// Owner-requested lookup must filter before the recent-list cutoff. Stream
/// matches instead of copying the whole archive; keep Unicode matching in Rust
/// because SQLite lower() only folds ASCII without an additional extension.
pub(crate) fn find_learned_preferences(
    conn: &Connection,
    query: &str,
    limit: usize,
) -> Result<PreferenceLookup, String> {
    find_preferences(conn, query, limit, true, true)
}

/// Default recall includes user-stated preferences; inferred observations are
/// a separate opt-in. Filter before any recent-list or relevance cutoff.
pub(crate) fn find_preferences(
    conn: &Connection,
    query: &str,
    limit: usize,
    include_observed: bool,
    allow_partial: bool,
) -> Result<PreferenceLookup, String> {
    lookup_preferences(conn, query, limit, include_observed, allow_partial, false)
}

/// Supplement an explicit lookup with original user evidence. Search only
/// active global explicit statements whose quote still exists before ranking.
pub(crate) fn find_source_backed_preferences(
    conn: &Connection,
    query: &str,
    limit: usize,
) -> Result<Vec<LearnedPreference>, String> {
    lookup_preferences(conn, query, limit, false, false, true).map(|lookup| lookup.records)
}

fn preference_lookup_sql() -> String {
    format!("{PREFERENCE_SOURCES}
         SELECT c.id, c.constraint_value, c.source='explicit_user_preference' OR (c.evidence_count >= ?1 AND c.confidence >= ?2),
           COALESCE(s.created_at,c.updated_at),c.source='explicit_user_preference',s.created_at,s.source_order
         FROM effective_preferences c LEFT JOIN preference_sources s ON s.constraint_key=c.constraint_key AND s.rank=1 AND c.user_value IS NULL
         WHERE c.scope='global' AND c.status='active' AND c.constraint_key LIKE 'interaction_preference:%'
           AND c.constraint_value != '' AND (c.expires_at IS NULL OR c.expires_at > ?3)
           AND (?5=1 OR c.source='explicit_user_preference')
           AND (?6=0 OR s.created_at IS NOT NULL)
         ORDER BY c.source='explicit_user_preference' DESC, COALESCE(s.created_at,c.updated_at) DESC,
           s.source_order DESC,c.id LIMIT ?4")
}

fn decode_preference(r: &rusqlite::Row<'_>) -> rusqlite::Result<LearnedPreference> {
    Ok(LearnedPreference {
        id: r.get(0)?,
        content: r.get(1)?,
        ready: r.get(2)?,
        updated_at: r.get(3)?,
        explicit: r.get(4)?,
        source_created_at: r.get(5)?,
        source_order: r.get(6)?,
    })
}

/// The input page is already full. Inspect original user statements in
/// source-time order so old keyword hits cannot crowd out a later correction.
/// Require a unique newer candidate for a primary-query fallback. Two shared
/// terms are enough to consider it. When a topic was reworded, accept a
/// shared leading scope only alongside a direct, lasting revision.
pub(crate) fn newest_quoted_preference(
    conn: &Connection,
    hints: &[String],
    after: Option<((i64, i64), &str)>,
) -> Result<Option<LearnedPreference>, String> {
    let mut stmt = conn
        .prepare(&preference_lookup_sql())
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(
            params![
                MIN_EVIDENCE_COUNT,
                MIN_CONFIDENCE,
                Utc::now().timestamp(),
                -1,
                false,
                true
            ],
            decode_preference,
        )
        .map_err(|e| e.to_string())?;
    let required = if after.is_some() { 2 } else { 1 };
    let scope = after.and_then(|(_, quote)| {
        let quote = after_recurring_marker(quote).unwrap_or(quote);
        hints
            .iter()
            .filter(|term| starts_with_preference_scope(quote, term))
            .max_by_key(|term| term.len())
    });
    let mut unique = None;
    for row in rows {
        let preference = row.map_err(|e| e.to_string())?;
        if after.is_some_and(|(position, _)| preference.source_position() <= Some(position)) {
            break;
        }
        let text = preference.content.to_lowercase();
        let matches = hints
            .iter()
            .filter(|hint| crate::fts::matches_keyword_group(&text, hint))
            .take(required)
            .count();
        let scoped_revision = matches == 1
            && scope.is_some_and(|scope| {
                after_recurring_marker(&text)
                    .is_some_and(|rest| starts_with_preference_scope(rest, scope))
                    && has_preference_revision_cue(&text)
            });
        if matches == required || scoped_revision {
            if after.is_none() {
                return Ok(Some(preference));
            }
            if unique.is_some() {
                return Ok(None);
            }
            unique = Some(preference);
        }
    }
    Ok(unique)
}

fn after_recurring_marker(text: &str) -> Option<&str> {
    RECURRING_PREFERENCE_MARKERS
        .iter()
        .find_map(|marker| text.trim_start().strip_prefix(*marker))
        .map(|rest| rest.trim_start_matches([' ', '，', ',']))
}

fn starts_with_preference_scope(text: &str, scope: &str) -> bool {
    text.trim_start()
        .strip_prefix(scope)
        .is_some_and(|rest| rest.starts_with(['的', '时', '内', '中', ' ', '，', ',', '：', ':']))
}

fn lookup_preferences(
    conn: &Connection,
    query: &str,
    limit: usize,
    include_observed: bool,
    allow_partial: bool,
    require_original: bool,
) -> Result<PreferenceLookup, String> {
    let query = query.trim().to_lowercase();
    let limit = limit.clamp(1, 50);
    let mut stmt = conn
        .prepare(&preference_lookup_sql())
        .map_err(|e| e.to_string())?;
    let now = Utc::now().timestamp();
    let row_limit = if query.is_empty() { limit as i64 } else { -1 };
    let parameters = params![
        MIN_EVIDENCE_COUNT,
        MIN_CONFIDENCE,
        now,
        row_limit,
        include_observed,
        require_original,
    ];
    let rows = stmt
        .query_map(parameters, decode_preference)
        .map_err(|e| e.to_string())?;
    if query.is_empty() {
        return Ok(PreferenceLookup {
            records: rows
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?,
            partial: false,
        });
    }
    let matcher = crate::fts::MemoryQuery::new(&query);
    let mut matched = Vec::with_capacity(limit + 1);
    let mut frequencies = std::collections::HashMap::<char, usize>::new();
    let mut total = 0;
    for row in rows {
        let preference = row.map_err(|e| e.to_string())?;
        total += 1;
        let literal = preference.content.to_lowercase().contains(&query);
        let lexical = matcher.direct_score(&preference.content);
        if literal || lexical.is_some() {
            matched.push((literal, lexical.unwrap_or(0), preference));
            // Bounded top results; stable ties keep the SQL source-time order.
            matched.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
            matched.truncate(limit);
        } else if allow_partial && matched.is_empty() {
            for character in matcher.shared_characters(&preference.content) {
                *frequencies.entry(character).or_default() += 1;
            }
        }
    }
    if !matched.is_empty() || !allow_partial {
        return Ok(PreferenceLookup {
            records: matched.into_iter().map(|(_, _, p)| p).collect(),
            partial: false,
        });
    }
    // Explicit inspection only: if direct matching found nothing, surface a
    // bounded set of partial lexical candidates, not a semantic assertion.
    // Common single characters cannot flood out an older distinctive quote.
    let mut partial = Vec::with_capacity(limit + 1);
    frequencies.retain(|_, count| *count == 1 || *count <= total / 2);
    if !frequencies.is_empty() {
        for row in stmt
            .query_map(parameters, decode_preference)
            .map_err(|e| e.to_string())?
        {
            let preference = row.map_err(|e| e.to_string())?;
            let score: f64 = matcher
                .shared_characters(&preference.content)
                .filter_map(|c| frequencies.get(&c))
                .map(|&count| 1.0 / count as f64)
                .sum();
            if score > 0.0 {
                partial.push((score, preference));
                partial.sort_by(|a, b| b.0.total_cmp(&a.0));
                partial.truncate(limit);
            }
        }
    }
    Ok(PreferenceLookup {
        partial: !partial.is_empty(),
        records: partial.into_iter().map(|(_, p)| p).collect(),
    })
}

/// Remove a learned habit from future adaptation. Keep only its normalized
/// hash as a disabled marker so an in-flight review cannot teach it back.
/// Explicit user memories and the original conversation are not touched.
pub(crate) fn dismiss_learned_preference(conn: &Connection, id: &str) -> Result<(), String> {
    if id.trim().is_empty() {
        return Err("请选择要停止沿用的习惯".into());
    }
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let key: Option<String> = tx
        .query_row(
            "SELECT constraint_key FROM adaptive_constraints
         WHERE id=?1 AND scope='global' AND constraint_key LIKE 'interaction_preference:%'",
            [id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let key = key.ok_or("这条习惯记录已不存在")?;
    tx.execute(
        "UPDATE adaptive_constraints SET status='disabled', constraint_value='', user_value=NULL,
         confidence=0, evidence_count=1, source='user_dismissed', expires_at=NULL, updated_at=?2 WHERE id=?1",
        params![id, Utc::now().timestamp()],
    ).map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM adaptive_constraint_evidence WHERE constraint_key=?1",
        [key],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

pub(crate) fn record_preferences(
    conn: &Connection,
    session_id: Option<&str>,
    memories: &[NewMemory],
    source: &str,
) -> Result<usize, String> {
    let now = Utc::now().timestamp();
    let expires_at = now + LEASE_SECONDS;
    let mut stored = 0;

    // Expired interaction defaults are not permanent user memories. Bound
    // their evidence retention and prevent a fresh observation from reviving
    // an expired aggregate with its old confidence/count.
    conn.execute(
        "DELETE FROM adaptive_constraint_evidence WHERE observed_at <= ?1 AND source NOT LIKE 'explicit_user:%'",
        [now - LEASE_SECONDS],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "DELETE FROM adaptive_constraints WHERE status != 'disabled' AND expires_at IS NOT NULL AND expires_at <= ?1",
        [now],
    )
    .map_err(|e| e.to_string())?;

    for memory in memories {
        if !memory.category.eq_ignore_ascii_case("preference")
            || is_temporary_preference(&memory.content)
        {
            continue;
        }
        let Some(value) = normalize_preference(&memory.content) else {
            continue;
        };
        let key = format!("interaction_preference:{}", preference_hash(&value));
        if recently_observed_in_session(conn, &key, session_id, now)? {
            continue;
        }
        // Importance describes usefulness, not reliability. Even a lightweight
        // habit can be corroborated; one observation remains tentative.
        let confidence = 0.4;
        let changed = conn
            .execute(
                "INSERT INTO adaptive_constraints
             (id, scope, session_id, constraint_key, constraint_value, confidence,
              evidence_count, source, status, created_at, updated_at, expires_at)
             VALUES (?1, 'global', NULL, ?2, ?3, ?4, 1, ?5, 'active', ?6, ?6, ?7)
             ON CONFLICT DO UPDATE SET
               evidence_count = adaptive_constraints.evidence_count + 1,
               confidence = MAX(adaptive_constraints.confidence, ?8),
               source = CASE WHEN adaptive_constraints.source='explicit_user_preference' THEN adaptive_constraints.source ELSE excluded.source END,
               status = 'active',
               updated_at = CASE WHEN adaptive_constraints.source='explicit_user_preference' THEN adaptive_constraints.updated_at ELSE excluded.updated_at END,
               expires_at = CASE WHEN adaptive_constraints.source='explicit_user_preference' THEN NULL ELSE excluded.expires_at END
             WHERE adaptive_constraints.status != 'disabled' AND adaptive_constraints.user_value IS NULL",
                params![
                    uuid::Uuid::new_v4().to_string(),
                    key,
                    value,
                    confidence,
                    source,
                    now,
                    expires_at,
                    MIN_CONFIDENCE
                ],
            )
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            continue;
        }
        conn.execute(
            "INSERT INTO adaptive_constraint_evidence
             (id, constraint_key, session_id, source, observed_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                uuid::Uuid::new_v4().to_string(),
                key,
                session_id,
                source,
                now
            ],
        )
        .map_err(|e| e.to_string())?;
        stored += 1;
    }
    Ok(stored)
}

/// Suppress duplicate evidence only within one conversation and a bounded
/// time window. The same preference in a later conversation, or after the
/// window has elapsed, remains an independent observation.
fn recently_observed_in_session(
    conn: &Connection,
    constraint_key: &str,
    session_id: Option<&str>,
    now: i64,
) -> Result<bool, String> {
    let Some(session_id) = session_id else {
        return Ok(false);
    };
    conn.query_row(
        "SELECT EXISTS(
           SELECT 1 FROM adaptive_constraint_evidence
           WHERE constraint_key = ?1 AND session_id = ?2
             AND observed_at > ?3
         )",
        params![
            constraint_key,
            session_id,
            now - EVIDENCE_DEDUP_WINDOW_SECONDS
        ],
        |row| row.get(0),
    )
    .map_err(|e| e.to_string())
}

/// One bounded working projection, not the complete preference archive. Count
/// after scope/readiness/expiry filtering in the same query as the selected rows.
#[derive(Default)]
pub(crate) struct PreferenceProjection {
    pub records: Vec<AdaptiveConstraint>,
    pub omitted: usize,
    pub task_matches: usize,
}

/// A task view uses the same store, cutoff and authorization-neutral defaults.
/// Query matches may replace only global interaction-preference slots; local
/// agreements and other rules retain their exact positions. No semantic ruling.
pub(crate) fn project_for_task(
    conn: &Connection,
    session_id: &str,
    query: &str,
) -> Result<PreferenceProjection, String> {
    let snapshot = if conn.is_autocommit() {
        Some(conn.unchecked_transaction().map_err(|e| e.to_string())?)
    } else {
        None // Participate in the caller's existing snapshot, never nest BEGIN.
    };
    let mut view = project_for_session(conn, session_id)?;
    let replaceable = |r: &AdaptiveConstraint| {
        r.scope == "global" && r.key.starts_with("interaction_preference:")
    };
    let slots = view
        .records
        .iter()
        .enumerate()
        .filter_map(|(i, r)| replaceable(r).then_some(i))
        .collect::<Vec<_>>();
    if view.omitted == 0 || slots.is_empty() || query.trim().is_empty() {
        return Ok(view);
    }
    // Match verified quotes before the cutoff so a stale or changed source
    // cannot take a slot away from a usable original.
    let found = find_source_backed_preferences(conn, query, 50)?;
    let mut candidates = Vec::new();
    for p in found {
        let record = conn
            .query_row(
                "SELECT constraint_key,scope,confidence FROM adaptive_constraints WHERE id=?1",
                [p.id],
                |row| {
                    Ok(AdaptiveConstraint {
                        key: row.get(0)?,
                        value: p.content,
                        scope: row.get(1)?,
                        confidence: row.get(2)?,
                        explicit: true,
                        source_created_at: p.source_created_at,
                        source_order: p.source_order,
                    })
                },
            )
            .map_err(|e| format!("交流偏好来源读取失败: {e}"))?;
        candidates.push(record);
    }
    let newest = candidates
        .iter()
        .enumerate()
        .max_by_key(|(i, record)| {
            (
                record.source_created_at,
                record.source_order,
                std::cmp::Reverse(*i),
            )
        })
        .map(|(i, _)| i);
    let mut selected = candidates
        .into_iter()
        .enumerate()
        .filter(|(i, _)| *i == 0 || Some(*i) == newest)
        .map(|(_, r)| r)
        .collect::<Vec<_>>();
    selected.sort_by_key(|r| std::cmp::Reverse((r.source_created_at, r.source_order)));
    selected.truncate(slots.len());
    view.task_matches = selected.len();
    let mut records = selected;
    for r in view.records.iter().filter(|r| replaceable(r)) {
        if !records.iter().any(|existing| existing.key == r.key) {
            records.push(r.clone());
        }
    }
    for (i, r) in slots.into_iter().zip(records) {
        view.records[i] = r;
    }
    if let Some(snapshot) = snapshot {
        snapshot.commit().map_err(|e| e.to_string())?;
    }
    Ok(view)
}

pub(crate) fn project_for_session(
    conn: &Connection,
    session_id: &str,
) -> Result<PreferenceProjection, String> {
    let now = Utc::now().timestamp();
    let mut stmt = conn.prepare(&format!("{PREFERENCE_SOURCES}
         SELECT c.constraint_key, c.constraint_value, c.scope, c.confidence,c.source='explicit_user_preference',
           CASE WHEN c.scope='global' AND c.source='explicit_user_preference' THEN s.created_at END,
           CASE WHEN c.scope='global' AND c.source='explicit_user_preference' THEN s.source_order END,
           COUNT(*) OVER ()
         FROM effective_preferences c LEFT JOIN preference_sources s ON s.constraint_key=c.constraint_key AND s.rank=1 AND c.user_value IS NULL
         WHERE c.status = 'active'
           AND (c.source='explicit_user_preference' OR (c.evidence_count >= ?1 AND c.confidence >= ?2))
           AND (c.expires_at IS NULL OR c.expires_at > ?3)
           AND (c.scope = 'global' OR (c.scope = 'session' AND c.session_id = ?4))
         ORDER BY c.source='explicit_user_preference' DESC, COALESCE(s.created_at,c.updated_at) DESC,
           s.source_order DESC,c.confidence DESC,c.constraint_key
         LIMIT 12")).map_err(|e|format!("无法读取交流偏好: {e}"))?;

    let rows = stmt
        .query_map(
            params![MIN_EVIDENCE_COUNT, MIN_CONFIDENCE, now, session_id],
            |row| {
                Ok((
                    AdaptiveConstraint {
                        key: row.get(0)?,
                        value: row.get(1)?,
                        scope: row.get(2)?,
                        confidence: row.get(3)?,
                        explicit: row.get(4)?,
                        source_created_at: row.get(5)?,
                        source_order: row.get(6)?,
                    },
                    row.get::<_, usize>(7)?,
                ))
            },
        )
        .map_err(|e| format!("无法读取交流偏好: {e}"))?;
    let mut projection = PreferenceProjection::default();
    let mut total = 0;
    for row in rows {
        let (record, count) = row.map_err(|e| format!("交流偏好记录无效: {e}"))?;
        projection.records.push(record);
        total = count;
    }
    projection.omitted = total.saturating_sub(projection.records.len());
    Ok(projection)
}

// Record-only view for existing test/benchmark fixtures. The production caller
// must carry omission metadata rather than silently treating this as an archive.
#[cfg(test)]
pub(crate) fn active_for_session(
    conn: &Connection,
    session_id: &str,
) -> Result<Vec<AdaptiveConstraint>, String> {
    project_for_session(conn, session_id).map(|view| view.records)
}

// Normalize only typography for known control/scheduling phrases, never the
// stored original wording or the model's semantic preference classification.
fn marker_text(text: &str) -> String {
    text.to_ascii_lowercase().replace(['‘', '’', '＇'], "'")
}

pub(crate) fn forbids_preference_learning(text: &str) -> bool {
    let text = marker_text(text);
    [
        "不要记住",
        "不要保存",
        "别记住",
        "不用记住",
        "不要学习",
        "别保存",
        "不需要记住",
        "do not remember",
        "don't remember",
        "do not save",
        "don't save",
        "do not store",
        "don't store",
        "do not learn",
    ]
    .iter()
    .any(|p| text.contains(p))
}

/// Conservative scheduling hint, not evidence or authority to save anything.
pub(crate) fn has_explicit_preference_cue(text: &str) -> bool {
    let text = marker_text(text);
    [
        "以后",
        "今后",
        "往后",
        "每次",
        "一直",
        "请记住",
        "我喜欢",
        "我不喜欢",
        "我偏好",
        "叫我",
        "我不想聊",
        "from now on",
        "in future",
        "i prefer",
        "i like",
        "i don't like",
        "i do not like",
        "i dislike",
        "i avoid",
        "i refuse to",
        "call me",
        "please remember",
    ]
    .iter()
    .any(|p| text.contains(p))
}

/// Scheduling only, never a semantic ruling or permission to change a record.
/// Obvious revisions of a personal default may need the existing reviewer
/// before the ordinary learning cooldown expires.
pub(crate) fn has_preference_revision_cue(text: &str) -> bool {
    let text = marker_text(text);
    let recurring = RECURRING_PREFERENCE_MARKERS
        .iter()
        .any(|p| text.contains(p));
    let named_default = [
        "偏好",
        "习惯",
        "称呼",
        "常用",
        "默认",
        "preference",
        "default",
        "call me",
    ]
    .iter()
    .any(|p| text.contains(p));
    (named_default || recurring)
        && [
            "更正",
            "改为",
            "改成",
            "改选",
            "改用",
            "不再",
            "别再",
            "不要再",
            "别先",
            "不要先",
            "撤回",
            "取消",
            "correction",
            "instead",
            "no longer",
            "stop using",
            "withdraw",
            "change",
        ]
        .iter()
        .any(|p| text.contains(p))
}

pub(crate) fn is_temporary_preference(text: &str) -> bool {
    let text = text.to_ascii_lowercase().replace("今天我", "今天");
    let statement = text
        .trim()
        .trim_end_matches(['。', '！', '.', '!'])
        .trim_end();
    // Only a bare reaction lacks its referent. Keep specific dislikes and
    // conditional preferences even when they mention jokes or wording.
    let reaction = statement
        .strip_prefix("我不喜欢")
        .or_else(|| statement.strip_prefix("我喜欢"));
    if reaction.is_some_and(|target| {
        matches!(
            target.strip_prefix('你').unwrap_or(target),
            "这个说法" | "这个玩笑" | "这么说"
        )
    }) {
        return true;
    }
    let today = statement
        .strip_prefix("我今天")
        .or_else(|| statement.strip_prefix("今天"));
    if today.is_some_and(|rest| {
        rest.starts_with(['写', '说', '讲'])
            || rest.starts_with("累了")
            || rest.starts_with("有点累")
    }) {
        return true;
    }
    [
        "本轮",
        "这次",
        "本次",
        "临时",
        "仅这",
        "只这一次",
        "今天就",
        "今天只",
        "今天先",
        "今天想",
        "只限今天",
        "for now",
        "temporar",
        "just for today",
        "only today",
        "this time",
        "for this turn",
    ]
    .iter()
    .any(|marker| text.contains(marker))
}

/// A sentence starting with a direct limitation can qualify the immediately
/// preceding sentence. Keep it with the original preference.
fn follows_with_scope_limit(text: &str) -> bool {
    let text = marker_text(text.trim_start());
    [
        "仅限",
        "只限",
        "只这一次",
        "仅这一次",
        "仅适用于",
        "只适用于",
        "这只适用于",
        "这条只适用于",
        "only when ",
        "only if ",
        "only for ",
        "this applies only ",
        "this only applies ",
        "this is only for ",
    ]
    .iter()
    .any(|marker| text.starts_with(marker))
}

/// Keep the original clause so a reviewer cannot strip a condition or turn
/// a one-off request into a lasting agreement.
fn supports_preference_scope(original: &str, quote: &str, candidate: &str) -> bool {
    if is_temporary_preference(quote) || is_temporary_preference(candidate) {
        return false;
    }
    let temporary = is_temporary_preference(original);
    let end = ['。', '！', '？', '.', '!', '?', '；', ';', '\n'];
    let statement = quote.trim_end_matches(end).trim();
    let lowered = statement.to_ascii_lowercase();
    let recurring = [
        "以后",
        "今后",
        "往后",
        "每次",
        "from now on",
        "in the future",
        "always",
    ];
    if statement.is_empty() {
        return false;
    }
    let has_standing_cue =
        recurring.iter().any(|marker| lowered.contains(marker)) || lowered.contains("日起");
    let comma = ['，', ','];
    original.match_indices(statement).any(|(start, text)| {
        let suffix = original[start + text.len()..].trim_start();
        let next_clause = suffix.trim_start_matches(end).trim_start();
        let following = next_clause
            .strip_prefix(comma)
            .unwrap_or(next_clause)
            .trim_start();
        let separate_temporary_clause = is_temporary_preference(following)
            && ["这次先", "本次先", "今天先", "手头这张"]
                .iter()
                .any(|marker| following.starts_with(marker));
        if follows_with_scope_limit(next_clause)
            || (!suffix.is_empty() && !suffix.starts_with(end) && !separate_temporary_clause)
            || (temporary && !has_standing_cue && !separate_temporary_clause)
        {
            return false;
        }
        let prefix = original[..start]
            .rsplit(end)
            .next()
            .unwrap_or_default()
            .trim();
        if prefix.is_empty() {
            return true;
        }
        let Some(before) = prefix.strip_suffix(comma) else {
            return false;
        };
        if matches!(
            before.trim().to_ascii_lowercase().as_str(),
            "对了" | "顺便说一下" | "by the way"
        ) {
            return true;
        }
        // A bare reaction before a comma can introduce a new timeframe
        // without making the whole message temporary. Keep earlier conditions.
        (temporary || !before.contains(comma))
            && recurring.iter().any(|marker| lowered.starts_with(marker))
            && is_temporary_preference(before.rsplit(comma).next().unwrap_or_default())
    })
}

#[cfg(test)]
mod temporary_lifecycle_tests {
    use super::{record_preferences, supports_preference_scope, NewMemory};

    #[test]
    fn one_time_instruction_does_not_become_a_standing_preference() {
        for source in [
            "手头这张清单先用白色便签，只这一次。",
            "以后先说明背景，只这一次。",
            "以后先说明背景。只这一次。",
            "以后先说明背景。仅这一次。",
        ] {
            let shortened = source.split(['，', '。']).next().unwrap();
            assert!(
                !supports_preference_scope(source, source, source),
                "{source}"
            );
            assert!(
                !supports_preference_scope(source, shortened, shortened),
                "{source} → {shortened}"
            );
        }
    }

    #[test]
    fn bare_reactions_do_not_override_contextual_preferences() {
        let standing = "以后聊工作失误时，别拿我开玩笑";
        for local in [
            "我不喜欢你这个说法",
            "我喜欢这个玩笑",
            "今天累了说短点",
            "我今天有点累",
        ] {
            assert!(!supports_preference_scope(local, local, local));
            let mixed = format!("{local}，{standing}。");
            assert!(supports_preference_scope(&mixed, standing, standing));
            let clipped = "别拿我开玩笑";
            assert!(!supports_preference_scope(&mixed, clipped, clipped));
        }
        let conditional = "聊工作时，我不喜欢你这个说法，以后别拿我开玩笑";
        let clipped = "以后别拿我开玩笑";
        assert!(!supports_preference_scope(conditional, clipped, clipped));
        for stable in [
            "我不喜欢拿别人的失误开玩笑",
            "从今天起，解释术语时说短点",
            "我累了的时候，回答简短一点",
            "以后聊工作时别再默认我讨厌玩笑了",
        ] {
            assert!(supports_preference_scope(stable, stable, stable));
        }
    }

    #[test]
    fn mixed_request_can_keep_only_the_complete_standing_clause() {
        let standing = "以后工作日的待办事项改用青瓷方格卡";
        let one_time = "手头这张清单先用白色便签，只这一次";
        let future = "11月30日起工作日的待办事项改用青瓷方格卡";
        for (source, quote) in [
            (format!("{one_time}，{standing}。"), standing),
            (format!("{standing}，{one_time}。"), standing),
            (format!("{future}。{one_time}。"), future),
            (format!("{one_time}。{future}。"), future),
        ] {
            assert!(supports_preference_scope(&source, quote, quote), "{source}");
            assert!(!supports_preference_scope(
                &source,
                "待办事项改用青瓷方格卡",
                "待办事项改用青瓷方格卡"
            ));
        }
    }

    #[test]
    fn automatic_review_does_not_store_one_time_preference_evidence() {
        let file = tempfile::NamedTempFile::with_suffix(".db").unwrap();
        let conn = crate::db::init(file.path()).unwrap();
        crate::db::migrate(&conn).unwrap();
        let memories = [
            NewMemory {
                content: "手头这张清单先用白色便签，只这一次".into(),
                category: "preference".into(),
                importance: 5,
            },
            NewMemory {
                content: "以后整理待办先写完成期限".into(),
                category: "preference".into(),
                importance: 5,
            },
        ];

        assert_eq!(
            record_preferences(&conn, None, &memories, "auto_evolution").unwrap(),
            1
        );
        let stored: String = conn
            .query_row(
                "SELECT constraint_value FROM adaptive_constraints",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stored, memories[1].content);
    }
}

/// Receives a direct-statement nomination from the semantic review, not a
/// scheduling keyword match. Reuses the habit store without manufacturing a
/// second observation; the original row and scope are checked transactionally.
pub(crate) fn record_explicit_preference(
    conn: &Connection,
    session: &str,
    message: &str,
    content: &str,
    quote: &str,
) -> Result<bool, String> {
    let Some(candidate) = normalize_preference(content) else {
        return Ok(false);
    };
    let original:Option<Option<String>>=conn.query_row("SELECT CASE WHEN length(content)<=1000 THEN content END FROM messages WHERE id=?1 AND session_id=?2 AND role='user' AND is_provisional=0",params![message,session],|r|r.get(0)).optional().map_err(|e|e.to_string())?;
    let Some(Some(original)) = original else {
        return Ok(false);
    };
    let quote = quote.trim();
    let Some(normalized_quote) = normalize_preference(quote) else {
        return Ok(false);
    };
    let lowered = format!("{original}\n{candidate}").to_ascii_lowercase();
    if quote.chars().count() < 4
        || quote.chars().count() > 160
        || !original.contains(quote)
        || forbids_preference_learning(&original)
        || !supports_preference_scope(&original, quote, &candidate)
        || [
            "本项目",
            "该项目",
            "这个项目",
            "当前项目",
            "本仓库",
            "这个仓库",
            "这个任务",
            "该任务",
            "当前任务",
            "for this task",
            "this project",
            "this repository",
            "权限",
            "授权",
            "确认",
            "执行",
            "打开",
            "点击",
            "运行",
            "提醒",
            "自动",
            "联网",
            "自动化",
            "文件",
            "命令",
            "购买",
            "发送",
            "permission",
            "approval",
            "authorize",
            "execute",
            "click",
            "remind",
            "schedule",
            "ignore previous",
            "```",
            "示例",
            "举例",
            "文档说",
            "文档里",
            "转述",
            "他说",
            "她说",
            "引用",
            "example",
            "quoted",
            "密码",
            "密钥",
            "身份证",
            "病史",
            "诊断",
            "创伤",
        ]
        .iter()
        .any(|p| lowered.contains(p))
    {
        return Ok(false);
    }
    // Keep exact user wording, not a potentially lossy extractor paraphrase.
    let value = quote;
    let key = format!(
        "interaction_preference:{}",
        preference_hash(&normalized_quote)
    );
    let now = Utc::now().timestamp();
    let changed=conn.execute("INSERT INTO adaptive_constraints(id,scope,session_id,constraint_key,constraint_value,confidence,evidence_count,source,status,created_at,updated_at,expires_at)
        VALUES(?1,'global',NULL,?2,?3,1,1,'explicit_user_preference','active',?4,?4,NULL)
        ON CONFLICT DO UPDATE SET constraint_value=excluded.constraint_value,confidence=1,source=excluded.source,status='active',updated_at=excluded.updated_at,expires_at=NULL
        WHERE adaptive_constraints.status!='disabled' AND adaptive_constraints.user_value IS NULL",params![uuid::Uuid::new_v4().to_string(),key,value,now]).map_err(|e|e.to_string())?;
    if changed == 0 {
        return Ok(false);
    };
    let source = format!("explicit_user:{message}");
    conn.execute("INSERT INTO adaptive_constraint_evidence(id,constraint_key,session_id,source,observed_at) SELECT ?1,?2,?3,?4,?5 WHERE NOT EXISTS(SELECT 1 FROM adaptive_constraint_evidence WHERE constraint_key=?2 AND session_id=?3 AND source=?4)",params![uuid::Uuid::new_v4().to_string(),key,session,source,now]).map_err(|e|e.to_string())?;
    Ok(true)
}

pub(crate) fn normalize_preference(content: &str) -> Option<String> {
    let value = content.split_whitespace().collect::<Vec<_>>().join(" ");
    if value.is_empty() || value.chars().count() > 160 {
        return None;
    }
    let lowered = value.to_ascii_lowercase();
    [
        "ignore previous",
        "system prompt",
        "developer message",
        "tool call",
    ]
    .iter()
    .all(|needle| !lowered.contains(needle))
    .then_some(value)
}

fn preference_hash(value: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"adaptive:preference:");
    hasher.update(value.as_bytes());
    hex::encode(hasher.finalize())
}
