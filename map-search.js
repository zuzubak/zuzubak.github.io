/* Shared address search for the maps on malcolmkennedy.com.

   Same arrangement as header.js: this file lives in the site repo, every project
   page sits on the same origin, so `<script src="/map-search.js">` reaches it from
   anywhere and there is one copy to fix.

   It is deliberately map-agnostic. The maps here are two Leaflet and one MapLibre,
   so this widget does the searching and hands back a plain result; each page
   decides how to move its own map.

       MapSearch.mount({
         container: "#search",          // element or selector
         placeholder: "Search an address",
         onSelect: function (r) { ... } // {lat, lon, label, bbox|null}
       });

   Addresses come first from the City of Toronto's own address repository (the
   search behind map.toronto.ca): it is authoritative, tolerates typos, needs no key,
   and is what the City's open data is geocoded against, so a searched address lands
   exactly where the City's records put it. OpenStreetMap's copy can be a lot or a
   street off, and carries postal codes that are sometimes wrong. The City search
   knows few places by name, so Photon (komoot) runs alongside it for those, falling
   back to Nominatim when Photon is unreachable. Both are volunteer-run: requests are
   debounced, capped at six results, biased to Toronto, and only sent from three
   characters up. Attribution sits under the results, which both services ask for. */
(function () {
  "use strict";

  // Toronto, generously drawn: Steeles to the lake, Etobicoke Creek to the Rouge.
  var BBOX = { minLon: -79.68, minLat: 43.56, maxLon: -79.09, maxLat: 43.89 };
  var CENTRE = { lat: 43.7, lon: -79.4 };
  var MIN_CHARS = 3;
  var DEBOUNCE_MS = 250;
  var LIMIT = 6;

  // Colours come from custom properties with light defaults, so the widget reads the
  // same on every page unless a page re-themes it. A page with a dark mode sets them
  // under its own prefers-color-scheme rule, e.g.
  //   .map-search { --ms-bg: #1a1a19; --ms-fg: #fff; --ms-border: rgba(255,255,255,.1);
  //                 --ms-rule: #2c2c2a; --ms-hover: rgba(57,135,229,.2); --ms-muted: #898781;
  //                 --ms-credit-bg: #0d0d0d; --ms-scheme: dark; }
  // Every colour is set explicitly rather than inherited: inheriting is what made the
  // results white-on-white on a dark page.
  var CSS = [
    ".ms-wrap{position:relative;font:inherit;color-scheme:var(--ms-scheme,light)}",
    ".ms-input{width:100%;box-sizing:border-box;padding:7px 28px 7px 10px;",
    "  border:1px solid var(--ms-border,#c6c6c6);border-radius:4px;background:var(--ms-bg,#fff);",
    "  font-size:13px;font-family:inherit;color:var(--ms-fg,#111)}",
    ".ms-input:focus{outline:2px solid var(--ms-accent,#2a78d6);outline-offset:-1px;",
    "  border-color:var(--ms-accent,#2a78d6)}",
    // The widget draws its own clear button; the browser's search-field one doubled it.
    ".ms-input::-webkit-search-cancel-button{-webkit-appearance:none;appearance:none}",
    ".ms-clear{position:absolute;top:50%;right:6px;transform:translateY(-50%);border:0;",
    "  background:none;cursor:pointer;font-size:15px;line-height:1;color:var(--ms-muted,#777);padding:2px 4px}",
    ".ms-clear:hover{color:var(--ms-fg,#111)}",
    ".ms-list{position:absolute;z-index:1200;left:0;right:0;top:calc(100% + 3px);margin:0;",
    "  padding:0;list-style:none;background:var(--ms-bg,#fff);color:var(--ms-fg,#111);",
    "  border:1px solid var(--ms-border,#c6c6c6);border-radius:4px;",
    "  box-shadow:0 4px 14px rgba(0,0,0,.16);max-height:260px;overflow:auto}",
    ".ms-list[hidden]{display:none}",
    ".ms-item{padding:7px 10px;font-size:13px;cursor:pointer;color:var(--ms-fg,#111);",
    "  border-bottom:1px solid var(--ms-rule,#f0f0f0)}",
    ".ms-item:last-child{border-bottom:0}",
    ".ms-item.ms-on,.ms-item:hover{background:var(--ms-hover,#eaf2fd)}",
    ".ms-item b{font-weight:600}",
    ".ms-item span{display:block;color:var(--ms-muted,#666);font-size:11px;margin-top:1px}",
    ".ms-note{padding:7px 10px;font-size:12px;color:var(--ms-muted,#666)}",
    ".ms-credit{padding:5px 10px;font-size:10px;color:var(--ms-muted,#888);",
    "  border-top:1px solid var(--ms-rule,#f0f0f0);background:var(--ms-credit-bg,#fafafa)}",
    ".ms-credit a{color:inherit}"
  ].join("");

  function injectCss() {
    if (document.getElementById("ms-css")) return;
    var s = document.createElement("style");
    s.id = "ms-css";
    s.textContent = CSS;
    document.head.appendChild(s);
  }

  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
    });
  }

  // ---------------------------------------------------------------- geocoders

  function photon(q, signal) {
    var url = "https://photon.komoot.io/api/?q=" + encodeURIComponent(q) +
      "&limit=" + LIMIT + "&lat=" + CENTRE.lat + "&lon=" + CENTRE.lon +
      "&bbox=" + BBOX.minLon + "," + BBOX.minLat + "," + BBOX.maxLon + "," + BBOX.maxLat;
    return fetch(url, { signal: signal }).then(function (r) {
      if (!r.ok) throw new Error("photon " + r.status);
      return r.json();
    }).then(function (j) {
      return (j.features || []).map(function (f) {
        var p = f.properties || {};
        var street = [p.housenumber, p.street || p.name].filter(Boolean).join(" ");
        var where = [p.district || p.city, p.postcode].filter(Boolean).join(", ");
        return {
          lat: f.geometry.coordinates[1],
          lon: f.geometry.coordinates[0],
          label: street || p.name || "",
          detail: where,
          bbox: p.extent
            ? [[p.extent[1], p.extent[0]], [p.extent[3], p.extent[2]]]  // S,W / N,E
            : null
        };
      }).filter(function (r) { return r.label; });
    });
  }

  function nominatim(q, signal) {
    var url = "https://nominatim.openstreetmap.org/search?format=jsonv2&limit=" + LIMIT +
      "&bounded=1&viewbox=" + BBOX.minLon + "," + BBOX.maxLat + "," +
      BBOX.maxLon + "," + BBOX.minLat + "&q=" + encodeURIComponent(q);
    return fetch(url, { signal: signal }).then(function (r) {
      if (!r.ok) throw new Error("nominatim " + r.status);
      return r.json();
    }).then(function (rows) {
      return rows.map(function (r) {
        var parts = String(r.display_name).split(", ");
        var b = r.boundingbox;
        return {
          lat: parseFloat(r.lat),
          lon: parseFloat(r.lon),
          label: parts.slice(0, 2).join(" "),
          detail: parts.slice(2, 4).join(", "),
          bbox: b ? [[parseFloat(b[0]), parseFloat(b[2])],
                     [parseFloat(b[1]), parseFloat(b[3])]] : null
        };
      });
    });
  }

  // Addresses and intersections from the City. Its detail line carries only the
  // forward sortation area (M5R) -- never a full postal code -- and the ward.
  var CITY = "https://map.toronto.ca/geoservices/rest/search/rankedsearch";
  function toronto(q, signal) {
    return fetch(CITY + "?searchString=" + encodeURIComponent(q), { signal: signal }).then(function (r) {
      if (!r.ok) throw new Error("toronto " + r.status);
      return r.json();
    }).then(function (j) {
      var res = (j && j.result) || {};
      var rows = [].concat(res.bestResult || [], res.likelyResults || [], res.restOfResults || []);
      return rows.filter(function (x) {
        return (x.featureClass === "Address" || x.featureClass === "Intersection") &&
          isFinite(x.latitude) && isFinite(x.longitude);
      }).map(function (x) {
        var d = String(x.detail || "");
        var fsa = (d.match(/^([A-Z]\d[A-Z])\b/) || [])[1];
        var ward = (d.match(/Ward: ([^(]+?)\s*\(/) || [])[1];
        if (ward) ward = ward.replace(/'S\b/g, "'s"); // the City writes "St. Paul'S"
        return {
          lat: +x.latitude, lon: +x.longitude, label: x.key_Desc,
          detail: [ward, fsa].filter(Boolean).join(", "), bbox: null, source: "city"
        };
      });
    });
  }

  function osm(q, signal) {
    return photon(q, signal).catch(function (e) {
      if (e && e.name === "AbortError") throw e;
      return nominatim(q, signal);
    });
  }

  // Both at once. City results lead; OpenStreetMap ones follow unless they sit within
  // ~40 m of a City result or share its name, which is the same place twice. Either
  // service failing on its own just leaves the other's results.
  function geocode(q, signal) {
    var soft = function (e) { if (e && e.name === "AbortError") throw e; return null; };
    return Promise.all([toronto(q, signal).catch(soft), osm(q, signal).catch(soft)]).then(function (both) {
      var city = both[0], other = both[1];
      if (!city && !other) throw new Error("no geocoder reachable");
      city = (city || []).slice(0, LIMIT);
      var near = function (a, b) {
        return Math.abs(a.lat - b.lat) < 0.00036 && Math.abs(a.lon - b.lon) < 0.0005;
      };
      var key = function (r) { return String(r.label).toLowerCase().replace(/[^a-z0-9]/g, ""); };
      var extra = (other || []).filter(function (o) {
        return !city.some(function (c) { return near(c, o) || key(c) === key(o); });
      });
      return city.concat(extra).slice(0, LIMIT);
    });
  }

  // ---------------------------------------------------------------- widget

  function mount(opts) {
    injectCss();
    var host = typeof opts.container === "string"
      ? document.querySelector(opts.container) : opts.container;
    if (!host) return null;

    var wrap = document.createElement("div");
    wrap.className = "ms-wrap";
    wrap.innerHTML =
      '<input class="ms-input" type="search" autocomplete="off" spellcheck="false"' +
      (opts.inputId ? ' id="' + esc(opts.inputId) + '"' : "") +
      ' role="combobox" aria-expanded="false" aria-autocomplete="list"' +
      ' placeholder="' + esc(opts.placeholder || "Search an address") + '">' +
      '<button class="ms-clear" type="button" aria-label="Clear" hidden>&times;</button>' +
      '<ul class="ms-list" role="listbox" hidden></ul>';
    host.appendChild(wrap);

    var input = wrap.querySelector(".ms-input");
    var clear = wrap.querySelector(".ms-clear");
    var list = wrap.querySelector(".ms-list");
    var rows = [];
    var active = -1;
    var timer = null;
    var ctrl = null;

    function close() {
      list.hidden = true;
      input.setAttribute("aria-expanded", "false");
      active = -1;
    }

    function note(text) {
      list.innerHTML = '<li class="ms-note">' + esc(text) + "</li>";
      list.hidden = false;
      input.setAttribute("aria-expanded", "true");
    }

    function render() {
      if (!rows.length) { note("No matches"); return; }
      list.innerHTML = rows.map(function (r, i) {
        return '<li class="ms-item" role="option" data-i="' + i + '">' +
          "<b>" + esc(r.label) + "</b>" +
          (r.detail ? "<span>" + esc(r.detail) + "</span>" : "") + "</li>";
      }).join("") +
        '<li class="ms-credit">Addresses from the ' +
        '<a href="https://open.toronto.ca/" target="_blank" rel="noopener">City of Toronto</a> and ' +
        '<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">' +
        "OpenStreetMap</a></li>";
      list.hidden = false;
      input.setAttribute("aria-expanded", "true");
    }

    function highlight(n) {
      var items = list.querySelectorAll(".ms-item");
      if (!items.length) return;
      if (active >= 0 && items[active]) items[active].classList.remove("ms-on");
      active = (n + items.length) % items.length;
      items[active].classList.add("ms-on");
      items[active].scrollIntoView({ block: "nearest" });
    }

    function choose(i) {
      var r = rows[i];
      if (!r) return;
      input.value = r.label + (r.detail ? ", " + r.detail : "");
      clear.hidden = false;
      close();
      if (opts.onSelect) opts.onSelect(r);
    }

    function run(q) {
      if (ctrl) ctrl.abort();
      ctrl = new AbortController();
      geocode(q, ctrl.signal).then(function (res) {
        rows = res;
        render();
      }).catch(function (e) {
        if (e && e.name === "AbortError") return;
        rows = [];
        note("Search is unavailable just now");
      });
    }

    input.addEventListener("input", function () {
      var q = input.value.trim();
      clear.hidden = !q;
      if (timer) clearTimeout(timer);
      if (q.length < MIN_CHARS) { rows = []; close(); return; }
      timer = setTimeout(function () { run(q); }, DEBOUNCE_MS);
    });

    input.addEventListener("keydown", function (e) {
      if (e.key === "ArrowDown") { e.preventDefault(); highlight(active + 1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); highlight(active - 1); }
      else if (e.key === "Enter") {
        e.preventDefault();
        if (active >= 0) choose(active);
        // Only take the first result unprompted when it is the only one. Toronto has a
        // Spring Garden Avenue and a Spring Garden Road at opposite ends of the city, and
        // a search for one ranks the other second: picking silently would land the user
        // somewhere plausible and wrong. With several matches, highlight and let them choose.
        else if (rows.length === 1) choose(0);
        else if (rows.length) highlight(0);
        else if (input.value.trim().length >= MIN_CHARS) {
          if (timer) clearTimeout(timer);
          run(input.value.trim());
        }
      } else if (e.key === "Escape") { close(); input.blur(); }
    });

    list.addEventListener("mousedown", function (e) {
      var li = e.target.closest(".ms-item");
      if (li) { e.preventDefault(); choose(Number(li.dataset.i)); }
    });

    clear.addEventListener("click", function () {
      input.value = "";
      clear.hidden = true;
      rows = [];
      close();
      input.focus();
      if (opts.onClear) opts.onClear();
    });

    document.addEventListener("click", function (e) {
      if (!wrap.contains(e.target)) close();
    });

    return { input: input, element: wrap, close: close };
  }

  window.MapSearch = { mount: mount, geocode: geocode, BBOX: BBOX };
})();
