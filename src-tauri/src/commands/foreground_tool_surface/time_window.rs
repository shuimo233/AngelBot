//! Same-day wall-clock arithmetic, with no date inference or scheduling.
use crate::agent::tool::{Tool, ToolCategory, ToolHandler, ToolResult};
use crate::agent::ToolRegistry;
use chrono::{NaiveTime, Timelike};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};

const NAME: &str = "calculate_time_window";
const MAX_SEGMENTS: usize = 16;

pub(super) fn register(registry: &mut ToolRegistry) {
    registry.register(
        Tool::new(NAME,
            "同日时段计算。start、end 是原始起止时间 HH:MM（24小时）。minutes 按先后列每段，正整数为固定分钟，0 为待分配活动，至少一个 0，多个 0 平分剩余时间。",
            json!({"type":"object","additionalProperties":false,"properties":{
                "start":{"type":"string"},"end":{"type":"string"},
                "minutes":{"type":"array","minItems":1,"maxItems":MAX_SEGMENTS,"items":{"type":"integer","minimum":0,"maximum":1439}}
            },"required":["start","end","minutes"]}))
            .with_category(ToolCategory::Core)
            .with_read_only_budget_hint(true)
            .with_prompt_snippet("同日安排需扣除耗时或均分时，先调用 calculate_time_window。原时段不预扣，按先后逐段传入，去程、准备、间歇和返程各计一次，待分配的每段填 0（至少一个）。按返回的起止和净时长答复或写入，不再扣减。"),
        Arc::new(TimeWindow),
    );
}

struct TimeWindow;

impl ToolHandler for TimeWindow {
    fn name(&self) -> &str {
        NAME
    }

