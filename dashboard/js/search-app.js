// DOM, map and events for the school search page. The matching rules live in
// search-core.js so they can be tested without a browser.
import * as S from "./scope.js";
import * as Q from "./search-core.js";

const PAGE = 50;              // results added per "Show more"
const MAX_PINS = 250;         // pins drawn for the current results
const PUNJAB = { center: [30.9, 72.7], zoom: 6 };
const FIT_MAX_ZOOM = 14;
const SELECT_ZOOM = 14;
const PIN_FOCUS = { radius: 10, color: "#7c2d12", weight: 2, fillColor: "#f97316", fillOpacity: 1 };
const PIN_RESULT = { radius: 5, color: "#1d4ed8", weight: 1, fillColor: "#60a5fa", fillOpacity: 0.85 };
const BADGE = {
  mapped: "ok",
  outside: "bad",
  coord_error: "bad",
  lookup_error: "bad",
  no_coords: "warn",
  not_in_sis: "muted",
  pending: "muted",
};
const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

const $ = (id) => document.getElementById(id);
const esc = Q.escapeHtml;
const fmt = S.formatCount;

let model = null;
let index = null;
let map = null;
let pinLayer = null;
let pinsByRow = new Map();

const view = {
  q: "",
  district: null,
  wing: null,
  status: null,
  selected: null,   // row index shown in the detail panel
  limit: PAGE,
  result: null,
};

