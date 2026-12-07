# LLM Tester v2.1.0 beta

- **Problem:** Local model endpoints and their response metrics can be difficult to discover and compare.
- **Architecture:** A Manifest V3 extension is designed to scan local endpoints and pass sanitized run metrics to Sentinel+.
- **Verified scope:** The [background bridge](background.js) defines 2 timing and throughput fields: TTFT and TPS; their values depend on a successful run.

> **Source snapshot limitation:** This repository currently lacks the popup and icon files referenced by its manifest, so the checked-in snapshot alone is not a complete loadable extension.

The intended workflow discovers local LLM endpoints and runs a test prompt only after the user selects **Run test prompt**. The checked-in bridge defines a restricted metrics payload for Sentinel+.

Project source is licensed under the [PolyForm Noncommercial License 1.0.0](LICENSE.md).

## Core behavior

- Opens in scanning state.
- Scans common localhost and 127.0.0.1 endpoints by default.
- If a model/server is found, the popup shows the model and server clearly.
- If no endpoint is found, the popup shows **No LLM found** and a small **Refresh** button.
- Prompt entry is hidden until the user clicks **Run test prompt**.
- Enter sends the prompt; Shift+Enter adds a line.
- TPS and TTFT appear only after a prompt run succeeds.
- The last found server/model is persisted locally.
- On reopen, the last found server/model is shown immediately while LLM Tester quietly rescans.
- Custom endpoint entry is hidden behind a small button.
- Advanced diagnostics are hidden until opened and can be hidden again.

## Sentinel+ bridge

Run-complete metrics are sent through one background-owned event:

`LLM_TESTER_RUN_COMPLETE`

Safe payload fields:

- source
- timestamp
- endpoint host / endpoint label
- model name
- provider/backend
- TTFT
- TPS
- total tokens when available or estimated
- duration
- success/failure status
- sanitized error on failure

The bridge does **not** send raw prompt text, raw response text, user documents, files, secrets, or local paths.

## Files in this snapshot

- [manifest.json](manifest.json)
- [background.js](background.js)
