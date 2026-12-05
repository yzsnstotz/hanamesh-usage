# HanaMesh client pages (CL1)

The HanaMesh Usage tab renders the Usage-owned records component. No new recording, upload, economic or storage protocol is introduced. Filters apply only to the currently returned local page and never synthesize events or write state. The withheld state shows an empty card. Unknown remote counts keep their unavailable state.

The immediate Usage observer still injects only framework services. A child `ctx.inject(['layout'])` scope contributes `main` **key** `hanamesh-usage` and `sidebar.panellist` **id** `hanamesh-usage`, order 12. Layout navigation never changes the Session. The consent button selects Core's public `hanamesh-account` main key; if Core is absent, the page reports that fact and directs the person to Core settings. Losing layout never blocks the original Usage observer or settings section. Slot and feature lifetimes remain Cordis-owned.

Presentation uses scoped CSS consuming host theme tokens; it does not replace the sidebar/root/conversation or set global appearance preferences. The activity glyph is the exact supplied DS1 `design/usage.html` Lucide activity asset. No icon runtime or remote font/image dependency is added. The page reuses the host light/dark palette.

Source tests and hook fixtures do not establish real DSH loading, screenshots or pixel fidelity. Those require the isolated real-host gate recorded in CL1 delivery.

### CLX1 upload and contribution views

The Usage tab shows the current upload state and its reason when paused,
then four local totals. Rejected count guidance and the original record list
use native details controls; the record filters and per-event dispositions
remain available when the list is expanded. Only the time and action columns
of the local record table use no-wrap formatting.

`GET /api/hanamesh/usage/panel/contributions[?cursor=…]` is an authenticated
local read. Usage signs `GET /v1/usage/me/contributions` through Core and
displays the four action counts and device count from server rows. It reads
30 completed UTC days to match the source's whole-day rollup semantics, 100
plugins per page, with the same window retained in a continuation. When
authorized, the matching server version aggregates a linked account's
devices. Unbound devices see their own contributions. Local records and
the separate device-specific raw record read retain their existing scope.
Unavailable data is represented by a null response. An in-flight read is also
discarded if consent, the active server or the device no longer matches the
request, or if the request is canceled.
