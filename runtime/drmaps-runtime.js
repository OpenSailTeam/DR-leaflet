(function () {
  "use strict";

  if (typeof window === "undefined" || typeof document === "undefined") return;

  var runtimeState = (window.__DRMapsRuntimeState = window.__DRMapsRuntimeState || {
    booted: false,
    maps: {},
  });

  var MAP_ID = "dr-lot-map";
  var CONFIG_ID = "dr-map-config";
  var LOTS_DATA_ID = "dr-lots-data";
  var LEGACY_LOT_SELECTOR = ".dr-lot[data-lot-slug]";
  var XLINK_NS = "http://www.w3.org/1999/xlink";
  // Widths of the resized copies Webflow generates for uploaded images.
  var WEBFLOW_IMAGE_WIDTHS = [500, 800, 1080, 1600, 2000, 2600, 3200];

  function bootstrapRuntime() {
    if (runtimeState.booted) return;
    runtimeState.booted = true;

    injectBaseStyles();

    function normalizeQueueJob(job) {
      if (typeof job === "function") {
        return { kind: "function", fn: job };
      }

      if (!job || typeof job !== "object") {
        return { kind: "invalid" };
      }

      var type = String(job.type || "").trim();
      if (!type) return { kind: "invalid" };
      return { kind: "object", type: type, options: job.options || {} };
    }

    function runQueuedJob(job) {
      var normalized = normalizeQueueJob(job);
      if (normalized.kind === "function") {
        try {
          normalized.fn(window.DRMaps);
        } catch (err) {
          console.error("DRMaps queue function job failed", err);
        }
        return 1;
      }

      if (normalized.kind !== "object") return 0;
      var method = window.DRMaps && window.DRMaps[normalized.type];
      if (typeof method !== "function") {
        console.warn("DRMaps queue object job ignored; unknown type:", normalized.type);
        return 0;
      }

      try {
        method(normalized.options);
      } catch (err) {
        console.error("DRMaps queue object job failed", normalized.type, err);
      }
      return 1;
    }

    window.DRMaps = window.DRMaps || {
      initLotMap: initLotMap,
      getState: function getState(mapId) {
        return runtimeState.maps[mapId || MAP_ID] || null;
      },
    };

    var pendingJobs = Array.isArray(window.DRMapsQueue) ? window.DRMapsQueue.slice() : [];
    window.DRMapsQueue = {
      push: function push(job) {
        return runQueuedJob(job);
      },
    };

    var jobsRun = 0;
    pendingJobs.forEach(function (job) {
      jobsRun += runQueuedJob(job);
    });

    if (!jobsRun && document.getElementById(MAP_ID)) {
      window.DRMaps.initLotMap();
    }
  }

  function initLotMap(options) {
    options = options || {};

    if (document.readyState === "loading") {
      document.addEventListener(
        "DOMContentLoaded",
        function () {
          initLotMap(options);
        },
        { once: true },
      );
      return false;
    }

    var mapId = options.mapId || MAP_ID;
    var mapEl = document.getElementById(mapId);
    if (!mapEl) {
      console.warn("DRMaps map container not found:", mapId);
      return false;
    }

    if (typeof window.L === "undefined") {
      console.error("Leaflet not found. Ensure Leaflet is loaded before DRMaps runtime.");
      return false;
    }

    if (mapEl.getAttribute("data-drmaps-initialized") === "true") return false;
    mapEl.setAttribute("data-drmaps-initialized", "true");

    var mapData = getMapData(mapEl, options);
    var config = getConfig(options);

    mapEl.classList.add("dr-map");
    if (!mapEl.style.minHeight) mapEl.style.minHeight = "560px";
    mapEl.setAttribute("data-drmaps-state", "loading");

    // The lot pages and the SVG don't depend on each other, so download them together.
    var svgTextPromise = mapData.svgUrl ? fetchText(mapData.svgUrl) : Promise.resolve("");

    Promise.all([loadLotsData(mapEl, options), svgTextPromise])
      .then(function (results) {
        var lotData = results[0];
        var svgText = results[1];
        var lots = lotData.lots;
        var state = {
          mapId: mapId,
          mapEl: mapEl,
          map: null,
          lots: lots,
          lotsBySlug: buildLotsBySlug(lots),
          lotsBySvgId: buildLotsBySvgId(lots),
          shapesBySlug: {},
          shapesBySvgId: {},
          shapeLots: {},
          boundLots: [],
          warnings: [],
          lotDataPagesLoaded: lotData.pagesLoaded,
        };
        runtimeState.maps[mapId] = state;
        lotData.warnings.forEach(function (message) {
          warn(state, message);
        });

        if (!mapData.svgUrl) {
          warn(state, "Missing SVG URL for Discovery Ridge map.");
          mapEl.setAttribute("data-drmaps-state", "error");
          return false;
        }

        var minZoom = parseNumber(firstDefined(options.minZoom, mapEl.dataset.minZoom));
        if (minZoom === null) minZoom = -2;

        var map = window.L.map(mapId, {
          crs: window.L.CRS.Simple,
          zoomSnap: 0.1,
          zoomDelta: 0.5,
          wheelPxPerZoomLevel: 80,
          minZoom: minZoom,
          attributionControl: false,
        });
        state.map = map;

        window.addEventListener("resize", function () {
          map.invalidateSize();
        });

        var parsed = parseSvg(svgText);
        var svg = parsed.svg;
        var viewBox = parseViewBox(mapData.viewBox || svg.getAttribute("viewBox"));
        var width = parseLength(svg.getAttribute("width")) || mapData.width;
        var height = parseLength(svg.getAttribute("height")) || mapData.height;

        if (!viewBox && width && height) {
          viewBox = { minX: 0, minY: 0, width: width, height: height };
        }
        if (!viewBox) {
          viewBox = { minX: 0, minY: 0, width: 1000, height: 1000 };
          warn(state, "SVG missing viewBox and size; using 1000x1000 fallback bounds.");
        }

        svg.setAttribute("viewBox", [viewBox.minX, viewBox.minY, viewBox.width, viewBox.height].join(" "));
        svg.setAttribute("width", viewBox.width);
        svg.setAttribute("height", viewBox.height);
        svg.setAttribute("preserveAspectRatio", "xMidYMid meet");

        var bounds = window.L.latLngBounds([
          [viewBox.minY, viewBox.minX],
          [viewBox.minY + viewBox.height, viewBox.minX + viewBox.width],
        ]);

        // Must run before the SVG joins the page, which is when the browser starts
        // downloading the full-size background image.
        var background = createBackgroundController(svg, mapEl, options);

        var overlay = window.L.svgOverlay(svg, bounds, { interactive: true });
        overlay.addTo(map);
        fitMap(map, bounds, mapEl, options);
        map.setMaxBounds(bounds.pad(1.0));

        var svgRoot = overlay.getElement();
        state.svgRoot = svgRoot;
        prepareSvgForMap(svgRoot);
        background.update();
        map.on("zoomend", background.update);
        mapEl.setAttribute("data-drmaps-state", "ready");
        validateAndIndexSvg(state, svgRoot);
        bindLotEvents(state, config);
        addStatusDots(state, config);
        addLegend(state, config);
        bindExternalFocusHandlers(state, config);
        openDeepLinkedLot(state, config);

        if (typeof options.onReady === "function") {
          options.onReady({
            map: map,
            lots: lots.slice(),
            warnings: state.warnings.slice(),
            lotDataPagesLoaded: state.lotDataPagesLoaded,
          });
        }

        return true;
      })
      .catch(function (err) {
        mapEl.removeAttribute("data-drmaps-initialized");
        mapEl.setAttribute("data-drmaps-state", "error");
        console.error("DRMaps SVG map failed", err);
      });

    return true;
  }

  function getMapData(mapEl, options) {
    options = options || {};
    var config = parseJsonScript("dr-map-data") || {};
    var svgUrl = firstDefined(
      options.svgUrl,
      mapEl.dataset.svgUrl,
      config.svgUrl,
      config.svg_url,
      config["svg-url"],
    );
    return {
      svgUrl: svgUrl,
      viewBox: firstDefined(options.viewBox, mapEl.dataset.svgViewbox, config.viewBox),
      width: parseLength(firstDefined(options.svgWidth, mapEl.dataset.svgWidth, config.width)),
      height: parseLength(firstDefined(options.svgHeight, mapEl.dataset.svgHeight, config.height)),
    };
  }

  function getConfig(options) {
    var config = parseJsonScript(CONFIG_ID) || {};
    var statuses = Array.isArray(options.statuses) ? options.statuses : config.statuses;
    return {
      statuses: normalizeStatuses(statuses || []),
      statusDotRadius: parseNumber(firstDefined(options.statusDotRadius, config.statusDotRadius)) || 7,
    };
  }

  function loadLotsData(mapEl, options) {
    var result = {
      lots: getLotsData(document),
      warnings: [],
      pagesLoaded: 1,
    };

    if (!shouldLoadPaginatedLots(mapEl, options) || typeof window.fetch !== "function") {
      return Promise.resolve(result);
    }

    var maxPages = parseNumber(firstDefined(options.maxLotPages, options.maxLotsPages, mapEl.dataset.maxLotPages, mapEl.dataset.maxLotsPages));
    if (maxPages === null || maxPages < 1) maxPages = 10;

    var visited = Object.create(null);
    var currentUrl = normalizePageUrl(window.location.href);
    if (currentUrl) visited[currentUrl] = true;

    function loadNext(nextUrl) {
      if (!nextUrl) return Promise.resolve(result);
      var normalizedUrl = normalizePageUrl(nextUrl);
      if (!normalizedUrl || visited[normalizedUrl]) return Promise.resolve(result);
      if (result.pagesLoaded >= maxPages) {
        result.warnings.push("Stopped loading paginated lot JSON after " + maxPages + " pages.");
        return Promise.resolve(result);
      }

      visited[normalizedUrl] = true;
      return fetchText(normalizedUrl, { credentials: "same-origin" })
        .then(function (html) {
          var doc = new DOMParser().parseFromString(html, "text/html");
          var pageLots = getLotsData(doc);
          result.pagesLoaded += 1;
          if (!pageLots.length) {
            result.warnings.push("Paginated lot JSON page contained no lots: " + normalizedUrl);
          }
          result.lots = dedupeLots(result.lots.concat(pageLots));
          return loadNext(getNextLotsPageUrl(doc, normalizedUrl, options));
        })
        .catch(function (err) {
          result.warnings.push("Unable to load paginated lot JSON page: " + normalizedUrl + " (" + (err && err.message ? err.message : err) + ")");
          return result;
        });
    }

    return loadNext(getNextLotsPageUrl(document, window.location.href, options));
  }

  // Reuses the request drmaps-loader.js already started for this URL, if there is one.
  function fetchText(url, init) {
    var loaderState = window.__DRMapsLoaderState;
    var prefetched = loaderState && loaderState.prefetch && loaderState.prefetch[url];
    if (prefetched) {
      delete loaderState.prefetch[url];
      return prefetched.catch(function () {
        return requestText(url, init);
      });
    }
    return requestText(url, init);
  }

  function requestText(url, init) {
    return fetch(url, init).then(function (response) {
      if (!response.ok) throw new Error("HTTP " + response.status);
      return response.text();
    });
  }

  function shouldLoadPaginatedLots(mapEl, options) {
    return isEnabled(
      firstDefined(
        options.loadPaginatedLots,
        options.loadAllLots,
        mapEl.dataset.loadPaginatedLots,
        mapEl.dataset.loadAllLots,
        mapEl.dataset.drLoadPaginatedLots
      )
    );
  }

  function getNextLotsPageUrl(root, baseUrl, options) {
    if (!root || typeof root.querySelectorAll !== "function") return "";
    var selectors = [];
    var configured = firstDefined(options.lotsNextSelector, options.lotNextSelector, options.nextLotsPageSelector);
    if (configured) selectors.push(String(configured));
    selectors = selectors.concat([
      "[data-dr-lots-pagination] .w-pagination-next[href]",
      ".dr-lots-pagination .w-pagination-next[href]",
      ".w-dyn-list .w-pagination-next[href]",
      ".w-pagination-next[href]",
      "a[rel='next'][href]",
      "a[aria-label='Next Page'][href]",
      "a[aria-label='Next'][href]",
    ]);

    for (var i = 0; i < selectors.length; i += 1) {
      var links = root.querySelectorAll(selectors[i]);
      for (var j = 0; j < links.length; j += 1) {
        var url = getUsablePaginationUrl(links[j], baseUrl);
        if (url) return url;
      }
    }
    return "";
  }

  function getUsablePaginationUrl(link, baseUrl) {
    if (!link || !link.getAttribute) return "";
    if (link.getAttribute("aria-disabled") === "true") return "";
    var className = String(link.className || "");
    if (/\bw-condition-invisible\b|\bw--current\b|\bis-disabled\b/.test(className)) return "";
    var href = String(link.getAttribute("href") || "").trim();
    if (!href || href === "#" || /^javascript:/i.test(href)) return "";
    try {
      var url = new URL(href, baseUrl || window.location.href);
      if (url.origin !== window.location.origin) return "";
      url.hash = "";
      return url.href;
    } catch (err) {
      return "";
    }
  }

  function normalizePageUrl(value) {
    try {
      var url = new URL(value, window.location.href);
      if (url.origin !== window.location.origin) return "";
      url.hash = "";
      return url.href;
    } catch (err) {
      return "";
    }
  }

  function getLotsData(root) {
    root = root || document;
    var lots = [];
    var aggregate = parseJsonScript(LOTS_DATA_ID, root);
    if (Array.isArray(aggregate)) {
      lots = lots.concat(aggregate);
    } else if (aggregate && Array.isArray(aggregate.lots)) {
      lots = lots.concat(aggregate.lots);
    }

    root.querySelectorAll(".dr-lots-json,.dr-lot-json").forEach(function (node) {
      var parsed = parseJsonNode(node);
      if (!parsed) return;
      if (Array.isArray(parsed)) {
        lots = lots.concat(parsed);
      } else if (Array.isArray(parsed.lots)) {
        lots = lots.concat(parsed.lots);
      } else {
        lots.push(parsed);
      }
    });

    return dedupeLots(lots.map(normalizeLot));
  }

  function normalizeStatuses(statuses) {
    var normalized = [];
    statuses.forEach(function (status) {
      if (!status) return;
      var label = firstDefined(status.label, status.name, status.status, "");
      var color = firstDefined(status.color, status.swatchColor, status.statusColor, "");
      var sort = parseNumber(firstDefined(status.sort, status.sortOrder, status.statusSort));
      if (!label || !color) return;
      normalized.push({
        label: String(label),
        color: String(color),
        sort: sort === null ? 9999 : sort,
      });
    });
    return normalized;
  }

  function normalizeLot(lot) {
    lot = lot || {};
    return {
      name: stringField(firstDefined(lot.name, lot.title, lot.Name)),
      slug: normalizeSlug(firstDefined(lot.slug, lot.Slug)),
      svgId: normalizeSvgId(
        firstDefined(
          lot.svgId,
          lot.svgID,
          lot.svg_id,
          lot["svg-id"],
          lot["SVG ID"],
          lot["Svg ID"],
          lot.elementSvgId,
          lot.svgElementId,
          lot["Element SVG ID"]
        )
      ),
      status: stringField(firstDefined(lot.status, lot.Status)),
      lotNumber: stringField(firstDefined(lot.lotNumber, lot.lot_number, lot["lot-number"], lot["Lot number"])),
      block: stringField(firstDefined(lot.block, lot.Block)),
      width: stringField(firstDefined(lot.width, lot.Width)),
      depth: stringField(firstDefined(lot.depth, lot.Depth)),
      type: stringField(firstDefined(lot.type, lot.Type)),
      price: stringField(firstDefined(lot.price, lot.Price)),
      builder: stringField(firstDefined(lot.builder, lot.Builder)),
      imageUrl: stringField(firstDefined(lot.imageUrl, lot.image_url, lot.Image)),
      buttonText: stringField(firstDefined(lot.buttonText, lot.button_text, lot["button-text"], lot["Button text"])),
      buttonUrl: stringField(firstDefined(lot.buttonUrl, lot.button_url, lot["button-url"], lot["Button URL"])),
    };
  }

  function dedupeLots(lots) {
    var out = [];
    var seen = Object.create(null);
    lots.forEach(function (lot) {
      var key = lot.slug ? "slug:" + lot.slug : lot.svgId ? "svg:" + lot.svgId : "";
      if (!key || seen[key]) return;
      seen[key] = true;
      out.push(lot);
    });
    return out;
  }

  function buildLotsBySlug(lots) {
    var lookup = Object.create(null);
    lots.forEach(function (lot) {
      if (lot.slug && !lookup[lot.slug]) lookup[lot.slug] = lot;
    });
    return lookup;
  }

  function buildLotsBySvgId(lots) {
    var lookup = Object.create(null);
    lots.forEach(function (lot) {
      if (lot.svgId && !lookup[lot.svgId]) lookup[lot.svgId] = lot;
    });
    return lookup;
  }

  function validateAndIndexSvg(state, svgRoot) {
    var seenSvgIds = Object.create(null);
    var elementsById = indexSvgElementsById(svgRoot);
    var shapeCount = 0;

    state.lots.forEach(function (lot) {
      if (!lot.svgId) {
        warn(state, "CMS lot is missing SVG ID: " + (lot.slug || lot.name || "unknown lot"));
        return;
      }

      if (seenSvgIds[lot.svgId]) {
        warn(state, "Duplicate CMS SVG ID: " + lot.svgId);
        return;
      }
      seenSvgIds[lot.svgId] = true;

      var shape = elementsById[lot.svgId];
      if (!shape) {
        warn(state, "CMS lot SVG ID has no matching SVG element: " + lot.svgId);
        return;
      }
      if (!isClickableSvgShape(shape)) {
        warn(state, "CMS lot SVG ID matches a non-clickable SVG element: " + lot.svgId);
        return;
      }
      if (indexShapeForLot(state, shape, lot, "svgId")) shapeCount += 1;
    });

    svgRoot.querySelectorAll(LEGACY_LOT_SELECTOR).forEach(function (shape) {
      var slug = normalizeSlug(shape.getAttribute("data-lot-slug"));
      if (!slug) return;
      var lot = state.lotsBySlug[slug];
      if (!lot) {
        warn(state, "SVG lot has no matching CMS lot: " + slug);
        return;
      }
      if (!getShapeForLot(state, lot) && indexShapeForLot(state, shape, lot, "data-lot-slug")) shapeCount += 1;
    });

    if (!shapeCount) warn(state, "No SVG elements matched CMS lot SVG IDs.");

    state.lots.forEach(function (lot) {
      if (!getShapeForLot(state, lot)) {
        warn(state, "CMS lot has no bound SVG shape: " + (lot.svgId || lot.slug || lot.name || "unknown lot"));
      }
    });
  }

  function indexShapeForLot(state, shape, lot, source) {
    var shapeId = normalizeSvgId(shape.getAttribute("id"));
    var shapeKey = shapeId || lot.svgId || lot.slug;
    var existingLot = state.shapeLots[shapeKey];
    if (existingLot && existingLot !== lot) {
      warn(
        state,
        "SVG shape is assigned to multiple CMS lots: " +
          shapeKey +
          " (" +
          (existingLot.slug || existingLot.name || "existing") +
          ", " +
          (lot.slug || lot.name || "new") +
          ")"
      );
      return false;
    }

    state.shapeLots[shapeKey] = lot;
    if (lot.svgId) state.shapesBySvgId[lot.svgId] = shape;
    if (lot.slug) state.shapesBySlug[lot.slug] = shape;
    if (shapeId && !state.shapesBySvgId[shapeId]) state.shapesBySvgId[shapeId] = shape;
    shape.classList.add("dr-lot");
    // Lot shapes are unfilled outlines, so hit-test their interior regardless of fill. Not
    // "all": that also counts the stroke, and the artwork's lots carry an invisible ~29-unit
    // stroke that spills over their neighbours. Hover styles then change the stroke width,
    // so the lot under a still cursor kept flipping between two neighbours every frame.
    shape.style.pointerEvents = "fill";
    shape.setAttribute("tabindex", "0");
    shape.setAttribute("role", "button");
    shape.setAttribute("aria-label", lot.name || lot.slug || lot.svgId || shapeId);
    shape.setAttribute("data-dr-bound-by", source);
    if (lot.slug) shape.setAttribute("data-dr-lot-slug", lot.slug);
    if (lot.svgId) shape.setAttribute("data-dr-svg-id", lot.svgId);
    state.boundLots.push(lot);
    return true;
  }

  function bindLotEvents(state, config) {
    var card = createLotCardController(state, config);
    var hoverEvents = typeof window.PointerEvent === "function" ? ["pointerenter", "pointerleave"] : ["mouseenter", "mouseleave"];

    state.openLotBySlug = function openLotBySlug(slug) {
      var key = normalizeSlug(slug);
      var lot = state.lotsBySlug[key];
      if (!lot) return false;
      return openLot(lot);
    };

    state.openLotBySvgId = function openLotBySvgId(svgId) {
      var key = normalizeSvgId(svgId);
      var lot = state.lotsBySvgId[key];
      if (!lot) return false;
      return openLot(lot);
    };

    function openLot(lot) {
      var shape = getShapeForLot(state, lot);
      if (!shape || !lot) return false;
      var center = getShapeCenter(shape);
      if (center) state.map.panTo(window.L.latLng(center.y, center.x), { animate: true });
      return card.pin(shape, lot);
    }

    state.boundLots.forEach(function (lot) {
      var shape = getShapeForLot(state, lot);
      if (!shape || !lot || shape.getAttribute("data-dr-events-bound") === "true") return;
      shape.setAttribute("data-dr-events-bound", "true");
      shape.setAttribute("aria-expanded", "false");
      shape.setAttribute("aria-controls", card.id);

      shape.addEventListener(hoverEvents[0], function (event) {
        // Touch has no hover; a tap goes straight to the click handler and pins the card.
        if (event.pointerType === "touch") return;
        shape.classList.add("is-hovered");
        card.preview(shape, lot);
      });
      shape.addEventListener(hoverEvents[1], function () {
        shape.classList.remove("is-hovered");
        card.endPreview(shape);
      });
      shape.addEventListener("focus", function () {
        card.preview(shape, lot);
      });
      shape.addEventListener("blur", function () {
        card.endPreview(shape);
      });
      shape.addEventListener("click", function (event) {
        event.preventDefault();
        event.stopPropagation();
        // Dragging the map and releasing over a lot still fires click; that should only pan.
        if (state.map.dragging && state.map.dragging.moved()) return;
        card.toggle(shape, lot);
      });
      shape.addEventListener("keydown", function (event) {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        card.toggle(shape, lot, { focusCard: true });
      });
    });

    state.map.on("click", function () {
      card.close();
    });
  }

  // One lot card, drawn inside the map container and positioned next to its lot on
  // whichever side has room. Hover/focus shows a read-only preview; click, Enter, or tap
  // pins the full card. Unlike a Leaflet popup with autoPan, showing the card never moves
  // the map, so lots don't slide out from under the cursor while hovering.
  function createLotCardController(state, config) {
    var mapEl = state.mapEl;
    var map = state.map;
    var layer = document.createElement("div");
    var HIDE_DELAY_MS = 90;
    var GAP = 12;
    var EDGE = 8;
    var shownShape = null;
    var pinnedShape = null;
    var hoveredShape = null;
    var hideTimer = null;
    var frame = null;

    layer.className = "dr-lot-tip";
    layer.id = state.mapId + "-lot-card";
    layer.hidden = true;
    mapEl.appendChild(layer);
    window.L.DomEvent.disableClickPropagation(layer);
    window.L.DomEvent.disableScrollPropagation(layer);

    layer.addEventListener("click", function (event) {
      if (!event.target.closest("[data-dr-card-close]")) return;
      event.preventDefault();
      close();
    });

    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && pinnedShape) close();
    });

    map.on("move resize", schedulePosition);
    map.on("zoomstart", function () {
      layer.classList.add("is-zooming");
    });
    map.on("zoomend", function () {
      layer.classList.remove("is-zooming");
      position();
    });

    function preview(shape, lot) {
      hoveredShape = shape;
      clearHideTimer();
      if (pinnedShape) return;
      render(shape, lot, false);
    }

    function endPreview(shape) {
      if (hoveredShape === shape) hoveredShape = null;
      if (pinnedShape || shownShape !== shape) return;
      clearHideTimer();
      // A short grace period keeps the card from flashing while the cursor crosses the
      // gap between two neighbouring lots.
      hideTimer = window.setTimeout(function () {
        hideTimer = null;
        if (!pinnedShape && !hoveredShape) hide();
      }, HIDE_DELAY_MS);
    }

    function pin(shape, lot, options) {
      if (pinnedShape && pinnedShape !== shape) setPinned(pinnedShape, false);
      pinnedShape = shape;
      setPinned(shape, true);
      render(shape, lot, true);
      if (options && options.focusCard && typeof layer.focus === "function") layer.focus({ preventScroll: true });
      return true;
    }

    function toggle(shape, lot, options) {
      if (pinnedShape !== shape) return pin(shape, lot, options);
      setPinned(shape, false);
      pinnedShape = null;
      if (hoveredShape === shape) {
        render(shape, lot, false);
      } else {
        hide();
      }
      return true;
    }

    function close() {
      var shape = pinnedShape;
      var hadFocus = layer.contains(document.activeElement);
      if (shape) setPinned(shape, false);
      pinnedShape = null;
      hoveredShape = null;
      hide();
      if (shape && hadFocus && typeof shape.focus === "function") shape.focus();
    }

    function render(shape, lot, pinned) {
      clearHideTimer();
      var status = getStatusMeta(lot.status, config);
      layer.innerHTML = buildLotCardHtml(lot, config, { pinned: pinned });
      layer.style.setProperty("--dr-status-color", status.color || "#4fa5cc");
      layer.classList.toggle("is-pinned", pinned);
      if (pinned) {
        layer.setAttribute("role", "dialog");
        layer.setAttribute("aria-label", lot.name || lot.slug || "Lot details");
        layer.setAttribute("tabindex", "-1");
      } else {
        layer.removeAttribute("role");
        layer.removeAttribute("aria-label");
        layer.removeAttribute("tabindex");
      }
      var image = layer.querySelector("img");
      if (image) image.addEventListener("load", schedulePosition, { once: true });
      shownShape = shape;
      layer.hidden = false;
      position();
    }

    function hide() {
      clearHideTimer();
      shownShape = null;
      layer.hidden = true;
      layer.innerHTML = "";
      layer.classList.remove("is-pinned");
    }

    function setPinned(shape, pinned) {
      shape.classList.toggle("is-active", pinned);
      shape.setAttribute("aria-expanded", pinned ? "true" : "false");
    }

    function clearHideTimer() {
      if (!hideTimer) return;
      window.clearTimeout(hideTimer);
      hideTimer = null;
    }

    function schedulePosition() {
      if (layer.hidden || frame) return;
      frame = window.requestAnimationFrame(function () {
        frame = null;
        position();
      });
    }

    function position() {
      if (layer.hidden || !shownShape) return;
      var mapRect = mapEl.getBoundingClientRect();
      var shapeRect = shownShape.getBoundingClientRect();
      var width = mapEl.clientWidth;
      var height = mapEl.clientHeight;
      var left = shapeRect.left - mapRect.left - mapEl.clientLeft;
      var top = shapeRect.top - mapRect.top - mapEl.clientTop;
      var right = left + shapeRect.width;
      var bottom = top + shapeRect.height;

      // The lot has been panned out of view; keep the card with it.
      var offscreen = right < 0 || bottom < 0 || left > width || top > height;
      layer.style.visibility = offscreen ? "hidden" : "";
      if (offscreen) return;

      var cardWidth = layer.offsetWidth;
      var cardHeight = layer.offsetHeight;
      var centerX = (left + right) / 2;
      var centerY = (top + bottom) / 2;
      var fits = {
        top: top - GAP - cardHeight >= EDGE,
        bottom: bottom + GAP + cardHeight <= height - EDGE,
        right: right + GAP + cardWidth <= width - EDGE,
        left: left - GAP - cardWidth >= EDGE,
      };
      var placement = fits.top ? "top" : fits.bottom ? "bottom" : fits.right ? "right" : fits.left ? "left" : top > height - bottom ? "top" : "bottom";

      var x;
      var y;
      if (placement === "top" || placement === "bottom") {
        x = centerX - cardWidth / 2;
        y = placement === "top" ? top - GAP - cardHeight : bottom + GAP;
      } else {
        x = placement === "left" ? left - GAP - cardWidth : right + GAP;
        y = centerY - cardHeight / 2;
      }
      x = clamp(x, EDGE, Math.max(EDGE, width - cardWidth - EDGE));
      y = clamp(y, EDGE, Math.max(EDGE, height - cardHeight - EDGE));

      layer.setAttribute("data-placement", placement);
      layer.style.transform = "translate(" + Math.round(x) + "px," + Math.round(y) + "px)";
      layer.style.setProperty("--dr-arrow-x", Math.round(clamp(centerX - x, 18, cardWidth - 18)) + "px");
      layer.style.setProperty("--dr-arrow-y", Math.round(clamp(centerY - y, 18, cardHeight - 18)) + "px");
    }

    state.lotCard = {
      pin: pin,
      close: close,
    };

    return {
      id: layer.id,
      preview: preview,
      endPreview: endPreview,
      pin: pin,
      toggle: toggle,
      close: close,
    };
  }

  function addStatusDots(state, config) {
    var svgRoot = state.svgRoot;
    if (!svgRoot) return;
    var group = svgRoot.querySelector("#dr-status-dots");
    if (!group) {
      group = document.createElementNS("http://www.w3.org/2000/svg", "g");
      group.setAttribute("id", "dr-status-dots");
      group.setAttribute("pointer-events", "none");
      svgRoot.appendChild(group);
    }
    group.innerHTML = "";

    // Measure every lot before inserting any dots; interleaving getBBox with DOM writes
    // forces a fresh layout for each lot.
    var dots = [];
    var minClearance = getStatusDotClearance(config.statusDotRadius);
    state.boundLots.forEach(function (lot) {
      var shape = getShapeForLot(state, lot);
      if (!shape || !lot) return;
      var status = getStatusMeta(lot.status, config);
      if (!status.color) return;
      var center = getShapeCenter(shape, minClearance);
      if (!center) return;
      dots.push({ lot: lot, color: status.color, center: center });
    });

    var fragment = document.createDocumentFragment();
    dots.forEach(function (dot) {
      var circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      circle.setAttribute("cx", dot.center.x);
      circle.setAttribute("cy", dot.center.y);
      circle.setAttribute("r", config.statusDotRadius);
      circle.setAttribute("fill", dot.color);
      circle.setAttribute("stroke", "#ffffff");
      circle.setAttribute("stroke-width", Math.max(1, config.statusDotRadius * 0.25));
      circle.setAttribute("data-dr-status-dot", dot.lot.svgId || dot.lot.slug || "");
      fragment.appendChild(circle);
    });
    group.appendChild(fragment);
  }

  function addLegend(state, config) {
    if (!config.statuses.length) return;
    var legend = window.L.control({ position: "bottomright" });
    legend.onAdd = function () {
      var div = window.L.DomUtil.create("div", "dr-map-legend");
      var title = document.createElement("button");
      title.type = "button";
      title.className = "dr-map-legend__title";
      div.appendChild(title);

      var body = document.createElement("div");
      body.className = "dr-map-legend__body";
      div.appendChild(body);

      var open = true;
      function setOpen(nextOpen) {
        open = !!nextOpen;
        body.hidden = !open;
        title.textContent = open ? "Legend (hide)" : "Legend (show)";
        title.setAttribute("aria-expanded", open ? "true" : "false");
      }

      title.addEventListener("click", function (event) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(!open);
      });

      config.statuses
        .slice()
        .sort(function (a, b) {
          return a.sort - b.sort || a.label.localeCompare(b.label);
        })
        .forEach(function (status) {
          if (!statusIsPresent(state.lots, status.label)) return;
          var row = document.createElement("div");
          row.className = "dr-map-legend__item";
          var swatch = document.createElement("span");
          swatch.className = "dr-map-legend__swatch";
          swatch.style.background = status.color;
          var label = document.createElement("span");
          label.textContent = status.label;
          row.appendChild(swatch);
          row.appendChild(label);
          body.appendChild(row);
        });

      if (window.L.DomEvent) {
        window.L.DomEvent.disableClickPropagation(div);
        window.L.DomEvent.disableScrollPropagation(div);
      }
      setOpen(true);
      return div;
    };
    legend.addTo(state.map);
  }

  function bindExternalFocusHandlers(state) {
    if (state.externalFocusBound) return;
    state.externalFocusBound = true;
    document.addEventListener("click", function (event) {
      var trigger = event.target.closest("[data-dr-lot-slug],[data-dr-svg-id],[data-dr-lot-svg-id]");
      if (!trigger) return;
      var slug = trigger.getAttribute("data-dr-lot-slug");
      var svgId = trigger.getAttribute("data-dr-svg-id") || trigger.getAttribute("data-dr-lot-svg-id");
      var opened = (svgId && state.openLotBySvgId && state.openLotBySvgId(svgId)) || (slug && state.openLotBySlug && state.openLotBySlug(slug));
      if (!opened) return;
      event.preventDefault();
      event.stopPropagation();
      if (state.mapEl && state.mapEl.scrollIntoView) {
        state.mapEl.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
      }
    });
  }

  function openDeepLinkedLot(state) {
    if (!window.location || !window.location.search) return;
    var params;
    try {
      params = new URLSearchParams(window.location.search);
    } catch (err) {
      return;
    }
    var slug = params.get("drLotSlug") || params.get("lot") || "";
    var svgId = params.get("drSvgId") || params.get("svgId") || "";
    if (!slug && !svgId) return;
    setTimeout(function () {
      var opened = (svgId && state.openLotBySvgId(svgId)) || (slug && state.openLotBySlug(slug));
      if (!opened) {
        warn(state, "Unable to open deep-linked lot: " + (svgId || slug));
      }
    }, 0);
  }

  function buildLotCardHtml(lot, config, options) {
    var pinned = !!(options && options.pinned);
    var status = getStatusMeta(lot.status, config);
    var imageUrl = safeImageUrl(lot.imageUrl);
    var buttonUrl = safePublicUrl(lot.buttonUrl);
    var title = lot.name || lot.slug || "Lot";
    var initial = title.trim().charAt(0).toUpperCase() || "L";
    var rows = [
      ["Lot", joinParts([lot.lotNumber, lot.block ? "Block " + lot.block : ""])],
      ["Width", lot.width],
      ["Depth", lot.depth],
      ["Type", lot.type],
      ["Price", lot.price],
      ["Builder", lot.builder],
    ];

    var html =
      '<article class="dr-lot-card" style="--dr-status-color:' +
      escapeAttr(status.color || "#4fa5cc") +
      '" aria-label="' +
      escapeAttr(title) +
      '">';
    if (pinned) {
      html += '<button type="button" class="dr-lot-card__close" data-dr-card-close aria-label="Close">&times;</button>';
    }
    html += '<div class="dr-lot-card__media">';
    if (imageUrl) {
      html += '<img class="dr-lot-card__image" src="' + escapeAttr(imageUrl) + '" alt="' + escapeAttr(title) + '" loading="lazy">';
    } else {
      html += '<span class="dr-lot-card__avatar" aria-hidden="true">' + escapeHtml(initial) + "</span>";
    }
    html += "</div>";
    html += '<div class="dr-lot-card__body">';
    if (lot.status) {
      html +=
        '<div class="dr-lot-card__status"><span class="dr-lot-card__dot" aria-hidden="true"></span>' +
        escapeHtml(lot.status) +
        "</div>";
    }
    html += '<h3 class="dr-lot-card__title">' + escapeHtml(title) + "</h3>";
    html += '<dl class="dr-lot-card__details">';
    rows.forEach(function (row) {
      if (!row[1]) return;
      html += "<div><dt>" + escapeHtml(row[0]) + "</dt><dd>" + escapeHtml(row[1]) + "</dd></div>";
    });
    html += "</dl>";
    // The hover preview ignores the pointer, so its link couldn't be clicked; it points
    // the visitor at the pinned card instead.
    if (buttonUrl && lot.buttonText && !pinned) {
      html += '<p class="dr-lot-card__hint">Click the lot for ' + escapeHtml(lot.buttonText) + "</p>";
    } else if (buttonUrl && lot.buttonText) {
      var external = /^https?:/i.test(buttonUrl);
      html +=
        '<a class="dr-lot-card__cta" href="' +
        escapeAttr(buttonUrl) +
        '"' +
        (external ? ' target="_blank" rel="noopener noreferrer"' : "") +
        ">" +
        escapeHtml(lot.buttonText) +
        "</a>";
    }
    html += "</div></article>";
    return html;
  }

  function getStatusMeta(label, config) {
    var key = normalizeStatusKey(label);
    for (var i = 0; i < config.statuses.length; i += 1) {
      if (normalizeStatusKey(config.statuses[i].label) === key) return config.statuses[i];
    }
    return { label: label || "", color: "", sort: 9999 };
  }

  function statusIsPresent(lots, label) {
    var key = normalizeStatusKey(label);
    return lots.some(function (lot) {
      return normalizeStatusKey(lot.status) === key;
    });
  }

  function parseSvg(text) {
    var doc = new DOMParser().parseFromString(text, "image/svg+xml");
    var parserError = doc.querySelector("parsererror");
    if (parserError) throw new Error("Invalid SVG document");
    var svg = doc.querySelector("svg");
    if (!svg) throw new Error("No <svg> element found in SVG document");
    return { doc: doc, svg: svg };
  }

  function prepareSvgForMap(svgRoot) {
    if (!svgRoot) return;
    var rootImages = [];
    svgRoot.querySelectorAll("image").forEach(function (image) {
      image.setAttribute("pointer-events", "none");
      if (image.parentNode === svgRoot) rootImages.push(image);
    });

    if (!rootImages.length) return;
    var defs = svgRoot.querySelector("defs");
    var refNode = defs ? defs.nextSibling : svgRoot.firstChild;
    rootImages.reverse().forEach(function (image) {
      svgRoot.insertBefore(image, refNode);
    });
  }

  function indexSvgElementsById(svgRoot) {
    var lookup = Object.create(null);
    if (!svgRoot) return lookup;
    var nodes = svgRoot.querySelectorAll("[id]");
    for (var i = 0; i < nodes.length; i += 1) {
      var id = nodes[i].getAttribute("id");
      if (id && !lookup[id]) lookup[id] = nodes[i];
    }
    return lookup;
  }

  function isClickableSvgShape(shape) {
    if (!shape || !shape.tagName || typeof shape.getBBox !== "function") return false;
    var tag = shape.tagName.toLowerCase().replace(/^.*:/, "");
    return ["path", "rect", "polygon", "polyline", "circle", "ellipse"].indexOf(tag) !== -1;
  }

  function getShapeForLot(state, lot) {
    if (!state || !lot) return null;
    if (lot.svgId && state.shapesBySvgId[lot.svgId]) return state.shapesBySvgId[lot.svgId];
    if (lot.slug && state.shapesBySlug[lot.slug]) return state.shapesBySlug[lot.slug];
    return null;
  }

  function fitMap(map, bounds, mapEl, options) {
    map.invalidateSize();
    map.fitBounds(bounds, { padding: [20, 20], animate: false });
    var zoomOffset = parseNumber(firstDefined(options.initialZoomOffset, mapEl.dataset.initialZoomOffset));
    if (zoomOffset !== null) map.setZoom(map.getZoom() + zoomOffset, { animate: false });
    setTimeout(function () {
      map.invalidateSize();
      map.fitBounds(bounds, { padding: [20, 20], animate: false });
    }, 100);
  }

  // Where a lot's status dot goes (and where the map pans to):
  // 1. A position set on the SVG shape with data-dot-x / data-dot-y (SVG units), for the
  //    odd lot where the automatic spot doesn't suit the artwork.
  // 2. The middle of the bounding box, when the dot fits there without touching the lot
  //    line. This keeps dots in neat rows on ordinary lots.
  // 3. Otherwise (wedge-shaped lots on crescents and corners) the spot closest to the
  //    middle of the box that is comfortably clear of the lot line.
  function getShapeCenter(shape, minClearance) {
    if (!shape || typeof shape.getBBox !== "function") return null;
    if (shape.__drShapeCenter) return shape.__drShapeCenter;

    var override = getDotOverride(shape);
    if (override) {
      shape.__drShapeCenter = override;
      return override;
    }

    var center = null;
    try {
      var box = shape.getBBox();
      // A hidden shape (display:none) measures 0x0 at the origin; drawing its dot there
      // would put a stray dot in the map's corner.
      if (box.width > 0 || box.height > 0) {
        var boxCenter = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        center = findClearDotPosition(shape, box, boxCenter, minClearance > 0 ? minClearance : 10) || boxCenter;
      }
    } catch (err) {
      center = null;
    }
    // Only remember a real answer: a shape measured before the map is laid out can still
    // get its position on a later call.
    if (center) shape.__drShapeCenter = center;
    return center;
  }

  function getDotOverride(shape) {
    var x = parseFloat(shape.getAttribute("data-dot-x"));
    var y = parseFloat(shape.getAttribute("data-dot-y"));
    return isFinite(x) && isFinite(y) ? { x: x, y: y } : null;
  }

  function getStatusDotClearance(radius) {
    // Dot radius, half its white outline, and a little breathing room.
    return radius + Math.max(1, radius * 0.25) / 2 + 2;
  }

  function findClearDotPosition(shape, box, boxCenter, minClearance) {
    var outline = sampleShapeOutline(shape);
    if (!outline) return null;
    if (getSignedDistanceToPolygon(boxCenter.x, boxCenter.y, outline) >= minClearance) return boxCenter;

    // Check a grid of spots centred on the middle of the box, so symmetric shapes keep
    // their dot in the middle.
    var steps = 24;
    var stepX = box.width / (2 * steps);
    var stepY = box.height / (2 * steps);
    var candidates = [];
    var maxClearance = -Infinity;
    for (var i = -steps; i <= steps; i += 1) {
      for (var j = -steps; j <= steps; j += 1) {
        var x = boxCenter.x + i * stepX;
        var y = boxCenter.y + j * stepY;
        var clearance = getSignedDistanceToPolygon(x, y, outline);
        if (clearance <= 0) continue;
        candidates.push({ x: x, y: y, clearance: clearance, offset: (x - boxCenter.x) * (x - boxCenter.x) + (y - boxCenter.y) * (y - boxCenter.y) });
        if (clearance > maxClearance) maxClearance = clearance;
      }
    }
    if (!candidates.length) return null;

    // Aim for real room around the dot (three quarters of the most the lot allows), not
    // just the bare minimum, so it doesn't sit hard against the line.
    var target = Math.min(maxClearance, Math.max(minClearance, maxClearance * 0.75)) - 0.01;
    var best = null;
    candidates.forEach(function (candidate) {
      if (candidate.clearance < target) return;
      if (!best || candidate.offset < best.offset) best = candidate;
    });
    return best ? { x: best.x, y: best.y } : null;
  }

  function sampleShapeOutline(shape) {
    if (typeof shape.getTotalLength !== "function" || typeof shape.getPointAtLength !== "function") return null;
    try {
      var length = shape.getTotalLength();
      if (!(length > 0)) return null;
      var count = Math.max(24, Math.min(96, Math.round(length / 4)));
      var points = [];
      for (var i = 0; i < count; i += 1) {
        var point = shape.getPointAtLength((length * i) / count);
        points.push([point.x, point.y]);
      }
      return points;
    } catch (err) {
      return null;
    }
  }

  // Positive inside the polygon, negative outside.
  function getSignedDistanceToPolygon(x, y, points) {
    var inside = false;
    var minDistanceSq = Infinity;
    for (var i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
      var a = points[i];
      var b = points[j];
      if (a[1] > y !== b[1] > y && x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
      minDistanceSq = Math.min(minDistanceSq, getSegmentDistanceSq(x, y, a, b));
    }
    return (inside ? 1 : -1) * Math.sqrt(minDistanceSq);
  }

  function getSegmentDistanceSq(x, y, a, b) {
    var px = a[0];
    var py = a[1];
    var dx = b[0] - px;
    var dy = b[1] - py;
    if (dx !== 0 || dy !== 0) {
      var t = ((x - px) * dx + (y - py) * dy) / (dx * dx + dy * dy);
      if (t > 1) {
        px = b[0];
        py = b[1];
      } else if (t > 0) {
        px += dx * t;
        py += dy * t;
      }
    }
    dx = x - px;
    dy = y - py;
    return dx * dx + dy * dy;
  }

  // The map artwork is a Webflow-hosted image far larger than the map is usually shown
  // (5464px wide). Webflow also publishes resized copies of each upload (name-p-800.avif,
  // name-p-1600.avif, ...), so load the smallest copy that is sharp at the current zoom
  // and step up to a larger one as the visitor zooms in.
  function createBackgroundController(svg, mapEl, options) {
    var image = findBackgroundImage(svg);
    var originalUrl = image ? getImageHref(image) : "";
    var enabled = isEnabled(firstDefined(options.responsiveBackground, mapEl.dataset.responsiveBackground));
    var sources = enabled ? getWebflowImageSources(originalUrl) : [];
    if (!sources.length) return { update: function () {} };

    // Hold the download until update() knows how large the image is on screen.
    clearImageHref(image);
    var current = null;
    var pending = null;

    function update() {
      var shownWidth = image.getBoundingClientRect().width;
      var neededWidth = shownWidth ? shownWidth * Math.min(window.devicePixelRatio || 1, 2) : 1600;
      var next = sources[sources.length - 1];
      for (var i = 0; i < sources.length; i += 1) {
        if (sources[i].width >= neededWidth) {
          next = sources[i];
          break;
        }
      }
      if (current && next.width <= current.width) return;
      current = next;
      show(next);
    }

    // Load the new copy in a second <image> above the current one and drop the old one
    // once it has loaded, so zooming in never flashes an empty map.
    function show(source) {
      if (pending && pending.parentNode) pending.parentNode.removeChild(pending);
      var replacement = image.cloneNode(false);
      replacement.removeAttribute("id");
      setImageHref(replacement, source.url);
      pending = replacement;
      replacement.addEventListener("load", function () {
        if (pending !== replacement) return;
        pending = null;
        if (image.parentNode) image.parentNode.removeChild(image);
        image = replacement;
      });
      replacement.addEventListener("error", function () {
        if (pending !== replacement) return;
        pending = null;
        if (replacement.parentNode) replacement.parentNode.removeChild(replacement);
        // Webflow only makes copies narrower than the upload; fall back to the original.
        if (source.width !== Infinity) {
          current = sources[sources.length - 1];
          show(current);
        }
      });
      image.parentNode.insertBefore(replacement, image.nextSibling);
    }

    return { update: update };
  }

  function findBackgroundImage(svg) {
    var best = null;
    var bestArea = 0;
    svg.querySelectorAll("image").forEach(function (image) {
      var area = (parseLength(image.getAttribute("width")) || 0) * (parseLength(image.getAttribute("height")) || 0);
      if (area > bestArea) {
        best = image;
        bestArea = area;
      }
    });
    return best;
  }

  function getWebflowImageSources(url) {
    var match = /^(https:\/\/[^/?#]*(?:website-files\.com|webflow\.com)\/[^?#]+?)(\.(?:avif|webp|png|jpe?g))$/i.exec(url || "");
    if (!match || /-p-\d+$/.test(match[1])) return [];
    var sources = WEBFLOW_IMAGE_WIDTHS.map(function (width) {
      return { width: width, url: match[1] + "-p-" + width + match[2] };
    });
    sources.push({ width: Infinity, url: url });
    return sources;
  }

  function getImageHref(image) {
    return image.getAttribute("href") || image.getAttributeNS(XLINK_NS, "href") || "";
  }

  function clearImageHref(image) {
    image.removeAttribute("href");
    image.removeAttributeNS(XLINK_NS, "href");
  }

  function setImageHref(image, url) {
    clearImageHref(image);
    image.setAttributeNS(XLINK_NS, "xlink:href", url);
  }

  function parseJsonScript(id, root) {
    root = root || document;
    var node = root.getElementById ? root.getElementById(id) : root.querySelector("#" + id);
    return parseJsonNode(node);
  }

  function parseJsonNode(node) {
    if (!node) return null;
    if (node.tagName === "SCRIPT" && node.type && node.type !== "application/json") return null;
    var raw = node.dataset && node.dataset.json ? node.dataset.json : node.textContent || "";
    raw = decodeHtmlEntities(raw);
    if (!raw.trim()) return null;
    try {
      return JSON.parse(raw);
    } catch (err) {
      console.warn("DRMaps failed to parse JSON", node.id || node.className || node, err);
      return null;
    }
  }

  function decodeHtmlEntities(value) {
    if (!value || value.indexOf("&") === -1) return value || "";
    var textarea = document.createElement("textarea");
    textarea.innerHTML = value;
    return textarea.value;
  }

  function safePublicUrl(value) {
    var raw = String(value || "").trim();
    if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) return "";
    if (raw.charAt(0) === "/" && raw.charAt(1) !== "/") return raw;
    try {
      var url = new URL(raw, window.location.href);
      if (url.protocol === "http:" || url.protocol === "https:" || url.protocol === "tel:" || url.protocol === "mailto:") {
        return raw;
      }
    } catch (err) {
      return "";
    }
    return "";
  }

  function safeImageUrl(value) {
    var url = safePublicUrl(value);
    if (!url) return "";
    if (/^(tel|mailto):/i.test(url)) return "";
    return url;
  }

  function escapeHtml(value) {
    return String(value || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function escapeAttr(value) {
    return escapeHtml(value).replace(/`/g, "&#96;");
  }

  function parseLength(value) {
    if (value === undefined || value === null || value === "") return null;
    var num = parseFloat(String(value).replace(/[^0-9.+-]/g, ""));
    return Number.isFinite(num) ? num : null;
  }

  function parseNumber(value) {
    if (value === undefined || value === null || value === "") return null;
    var num = parseFloat(String(value));
    return Number.isFinite(num) ? num : null;
  }

  function parseViewBox(value) {
    if (!value) return null;
    var parts = String(value)
      .trim()
      .split(/\s+/)
      .map(function (part) {
        return parseFloat(part);
      });
    if (
      parts.length !== 4 ||
      parts.some(function (part) {
        return !Number.isFinite(part);
      })
    ) {
      return null;
    }
    return { minX: parts[0], minY: parts[1], width: parts[2], height: parts[3] };
  }

  function firstDefined() {
    for (var i = 0; i < arguments.length; i += 1) {
      if (arguments[i] !== undefined && arguments[i] !== null && arguments[i] !== "") return arguments[i];
    }
    return null;
  }

  // Options and data attributes are on unless set to "false", "0", or "no".
  function isEnabled(value) {
    if (value === null) return true;
    var normalized = String(value).trim().toLowerCase();
    return normalized !== "false" && normalized !== "0" && normalized !== "no";
  }

  function stringField(value) {
    return value === undefined || value === null ? "" : String(value).trim();
  }

  function normalizeSlug(value) {
    return String(value || "").trim().toLowerCase();
  }

  function normalizeSvgId(value) {
    var trimmed = String(value || "").trim();
    return trimmed.charAt(0) === "#" ? trimmed.slice(1).trim() : trimmed;
  }

  function normalizeStatusKey(value) {
    return String(value || "").trim().toLowerCase();
  }

  function joinParts(parts) {
    return parts
      .filter(function (part) {
        return part !== undefined && part !== null && String(part).trim();
      })
      .join(" ");
  }

  function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }

  function prefersReducedMotion() {
    return window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  function warn(state, message) {
    state.warnings.push(message);
    console.warn("DRMaps:", message);
  }

  function injectBaseStyles() {
    if (document.getElementById("drmaps-base-styles")) return;
    var style = document.createElement("style");
    style.id = "drmaps-base-styles";
    style.textContent = [
      ".dr-map{--lot-hover-fill:#f7d154;--lot-active-fill:#ffb703;--lot-stroke:#333333;--lot-stroke-width:1.5;position:relative;overflow:hidden;background:#f5f4f2}",
      ".dr-map svg .dr-lot{cursor:pointer;pointer-events:fill;transition:fill .15s ease,stroke .15s ease,opacity .15s ease}",
      ".dr-map svg .dr-lot.is-hovered{fill:var(--lot-hover-fill)!important;stroke:var(--lot-stroke)!important;stroke-width:var(--lot-stroke-width)!important}",
      ".dr-map svg .dr-lot.is-active{fill:var(--lot-active-fill)!important;stroke:var(--lot-stroke)!important;stroke-width:calc(var(--lot-stroke-width) + .5)!important}",
      ".dr-lot-tip{position:absolute;left:0;top:0;z-index:1001;display:flex;flex-direction:column;max-width:calc(100% - 16px);max-height:calc(100% - 16px);pointer-events:none}",
      ".dr-lot-tip[hidden]{display:none}",
      ".dr-lot-tip.is-pinned{pointer-events:auto}",
      ".dr-lot-tip.is-zooming{visibility:hidden}",
      ".dr-lot-tip:focus{outline:0}",
      ".dr-lot-tip::after{content:\"\";position:absolute;width:12px;height:12px;background:#fff;border:1px solid rgba(15,23,42,.12);transform:rotate(45deg)}",
      ".dr-lot-tip[data-placement=top]::after{bottom:-7px;left:calc(var(--dr-arrow-x) - 7px);border-top:0;border-left:0}",
      ".dr-lot-tip[data-placement=bottom]::after{top:-9px;left:calc(var(--dr-arrow-x) - 7px);border:0;background:var(--dr-status-color,#4fa5cc)}",
      ".dr-lot-tip[data-placement=left]::after{right:-7px;top:calc(var(--dr-arrow-y) - 7px);border-bottom:0;border-left:0}",
      ".dr-lot-tip[data-placement=right]::after{left:-7px;top:calc(var(--dr-arrow-y) - 7px);border-top:0;border-right:0}",
      ".dr-lot-card{position:relative;width:min(340px,calc(100vw - 48px));max-width:100%;min-height:0;overflow:auto;background:#fff;border:1px solid rgba(15,23,42,.12);border-radius:8px;box-shadow:0 12px 32px rgba(15,23,42,.22),inset 0 4px 0 var(--dr-status-color,#4fa5cc);font:14px/1.4 Arial,sans-serif;color:#1f2937}",
      ".dr-lot-card__close{position:absolute;top:10px;right:10px;z-index:1;display:grid;place-items:center;width:30px;height:30px;padding:0;border:0;border-radius:999px;background:rgba(255,255,255,.92);color:#334155;font:400 22px/1 Arial,sans-serif;cursor:pointer}",
      ".dr-lot-card__close:hover{background:#fff;color:#0f172a}",
      ".dr-lot-card__close:focus-visible{outline:2px solid var(--dr-status-color,#4fa5cc);outline-offset:1px}",
      ".dr-lot-card__hint{margin:16px 0 0;color:#64748b;font-size:12px;font-weight:700}",
      ".dr-lot-card__media{position:relative;height:48px;background:linear-gradient(135deg,rgba(15,23,42,.08),rgba(79,165,204,.16))}",
      ".dr-lot-card__image,.dr-lot-card__avatar{position:absolute;left:22px;top:18px;width:82px;height:82px;border-radius:999px;border:4px solid #fff;box-shadow:0 10px 20px rgba(15,23,42,.18);background:#eef2f7}",
      ".dr-lot-card__image{display:block;object-fit:cover}",
      ".dr-lot-card__avatar{display:grid;place-items:center;background:var(--dr-status-color,#4fa5cc);color:#fff;font-size:30px;font-weight:700}",
      ".dr-lot-card__body{padding:58px 22px 22px}",
      ".dr-lot-card__status{display:inline-flex;align-items:center;gap:7px;margin:0 0 8px;color:var(--dr-status-color,#4fa5cc);font-size:12px;font-weight:800;text-transform:uppercase}",
      ".dr-lot-card__dot{width:9px;height:9px;border-radius:999px;background:var(--dr-status-color,#4fa5cc);box-shadow:0 0 0 3px rgba(15,23,42,.06)}",
      ".dr-lot-card__title{margin:0 0 14px;color:#0f172a;font-size:22px;line-height:1.15;font-weight:800;letter-spacing:0}",
      ".dr-lot-card__details{display:grid;gap:8px;margin:0}",
      ".dr-lot-card__details div{display:grid;grid-template-columns:82px minmax(0,1fr);gap:12px;align-items:start}",
      ".dr-lot-card__details dt{color:#64748b;font-weight:700}",
      ".dr-lot-card__details dd{margin:0;color:#111827;font-weight:700;overflow-wrap:anywhere}",
      ".dr-lot-card__cta{display:block;margin-top:18px;padding:11px 14px;border:1px solid var(--dr-status-color,#4fa5cc);border-radius:6px;background:var(--dr-status-color,#4fa5cc);color:#fff!important;text-align:center;text-decoration:none;font-weight:800}",
      ".dr-lot-card__cta:hover,.dr-lot-card__cta:focus{filter:brightness(.94);outline:0;box-shadow:0 0 0 3px rgba(79,165,204,.22)}",
      ".dr-map-legend{padding:10px 12px;border-radius:6px;background:rgba(255,255,255,.94);box-shadow:0 8px 24px rgba(15,23,42,.18);font:13px/1.35 Arial,sans-serif;color:#1f2937}",
      ".dr-map-legend__title{display:block;width:100%;padding:0;margin:0 0 7px;border:0;background:transparent;text-align:left;font-weight:700;cursor:pointer}",
      ".dr-map-legend__body{display:grid;gap:6px}",
      ".dr-map-legend__item{display:flex;align-items:center;gap:7px}",
      ".dr-map-legend__swatch{display:inline-block;width:11px;height:11px;border-radius:999px;border:1px solid rgba(0,0,0,.14)}",
      "@media(max-width:640px){.dr-lot-card{width:calc(100vw - 40px)}.dr-lot-card__title{font-size:19px}.dr-lot-card__details div{grid-template-columns:72px minmax(0,1fr)}}",
    ].join("");
    (document.head || document.documentElement).appendChild(style);
  }

  window.__DRMapsBootstrapRuntime = bootstrapRuntime;
})();
