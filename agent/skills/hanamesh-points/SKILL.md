---
name: hanamesh-points
description: Use when the user asks how many HanaMesh points they have or which plugins earned points.
version: 1.0.0
---

# HanaMesh points

Call `hanamesh_points`. Show total points, pending points, the per-plugin breakdown, and recent credits. Include compute and pending compute points when reported. Use `recent.nextAfter` if the user asks for more credits.

Use the amounts from Custody. Present unavailable fields and their reason as unavailable. Points and usage events have separate states.
