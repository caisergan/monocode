//! Antigravity's `ask_question` tool arrives as an ACP form elicitation
//! (`elicitation/create` with `mode: "form"`). Each question is a `q{n}`
//! property (optionally paired with a `q{n}_other` free-text sibling) and
//! choices use JSON Schema `oneOf` (single-select) or `items.anyOf`
//! (multi-select) with `const` option IDs and `title` labels.
use serde_json::{json, Map, Value};
use std::collections::HashSet;

/// Parses an Antigravity `elicitation/create` params payload into the shared
/// question contract expected by `provider::questions`. Non-form requests or
/// forms without valid properties return `{"questions": []}` so the caller
/// declines immediately without emitting a question modal.
pub(super) fn elicitation_question(params: &Value) -> Value {
    if params["mode"].as_str() != Some("form") {
        return json!({"questions": []});
    }
    let Some(properties) = params["requestedSchema"]["properties"].as_object() else {
        return json!({"questions": []});
    };

    let mut numbered: Vec<(u64, &str)> = Vec::new();
    let mut extras: Vec<&str> = Vec::new();
    for (key, value) in properties {
        if !is_question_prop(value) {
            continue;
        }
        if key.strip_suffix("_other").is_some_and(|base| {
            !base.is_empty()
                && properties.get(base).is_some_and(is_question_prop)
                && is_other_prop(value)
        }) {
            continue;
        }
        if let Some(index) = question_index(key) {
            numbered.push((index, key.as_str()));
        } else {
            extras.push(key.as_str());
        }
    }
    numbered.sort_by_key(|(index, _)| *index);
    extras.sort_unstable();

    let ordered_keys: Vec<&str> = numbered
        .into_iter()
        .map(|(_, key)| key)
        .chain(extras)
        .collect();
    if ordered_keys.is_empty() {
        return json!({"questions": []});
    }

    let message = params["message"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let single_question = ordered_keys.len() == 1;
    let mut questions = Vec::with_capacity(ordered_keys.len());
    let mut other_keys = Map::new();

    for key in ordered_keys {
        let prop = &properties[key];
        let multiple = prop["type"].as_str() == Some("array");
        let options = if multiple {
            extract_options(&prop["items"], "anyOf", "oneOf")
        } else {
            extract_options(prop, "oneOf", "anyOf")
        };
        let other_key = format!("{key}_other");
        let has_other = properties.get(&other_key).is_some_and(is_other_prop);
        let allow_custom = has_other || options.is_empty();
        if has_other {
            other_keys.insert(key.to_owned(), Value::String(other_key));
        }
        let prompt = prop["title"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                prop["description"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .or_else(|| single_question.then_some(message).flatten())
            .unwrap_or(key);
        questions.push(json!({
            "id": key,
            "question": prompt,
            "options": options,
            "multiSelect": multiple,
            "allowCustom": allow_custom,
        }));
    }

    let mut parsed = json!({
        "questions": questions,
        "otherKeys": Value::Object(other_keys),
    });
    if let Some(title) = message {
        parsed["title"] = Value::String(title.to_owned());
    }
    parsed
}

fn is_question_prop(value: &Value) -> bool {
    value.is_object()
        && matches!(
            value.get("type").and_then(Value::as_str),
            Some("string" | "array")
        )
}

fn is_other_prop(value: &Value) -> bool {
    value.is_object()
        && matches!(
            value.get("type").and_then(Value::as_str),
            None | Some("string")
        )
}

fn question_index(key: &str) -> Option<u64> {
    let digits = key.strip_prefix('q')?;
    if digits.is_empty() || digits.starts_with('0') || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse::<u64>().ok().filter(|&n| n >= 1)
}

fn extract_options(container: &Value, primary: &str, secondary: &str) -> Vec<Value> {
    for field in [primary, secondary] {
        if let Some(entries) = container.get(field).and_then(Value::as_array) {
            let parsed = parse_choice_entries(entries);
            if !parsed.is_empty() {
                return parsed;
            }
        }
    }
    if let Some(entries) = container.get("enum").and_then(Value::as_array) {
        let mut seen = HashSet::new();
        return entries
            .iter()
            .filter_map(Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .filter(|value| seen.insert(*value))
            .map(|value| json!({"id": value, "label": value.trim()}))
            .collect();
    }
    Vec::new()
}

fn parse_choice_entries(entries: &[Value]) -> Vec<Value> {
    let mut seen = HashSet::new();
    entries
        .iter()
        .filter_map(|entry| {
            if let Some(value) = entry.as_str().filter(|s| !s.trim().is_empty()) {
                if !seen.insert(value) {
                    return None;
                }
                return Some(json!({"id": value, "label": value.trim()}));
            }
            let const_val = entry.get("const").and_then(Value::as_str)?;
            if const_val.trim().is_empty() || !seen.insert(const_val) {
                return None;
            }
            let label = entry
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| const_val.trim());
            let mut option = json!({"id": const_val, "label": label});
            if let Some(description) = entry
                .get("description")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                option["description"] = Value::String(description.to_owned());
            }
            Some(option)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_single_and_multi_select_with_other_siblings_and_numeric_order() {
        let mut properties = Map::new();
        for n in 1..=11 {
            properties.insert(
                format!("q{n}"),
                json!({
                    "type": "string",
                    "title": format!("Question {n}?"),
                    "oneOf": [
                        {"const": "1", "title": format!("Option {n}A")},
                        {"const": "2", "title": format!("Option {n}B")}
                    ]
                }),
            );
            properties.insert(
                format!("q{n}_other"),
                json!({
                    "type": "string",
                    "title": "Other",
                    "description": format!("Optional free-form answer to: Question {n}?")
                }),
            );
        }
        properties.insert(
            "q2".into(),
            json!({
                "type": "array",
                "title": "Pick fruits",
                "items": {
                    "anyOf": [
                        {"const": "1", "title": "Apple", "description": "Crisp"},
                        {"const": "2", "title": "Banana"}
                    ]
                }
            }),
        );
        properties.insert(
            "notes".into(),
            json!({"type": "string", "description": "Extra notes"}),
        );
        properties.insert(
            "alpha".into(),
            json!({
                "type": "string",
                "title": "Alpha",
                "oneOf": [{"const": "a", "title": "A"}]
            }),
        );

        let parsed = elicitation_question(&json!({
            "sessionId": "s",
            "toolCallId": "call_1",
            "mode": "form",
            "message": "The agent has questions.",
            "requestedSchema": {
                "type": "object",
                "properties": properties
            }
        }));

        assert_eq!(parsed["title"], "The agent has questions.");
        let questions = parsed["questions"].as_array().unwrap();
        let ids: Vec<&str> = questions
            .iter()
            .map(|q| q["id"].as_str().unwrap())
            .collect();
        assert_eq!(
            ids,
            vec![
                "q1", "q2", "q3", "q4", "q5", "q6", "q7", "q8", "q9", "q10", "q11", "alpha",
                "notes"
            ]
        );
        assert_eq!(questions[0]["multiSelect"], false);
        assert_eq!(questions[0]["allowCustom"], true);
        assert_eq!(questions[1]["multiSelect"], true);
        assert_eq!(questions[1]["allowCustom"], true);
        assert_eq!(questions[1]["options"][0]["id"], "1");
        assert_eq!(questions[1]["options"][0]["label"], "Apple");
        assert_eq!(questions[1]["options"][0]["description"], "Crisp");
        // Non-q{n} with options and no sibling `_other` disallows custom input.
        assert_eq!(questions[11]["id"], "alpha");
        assert_eq!(questions[11]["allowCustom"], false);
        // Pure free-form without sibling `_other` still allows custom input.
        assert_eq!(questions[12]["id"], "notes");
        assert_eq!(questions[12]["question"], "Extra notes");
        assert_eq!(questions[12]["allowCustom"], true);
        assert_eq!(parsed["otherKeys"]["q1"], "q1_other");
        assert_eq!(parsed["otherKeys"]["q10"], "q10_other");
        assert!(parsed["otherKeys"].get("alpha").is_none());
    }

    #[test]
    fn prompt_and_option_fallbacks_handle_single_vs_multi_questions() {
        // Single question falls back to `params.message` when title & description are absent,
        // and supports `anyOf` / `enum` / `items.oneOf` / `items.enum` fallbacks.
        let single = elicitation_question(&json!({
            "mode": "form",
            "message": "  Choose a color  ",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "q1": {
                        "type": "string",
                        "title": "   ",
                        "anyOf": [
                            {"const": "1", "title": "Blue"},
                            {"const": "2"}
                        ]
                    }
                }
            }
        }));
        let q1 = &single["questions"][0];
        assert_eq!(q1["question"], "Choose a color");
        assert_eq!(q1["allowCustom"], false);
        assert_eq!(
            q1["options"],
            json!([{"id": "1", "label": "Blue"}, {"id": "2", "label": "2"}])
        );

        // Multi-question does NOT fall back to `params.message`; it falls back to key.
        let multi = elicitation_question(&json!({
            "mode": "form",
            "message": "The agent has 2 questions.",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "q1": {
                        "type": "string",
                        "enum": ["Red", "Green"]
                    },
                    "q2": {
                        "type": "array",
                        "items": {
                            "oneOf": [
                                {"const": "x", "title": "Choice X"},
                                {"const": "y"}
                            ]
                        }
                    },
                    "q3": {
                        "type": "array",
                        "items": {
                            "enum": ["X", "Y"]
                        }
                    }
                }
            }
        }));
        assert_eq!(multi["questions"][0]["question"], "q1");
        assert_eq!(
            multi["questions"][0]["options"],
            json!([{"id": "Red", "label": "Red"}, {"id": "Green", "label": "Green"}])
        );
        assert_eq!(multi["questions"][1]["question"], "q2");
        assert_eq!(multi["questions"][1]["multiSelect"], true);
        assert_eq!(
            multi["questions"][1]["options"],
            json!([{"id": "x", "label": "Choice X"}, {"id": "y", "label": "y"}])
        );
        assert_eq!(multi["questions"][2]["question"], "q3");
        assert_eq!(multi["questions"][2]["multiSelect"], true);
        assert_eq!(
            multi["questions"][2]["options"],
            json!([{"id": "X", "label": "X"}, {"id": "Y", "label": "Y"}])
        );
    }

    #[test]
    fn rejects_non_form_mode_or_missing_properties() {
        for params in [
            json!({"mode": "url", "url": "https://example.com"}),
            json!({"mode": "form", "requestedSchema": {}}),
            json!({"mode": "form", "requestedSchema": {"type": "object", "properties": {}}}),
            json!({"requestedSchema": {"type": "object", "properties": {"q1": {"type": "string"}}}}),
        ] {
            assert_eq!(elicitation_question(&params), json!({"questions": []}));
        }
    }

    #[test]
    fn ignores_unsupported_types_and_validates_other_pairing() {
        // Form containing only unsupported property types declines (`{"questions": []}`).
        let unsupported_only = elicitation_question(&json!({
            "mode": "form",
            "message": "Unsupported fields",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "q1": {"type": "boolean", "title": "Confirm?"},
                    "q2": {"type": "integer", "title": "Count?"},
                    "q3": {"type": "number", "title": "Ratio?"},
                    "q4": {"type": "object", "title": "Nested?"}
                }
            }
        }));
        assert_eq!(unsupported_only, json!({"questions": []}));

        // Mixed valid + unsupported types, non-string `_other`, untyped `_other`, and orphan `_other`.
        let parsed = elicitation_question(&json!({
            "mode": "form",
            "message": "Mixed schema",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "q1": {
                        "type": "string",
                        "title": "Pick one",
                        "oneOf": [{"const": "1", "title": "Yes"}]
                    },
                    "q1_other": {
                        "type": "boolean",
                        "title": "Not a string sibling"
                    },
                    "q2": {
                        "type": "string",
                        "title": "Pick with untyped other",
                        "oneOf": [{"const": "1", "title": "A"}]
                    },
                    "q2_other": {
                        "title": "Untyped write-in"
                    },
                    "flag": {"type": "boolean", "title": "Ignored bool"},
                    "count": {"type": "integer", "title": "Ignored int"},
                    "ratio": {"type": "number", "title": "Ignored num"},
                    "meta": {"type": "object", "title": "Ignored obj"},
                    "foo_other": {
                        "type": "string",
                        "title": "Orphan write-in"
                    },
                    "flag_other": {
                        "type": "string",
                        "title": "Orphan because base is boolean"
                    }
                }
            }
        }));

        let questions = parsed["questions"].as_array().unwrap();
        let ids: Vec<&str> = questions
            .iter()
            .map(|q| q["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["q1", "q2", "flag_other", "foo_other"]);

        // Non-string `q1_other` is NOT paired as a write-in sibling.
        assert_eq!(questions[0]["id"], "q1");
        assert_eq!(questions[0]["allowCustom"], false);
        assert!(parsed["otherKeys"].get("q1").is_none());

        // Untyped `q2_other` IS paired as a write-in sibling.
        assert_eq!(questions[1]["id"], "q2");
        assert_eq!(questions[1]["allowCustom"], true);
        assert_eq!(parsed["otherKeys"]["q2"], "q2_other");

        // Orphan `_other` string properties remain standalone free-form questions.
        assert_eq!(questions[2]["id"], "flag_other");
        assert_eq!(questions[2]["question"], "Orphan because base is boolean");
        assert_eq!(questions[2]["allowCustom"], true);
        assert_eq!(questions[3]["id"], "foo_other");
        assert_eq!(questions[3]["question"], "Orphan write-in");
        assert_eq!(questions[3]["allowCustom"], true);
    }

    #[test]
    fn deduplicates_option_ids_keeping_first_entry() {
        let parsed = elicitation_question(&json!({
            "mode": "form",
            "message": "Duplicate choices",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "q1": {
                        "type": "string",
                        "title": "OneOf duplicates",
                        "oneOf": [
                            {"const": "1", "title": "First"},
                            {"const": "1", "title": "Duplicate First"},
                            {"const": "2", "title": "Second"},
                            "2"
                        ]
                    },
                    "q2": {
                        "type": "string",
                        "title": "Enum duplicates",
                        "enum": ["Red", "Green", "Red", "Blue", "Green"]
                    },
                    "q3": {
                        "type": "array",
                        "title": "Items anyOf duplicates",
                        "items": {
                            "anyOf": [
                                {"const": "a", "title": "Alpha"},
                                {"const": "b", "title": "Beta"},
                                {"const": "a", "title": "Alpha Again"}
                            ]
                        }
                    }
                }
            }
        }));

        let questions = parsed["questions"].as_array().unwrap();
        assert_eq!(
            questions[0]["options"],
            json!([
                {"id": "1", "label": "First"},
                {"id": "2", "label": "Second"}
            ])
        );
        assert_eq!(
            questions[1]["options"],
            json!([
                {"id": "Red", "label": "Red"},
                {"id": "Green", "label": "Green"},
                {"id": "Blue", "label": "Blue"}
            ])
        );
        assert_eq!(
            questions[2]["options"],
            json!([
                {"id": "a", "label": "Alpha"},
                {"id": "b", "label": "Beta"}
            ])
        );
    }
}
