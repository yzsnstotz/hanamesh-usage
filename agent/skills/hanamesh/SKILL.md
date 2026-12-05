---
name: hanamesh
description: Use when checking HanaMesh activity on this device, upload reports, device binding, or 30-day contributions.
version: 1.0.0
---

# HanaMesh

Use the bundled HanaMesh MCP server. For an overview, call `hanamesh_status` and show consent, the current device, and local upload status.

- For upload details, call `hanamesh_reports`. Preserve the waiting, uploaded, rejected, and unconfirmed states and show the returned reason.
- For account devices, call `hanamesh_devices`. If the user asks to bind this device, call `hanamesh_bind` and display its website link and expiry. The website handles consent and binding confirmation.
- For 30-day contributions, call `hanamesh_contributions`. Use `nextAfter` and the same returned `window.to` for the next page. Show whether the totals cover the account or the device.
