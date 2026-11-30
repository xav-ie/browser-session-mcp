//! The `configure_session` tool's input: which of a session's settings to
//! change. Parsing validates every field before anything is applied, and
//! errors name the field.
//!
//! A setting is one field here, one line in [`SettingsPatch::parse`] and one
//! field in the tool's output (`SessionSettingsOut` in server.rs).
use anyhow::{Result, anyhow, bail};
use serde_json::{Map, Value};

use crate::emulation::{self, Emulation, InitScript, NetworkConditions};

/// The fields `configure_session` takes besides `sessionId`.
pub const FIELDS: &[&str] = &[
    "stealth",
    "humanize",
    "cpuThrottlingRate",
    "network",
    "addInitScripts",
    "removeInitScripts",
];

/// The settings a `configure_session` call changes; `None` (or empty) leaves
/// a setting as it is.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct SettingsPatch {
    pub stealth: Option<bool>,
    pub humanize: Option<bool>,
    pub cpu_throttling_rate: Option<f64>,
    /// `Some(None)` turns network throttling off.
    pub network: Option<Option<NetworkConditions>>,
    /// Sources of init scripts to add, in order.
    pub add_init_scripts: Vec<String>,
    /// Ids of init scripts to remove.
    pub remove_init_scripts: Vec<String>,
}

impl SettingsPatch {
    /// Read the settings from a call's arguments, rejecting unknown fields.
    pub fn parse(args: &Map<String, Value>) -> Result<Self> {
        let mut patch = Self::default();
        for (key, value) in args {
            match key.as_str() {
                "sessionId" => {}
                "stealth" => patch.stealth = Some(bool_field(key, value)?),
                "humanize" => patch.humanize = Some(bool_field(key, value)?),
                "cpuThrottlingRate" => {
                    patch.cpu_throttling_rate = Some(
                        value
                            .as_f64()
                            .filter(|r| r.is_finite() && (1.0..=100.0).contains(r))
                            .ok_or_else(|| {
                                anyhow!("cpuThrottlingRate must be a number from 1 to 100")
                            })?,
                    )
                }
                "network" => patch.network = Some(emulation::parse_network(value)?),
                "addInitScripts" => patch.add_init_scripts = parse_add(value)?,
                "removeInitScripts" => patch.remove_init_scripts = parse_remove(value)?,
                other => bail!(
                    "unknown field {other:?}; configure_session takes sessionId, {}",
                    FIELDS.join(", ")
                ),
            }
        }
        Ok(patch)
    }

    /// Whether the call only reads the settings.
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    /// Whether the call changes the session record's emulation or init
    /// scripts, which the attach guard applies to every tab.
    pub fn touches_emulation(&self) -> bool {
        self.cpu_throttling_rate.is_some()
            || self.network.is_some()
            || !self.add_init_scripts.is_empty()
            || !self.remove_init_scripts.is_empty()
    }

    /// The names of the emulation fields the call sets, for reporting.
    pub fn emulation_fields(&self) -> Vec<&'static str> {
        let mut fields = Vec::new();
        if self.cpu_throttling_rate.is_some() {
            fields.push("cpuThrottlingRate");
        }
        if self.network.is_some() {
            fields.push("network");
        }
        if !self.add_init_scripts.is_empty() {
            fields.push("addInitScripts");
        }
        if !self.remove_init_scripts.is_empty() {
            fields.push("removeInitScripts");
        }
        fields
    }

    /// Check the removals against the session's current init scripts.
    pub fn check_removals(&self, current: &[InitScript]) -> Result<()> {
        for (i, id) in self.remove_init_scripts.iter().enumerate() {
            if !current.iter().any(|s| &s.id == id) {
                bail!(
                    "removeInitScripts[{i}]: no init script {id:?} in this session; configure_session with only sessionId lists them"
                );
            }
        }
        Ok(())
    }

    /// Apply the emulation fields to a session record's emulation and init
    /// scripts. `new_ids` holds one id per added script.
    pub fn apply_emulation(
        &self,
        em: &mut Option<Emulation>,
        scripts: &mut Vec<InitScript>,
        new_ids: &[String],
    ) {
        if self.cpu_throttling_rate.is_some() || self.network.is_some() {
            let em = em.get_or_insert_with(Emulation::default);
            if let Some(rate) = self.cpu_throttling_rate {
                em.cpu_throttling_rate = rate;
            }
            if let Some(network) = &self.network {
                em.network = network.clone();
            }
        }
        scripts.retain(|s| !self.remove_init_scripts.contains(&s.id));
        for (id, source) in new_ids.iter().zip(&self.add_init_scripts) {
            scripts.push(InitScript {
                id: id.clone(),
                source: source.clone(),
            });
        }
    }
}

fn bool_field(key: &str, value: &Value) -> Result<bool> {
    value
        .as_bool()
        .ok_or_else(|| anyhow!("{key} must be true or false"))
}

fn parse_add(value: &Value) -> Result<Vec<String>> {
    let items = value
        .as_array()
        .ok_or_else(|| anyhow!("addInitScripts must be an array of {{source}}"))?;
    items
        .iter()
        .enumerate()
        .map(|(i, item)| {
            let obj = item
                .as_object()
                .ok_or_else(|| anyhow!("addInitScripts[{i}] must be an object {{source}}"))?;
            if let Some(other) = obj.keys().find(|k| *k != "source") {
                bail!("addInitScripts[{i}]: unknown field {other:?}; it takes source");
            }
            obj.get("source")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .ok_or_else(|| anyhow!("addInitScripts[{i}].source must be a non-empty string"))
        })
        .collect()
}