function debounce(fn, ms) {
  let timer = 0;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

function mapsUrl(lat, lon) {
  return `https://www.google.com/maps/search/?api=1&query=${lat},${lon}`;
}

function badge(statusKey, label) {
  return `<span class="badge badge-${BADGE[statusKey] ?? "muted"}">${esc(label)}</span>`;
}

function setMessage(text, tone = "") {
  const el = $("search-message");
  el.textContent = text;
  el.dataset.tone = tone;
}

function plural(n, one, many = `${one}s`) {
  return `${fmt(n)} ${n === 1 ? one : many}`;
}

function hasFilters() {
  return Boolean(view.district || view.wing || view.status);
}

// ---- boot ----------------------------------------------------------------

async function start() {
  try {
    const res = await fetch("data/schools.json");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    model = S.createModel(await res.json());
  } catch (err) {
    const el = $("fatal");
    el.hidden = false;
    el.textContent = `Could not load the school data (${err.message}). Build it with: python run.py dashboard`;
    return;
  }

  renderHeader();
  fillFilters();
  bindControls();
  setupMap();

  // The index touches every school, so let the page paint first.
  setMessage(`Indexing ${fmt(model.rows.length)} schools…`);
  await new Promise((resolve) => setTimeout(resolve, 30));
  index = Q.buildIndex(model);
  setMessage("");

  openFromHash();
}

function renderHeader() {
  const d = model.data;
  const when = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Karachi",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(d.built_at));
  const built = $("built-at");
  built.dateTime = d.built_at;
  built.textContent = `${when} PKT`;
  $("header-stats").innerHTML =
    `<b>${fmt(d.counts.schools)}</b> schools · ${fmt(d.counts.districts)} districts · ` +
    `${fmt(d.counts.mapped)} with coordinates`;
  $("welcome-total").textContent = fmt(d.counts.schools);
}

function fillFilters() {
  const d = model.data;
  for (const item of d.districts) $("f-district").append(new Option(item.name, item.id));
  for (const item of d.wings) $("f-wing").append(new Option(item.label, item.code));
  for (const item of d.statuses) $("f-status").append(new Option(item.label, item.key));
}

// ---- search --------------------------------------------------------------

function filterState() {
  return { district: view.district, wing: view.wing, status: view.status };
}

function filterFn() {
  return hasFilters() ? (i) => Q.rowMatchesState(model, i, filterState()) : null;
}

// With no query, the filters alone define the list (every school in a district, say).
function browseResults(limit) {
  const C = model.C;
  const districtCounts = new Array(model.data.districts.length).fill(0);
  const rows = [];
  for (let i = 0; i < model.rows.length; i++) {
    if (!Q.rowMatchesState(model, i, filterState())) continue;
    districtCounts[model.rows[i][C.district]] += 1;
    rows.push(i);
  }
  rows.sort((a, b) => collator.compare(model.rows[a][C.name], model.rows[b][C.name]));
  return {
    kind: "browse",
    total: rows.length,
    truncated: rows.length > limit,
    districtCounts,
    results: rows.slice(0, limit).map((i) => ({
      i,
      score: 0,
      emis: String(model.rows[i][C.emis]),
      nameHits: [],
      placeHits: [],
      approximate: false,
    })),
  };
}

function currentResults(limit = view.limit) {
  const text = view.q.trim();
  if (!text && !hasFilters()) {
    // Nothing to search for and nothing filtered: the welcome panel is the page.
    return {
      kind: "empty",
      total: 0,
      results: [],
      districtCounts: new Array(model.data.districts.length).fill(0),
    };
  }
  return text ? Q.search(index, text, { limit, filter: filterFn() }) : browseResults(limit);
}

function runSearch({ keepSelection = false } = {}) {
  let result;
  try {
    result = currentResults();
  } catch (err) {
    setMessage(`Search failed: ${err.message}`, "warn");
    return;
  }
  view.result = result;
  const rows = result.results.map((r) => r.i);
  if (!keepSelection || view.selected === null || !rows.includes(view.selected)) {
    view.selected = rows.length ? rows[0] : null;
  }
  renderAll();
  writeHash();
}

// ---- rendering -----------------------------------------------------------

function renderAll() {
  renderCount();
  renderFacets();
  renderResults();
  renderDetail();
  renderMap();
}

function renderCount() {
  const r = view.result;
  const text = view.q.trim();
  const idle = !text && !hasFilters();

  $("welcome").hidden = !idle;
  $("results-count").textContent = r.total ? `· ${plural(r.total, "school")}` : "";

  const empty = $("empty");
  if (r.total > 0) {
    empty.hidden = true;
  } else if (idle) {
    empty.hidden = true;
  } else {
    empty.hidden = false;
    empty.innerHTML = emptyMessage();
  }

  if (r.kind === "partial") {
    setMessage("No school has all of those words, so the closest matches are shown.", "warn");
  } else {
    setMessage("");
  }
}

function emptyMessage() {
  const query = esc(view.q.trim());
  const tips = [];
  if (hasFilters()) tips.push("a district, wing or status filter is narrowing the list");
  if (/\d{5,}/.test(query)) tips.push("EMIS codes are 8 digits — fewer digits act as a prefix");
  if (query.split(/\s+/).length > 3) tips.push("try fewer words");
  const actions = [];
  if (hasFilters()) actions.push('<button class="chip" type="button" data-action="clear-filters">Clear filters</button>');
  if (query) actions.push('<button class="chip" type="button" data-action="clear-query">Clear search</button>');
  return `<p><b>No school matches “${query}”.</b></p>
    <p class="muted small">${tips.length ? `Check that ${tips.join(", ")}.` : "Check the spelling, or search for a place name."}
      This snapshot lists government SIS schools only, so private schools are not included.</p>
    ${actions.length ? `<div class="examples">${actions.join("")}</div>` : ""}`;
}

function renderFacets() {
  const row = $("facets");
  const r = view.result;
  const ranked = r.districtCounts
    .map((count, i) => ({ count, item: model.data.districts[i] }))
    .filter((x) => x.count > 0)
    .sort((a, b) => b.count - a.count || collator.compare(a.item.name, b.item.name))
    .slice(0, 6);

  if (view.district || ranked.length < 2) {
    row.hidden = true;
    row.innerHTML = "";
    return;
  }
  row.hidden = false;
  row.innerHTML = `<span class="label">Districts:</span>${ranked.map((x) => (
    `<button class="chip" type="button" data-district="${esc(x.item.id)}">${esc(x.item.name)} <b>${fmt(x.count)}</b></button>`
  )).join("")}`;
}

function wingCode(i) {
  return model.data.wings[model.rows[i][model.C.wing]].code;
}

function resultMeta(d, hit) {
  const place = [d.district, d.tehsil, d.markaz].filter(Boolean);
  const placeHtml = place.map((part) => Q.highlightHtml(part, hit.placeHits)).join(" › ");
  return `<span class="mono emis">${esc(d.emis)}</span> · ${placeHtml}`;
}

function resultTags(i, d, hit) {
  const tags = [`<span class="badge badge-muted">${esc(wingCode(i))}</span>`];
  if (!d.mapped) tags.push(badge(d.statusKey, d.status));
  if (hit.approximate) tags.push('<span class="badge badge-approx">Approximate</span>');
  if (hit.placeHits && hit.placeHits.length) tags.push('<span class="badge badge-place">Matched place</span>');
  return tags.join("");
}

function renderResults() {
  const list = $("results");
  const r = view.result;
  const rows = r.results;

  if (!rows.length) {
    list.innerHTML = "";
    $("more-row").hidden = true;
    syncActiveDescendant();
    return;
  }

  list.innerHTML = rows.map((hit) => {
    const d = S.rowDetails(model, hit.i);
    const selected = hit.i === view.selected;
    return `<li class="result${selected ? " is-selected" : ""}" id="res-${hit.i}" data-row="${hit.i}"
        role="option" aria-selected="${selected}">
      <button class="result-btn" type="button" tabindex="-1">
        <span class="result-name">${Q.highlightHtml(d.name, hit.nameHits)}</span>
        <span class="result-meta">${resultMeta(d, hit)}</span>
        <span class="result-tags">${resultTags(hit.i, d, hit)}</span>
      </button>
    </li>`;
  }).join("");

  const more = $("more-row");
  const left = r.total - rows.length;
  more.hidden = left <= 0;
  if (left > 0) $("more-note").textContent = `${fmt(left)} more to load`;
  syncActiveDescendant();
}

function syncActiveDescendant() {
  const input = $("search-input");
  input.setAttribute("aria-controls", "results");
  if (view.selected === null) {
    input.removeAttribute("aria-activedescendant");
    return;
  }
  input.setAttribute("aria-activedescendant", `res-${view.selected}`);
  document.getElementById(`res-${view.selected}`)?.scrollIntoView({ block: "nearest" });
}

function renderDetail() {
  const body = $("detail-body");
  const close = $("detail-close");
  if (view.selected === null) {
    body.innerHTML = '<p class="muted small">Select a result to see its details and location.</p>';
    close.hidden = true;
    $("detail-title").textContent = "School";
    return;
  }
  const d = S.rowDetails(model, view.selected);
  const hasCoords = d.lat !== null && d.lon !== null;
  const browseHash = S.selectionToHash(model, S.selectionForRow(model, view.selected), d.emis);
  close.hidden = false;
  body.innerHTML = `
    <h3 class="detail-name">${esc(d.name)}</h3>
    <p class="detail-emis">EMIS <b class="mono">${esc(d.emis)}</b>${d.schoolId ? ` · SIS ID <span class="mono">${esc(d.schoolId)}</span>` : ""}</p>
    <dl class="facts">
      <div><dt>District</dt><dd>${esc(d.district)}</dd></div>
      <div><dt>Tehsil</dt><dd>${esc(d.tehsil)}</dd></div>
      <div><dt>Markaz</dt><dd>${esc(d.markaz || "—")}</dd></div>
      <div><dt>Wing</dt><dd>${esc(d.wing)}</dd></div>
      <div><dt>Coordinates</dt><dd class="mono">${hasCoords ? `${S.formatCoord(d.lat)}, ${S.formatCoord(d.lon)}` : "—"}</dd></div>
      <div><dt>Status</dt><dd>${badge(d.statusKey, d.status)}</dd></div>
    </dl>
    <div class="detail-actions">
      ${hasCoords ? `<a class="btn" href="${mapsUrl(d.lat, d.lon)}" target="_blank" rel="noopener">Google Maps</a>` : ""}
      <a class="btn" href="index.html#${browseHash}">Open in browse view</a>
      <button class="btn ghost" type="button" data-copy="${esc(d.emis)}">Copy EMIS</button>
    </div>
    ${hasCoords ? "" : '<p class="muted small">SIS has no coordinates for this school, so it has no map pin.</p>'}`;
}

function mapNote(mappable) {
  const r = view.result;
  if (!r.total) return "No results to map.";
  if (!mappable.length) return "None of these results has a map position. See the list.";
  const drawn = Math.min(mappable.length, MAX_PINS);
  const unlocated = r.results.length - mappable.length;
  const parts = [`${fmt(drawn)} pin${drawn === 1 ? "" : "s"} for ${plural(r.total, "result")}.`];
  if (unlocated > 0) parts.push(`${fmt(unlocated)} shown without coordinates.`);
  if (r.total > r.results.length) parts.push("Load more to map the rest.");
  parts.push("Click a pin to open it.");
  return parts.join(" ");
}

// ---- map -----------------------------------------------------------------

function setupMap() {
  map = L.map("detail-map", { preferCanvas: true, scrollWheelZoom: false }).setView(PUNJAB.center, PUNJAB.zoom);
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);
  pinLayer = L.layerGroup().addTo(map);
}

