/*
  Discovery Ridge Leaflet map loader for jsDelivr.
  Include this file after defining window.DRMapsQueue jobs.
*/
(function () {
  "use strict";

  if (typeof window === "undefined" || typeof document === "undefined") return;

  var state = (window.__DRMapsLoaderState = window.__DRMapsLoaderState || {
    started: false,
    booted: false,
    scripts: {},
    styles: {},
    prefetch: {},
  });
  state.prefetch = state.prefetch || {};

  // Leaflet is served from jsDelivr, the same CDN as this loader and the runtime, so the
  // requests below reuse one connection instead of opening another to a second CDN.
  var LEAFLET_CSS = "https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.css";
  var LEAFLET_SRC = "https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.js";
  var MAP_ID = "dr-lot-map";

  function getLoaderBaseUrl() {
    var current = document.currentScript;
    if (current && current.src) {
      return current.src.replace(/[^/?#]+(\?.*)?$/, "");
    }

    var tag = document.querySelector('script[src*="drmaps-loader.js"]');
    if (tag && tag.src) {
      return tag.src.replace(/[^/?#]+(\?.*)?$/, "");
    }

    return "";
  }

  var BASE_URL = getLoaderBaseUrl();

  function isLeafletLoaded() {
    return typeof window.L !== "undefined";
  }

  function loadStyle(href) {
    if (!href || state.styles[href]) return state.styles[href] || Promise.resolve();

    var existing = document.querySelector('link[data-drmaps-href="' + href + '"]');
    if (existing) {
      state.styles[href] = Promise.resolve();
      return state.styles[href];
    }

    state.styles[href] = new Promise(function (resolve, reject) {
      var link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = href;
      link.dataset.drmapsHref = href;
      link.addEventListener("load", resolve);
      link.addEventListener("error", function (err) {
        reject(err || new Error("Failed loading stylesheet: " + href));
      });
      (document.head || document.documentElement).appendChild(link);
    });

    return state.styles[href];
  }

  function loadScript(src, isLoadedCheck) {
    if (typeof isLoadedCheck === "function" && isLoadedCheck()) {
      return Promise.resolve();
    }

    if (state.scripts[src]) return state.scripts[src];

    state.scripts[src] = new Promise(function (resolve, reject) {
      var existing = document.querySelector('script[data-drmaps-src="' + src + '"]');
      if (existing) {
        if (existing.getAttribute("data-drmaps-loaded") === "true") {
          resolve();
          return;
        }
        existing.addEventListener("load", function () {
          existing.setAttribute("data-drmaps-loaded", "true");
          resolve();
        });
        existing.addEventListener("error", function (err) {
          reject(err || new Error("Failed loading script: " + src));
        });
        return;
      }

      var script = document.createElement("script");
      script.src = src;
      script.async = true;
      script.dataset.drmapsSrc = src;
      script.addEventListener("load", function () {
        script.setAttribute("data-drmaps-loaded", "true");
        resolve();
      });
      script.addEventListener("error", function (err) {
        reject(err || new Error("Failed loading script: " + src));
      });
      (document.head || document.body || document.documentElement).appendChild(script);
    });

    return state.scripts[src];
  }

  function loadInternal(path) {
    if (!BASE_URL) {
      return Promise.reject(new Error("Unable to resolve drmaps-loader base URL"));
    }
    return loadScript(BASE_URL + path);
  }

  // The map data is downloaded here, alongside Leaflet and the runtime, instead of after
  // they arrive. The runtime picks each promise up by URL (see fetchText in drmaps-runtime.js).
  function prefetchText(url, init) {
    if (!url || state.prefetch[url] || typeof window.fetch !== "function") return;
    state.prefetch[url] = fetch(url, init).then(function (response) {
      if (!response.ok) throw new Error("HTTP " + response.status);
      return response.text();
    });
    // The runtime retries on failure; don't report an unhandled rejection here.
    state.prefetch[url].catch(function () {});
  }

  function prefetchMapData(mapEl) {
    if (!mapEl) return;
    prefetchText(mapEl.getAttribute("data-svg-url"));

    // Webflow lists show 100 items per page, so lots past 100 live on the hidden list's
    // next page. The runtime follows the rest of the chain.
    var flag = String(mapEl.getAttribute("data-load-paginated-lots") || mapEl.getAttribute("data-load-all-lots") || "").trim().toLowerCase();
    if (flag === "false" || flag === "0" || flag === "no") return;
    var next =
      document.querySelector("[data-dr-lots-pagination] .w-pagination-next[href], .dr-lots-pagination .w-pagination-next[href]") ||
      document.querySelector(".w-pagination-next[href]");
    if (!next) return;
    try {
      var url = new URL(next.getAttribute("href"), window.location.href);
      if (url.origin !== window.location.origin) return;
      url.hash = "";
      prefetchText(url.href, { credentials: "same-origin" });
    } catch (err) {
      // Leave it to the runtime.
    }
  }

  // Reserve the map's height and show a loading message until the runtime renders it.
  function markMapLoading(mapEl) {
    if (!mapEl || mapEl.getAttribute("data-drmaps-initialized") === "true") return;
    if (!mapEl.style.minHeight) mapEl.style.minHeight = "560px";
    if (!mapEl.hasAttribute("data-drmaps-state")) mapEl.setAttribute("data-drmaps-state", "loading");

    if (document.getElementById("drmaps-loading-styles")) return;
    var style = document.createElement("style");
    style.id = "drmaps-loading-styles";
    style.textContent = [
      "[data-drmaps-state=loading],[data-drmaps-state=error]{position:relative;background:#f5f4f2}",
      "[data-drmaps-state=loading]::after,[data-drmaps-state=error]::after{content:\"Loading map\\2026\";position:absolute;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:16px;text-align:center;font:600 14px/1.4 Arial,sans-serif;color:#64748b;pointer-events:none}",
      "[data-drmaps-state=loading]::after{animation:drmaps-pulse 1s ease-in-out infinite alternate}",
      "[data-drmaps-state=error]::after{content:\"The map could not be loaded. Please refresh the page.\"}",
      "@keyframes drmaps-pulse{from{opacity:.45}to{opacity:1}}",
      "@media(prefers-reduced-motion:reduce){[data-drmaps-state=loading]::after{animation:none}}",
    ].join("");
    (document.head || document.documentElement).appendChild(style);
  }

  function bootRuntime() {
    if (state.booted) return;
    state.booted = true;

    if (typeof window.__DRMapsBootstrapRuntime === "function") {
      window.__DRMapsBootstrapRuntime();
      return;
    }

    console.error("DRMaps runtime bootstrap function missing.");
  }

  function start() {
    if (state.started) return;
    state.started = true;

    var mapEl = document.getElementById(MAP_ID);
    markMapLoading(mapEl);
    prefetchMapData(mapEl);

    // The runtime only touches window.L once booted, so all three download in parallel.
    var style = loadStyle(LEAFLET_CSS).catch(function (err) {
      console.warn("DRMaps Leaflet stylesheet failed to load", err);
    });

    Promise.all([loadScript(LEAFLET_SRC, isLeafletLoaded), loadInternal("runtime/drmaps-runtime.js"), style])
      .then(bootRuntime)
      .catch(function (err) {
        if (mapEl) mapEl.setAttribute("data-drmaps-state", "error");
        console.error("DRMaps loader failed", err);
      });
  }

  start();
})();