fn parse_remove(value: &Value) -> Result<Vec<String>> {
    let items = value
        .as_array()
        .ok_or_else(|| anyhow!("removeInitScripts must be an array of init script ids"))?;
    items
        .iter()
        .enumerate()
        .map(|(i, item)| {
            item.as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .ok_or_else(|| anyhow!("removeInitScripts[{i}] must be a non-empty string"))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse(v: Value) -> Result<SettingsPatch> {
        SettingsPatch::parse(v.as_object().unwrap())
    }

    fn err(v: Value) -> String {
        format!("{:#}", parse(v).unwrap_err())
    }

    fn script(id: &str, source: &str) -> InitScript {
        InitScript {
            id: id.into(),
            source: source.into(),
        }
    }

    #[test]
    fn only_a_session_id_reads() {
        let patch = parse(json!({ "sessionId": "ABC" })).unwrap();
        assert!(patch.is_empty());
        assert!(!patch.touches_emulation());
    }

    #[test]
    fn parses_every_field() {
        let patch = parse(json!({
            "sessionId": "ABC",
            "stealth": true,
            "humanize": false,
            "cpuThrottlingRate": 4,
            "network": "slow4g",
            "addInitScripts": [{ "source": "window.a = 1" }],
            "removeInitScripts": ["deadbeef"],
        }))
        .unwrap();
        assert_eq!(patch.stealth, Some(true));
        assert_eq!(patch.humanize, Some(false));
        assert_eq!(patch.cpu_throttling_rate, Some(4.0));
        assert_eq!(patch.network, Some(emulation::preset("slow4g")));
        assert_eq!(patch.add_init_scripts, ["window.a = 1"]);
        assert_eq!(patch.remove_init_scripts, ["deadbeef"]);
        assert!(!patch.is_empty());
        assert_eq!(
            patch.emulation_fields(),
            [
                "cpuThrottlingRate",
                "network",
                "addInitScripts",
                "removeInitScripts"
            ]
        );
    }

    #[test]
    fn stealth_alone_leaves_emulation_alone() {
        let patch = parse(json!({ "sessionId": "ABC", "stealth": false })).unwrap();
        assert_eq!(patch.stealth, Some(false));
        assert!(!patch.touches_emulation());
    }

    #[test]
    fn network_off_clears_throttling() {
        let patch = parse(json!({ "network": "off" })).unwrap();
        assert_eq!(patch.network, Some(None));
        assert!(patch.touches_emulation());
    }

    #[test]
    fn errors_name_the_field() {
        assert!(err(json!({ "enabled": true })).contains("unknown field \"enabled\""));
        assert!(err(json!({ "stealth": "yes" })).contains("stealth must be"));
        assert!(err(json!({ "humanize": 1 })).contains("humanize must be"));
        assert!(err(json!({ "cpuThrottlingRate": 0.5 })).contains("cpuThrottlingRate must be"));
        assert!(err(json!({ "cpuThrottlingRate": 101 })).contains("cpuThrottlingRate must be"));
        assert!(err(json!({ "network": "dialup" })).contains("unknown network preset"));
        assert!(err(json!({ "network": { "latencyMs": 1 } })).contains("network.downloadKbps"));
        assert!(err(json!({ "addInitScripts": "x" })).contains("addInitScripts must be"));
        assert!(
            err(json!({ "addInitScripts": [{ "source": "" }] }))
                .contains("addInitScripts[0].source")
        );
        assert!(
            err(json!({ "addInitScripts": [{ "source": "a" }, { "src": "b" }] }))
                .contains("addInitScripts[1]: unknown field \"src\"")
        );
        assert!(err(json!({ "removeInitScripts": [1] })).contains("removeInitScripts[0]"));
    }

    #[test]
    fn removals_must_exist() {
        let patch = parse(json!({ "removeInitScripts": ["aa", "zz"] })).unwrap();
        let current = [script("aa", "1")];
        let msg = format!("{:#}", patch.check_removals(&current).unwrap_err());
        assert!(msg.starts_with("removeInitScripts[1]"), "{msg}");
        let ok = parse(json!({ "removeInitScripts": ["aa"] })).unwrap();
        ok.check_removals(&current).unwrap();
    }

    #[test]
    fn merge_keeps_what_the_call_leaves_out() {
        let mut em = Some(Emulation {
            cpu_throttling_rate: 6.0,
            network: emulation::preset("slow3g"),
        });
        let mut scripts = vec![script("aa", "1"), script("bb", "2")];
        let patch = parse(json!({
            "network": "fast4g",
            "addInitScripts": [{ "source": "3" }, { "source": "4" }],
            "removeInitScripts": ["aa"],
        }))
        .unwrap();
        patch.apply_emulation(&mut em, &mut scripts, &["cc".into(), "dd".into()]);
        let em = em.unwrap();
        assert_eq!(em.cpu_throttling_rate, 6.0);
        assert_eq!(em.network, emulation::preset("fast4g"));
        assert_eq!(
            scripts,
            [script("bb", "2"), script("cc", "3"), script("dd", "4")]
        );
    }

    #[test]
    fn scripts_alone_leave_a_new_session_unthrottled() {
        let mut em = None;
        let mut scripts = Vec::new();
        let patch = parse(json!({ "addInitScripts": [{ "source": "1" }] })).unwrap();
        patch.apply_emulation(&mut em, &mut scripts, &["aa".into()]);
        assert_eq!(em, None);
        assert_eq!(scripts, [script("aa", "1")]);
    }
}
