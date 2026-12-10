# Context Handoff Plugin Rules

- Whenever a system message prefixed with `[Context Handoff Monitor]` reports that the conversation context has crossed the configured threshold, invoke the `context-handoff` MCP tool `show_handoff_prompt` (passing `conversationId` and `triggerReason: "threshold_reached"`) so the user sees the interactive handoff decision card with buttons.
- Whenever a system message prefixed with `[Context Handoff Monitor]` reports `silent_compaction_detected` (background silent compaction), immediately invoke the `context-handoff` MCP tool `show_handoff_prompt` (passing `conversationId` and `triggerReason: "silent_compaction_detected"`) so the user sees the silent compaction alert, `/rewind` recovery advice, and the 1-click adaptive threshold button.
- Never spawn a new handoff conversation without the user clicking the confirmation button or explicitly requesting a handoff.
- When the user clicks the confirmation button or asks to hand off to a fresh window, follow the `handoff` skill to write a structured handoff document, save it via `save_handoff_doc`, and launch the fresh window via `spawn-window.mjs`.
