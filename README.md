# Discovery Ridge Leaflet Map Runtime

Public browser runtime for the Discovery Ridge lot map. This repository is intended to be served through jsDelivr and must contain only browser-safe files.

## Files

- `drmaps-loader.js` loads Leaflet and the map runtime.
- `runtime/drmaps-runtime.js` renders the SVG in Leaflet and binds CMS lot data.
- `assets/discovery-ridge-2026-lot-map.svg` is the public map artwork.
- `snippets/webflow-install.html` shows the Webflow embed contract.

## Webflow Contract

The browser receives lot data from hidden Webflow CMS JSON rendered on the page. It does not call the Webflow API and must not contain Webflow API tokens.

For 100+ lots, use Webflow's native Collection List pagination on the hidden
Lots JSON list. The runtime automatically follows same-origin Webflow
`.w-pagination-next` links on load, fetches each paginated page as HTML, parses
only `.dr-lot-json` / `.dr-lots-json` script tags, and dedupes lots by `slug` or
`svgId` before binding the SVG. Pagination can be disabled with
`data-load-paginated-lots="false"` on `#dr-lot-map`.

Each public lot JSON object should include:

```json
{
  "name": "Lot name",
  "slug": "lot-slug",
  "svgId": "path123",
  "status": "Developer Inventory",
  "lotNumber": "12",
  "block": "3",
  "width": "44",
  "depth": "115",
  "type": "Walkout",
  "price": "$123,000",
  "builder": "Builder name",
  "imageUrl": "https://example.com/image.jpg",
  "buttonText": "View lot",
  "buttonUrl": "/lots/lot-slug"
}
```

`svgId` must match the SVG element `id` assigned to that lot in Webflow CMS.

## Lot Cards

Hovering or keyboard-focusing a lot shows a read-only preview card beside it. Clicking
(or tapping, or pressing Enter on) a lot pins the full card with the CTA button and a
close button; Escape, the close button, or a click on the map background closes it.
The card is positioned inside the map on whichever side of the lot has room, so the map
itself never moves when a card opens.

## Loading

`drmaps-loader.js` starts the map SVG and the hidden list's second page downloading
immediately, in parallel with Leaflet and the runtime, and shows a "Loading map…" message
in `#dr-lot-map` until the map renders.

The SVG's background `<image>` is a Webflow asset. The runtime loads the smallest of
Webflow's resized copies (`name-p-800.avif`, `name-p-1600.avif`, …) that is sharp at the
current zoom and swaps in a larger copy when the visitor zooms in. If a resized copy is
missing it falls back to the original. Set `data-responsive-background="false"` on
`#dr-lot-map` to always load the original.

## jsDelivr URL

Use `@main` only for staging. Production embeds should point to an immutable version tag after pushing this directory to its own public GitHub repository.

```html
<script src="https://cdn.jsdelivr.net/gh/OpenSailTeam/DR-leaflet@TAG/drmaps-loader.js"></script>
```

Pin `data-svg-url` to the same tag or commit. jsDelivr caches `@main` URLs for only 12
hours and has to resolve the branch on GitHub after that, which adds a slow request to
the first visit; tag and commit URLs are cached permanently.

Staging can use:

```html
<script src="https://cdn.jsdelivr.net/gh/OpenSailTeam/DR-leaflet@main/drmaps-loader.js"></script>
```

## Safety

Before publishing, scan the repo for secrets:

```bash
rg -n "WEBFLOW_API|Bearer|api[_-]?key|token|secret|webhook|zapier" .
```
