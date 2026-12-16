---
name: hanamesh
description: Use when checking HanaMesh activity on this device, upload reports, device binding, or 30-day contributions.
version: 1.1.1
---

# HanaMesh

Use the bundled HanaMesh MCP server. For an overview, call `hanamesh_status` and show consent, the current device, and local upload status.

- For upload details, call `hanamesh_reports`. Preserve the waiting, uploaded, rejected, and unconfirmed states and show the returned reason.
- For account devices, call `hanamesh_devices`. If the user asks to bind this device, call `hanamesh_bind` and display its website link and expiry. The website handles consent and binding confirmation. After an unlink the same call starts over with a new consent and never uploads earlier records, so call it only when the user asks to bind again.
- To unlink this device, first ask the user to confirm that local collection will stop and the device credential shared by local HanaMesh hosts will be removed. Use the current device ID from `hanamesh_devices` or `hanamesh_status`. Pass that ID and `confirm: true` to `hanamesh_unbind` only after confirmation. Show the returned local state, and display the Account and Devices link when the tool returns it. If withdrawal is pending, use `hanamesh_status` when the user next checks progress and show the link from the completed local unlink. The website device page continues to show this device and its usage withdrawal status.
- For 30-day contributions, call `hanamesh_contributions`. Use `nextAfter` and the same returned `window.to` for the next page. Show whether the totals cover the account or the device.
