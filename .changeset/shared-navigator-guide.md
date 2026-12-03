---
default: patch
---

# The navigator agent's guide is published for other copies

The agent doc's prose and tool reference now sit between guide markers and are
published as `plugin/agents/navigator-guide.md`, so a copy of the agent that
reaches the tools another way (through Executor, say) splices the whole guide
instead of copying the prose by hand. The guide also gains what that copy had
learned: opening by name, device presets, act, ask, select_option, the
takeover's `watching` and `expired` fields, and more. A test fails when the
guide is stale.