function renderMap() {
  if (!map) return;
  pinLayer.clearLayers();
  pinsByRow = new Map();

  const r = view.result;
  const mappable = r ? r.results.filter((hit) => S.rowDetails(model, hit.i).mapped) : [];
  const drawn = mappable.slice(0, MAX_PINS);
  const bounds = L.latLngBounds();

  for (const hit of drawn) {
    const d = S.rowDetails(model, hit.i);
    const selected = hit.i === view.selected;
    const pin = L.circleMarker([d.lat, d.lon], selected ? PIN_FOCUS : PIN_RESULT);
    pin.bindTooltip(esc(d.name), { direction: "top", offset: [0, -6] });
    pin.on("click", () => selectRow(hit.i, { fly: true }));
    pin.addTo(pinLayer);
    pinsByRow.set(hit.i, pin);
    bounds.extend([d.lat, d.lon]);
  }

  $("map-note").textContent = mapNote(mappable);

  const selectedDetails = view.selected === null ? null : S.rowDetails(model, view.selected);
  if (selectedDetails?.mapped) bounds.extend([selectedDetails.lat, selectedDetails.lon]);

  if (drawn.length) map.fitBounds(bounds, { padding: [24, 24], maxZoom: FIT_MAX_ZOOM });
  else map.setView(PUNJAB.center, PUNJAB.zoom);
}

