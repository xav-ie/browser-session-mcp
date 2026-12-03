//! The tool reference agent docs carry, rendered from the tools' own
//! definitions so it can't drift from them: each tool's call shape, its
//! first sentence, and its parameters.
//!
//! `plugin/agents/tool-reference.md` is this rendering, checked in, and the
//! agent doc carries it between [`START`] and [`END`]. A test in server.rs
//! fails when either is stale; `UPDATE_AGENT_DOC=1 cargo test agent_doc`
//! writes them. Other copies of the agent doc (dots) splice the same file.
use rmcp::model::Tool;
use serde_json::Value;

/// The markers around the generated part of an agent doc.
pub const START: &str =
    "<!-- tools:start (generated from the tool definitions; see src/agent_doc.rs) -->";
pub const END: &str = "<!-- tools:end -->";

/// The reference for `tools`, in their order.
pub fn render(tools: &[Tool]) -> String {
    let mut out = String::from("## Tool reference\n\n");
    for t in tools {
        let schema = &t.input_schema;
        let props = schema
            .get("properties")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let required: Vec<&str> = schema
            .get("required")
            .and_then(Value::as_array)
            .map(|r| r.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        let mut keys: Vec<&String> = props.keys().collect();
        // Required first, then the rest, each alphabetically.
        keys.sort_by_key(|k| (!required.contains(&k.as_str()), k.as_str().to_string()));
        let args = keys
            .iter()
            .map(|k| {
                if required.contains(&k.as_str()) {
                    k.to_string()
                } else {
                    format!("{k}?")
                }
            })
            .collect::<Vec<_>>()
            .join(", ");
        let call = if args.is_empty() {
            format!("{}()", t.name)
        } else {
            format!("{}({{ {args} }})", t.name)
        };
        out.push_str(&format!("### `{}`\n\n`{call}`\n\n", t.name));
        let desc = t.description.as_deref().unwrap_or_default();
        out.push_str(&first_sentence(desc));
        out.push_str("\n\n");
        for k in keys {
            let p = &props[k.as_str()];
            let about = p.get("description").and_then(Value::as_str).unwrap_or("");
            out.push_str(&format!(
                "- `{k}` ({}): {}\n",
                type_of(p),
                first_sentence(about)
            ));
        }
        if !props.is_empty() {
            out.push('\n');
        }
    }
    out.trim_end().to_string() + "\n"
}

/// `doc` with its generated part replaced by `reference`, or `None` when
/// it has no markers.
pub fn splice(doc: &str, reference: &str) -> Option<String> {
    let start = doc.find(START)?;
    let end = doc[start..].find(END)? + start;
    Some(format!(
        "{}{START}\n\n{}\n{}",
        &doc[..start],
        reference.trim_end(),
        &doc[end..]
    ))
}

/// A parameter's type as a short phrase: its enum values, or its JSON type.
fn type_of(p: &Value) -> String {
    if let Some(e) = p.get("enum").and_then(Value::as_array) {
        return e
            .iter()
            .map(|v| v.to_string())
            .collect::<Vec<_>>()
            .join(" | ");
    }
    match p.get("type") {
        Some(Value::String(t)) if t == "array" => {
            let item = p.get("items").map(type_of).unwrap_or_else(|| "any".into());
            format!("{item}[]")
        }
        Some(Value::String(t)) => t.clone(),
        Some(Value::Array(ts)) => ts
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" | "),
        _ if p.get("anyOf").is_some() || p.get("oneOf").is_some() => "one of several".into(),
        _ => "any".into(),
    }
}

/// The first sentence of `text`: up to the first ". " (or the end), kept
/// whole when it is short anyway.
fn first_sentence(text: &str) -> String {
    let text = text.trim();
    let mut end = text.len();
    let bytes = text.as_bytes();
    for (i, _) in text.match_indices(". ") {
        // Not after an abbreviation such as "e.g." or "i.e.".
        let before = &text[..i];
        if before.ends_with("e.g") || before.ends_with("i.e") || before.ends_with("etc") {
            continue;
        }
        if i > 0 && bytes[i - 1].is_ascii_digit() {
            continue;
        }
        end = i + 1;
        break;
    }
    text[..end].trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_sentences() {
        assert_eq!(first_sentence("Load a page. Then more."), "Load a page.");
        assert_eq!(
            first_sentence("Pick one, e.g. a button. Rest."),
            "Pick one, e.g. a button."
        );
        assert_eq!(first_sentence("No full stop"), "No full stop");
    }

    #[test]
    fn splices_between_markers() {
        let doc = format!("intro\n{START}\nold\n{END}\noutro\n");
        let out = splice(&doc, "new\n").unwrap();
        assert_eq!(out, format!("intro\n{START}\n\nnew\n{END}\noutro\n"));
        assert!(splice("no markers", "x").is_none());
    }
}
