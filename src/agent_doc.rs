//! The agent doc's shared parts. The tool reference is rendered from the
//! tools' own definitions so it can't drift from them: each tool's call
//! shape, its first sentence, and its parameters. The guide (the prose on
//! how to work, then that reference) is written once, in the plugin's agent
//! doc, and published for every other copy.
//!
//! `plugin/agents/tool-reference.md` is the rendering, checked in, and the
//! agent doc carries it between [`START`] and [`END`]. Around that, between
//! [`GUIDE_START`] and [`GUIDE_END`], is the guide, published as
//! `plugin/agents/navigator-guide.md`. A test in server.rs fails when any of
//! them is stale; `UPDATE_AGENT_DOC=1 cargo test agent_doc` writes them.
//! Other copies of the agent doc (dots, which reaches the tools through
//! Executor) keep their own frontmatter and a note on how they call the
//! tools, and splice the guide between the same markers.
use rmcp::model::Tool;
use serde_json::Value;

/// The markers around the generated part of an agent doc.
pub const START: &str =
    "<!-- tools:start (generated from the tool definitions; see src/agent_doc.rs) -->";
pub const END: &str = "<!-- tools:end -->";

/// The markers around the guide, the part every copy of the agent doc shares.
pub const GUIDE_START: &str =
    "<!-- guide:start (shared by every copy of this agent doc; see src/agent_doc.rs) -->";
pub const GUIDE_END: &str = "<!-- guide:end -->";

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

/// `doc` with the part between `start` and `end` replaced by `part`, or
/// `None` when it lacks the markers. A blank line sets the part off from
/// each marker, as Markdown formatters (prettier) leave it.
pub fn splice(doc: &str, start: &str, end: &str, part: &str) -> Option<String> {
    let from = doc.find(start)?;
    let to = doc[from..].find(end)? + from;
    Some(format!(
        "{}{start}\n\n{}\n\n{}",
        &doc[..from],
        part.trim_end(),
        &doc[to..]
    ))
}

/// The part of `doc` between `start` and `end`, as [`splice`] writes it, or
/// `None` when it lacks the markers.
pub fn between(doc: &str, start: &str, end: &str) -> Option<String> {
    let from = doc.find(start)? + start.len();
    let to = doc[from..].find(end)? + from;
    Some(doc[from..to].trim().to_string() + "\n")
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
        let out = splice(&doc, START, END, "new\n").unwrap();
        assert_eq!(out, format!("intro\n{START}\n\nnew\n\n{END}\noutro\n"));
        assert!(splice("no markers", START, END, "x").is_none());
    }

    #[test]
    fn reads_between_markers() {
        let doc = format!("{GUIDE_START}\n\nprose\n{START}\n\nref\n\n{END}\n\n{GUIDE_END}\n");
        let guide = between(&doc, GUIDE_START, GUIDE_END).unwrap();
        assert_eq!(guide, format!("prose\n{START}\n\nref\n\n{END}\n"));
        assert_eq!(splice(&doc, GUIDE_START, GUIDE_END, &guide).unwrap(), doc);
        assert!(between("no markers", GUIDE_START, GUIDE_END).is_none());
    }
}