// ---- selection and state -------------------------------------------------

function paintPins() {
  for (const [row, pin] of pinsByRow) pin.setStyle(row === view.selected ? PIN_FOCUS : PIN_RESULT);
  pinsByRow.get(view.selected)?.bringToFront();
}

function selectRow(i, { fly = false } = {}) {
  view.selected = i;
  document.querySelectorAll(".result.is-selected").forEach((el) => {
    el.classList.remove("is-selected");
    el.setAttribute("aria-selected", "false");
  });
  const el = document.getElementById(`res-${i}`);
  if (el) {
    el.classList.add("is-selected");
    el.setAttribute("aria-selected", "true");
    el.scrollIntoView({ block: "nearest" });
  }
  syncActiveDescendant();
  renderDetail();
  paintPins();
  if (fly) {
    const d = S.rowDetails(model, i);
    if (d.mapped) map.setView([d.lat, d.lon], Math.max(map.getZoom(), SELECT_ZOOM), { animate: true });
  }
  writeHash();
}

function moveSelection(delta) {
  const rows = view.result?.results ?? [];
  if (!rows.length) return;
  const at = rows.findIndex((hit) => hit.i === view.selected);
  const next = Math.min(rows.length - 1, Math.max(0, (at < 0 ? 0 : at) + delta));
  selectRow(rows[next].i);
}

function currentHash() {
  return Q.stateToHash({
    q: view.q.trim(),
    district: view.district,
    wing: view.wing,
    status: view.status,
    emis: view.selected === null ? null : String(model.rows[view.selected][model.C.emis]),
  });
}

function writeHash() {
  const hash = currentHash();
  history.replaceState(null, "", hash ? `#${hash}` : `${location.pathname}${location.search}`);
}

function openFromHash() {
  const state = Q.stateFromHash(model, location.hash);
  view.q = state.q;
  view.district = state.district;
  view.wing = state.wing;
  view.status = state.status;
  view.limit = PAGE;
  // An old-style link that only carries a school (#e=37110028) still opens that
  // school, by turning the code into the query.
  if (!view.q && !hasFilters() && state.emis) view.q = state.emis;
  $("search-input").value = view.q;
  $("search-clear").hidden = !view.q;
  $("f-district").value = state.district ?? "";
  $("f-wing").value = state.wing ?? "";
  $("f-status").value = state.status ?? "";
  renderFilterChips();
  runSearch({ keepSelection: false });
  const i = state.emis ? S.findEmis(model, state.emis) : -1;
  if (i >= 0 && view.result.results.some((hit) => hit.i === i)) selectRow(i, { fly: true });
}

// ---- controls ------------------------------------------------------------

const onSearchInput = debounce(() => {
  view.q = $("search-input").value;
  view.limit = PAGE;
  $("search-clear").hidden = !view.q;
  runSearch({ keepSelection: false });
}, 130);

function clearQuery() {
  view.q = "";
  $("search-input").value = "";
  $("search-clear").hidden = true;
  view.limit = PAGE;
  runSearch({ keepSelection: false });
  $("search-input").focus();
}

function setFilter(level, value) {
  view[level] = value || null;
  view.limit = PAGE;
  $(`f-${level}`).value = value ?? "";
  renderFilterChips();
  runSearch({ keepSelection: false });
}