    fn execute(&self, args: &Value, _: &Path) -> ToolResult {
        match calculate(args) {
            Ok(result) => ToolResult::success(NAME, result.to_string()),
            Err(error) => ToolResult::error(NAME, error),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Window<'a> {
    start: &'a str,
    end: &'a str,
    minutes: Vec<u16>,
}

fn clock(minutes: u32) -> String {
    format!("{:02}:{:02}", minutes / 60, minutes % 60)
}

fn parse_clock(input: &str) -> Result<u32, &'static str> {
    NaiveTime::parse_from_str(input, "%H:%M")
        .map(|t| t.hour() * 60 + t.minute())
        .ok()
        .filter(|&minutes| clock(minutes) == input)
        .ok_or("时间必须使用 00:00 至 23:59 的 HH:MM 格式")
}

fn timestamp(seconds: u32) -> String {
    let time = clock(seconds / 60);
    match seconds % 60 {
        0 => time,
        rest => format!("{time}:{rest:02}"),
    }
}

fn calculate(args: &Value) -> Result<Value, &'static str> {
    let Window {
        start,
        end,
        minutes,
    } = Window::deserialize(args)
        .map_err(|_| "请提供起止时间和非负整数分钟数组，待分配的时段填 0")?;
    let (start, end) = (parse_clock(start)?, parse_clock(end)?);
    if end <= start {
        return Err("结束时间须晚于同日开始时间，不支持跨日");
    }
    // At most 16 u16 values are summed into u32 before the time-window check.
    if minutes.len() > MAX_SEGMENTS {
        return Err("一个时段最多 16 段");
    }
    let shares = minutes.iter().filter(|&&m| m == 0).count() as u32;
    if shares == 0 {
        return Err("请在每个待分配活动的位置填 0，至少一个");
    }
    let fixed: u32 = minutes.iter().copied().map(u32::from).sum();
    let available = (end - start)
        .checked_sub(fixed)
        .ok_or("固定耗时已超过整个时段，无法安排")?;
    let share_seconds = available * 60 / shares;
    let mut cursor = start * 60;
    let mut segments = Vec::with_capacity(minutes.len());
    for m in minutes {
        let seconds = if m == 0 {
            share_seconds
        } else {
            u32::from(m) * 60
        };
        let mut segment = json!({
            "kind": if m == 0 { "activity" } else { "fixed" },
            "start":timestamp(cursor), "end":timestamp(cursor + seconds), "minutes":seconds / 60
        });
        if seconds % 60 != 0 {
            segment["extra_seconds"] = json!(seconds % 60);
        }
        segments.push(segment);
        cursor += seconds;
    }
    Ok(json!({
        "available_minutes":available, "shares":shares, "segments":segments,
        "unallocated_seconds":end * 60 - cursor
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::ToolCall;

    #[test]
    fn foreground_tool_accounts_for_each_leg_in_chronological_order() {
        let mut registry = ToolRegistry::empty();
        register(&mut registry);
        assert!(!registry.get(NAME).unwrap().requires_confirmation);
        assert_eq!(registry.get_prompt_snippets()[0].0, NAME);
        let call = ToolCall::new(
            NAME.into(),
            json!({"start":"18:30","end":"21:15","minutes":[25,10,0,15,30]}),
        );
        let result = registry.execute(&call, "same-day", Path::new(".")).result;
        assert!(result.success, "{}", result.content);
        let value: Value = serde_json::from_str(&result.content).unwrap();
        assert_eq!(value["available_minutes"], 85);
        assert_eq!(
            value["segments"][2],
            json!({"kind":"activity","start":"19:05","end":"20:30","minutes":85})
        );
        assert_eq!(value["segments"][4]["end"], "21:15");
        registry.unregister(NAME);
        assert!(registry.get_prompt_snippets().is_empty());
        assert!(
            !registry
                .execute(&call, "disabled", Path::new("."))
                .result
                .success
        );
    }

    #[test]
    fn break_stays_between_the_two_reading_sessions() {
        let result =
            calculate(&json!({"start":"13:45","end":"15:00","minutes":[10,0,5,0,10]})).unwrap();
        assert_eq!(result["available_minutes"], 50);
        assert_eq!(result["shares"], 2);
        assert_eq!(
            result["segments"],
            json!([
                {"kind":"fixed","start":"13:45","end":"13:55","minutes":10},
                {"kind":"activity","start":"13:55","end":"14:20","minutes":25},
                {"kind":"fixed","start":"14:20","end":"14:25","minutes":5},
                {"kind":"activity","start":"14:25","end":"14:50","minutes":25},
                {"kind":"fixed","start":"14:50","end":"15:00","minutes":10}
            ])
        );
    }

    #[test]
    fn uses_whole_seconds_and_reports_an_indivisible_remainder() {
        let split = |minutes: Value| {
            calculate(&json!({"start":"00:00","end":"00:01","minutes":minutes})).unwrap()
        };
        assert_eq!(split(json!([1, 0]))["available_minutes"], 0);
        let halves = split(json!([0, 0]));
        assert_eq!(halves["segments"][0]["end"], "00:00:30");
        assert_eq!(halves["segments"][1]["extra_seconds"], 30);
        assert_eq!(halves["unallocated_seconds"], 0);
        let seven = split(json!([0, 0, 0, 0, 0, 0, 0]));
        assert_eq!(seven["segments"][6]["end"], "00:00:56");
        assert_eq!(seven["unallocated_seconds"], 4);
    }

    #[test]
    fn rejects_cross_day_overbooked_ambiguous_and_unbounded_input() {
        for (field, value) in [
            ("end", json!("01:30")),
            ("end", json!("08:00")),
            ("start", json!("8:00")),
            ("end", json!("24:00")),
            ("start", json!("06:60")),
            ("minutes", json!([])),
            ("minutes", json!([10, 5])),
            ("minutes", json!([-1, 0])),
            ("minutes", json!([1.5, 0])),
            ("minutes", json!([u64::MAX, 0])),
            ("minutes", json!(vec![0; MAX_SEGMENTS + 1])),
            ("minutes", json!([56, 0, 5])),
            ("unknown", json!(true)),
        ] {
            let mut args = json!({"start":"08:00","end":"09:00","minutes":[10,0,5]});
            args[field] = value;
            assert!(calculate(&args).is_err(), "{args}");
        }
    }
}
