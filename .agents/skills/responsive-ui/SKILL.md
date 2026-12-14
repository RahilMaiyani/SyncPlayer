---
name: responsive-ui
description: Review or redesign SyncPlayer host and client interfaces for laptop and mobile use.
---

# Responsive SyncPlayer UI

The host dashboard is a monitoring/control tool; the client page is a focused playback surface. Keep both legible, calm, and fast to scan. Use shared design tokens and semantic controls rather than inline visual effects.

Check narrow phone widths and wide desktop layouts. Avoid page-level horizontal overflow; allow dense device diagnostics to scroll within their own region or reflow. Ensure controls have practical touch sizes, long track/session/device text wraps or truncates safely, keyboard focus is visible, and status is communicated with text as well as color. Respect reduced-motion preferences and avoid remote font dependencies when a system font is sufficient.