function renderFilterChips() {
  const d = model.data;
  const chips = [];
  if (view.district) {
    const item = d.districts.find((x) => x.id === view.district);
    chips.push(`<button class="chip is-active" type="button" data-clear="district">${esc(item?.name ?? view.district)} ✕</button>`);
  }
  if (view.wing) {
    const item = d.wings.find((x) => x.code === view.wing);
    chips.push(`<button class="chip is-active" type="button" data-clear="wing">${esc(item?.code ?? view.wing)} ✕</button>`);
  }
  if (view.status) {
    const item = d.statuses.find((x) => x.key === view.status);
    chips.push(`<button class="chip is-active" type="button" data-clear="status">${esc(item?.label ?? view.status)} ✕</button>`);
  }
  $("active-filters").innerHTML = chips.length ? `<span class="label">Filters:</span>${chips.join("")}` : "";
  $("f-reset").hidden = !chips.length;
}

function downloadCsv() {
  const text = view.q.trim()
    ? Q.search(index, view.q, { limit: 40000, filter: filterFn() })
    : browseResults(40000);
  const rowIdxs = text.results.map((r) => r.i);
  const csv = "\uFEFF" + S.toCsv(model, rowIdxs);
  const slug = (view.q.trim() || [view.district, view.wing, view.status].filter(Boolean).join("-") || "all-punjab")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: `sis-schools-${slug}.csv` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    setMessage(`Copied EMIS ${text}.`, "ok");
  } catch {
    setMessage(`Could not copy — EMIS ${text} is on the card.`, "warn");
  }
}

function bindControls() {
  $("search-input").addEventListener("input", () => {
    $("search-clear").hidden = !$("search-input").value;
    onSearchInput();
  });

  $("search-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (view.selected !== null) selectRow(view.selected, { fly: true });
  });

  $("search-input").addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") { event.preventDefault(); moveSelection(1); }
    else if (event.key === "ArrowUp") { event.preventDefault(); moveSelection(-1); }
    else if (event.key === "Escape") { event.preventDefault(); clearQuery(); }
    else if (event.key === "Enter" && view.selected !== null) {
      event.preventDefault();
      selectRow(view.selected, { fly: true });
    }
  });

  $("search-clear").addEventListener("click", clearQuery);

  $("results").addEventListener("click", (event) => {
    const li = event.target.closest("li[data-row]");
    if (li) selectRow(Number(li.dataset.row), { fly: true });
  });

  $("results").addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") { event.preventDefault(); moveSelection(1); }
    else if (event.key === "ArrowUp") { event.preventDefault(); moveSelection(-1); }
    else if (event.key === "Enter" && view.selected !== null) {
      event.preventDefault();
      selectRow(view.selected, { fly: true });
    }
  });

  for (const level of ["district", "wing", "status"]) {
    $(`f-${level}`).addEventListener("change", (event) => setFilter(level, event.target.value));
  }

  $("f-reset").addEventListener("click", () => {
    for (const level of ["district", "wing", "status"]) {
      view[level] = null;
      $(`f-${level}`).value = "";
    }
    renderFilterChips();
    view.limit = PAGE;
    runSearch({ keepSelection: true });
  });

  $("facets").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-district]");
    if (btn) setFilter("district", btn.dataset.district);
  });

  $("examples").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-q]");
    if (!btn) return;
    view.q = btn.dataset.q;
    $("search-input").value = view.q;
    $("search-clear").hidden = false;
    view.limit = PAGE;
    runSearch({ keepSelection: false });
    $("search-input").focus();
  });

  $("more").addEventListener("click", () => {
    view.limit += PAGE;
    runSearch({ keepSelection: true });
  });

  $("download").addEventListener("click", downloadCsv);

  $("detail-close").addEventListener("click", () => {
    view.selected = null;
    renderDetail();
    paintPins();
    document.querySelectorAll(".result.is-selected").forEach((el) => {
      el.classList.remove("is-selected");
      el.setAttribute("aria-selected", "false");
    });
    syncActiveDescendant();
    writeHash();
  });

  $("detail-body").addEventListener("click", (event) => {
    const copy = event.target.closest("button[data-copy]");
    if (copy) copyText(copy.dataset.copy);
  });

  $("active-filters").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-clear]");
    if (btn) setFilter(btn.dataset.clear, "");
  });

  $("empty").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-action]");
    if (!btn) return;
    if (btn.dataset.action === "clear-filters") $("f-reset").click();
    if (btn.dataset.action === "clear-query") clearQuery();
  });

  // "/" or Ctrl/Cmd-K jumps to the search box from anywhere on the page.
  document.addEventListener("keydown", (event) => {
    const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(event.target.tagName);
    if ((event.key === "/" && !typing) || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k")) {
      event.preventDefault();
      $("search-input").focus();
      $("search-input").select();
    }
  });

  // Back/forward and pasted links restore the query, filters and school.
  window.addEventListener("hashchange", () => {
    if (location.hash.replace(/^#/, "") !== currentHash()) openFromHash();
  });
}

start();
