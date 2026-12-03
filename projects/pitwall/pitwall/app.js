/**
 * Pitwall front end.
 *
 * Loads the dataset (from the REST API, or from the bundled data.json when
 * the page is hosted statically) and renders one of four hash-routed views:
 *   #dashboard        season overview
 *   #profiles[/<id>]  constructor search and individual profiles
 *   #comparison       side-by-side comparison of 2–4 constructors
 *   #insights         rankings, title counts and calculated observations
 *
 * All statistics come from analytics.js, which the Express API also uses.
 */
import {
  seasonStats,
  progression,
  profile,
  insights,
  csv,
  SCORING,
  POINTS_2025,
} from "./analytics.js";
import { theme, token, setupTheme, setupHeader } from "./theme.js";

/* ---------- Small helpers ---------- */

/** Shorthand for document.getElementById. */
const $ = (id) => document.getElementById(id);

/** Escapes text before it is inserted into HTML, to prevent injection. */
const escape = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );

/** Formats a number for display (e.g. 2659 → "2,659"); missing values show "—". */
const number = (value) =>
  value == null
    ? "—"
    : Number(value).toLocaleString("en-US", { maximumFractionDigits: 1 });

/**
 * Fixed colours for well-known teams, keyed by constructor reference: bright
 * on the dark theme, deeper on the light one so lines and bars stay readable.
 */
const colors = {
  dark: {
    mclaren: "#ff963d",
    ferrari: "#ff4b5b",
    mercedes: "#40d6bf",
    red_bull: "#6692ff",
    williams: "#58baff",
    aston_martin: "#69b397",
    alpine: "#e68ac7",
    sauber: "#a5d85b",
    rb: "#9f9aff",
    haas: "#ccd2dc",
    renault: "#ffe16b",
    toro_rosso: "#8995e3",
    racing_point: "#ee9dcb",
    audi: "#d4d4d8",
    cadillac: "#e8c27a",
  },
  light: {
    mclaren: "#ea580c",
    ferrari: "#dc2626",
    mercedes: "#0d9488",
    red_bull: "#2563eb",
    williams: "#0284c7",
    aston_martin: "#15803d",
    alpine: "#db2777",
    sauber: "#65a30d",
    rb: "#7c3aed",
    haas: "#64748b",
    renault: "#ca8a04",
    toro_rosso: "#4f46e5",
    racing_point: "#be185d",
    audi: "#52525b",
    cadillac: "#a16207",
  },
};

/* ---------- Application state ---------- */

let data; // full dataset: constructors, seasons, races, results, standings
let year; // currently selected season
let page = "dashboard"; // current route
let selected = null; // constructor IDs chosen on the comparison page
let charts = []; // Chart.js instances, destroyed before each re-render
let exportedRows = []; // rows written by the "Export results" CSV button
let scoring = loadScoring(); // "official" or "rescored" (2025 points system)
// Motion is skipped when the visitor asks for less of it (and in the media recordings).
const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
/**
 * How each kind of render moves, in the style of the tour video (render() takes the name):
 *   enter   a new view (first load, the view switcher, a team link): its heading and cards
 *           rise in one after another, its charts draw and its numbers count up
 *   open    a team card growing into its profile: as "enter", but the banner is the card
 *   change  new numbers in the same view (season, constructor filter): the charts draw
 *           again, the numbers count from their old values and the standings rows slide
 *   rescore the same races under the other points system: numbers count, rows slide
 *   none    theme switch, comparison picks, legend toggles: instant
 */
const MOTIONS = {
  enter: { rise: true, draw: true, count: true, scroll: true },
  open: { rise: true, draw: true, count: true, scroll: true },
  change: { draw: true, count: true, slide: true },
  rescore: { count: true, slide: true },
  none: {},
};
let motion = MOTIONS.none; // how the render in progress moves
let lastRoute = null; // the route drawn last, so numbers count from their old values in it
let replay = null; // the season replay in progress, if any (playSeason)
let waiting = []; // motion waiting for its part of the page to scroll into view (whenSeen)

/* ---------- Points system ---------- */

/** True when the re-scored (2025 points system) view is selected. */
const rescored = () => scoring === "rescored";

/** Season statistics for the selected points system. */
const stats = (y, ids = []) => seasonStats(data, y, ids, scoring);

/** Reads the last chosen points system; storage can be blocked, so default to official. */
function loadScoring() {
  try {
    const saved = localStorage.getItem("pitwall-scoring");
    return SCORING.includes(saved) ? saved : "official";
  } catch {
    return "official";
  }
}

/** Remembers the chosen points system for the next visit (if storage is allowed). */
function saveScoring() {
  try {
    localStorage.setItem("pitwall-scoring", scoring);
  } catch {
    // Private browsing or blocked storage: the choice just is not remembered.
  }
}

/**
 * Returns a constructor's colour. Teams without a fixed colour get a stable
 * colour generated from their ID, so they look the same on every page.
 */
const color = (id) =>
  colors[theme()][data.constructors.find((c) => c.id === id)?.ref] ??
  `hsl(${(id * 137) % 360} 55% ${theme() === "dark" ? 65 : 42}%)`;

/* ---------- Reusable HTML builders ---------- */

/** Team name with a coloured stripe, linking to the team's profile. */
const teamName = (t) => `
  <a class="team-link" href="#profiles/${t.id}">
    <span class="team-stripe" style="--team:${color(t.id)}"></span>${escape(t.name)}
  </a>`;

/**
 * A headline number card, e.g. "Grand Prix wins: 24". A numeric value keeps
 * its raw number in data-value, so it can count up to it (countMetrics).
 */
const metric = (label, value, detail, icon) => `
  <div class="metric">
    <div class="metric-label">
      ${label}<span class="metric-icon" aria-hidden="true">${icon}</span>
    </div>
    <div class="metric-value"${typeof value === "number" ? ` data-value="${value}"` : ""}>${typeof value === "number" ? number(value) : value}</div>
    <div class="metric-detail">${detail}</div>
  </div>`;

/** Heading shared by text panels and chart panels. */
const panelHead = (title, subtitle, actions = "") => `
  <div class="panel-head">
    <div>
      <h2>${title}</h2>
      <p class="panel-subtitle">${subtitle}</p>
    </div>
    ${actions}
  </div>`;

/** A content panel with a title, subtitle and arbitrary body HTML. */
const panel = (title, subtitle, body, extra = "") => `
  <section class="panel ${extra}">
    ${panelHead(title, subtitle)}
    ${body}
  </section>`;

/**
 * A panel holding an empty <canvas>. The chart itself is drawn afterwards by
 * makeChart(); the PNG button and legend are wired up in render().
 */
const chartPanel = (id, title, subtitle, extra = "", actions = "") => `
  <section class="panel ${extra}">
    ${panelHead(
      title,
      subtitle,
      `<div class="panel-actions">${actions}<button class="small-button" data-chart="${id}" aria-label="Download ${title} as PNG">PNG</button></div>`,
    )}
    <div class="chart-wrap">
      <canvas id="${id}" role="img" aria-label="${title}"></canvas>
    </div>
    <div class="chart-legend" id="${id}-legend"></div>
  </section>`;

/**
 * Wraps table markup so wide tables scroll horizontally on small screens. The wrapper can take
 * keyboard focus, so it can also be scrolled without a mouse. It is a labelled region, named
 * after its panel (`label`), so each table on a page is its own landmark.
 */
const scrollTable = (head, rows, label, className = "standings") => `
  <div class="table-scroll" tabindex="0" role="region" aria-label="${escape(label)}">
    <table class="${className}">
      <thead><tr>${head.map((h) => `<th scope="col">${h}</th>`).join("")}</tr></thead>
      <tbody>${rows.join("")}</tbody>
    </table>
  </div>`;

/** One standings row. Compact rows show a points bar instead of extra columns. */
function standingsRow(t, compact, maxPoints) {
  const rank = t.excluded
    ? "EX"
    : t.rank == null
      ? "—"
      : String(t.rank).padStart(2, "0");
  if (compact) {
    const width = Math.max(0, ((t.points ?? 0) / maxPoints) * 100);
    return `
      <tr data-team="${t.id}">
        <td class="rank">${rank}</td>
        <td>${teamName(t)}</td>
        <td class="points">
          ${number(t.points)}
          <div class="bar-track">
            <div class="bar-fill" style="width:${width}%;--team:${color(t.id)}"></div>
          </div>
        </td>
      </tr>`;
  }
  return `
    <tr data-team="${t.id}">
      <td class="rank">${rank}</td>
      <td>${teamName(t)}</td>
      <td class="points">${number(t.points)}</td>
      ${rescored() ? officialCell(t) : ""}
      <td>${t.wins}</td>
      <td>${t.podiums}</td>
      <td>${t.races}</td>
      <td>${number(t.average)}</td>
    </tr>`;
}

/**
 * Table cell with the official position, shown next to re-scored points.
 * ▲ means the team ranks higher with 2025 points, ▼ lower.
 */
function officialCell(t) {
  if (t.officialRank == null) return "<td>—</td>";
  if (t.excluded) return "<td>EX</td>";
  const change = t.officialRank - t.rank;
  const places = Math.abs(change) === 1 ? "place" : "places";
  const badge = change
    ? `<span class="change ${change > 0 ? "up" : "down"}" title="${Math.abs(change)} ${places} ${change > 0 ? "higher" : "lower"} with 2025 points">${change > 0 ? "▲" : "▼"}${Math.abs(change)}</span>`
    : "";
  return `<td class="official">P${t.officialRank} ${badge}</td>`;
}

/** Constructor standings table (compact = top-five summary version), named `label`. */
function table(rows, label, compact = false) {
  const maxPoints = Math.max(1, ...rows.map((t) => t.points ?? 0));
  const head = compact
    ? ["POS", "CONSTRUCTOR", "POINTS"]
    : [
        "POS",
        "CONSTRUCTOR",
        "POINTS",
        ...(rescored() ? ["OFFICIAL"] : []),
        "WINS",
        "PODIUMS",
        "RACES",
        "AVG FINISH",
      ];
  return scrollTable(
    head,
    rows.map((t) => standingsRow(t, compact, maxPoints)),
    label,
    `standings ${compact ? "compact" : ""}`,
  );
}

/** Numbered list of automatically calculated observations for the season. */
function observationList() {
  const rows = insights(data, year, scoring).map(
    (item, n) => `
      <article class="insight-row">
        <div class="insight-number">${String(n + 1).padStart(2, "0")}</div>
        <div>
          <h3>${item.title} <span class="muted">/</span> <strong>${escape(item.value)}</strong></h3>
          <p>${escape(item.detail)}</p>
        </div>
      </article>`,
  );
  return `<div class="insight-list">${rows.join("")}</div>`;
}

/* ---------- Charts ---------- */

/* ---------- Motion that waits until it is seen ---------- */

/**
 * Runs `run(seen)` for each of `targets` once it scrolls into view, the way the
 * sections of AI Grid Trader and the case studies reveal (with the same margin:
 * the bottom 8% of the window does not count yet). Targets that come into view
 * together arrive in one call, in page order, so they can be staggered. A new
 * render drops whatever still waits; printing runs it at once (run(seen, true)).
 */
function whenSeen(targets, run) {
  targets = [].concat(targets).filter(Boolean);
  if (!targets.length) return;
  if (!("IntersectionObserver" in window)) return run(targets, true);
  const wait = { left: new Set(targets), run };
  wait.io = new IntersectionObserver(
    (entries) => {
      const now = new Set(
        entries.filter((e) => e.isIntersecting).map((e) => e.target),
      );
      const seen = targets.filter((t) => now.has(t) && wait.left.has(t));
      if (!seen.length) return;
      for (const t of seen) {
        wait.left.delete(t);
        wait.io.unobserve(t);
      }
      if (!wait.left.size) {
        wait.io.disconnect();
        waiting = waiting.filter((w) => w !== wait);
      }
      run(seen, false);
    },
    { rootMargin: "0px 0px -8% 0px" },
  );
  for (const t of targets) wait.io.observe(t);
  waiting.push(wait);
}

/** Drops the motion still waiting to be seen (its page is being replaced). */
function stopWaiting() {
  for (const w of waiting) w.io.disconnect();
  waiting = [];
}

/** Finishes, without motion, everything still waiting (before printing). */
function finishWaiting() {
  const all = waiting;
  waiting = [];
  for (const w of all) {
    w.io.disconnect();
    if (w.left.size) w.run([...w.left], true);
  }
}

/**
 * Line charts draw from left to right, race by race, as in the tour video:
 * everything right of `state.at` (0 to 1 across the plot) is clipped away, and
 * a dot rides the tip of each line. state.at = 1 shows the whole chart.
 */
const revealPlugin = (state) => ({
  id: "reveal",
  beforeDatasetsDraw(chart) {
    if (state.at >= 1) return;
    const { left, right } = chart.chartArea;
    chart.ctx.save();
    chart.ctx.beginPath();
    chart.ctx.rect(0, 0, left + (right - left) * state.at, chart.height);
    chart.ctx.clip();
    state.clipped = true;
  },
  afterDatasetsDraw(chart) {
    if (!state.clipped) return;
    const g = chart.ctx;
    g.restore();
    state.clipped = false;
    const { left, right } = chart.chartArea;
    const x = left + (right - left) * state.at;
    chart.data.datasets.forEach((d, i) => {
      if (!chart.isDatasetVisible(i)) return;
      const y = tipY(chart.getDatasetMeta(i).data, x);
      if (y == null) return;
      g.beginPath();
      g.arc(x, y, 5.5, 0, 2 * Math.PI);
      g.fillStyle = state.ring;
      g.fill();
      g.beginPath();
      g.arc(x, y, 3.5, 0, 2 * Math.PI);
      g.fillStyle = d.borderColor;
      g.fill();
    });
  },
});

/** Height of a drawn line at x, following its curve; null where it has no value. */
function tipY(points, x) {
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (p.skip) continue;
    if (Math.abs(p.x - x) < 0.5) return p.y;
    const q = points[i + 1];
    if (!q || q.skip || x < p.x || x > q.x) continue;
    // The segment is a cubic Bézier through the points' control points.
    const t = (x - p.x) / (q.x - p.x);
    const u = 1 - t;
    const c1 = p.cp2y ?? p.y;
    const c2 = q.cp1y ?? q.y;
    return (
      u * u * u * p.y +
      3 * u * u * t * c1 +
      3 * u * t * t * c2 +
      t * t * t * q.y
    );
  }
  return null;
}

/** Draws a line chart in over `ms`, after `delay` (cancelled if the chart goes away). */
function sweep(chart, ms = 1200, delay = 220) {
  const state = chart.$reveal;
  if (state.done) return; // already shown whole (a PNG export)
  let start;
  const frame = (now) => {
    if (!chart.canvas) return; // destroyed by a newer render
    start ??= now + delay;
    const t = Math.max(0, Math.min(1, (now - start) / ms));
    state.at = t < 1 ? 0.5 - Math.cos(Math.PI * t) / 2 : 1;
    chart.draw();
    if (t < 1) state.raf = requestAnimationFrame(frame);
  };
  state.raf = requestAnimationFrame(frame);
}

/**
 * Writes each bar's value at its end, travelling with the bar as it grows (as
 * in the tour). Left out when the labels would run into each other.
 */
const barValues = {
  id: "barValues",
  afterDatasetsDraw(chart, args, options) {
    const bars = [];
    chart.data.datasets.forEach((d, i) => {
      if (!chart.isDatasetVisible(i)) return;
      chart.getDatasetMeta(i).data.forEach((bar, j) => {
        if (d.data[j] == null) return;
        const now = bar.getProps(["x", "y", "base"], false); // where it is now
        const end = bar.getProps(["y", "base"], true);
        // A value fades in as its bar starts to grow.
        const full = Math.abs(end.base - end.y);
        const grown = Math.abs(now.base - now.y);
        bars.push({
          x: now.x,
          y: now.y,
          alpha: full < 1 ? 1 : Math.min(1, (grown / full) * 3),
          text: (d.format ?? number)(d.data[j]),
        });
      });
    });
    if (!bars.length) return;
    const g = chart.ctx;
    g.save();
    g.font = `600 11.5px ${Chart.defaults.font.family}`;
    const xs = bars.map((b) => b.x).sort((a, b) => a - b);
    const room = Math.min(...xs.slice(1).map((x, i) => x - xs[i]));
    if (bars.every((b) => g.measureText(b.text).width <= room - 4)) {
      g.fillStyle = options.color;
      g.textAlign = "center";
      g.textBaseline = "bottom";
      for (const b of bars) {
        g.globalAlpha = b.alpha;
        g.fillText(b.text, b.x, b.y - 5);
      }
    }
    g.restore();
  },
};

/** Bars rise one after another (once), as on the tour's slides. */
const growBars = (count) => ({
  duration: 800,
  easing: "easeOutQuart",
  delay: (ctx) =>
    ctx.type === "data" && ctx.mode === "default"
      ? 180 + ctx.dataIndex * Math.min(110, 900 / count) + ctx.datasetIndex * 60
      : 0,
  // Later updates (legend toggles, PNG export) are instant again.
  onComplete: ({ chart }) => (chart.options.animation = false),
});

/**
 * Creates a Chart.js chart on the canvas with the given ID, in the style of
 * the tour video, and builds clickable legend buttons that toggle each series.
 * Line charts draw from left to right and bars grow when the render calls for
 * it (motion.draw); otherwise the chart appears at once.
 */
function makeChart(id, type, labels, datasets, options = {}) {
  const lines = type === "line";
  const reveal = { at: lines && motion.draw ? 0 : 1, ring: token("--surface") };
  const chart = new Chart($(id), {
    type,
    data: { labels, datasets },
    plugins: [lines ? revealPlugin(reveal) : barValues],
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false, // the draw-in starts once the chart is seen (below)
      layout: { padding: { top: lines ? 6 : 20 } }, // room for the bar values
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: { display: false }, // replaced by the HTML legend below
        tooltip: {
          backgroundColor: token("--ink"),
          padding: 12,
          titleColor: token("--bg"),
          bodyColor: token("--bg"),
          cornerRadius: 10,
        },
        barValues: { color: token("--ink") },
      },
      scales: {
        x: {
          grid: { display: false },
          ticks: {
            color: token("--muted"),
            font: { size: lines ? 12 : 11 }, // bars: team names, kept small enough to fit
            maxRotation: 0,
            autoSkip: true,
            maxTicksLimit: 8,
          },
          border: { color: token("--line") },
        },
        y: {
          beginAtZero: true,
          grid: { color: token("--line"), drawTicks: false },
          ticks: { color: token("--muted"), padding: 10, font: { size: 12 } },
          border: { display: false },
        },
      },
      ...options,
    },
  });
  chart.$reveal = reveal;
  charts.push(chart);
  // The draw-in waits until the chart scrolls into view: lines sweep across,
  // bars start flat (their reset state) and grow one after another.
  if (motion.draw && !lines) {
    chart.reset();
    chart.draw();
  }
  if (motion.draw)
    whenSeen(chart.canvas, (seen, instant) => {
      if (!chart.canvas) return;
      if (lines && !instant) sweep(chart);
      else if (lines) {
        reveal.at = 1;
        chart.draw();
      } else {
        chart.options.animation = instant ? false : growBars(labels.length);
        chart.update();
      }
    });

  // Accessible legend: one toggle button per data series.
  const legend = $(`${id}-legend`);
  if (legend)
    legend.innerHTML = datasets
      .map((d, i) => {
        const swatch = Array.isArray(d.backgroundColor)
          ? token("--muted")
          : d.backgroundColor;
        return `
          <button class="small-button" data-toggle-chart="${id}" data-series="${i}" aria-pressed="true">
            <span class="swatch${lines ? " line" : ""}" style="--team:${swatch}"></span>${escape(d.label)}
          </button>`;
      })
      .join("");
}

/** Line chart with one series per constructor, in each team's colour. */
function line(id, labels, series) {
  makeChart(
    id,
    "line",
    labels,
    series.map((s) => ({
      label: s.name,
      data: s.values,
      borderColor: color(s.id),
      backgroundColor: color(s.id),
      borderWidth: 2.5,
      // No dots, as in the tour, except on a value with no neighbours (it has no line).
      pointRadius: (ctx) =>
        ctx.dataset.data[ctx.dataIndex] != null &&
        ctx.dataset.data[ctx.dataIndex - 1] == null &&
        ctx.dataset.data[ctx.dataIndex + 1] == null
          ? 3
          : 0,
      pointHoverRadius: 5,
      tension: 0.2,
      spanGaps: false,
    })),
  );
}

/** Cumulative championship points after each round of the selected season. */
function pointsChart(id, ids) {
  const p = progression(data, year, ids, scoring);
  line(
    id,
    p.races.map((r) => `R${r.round} · ${r.name.replace(" Grand Prix", "")}`),
    p.series,
  );
}

/** Bar chart with a single dataset (one bar per label); `format` writes the values on the bars. */
function barChart(id, labels, label, values, colours, borderColor, format) {
  makeChart(id, "bar", labels, [
    {
      label,
      data: values,
      backgroundColor: colours,
      borderColor,
      borderRadius: 4,
      maxBarThickness: 56,
      format,
    },
  ]);
}

/* ---------- View: Overview (#dashboard) ---------- */

function dashboard() {
  const all = stats(year);
  const id = $("constructor").value;
  const teams = id === "all" ? all : all.filter((t) => t.id === Number(id));
  const sum = (key) => teams.reduce((s, t) => s + (t[key] ?? 0), 0);
  const season = data.seasons.find((s) => s.year === year);
  exportedRows = teams;

  const metrics = [
    metric(
      rescored() ? "Points · 2025 system" : "Championship points",
      sum("points"),
      id === "all"
        ? `Across <em>${all.length} constructors</em>`
        : rescored()
          ? "Re-scored total"
          : "Official championship total",
      "◈",
    ),
    metric(
      "Grand Prix wins",
      sum("wins"),
      "Race victories · sprints excluded",
      "⚑",
    ),
    metric(
      "Podium finishes",
      sum("podiums"),
      "Top-three Grand Prix finishes",
      "▥",
    ),
    metric(
      "Grands Prix",
      id === "all" ? season.races : (teams[0]?.races ?? 0),
      `Of ${season.scheduled} scheduled rounds`,
      "▦",
    ),
  ];
  const topFive = `
    ${table(all.slice(0, 5), "Constructor standings", true)}
    <div class="table-bottom">
      <span>Explore the teams behind the numbers</span>
      <a href="#profiles">View teams</a>
    </div>`;

  $("view").innerHTML = `
    <div class="metrics">${metrics.join("")}</div>
    <div class="grid-main">
      ${chartPanel(
        "progress",
        "Championship progression",
        `Cumulative ${rescored() ? "points (2025 system)" : "official points"} after each Grand Prix`,
        "",
        season.races > 1
          ? `<button class="small-button replay-button" id="replay" type="button" title="Play the season one round at a time"><span class="replay-icon" aria-hidden="true"></span><span class="replay-label">Replay</span></button>`
          : "",
      )}
      ${panel("Constructor standings", `${year} season · top five constructors`, topFive)}
    </div>
    <div class="bottom-grid">
      ${chartPanel("wins", "Who owns the podium?", "Grand Prix wins and podium finishes")}
      ${panel("From the pitwall", "The story behind this season’s numbers", observationList())}
    </div>
    ${panel("Season breakdown", "Average finish includes classified Grand Prix finishes only.", table(teams, "Season breakdown"))}`;

  pointsChart(
    "progress",
    teams.slice(0, 5).map((t) => t.id),
  );
  $("replay")?.addEventListener("click", playSeason);
  const leaders = teams.slice(0, 6);
  makeChart(
    "wins",
    "bar",
    leaders.map((t) => t.name),
    [
      {
        label: "Wins",
        data: leaders.map((t) => t.wins),
        backgroundColor: token("--accent"),
        borderColor: token("--accent"),
        borderRadius: 4,
      },
      {
        label: "Podiums",
        data: leaders.map((t) => t.podiums),
        backgroundColor: token("--muted"),
        borderColor: token("--muted"),
        borderRadius: 4,
      },
    ],
  );
}

/* ---------- View: Constructors (#profiles and #profiles/<id>) ---------- */

/** Card linking to a constructor profile, used in the team grid. */
function teamCard(t, searching) {
  const summary = searching
    ? "Explore its championship history"
    : `${year} championship · P${t.rank ?? "—"}`;
  const stats = searching
    ? ["Historical profile", "Season archive"]
    : [`${number(t.points)} points`, `${t.wins} wins`];
  return `
    <a class="team-card" href="#profiles/${t.id}" style="--team:${color(t.id)}">
      <div class="eyebrow">${escape(t.nationality)} CONSTRUCTOR</div>
      <h2>${escape(t.name)}</h2>
      <p>${summary}</p>
      <div class="team-stats"><span>${stats[0]}</span><span>${stats[1]}</span></div>
    </a>`;
}

/**
 * Without an ID: a searchable grid of constructors (this season's teams by
 * default, any team in the archive while searching).
 * With an ID: that constructor's historical profile.
 */
function profiles(id) {
  if (!id) {
    const teams = stats(year);
    exportedRows = teams;
    $("view").innerHTML = `
      <form id="team-search-form" role="search">
        <label class="muted" for="team-search">Find a constructor across the archive</label>
        <input class="search" id="team-search" type="search" placeholder="Search Ferrari, McLaren, Lotus…" />
      </form>
      <div class="team-grid" id="team-grid"></div>`;

    // Re-draw the grid on every keystroke.
    const draw = (query) => {
      const list = query
        ? data.constructors.filter(
            (t) =>
              t.name.toLowerCase().includes(query.toLowerCase()) &&
              data.results.some((r) => r.constructorId === t.id),
          )
        : teams;
      $("team-grid").innerHTML = list.length
        ? list.map((t) => teamCard(t, Boolean(query))).join("")
        : '<p class="empty">No constructors match your search.</p>';
    };
    draw("");
    $("team-search").addEventListener("input", (event) =>
      draw(event.target.value),
    );
    $("team-grid").addEventListener("click", openTeam);
    // Results update live, so pressing Enter must not reload the page.
    $("team-search-form").addEventListener("submit", (event) =>
      event.preventDefault(),
    );
    return;
  }

  const p = profile(data, id, scoring);
  if (!p.constructor || !p.seasons.length) {
    $("view").innerHTML =
      '<div class="empty">Constructor not found. <a href="#profiles">Browse constructors</a></div>';
    exportedRows = [];
    return;
  }
  const t = p.constructor;
  $("page-title").innerHTML = `${escape(t.name)}<span>.</span>`;
  $("page-description").textContent =
    `${t.nationality} constructor · ${p.seasons[0].season}–${p.seasons.at(-1).season} in this archive`;
  exportedRows = p.seasons;

  const best = (s) =>
    s
      ? `<strong>${s.season}</strong><span>P${s.rank} · ${number(s.points)} points</span>`
      : "<strong>—</strong>";
  const seasonRows = [...p.seasons].reverse().map(
    (s) => `
      <tr>
        <td>${s.season}${s.complete ? "" : " *"}</td>
        <td>${s.excluded ? "EX" : `P${s.rank ?? "—"}`}</td>
        ${rescored() ? officialCell(s) : ""}
        <td>${number(s.points)}</td>
        <td>${number(s.share)}%</td>
        <td>${s.wins}</td>
        <td>${s.podiums}</td>
        <td>${number(s.average)}</td>
      </tr>`,
  );
  const metrics = [
    metric(
      rescored() ? "Titles · 2025 system" : "Constructor titles",
      p.titles,
      rescored()
        ? "If every season used today's points"
        : "Completed seasons since 1958",
      "◈",
    ),
    metric("Grand Prix wins", p.wins, "Across the available archive", "⚑"),
    metric("Podiums", p.podiums, "Grand Prix top-three finishes", "▥"),
    metric(
      "Race appearances",
      p.races,
      "Unique constructor race weekends",
      "▦",
    ),
  ];

  $("view").innerHTML = `
    <section class="profile-banner" style="--team:${color(id)}">
      <div>
        <div class="eyebrow">CONSTRUCTOR DOSSIER</div>
        <h2>${escape(t.name)}</h2>
        <p>${p.seasons.length} seasons of racing history.<br>Constructor identities are kept separate across name changes.</p>
      </div>
      <div class="profile-bests">
        <div><span>BEST COMPLETE SEASON</span>${best(p.best)}</div>
        <div><span>WORST COMPLETE SEASON</span>${best(p.worst)}</div>
      </div>
    </section>
    <div class="metrics">${metrics.join("")}</div>
    <div class="bottom-grid">
      ${chartPanel("history", "Through the seasons", "Share of all championship points · %")}
      ${chartPanel("profile-progress", `${year} points progression`, rescored() ? "Points by round · 2025 system" : "Official championship points by round")}
    </div>
    ${panel(
      "Season-by-season record",
      "Best/worst ranked by championship position, then points share. Partial seasons excluded.",
      scrollTable(
        [
          "SEASON",
          "POSITION",
          ...(rescored() ? ["OFFICIAL"] : []),
          "POINTS",
          "SHARE",
          "WINS",
          "PODIUMS",
          "AVG FINISH",
        ],
        seasonRows,
        "Season-by-season record",
      ),
    )}
    <div class="callout">
      * Partial season. ${
        rescored()
          ? "Every season is re-scored with today's points, so the numbers can be compared across eras."
          : "Raw points are not directly comparable across scoring eras. Points share provides context; switch Points to the 2025 system to compare eras like with like."
      }
    </div>`;

  line(
    "history",
    p.seasons.map((s) => s.season),
    [{ id, name: t.name, values: p.seasons.map((s) => s.share) }],
  );
  pointsChart("profile-progress", [id]);
  if (!p.seasons.some((s) => s.season === year))
    $("profile-progress-legend").innerHTML =
      "<span>No race entries in the selected season.</span>";
}

/* ---------- View: Compare teams (#comparison) ---------- */

/** Checkbox for one constructor. At most four can be selected at once. */
function teamOption(t) {
  const checked = selected.includes(t.id);
  const disabled = selected.length >= 4 && !checked;
  return `
    <label class="team-option" style="--team:${color(t.id)}">
      <input type="checkbox" name="constructor" value="${t.id}" ${checked ? "checked" : ""} ${disabled ? "disabled" : ""}>
      ${escape(t.name)}
    </label>`;
}

function comparison() {
  const teams = stats(year);
  const validIds = new Set(teams.map((t) => t.id));
  // Default to the top three; drop teams that did not race in a newly chosen season.
  selected =
    selected === null
      ? teams.slice(0, 3).map((t) => t.id)
      : selected.filter((id) => validIds.has(id));
  const chosen = teams.filter((t) => selected.includes(t.id));
  exportedRows = chosen;

  $("view").innerHTML = `
    <form class="panel selection" id="compare-form">
      <fieldset>
        <legend>Choose 2–4 constructors to compare. All teams shown raced in ${year}.</legend>
        <div class="team-options">${teams.map(teamOption).join("")}</div>
      </fieldset>
    </form>
    <div id="compare-content"></div>`;

  // Re-render whenever a checkbox changes; the form is never submitted.
  $("compare-form").addEventListener("change", () => {
    selected = [...$("compare-form").querySelectorAll("input:checked")].map(
      (input) => Number(input.value),
    );
    render();
  });
  $("compare-form").addEventListener("submit", (event) =>
    event.preventDefault(),
  );

  if (selected.length < 2) {
    $("compare-content").innerHTML =
      '<div class="empty">Select at least two constructors to see their comparison.</div>';
    return;
  }

  $("compare-content").innerHTML = `
    <div class="bottom-grid">
      ${chartPanel("comparison-points", "Head to head", rescored() ? "Points by round · 2025 system" : "Official championship points by round")}
      ${chartPanel("comparison-history", "The longer rivalry", "Share of championship points across seasons · %")}
    </div>
    ${panel("Side-by-side results", `${year} season · average classified Grand Prix finish`, table(chosen, "Side-by-side results"))}
    <div class="bottom-grid section-gap" style="margin-top:24px">
      ${chartPanel("comparison-wins", "Race wins", "Grand Prix victories in the selected season")}
      ${chartPanel("comparison-podiums", "Podium finishes", "Top-three Grand Prix finishes in the selected season")}
    </div>`;

  pointsChart("comparison-points", selected);

  // Points share for every season in which at least one chosen team raced.
  const histories = selected.map((id) => profile(data, id, scoring));
  const years = data.seasons
    .map((s) => s.year)
    .filter((y) =>
      histories.some((p) => p.seasons.some((s) => s.season === y)),
    );
  line(
    "comparison-history",
    years,
    histories.map((p) => ({
      id: p.constructor.id,
      name: p.constructor.name,
      values: years.map(
        (y) => p.seasons.find((s) => s.season === y)?.share ?? null,
      ),
    })),
  );

  for (const field of ["wins", "podiums"])
    barChart(
      `comparison-${field}`,
      chosen.map((t) => t.name),
      field === "wins" ? "Wins" : "Podiums",
      chosen.map((t) => t[field]),
      chosen.map((t) => color(t.id)),
      "transparent",
    );
}

/* ---------- View: Insights & analytics (#insights) ---------- */

function analytics() {
  const teams = stats(year);
  exportedRows = teams;
  const top = teams.slice(0, 5);

  // Count constructors' titles across all completed seasons.
  const titles = new Map();
  for (const season of data.seasons.filter((s) => s.complete)) {
    const winner = stats(season.year).find((t) => t.rank === 1);
    if (winner) titles.set(winner.id, (titles.get(winner.id) ?? 0) + 1);
  }
  const champions = [...titles].sort((a, b) => b[1] - a[1]).slice(0, 8);

  $("view").innerHTML = `
    <div class="bottom-grid">
      ${panel("The season in focus", "Automatically calculated from the selected season", observationList())}
      ${chartPanel("dominance", "An era of their own", `Constructor titles · completed seasons since 1958${rescored() ? " · 2025 system" : ""}`)}
    </div>
    <div class="bottom-grid">
      ${chartPanel("share", "Share of the championship", `${year} · percentage of ${rescored() ? "points (2025 system)" : "official points"}`)}
      ${chartPanel("trends", "Performance across seasons", "Selected season’s top five teams · points share %")}
    </div>
    ${panel(
      "Constructor rankings",
      rescored()
        ? "Order with today's points, next to the official position."
        : "Official championship order, with race-level performance alongside it.",
      table(teams, "Constructor rankings"),
    )}
    <div class="callout">
      ${
        rescored()
          ? "Points and ranks are re-scored with the 2025 system. Teams excluded from a championship stay excluded. Ties are split by wins, then podiums."
          : "Championship points and ranks use official standings, including adjustments."
      }
      Wins and podiums are Grand Prix results; sprint points contribute to championship points.
      Average finish excludes unclassified results. The latest partial season is not counted as a title.
    </div>`;

  barChart(
    "dominance",
    champions.map(([id]) => data.constructors.find((t) => t.id === id).name),
    "Titles",
    champions.map(([, count]) => count),
    champions.map(([id]) => color(id)),
    "transparent",
  );
  barChart(
    "share",
    teams.map((t) => t.name),
    "Points share %",
    teams.map((t) => t.share),
    teams.map((t) => color(t.id)),
    "transparent",
    (v) => `${Math.round(v)}%`,
  );

  // Points share of this season's top five over the previous 15 seasons.
  const years = data.seasons
    .filter((s) => s.year <= year && s.year >= year - 14)
    .map((s) => s.year);
  line(
    "trends",
    years,
    top.map((t) => ({
      id: t.id,
      name: t.name,
      values: years.map((y) => stats(y, [t.id])[0]?.share ?? null),
    })),
  );
}

/* ---------- Routing and rendering ---------- */

/** Eyebrow, heading and description for each route (the eyebrow is set in capitals by CSS). */
const titles = {
  dashboard: [
    "The big picture",
    "Constructor overview",
    "Follow the fight for the constructors’ championship, race by race.",
  ],
  profiles: [
    "Behind the badge",
    "Constructor profiles",
    "Every team in the archive, with its titles and its record in each season.",
  ],
  comparison: [
    "The rivalries",
    "Compare constructors",
    "Two to four teams side by side, in one season and across their history.",
  ],
  insights: [
    "Read between the laps",
    "Insights and analytics",
    "Title counts, shares of the points and the patterns behind the championship.",
  ],
};

/**
 * Runs `update` (which redraws standings tables) with each row sliding from
 * its old place to its new one and its points bar growing or shrinking, so a
 * change of season, points system or race (the replay) shows who moved. Rows
 * of teams that were not shown before fade in. A table out of view waits until
 * it is scrolled to.
 */
function slideRows(update, ms = 480, wait = true) {
  if (calm()) return update();
  // Each row's offset within its table and its bar's width, keyed by table and team.
  // Both are measured as drawn, so a slide that is still running carries on smoothly.
  const measure = () => {
    const rows = new Map();
    document.querySelectorAll(".standings tbody").forEach((body, i) => {
      const top = body.getBoundingClientRect().top;
      body.querySelectorAll("tr[data-team]").forEach((row) => {
        const bar = row.querySelector(".bar-fill");
        rows.set(`${i}/${row.dataset.team}`, {
          row,
          y: row.getBoundingClientRect().top - top,
          bar:
            bar &&
            (bar.getBoundingClientRect().width /
              bar.parentElement.getBoundingClientRect().width) *
              100,
        });
      });
    });
    return rows;
  };
  const before = measure();
  update();
  const ease = "cubic-bezier(0.2, 0.8, 0.2, 1)";
  const moves = new Map(); // each table's animations, so they can wait to be seen
  const add = (row, animation) => {
    const body = row.parentElement;
    if (!moves.has(body)) moves.set(body, []);
    moves.get(body).push(animation);
  };
  for (const [key, now] of measure()) {
    const old = before.get(key);
    if (!old) {
      add(
        now.row,
        now.row.animate([{ opacity: 0 }, { opacity: 1 }], {
          duration: 320,
          delay: 120,
          easing: "linear",
          fill: "backwards",
        }),
      );
      continue;
    }
    const dy = old.y - now.y;
    if (Math.abs(dy) >= 1)
      add(
        now.row,
        now.row.animate(
          [{ transform: `translateY(${dy}px)` }, { transform: "none" }],
          { duration: ms, easing: ease },
        ),
      );
    const bar = now.row.querySelector(".bar-fill");
    if (
      bar &&
      old.bar != null &&
      Math.abs(old.bar - parseFloat(bar.style.width)) > 0.3
    )
      add(
        now.row,
        bar.animate([{ width: `${old.bar}%` }, { width: bar.style.width }], {
          duration: ms,
          easing: ease,
        }),
      );
  }
  // A table out of view holds its rows at their old places until it is scrolled
  // to (the replay's table moves with the chart instead: wait = false).
  if (wait)
    for (const [body, list] of moves) {
      list.forEach((a) => a.pause());
      whenSeen(body, (seen, instant) =>
        list.forEach((a) => (instant ? a.finish() : a.play())),
      );
    }
}

/** The headline numbers of the current view, in order. */
const metricValues = () =>
  [...document.querySelectorAll("#view .metric-value[data-value]")].map((el) =>
    Number(el.dataset.value),
  );

/**
 * Counts each headline number up to its value, from its old value (or from
 * zero), once the number scrolls into view; until then it shows where it starts.
 */
function countMetrics(old) {
  const els = [...document.querySelectorAll("#view .metric-value[data-value]")];
  const from = new Map(els.map((el, i) => [el, old?.[i] ?? 0]));
  const moving = els.filter((el) => from.get(el) !== Number(el.dataset.value));
  for (const el of moving) el.textContent = number(from.get(el));
  whenSeen(moving, (seen, instant) =>
    seen.forEach((el) => {
      const to = Number(el.dataset.value);
      const start0 = from.get(el);
      if (instant) return (el.textContent = number(to));
      const whole = Number.isInteger(start0) && Number.isInteger(to);
      let start;
      const frame = (now) => {
        if (!el.isConnected) return;
        start ??= now;
        const t = Math.min(1, (now - start) / 800);
        const v = start0 + (to - start0) * (1 - (1 - t) ** 3);
        el.textContent = number(t < 1 ? (whole ? Math.round(v) : v) : to);
        if (t < 1) requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    }),
  );
}

/**
 * Brings the view in like one of the tour's slides: the heading, then each
 * card in turn, rising a little as it fades in. `skip` is left still.
 */
function rise(withHeading, skip) {
  const parts = (el) =>
    el.matches(".grid-main, .bottom-grid, #compare-content, .team-grid")
      ? [...el.children].flatMap(parts)
      : [el];
  const heading = withHeading
    ? [$("eyebrow"), $("page-title"), $("page-description")]
    : [];
  const cards = [...$("view").children]
    .flatMap(parts)
    .filter((el) => el !== skip);
  // Each part waits, hidden, until it scrolls into view; parts that arrive
  // together rise one after another.
  const items = [...heading, ...cards];
  for (const el of items) el.classList.add("rise-wait");
  whenSeen(items, (seen, instant) =>
    seen.forEach((el, i) => {
      el.classList.remove("rise-wait");
      if (!instant)
        el.animate(
          [
            { opacity: 0, transform: "translateY(14px)" },
            { opacity: 1, transform: "none" },
          ],
          {
            duration: 520,
            delay: Math.min(i, 9) * 60,
            easing: "cubic-bezier(0.22, 1, 0.36, 1)",
            fill: "backwards",
          },
        );
    }),
  );
}

/**
 * The view switcher's highlight: one pill that slides (and stretches) from the
 * old view to the new one, like the tour's progress dots.
 */
function placeThumb(animate) {
  const views = document.querySelector(".views");
  let thumb = views.querySelector(".views-thumb");
  if (!thumb) {
    thumb = document.createElement("span");
    thumb.className = "views-thumb";
    thumb.setAttribute("aria-hidden", "true");
    views.prepend(thumb);
    views.classList.add("has-thumb");
    // Link widths change with the window and once the fonts arrive.
    new ResizeObserver(() => placeThumb(false)).observe(views);
    document.fonts?.ready.then(() => placeThumb(false));
  }
  const link = views.querySelector('[aria-current="page"]');
  if (!link) return;
  if (!animate) thumb.classList.add("is-instant");
  thumb.style.setProperty("--x", `${link.offsetLeft}px`);
  thumb.style.setProperty("--y", `${link.offsetTop}px`);
  thumb.style.setProperty("--w", `${link.offsetWidth}px`);
  thumb.style.setProperty("--h", `${link.offsetHeight}px`);
  if (!animate) {
    void thumb.offsetWidth; // apply the new place before transitions come back
    thumb.classList.remove("is-instant");
  }
}

/**
 * Reads the URL hash, updates the page chrome and draws the matching view,
 * moving as `how` says (see MOTIONS).
 */
function render(how = "none") {
  stopReplay();
  stopWaiting();
  const first = lastRoute === null;
  motion = calm() ? MOTIONS.none : MOTIONS[how];
  const old = location.hash === lastRoute ? metricValues() : null;
  if (motion.slide) slideRows(paint);
  else paint();
  lastRoute = location.hash;

  if (motion.count) countMetrics(old);
  // Arriving from the home page, the dashboard is the card growing into it: no rise then.
  const morphed = first && $("workspace").classList.contains("was-morphed");
  if (motion.rise && !morphed)
    rise(!first, how === "open" && document.querySelector(".profile-banner"));
  // A team link far down a table: show the new view from its heading.
  if (motion.scroll && !first) {
    const header = document.querySelector(".site-header").offsetHeight;
    const top =
      document.querySelector(".page-heading").getBoundingClientRect().top -
      header -
      16;
    if (top < 0) window.scrollBy({ top, behavior: "instant" });
  }
  placeThumb(!first && !calm());
}

/** Draws the page chrome and the view for the current hash (see render). */
function paint() {
  charts.forEach((c) => {
    cancelAnimationFrame(c.$reveal.raf);
    c.destroy();
  });
  charts = [];
  const [route, rawId] = location.hash.slice(1).split("/");
  page = Object.hasOwn(titles, route) ? route : "dashboard";

  // The intro belongs to the overview; the other views start at the switcher.
  $("intro").hidden = page !== "dashboard";
  // Without the intro (and its h1), the view's title is the page's main heading.
  const level = page === "dashboard" ? "H2" : "H1";
  if ($("page-title").tagName !== level) {
    const title = document.createElement(level);
    title.id = "page-title";
    $("page-title").replaceWith(title);
  }
  // Page heading and the active view in the switcher.
  const [eyebrow, heading, description] = titles[page];
  $("eyebrow").textContent = eyebrow;
  $("page-title").innerHTML = `${heading}<span>.</span>`;
  $("page-description").textContent = description;
  document.querySelectorAll(".views a").forEach((a) => {
    if (a.dataset.page === page) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });

  // The constructor filter only applies to the overview.
  $("constructor-filter").hidden = page !== "dashboard";
  // Points system: keep the radio buttons and the explanation in sync.
  document.querySelector(`input[name="scoring"][value="${scoring}"]`).checked =
    true;
  $("scoring-note").hidden = !rescored();
  const season = data.seasons.find((s) => s.year === year);
  $("coverage").innerHTML = `
    <span class="tag ${season.complete ? "" : "partial"}">${season.complete ? "COMPLETE SEASON" : "PARTIAL SEASON"}</span>
    ${season.races} / ${season.scheduled} ROUNDS`;

  if (page === "dashboard") dashboard();
  if (page === "profiles") profiles(rawId ? Number(rawId) : null);
  if (page === "comparison") comparison();
  if (page === "insights") analytics();

  // Buttons are recreated on every render, so attach their handlers here.
  document
    .querySelectorAll("[data-chart]")
    .forEach((button) =>
      button.addEventListener("click", () => exportChart(button)),
    );
  document
    .querySelectorAll("[data-toggle-chart]")
    .forEach((button) =>
      button.addEventListener("click", () => toggleSeries(button)),
    );
}

/* ---------- Team card to profile ---------- */

/**
 * A team card grows into the profile it opens (a same-page view transition):
 * the card becomes the profile's banner while the rest of the page fades over.
 * Without view transitions, or with reduced motion, the link just opens.
 */
function openTeam(event) {
  const card = event.target.closest(".team-card");
  if (
    !card ||
    event.button ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    calm() ||
    !document.startViewTransition
  )
    return;
  event.preventDefault();
  card.style.viewTransitionName = "team";
  const transition = document.startViewTransition(() => {
    card.style.viewTransitionName = "";
    history.pushState(null, "", card.getAttribute("href"));
    render("open");
    const banner = document.querySelector(".profile-banner");
    if (banner) banner.style.viewTransitionName = "team";
  });
  transition.finished.finally(() => {
    const banner = document.querySelector(".profile-banner");
    if (banner) banner.style.viewTransitionName = "";
  });
}

/* ---------- Season replay ---------- */

/**
 * Plays the selected season one round at a time on the overview: the
 * progression lines extend race by race, a counter names the round, and the
 * top-five table re-sorts after every round, its points bars growing towards
 * the final totals. Pressing the button again (or any new render) stops it.
 */
function playSeason() {
  if (replay) return finishReplay();
  const chart = charts.find((c) => c.canvas.id === "progress");
  const body = document.querySelector(".standings.compact tbody");
  const all = stats(year);
  const { races, series } = progression(
    data,
    year,
    all.map((t) => t.id),
    scoring,
  );
  if (!chart || !body || races.length < 2) return;
  cancelAnimationFrame(chart.$reveal.raf); // a draw-in still running
  const team = new Map(all.map((t) => [t.id, t]));
  const finalRank = new Map(all.map((t, i) => [t.id, i]));
  const maxPoints = Math.max(1, ...all.map((t) => t.points ?? 0));
  const last = races.length - 1;
  const step = Math.max(160, Math.min(420, 7000 / last)); // ms per round
  const label = document.createElement("div");
  label.className = "replay-round";
  label.setAttribute("aria-hidden", "true");
  chart.canvas.parentElement.append(label);
  chart.options.plugins.tooltip.enabled = false;
  const button = $("replay");
  button.classList.add("is-playing");
  button.querySelector(".replay-label").textContent = "Stop";

  // The top five after round i, by points so far (ties: the final order).
  const showRound = (i) => {
    const race = races[i];
    label.textContent = `Round ${race.round} of ${races.at(-1).round} · ${race.name.replace(" Grand Prix", "")}`;
    const rows = series
      .filter((s) => s.values[i] != null)
      .sort(
        (a, b) =>
          b.values[i] - a.values[i] ||
          finalRank.get(a.id) - finalRank.get(b.id),
      )
      .slice(0, 5)
      .map((s, n) =>
        standingsRow(
          {
            ...team.get(s.id),
            rank: n + 1,
            points: s.values[i],
            excluded: false,
          },
          true,
          maxPoints,
        ),
      );
    slideRows(
      () => (body.innerHTML = rows.join("")),
      Math.min(480, step * 1.3),
      false,
    );
  };

  const run = { chart, body, label, round: -1, all };
  replay = run;
  let start;
  const frame = (now) => {
    if (replay !== run) return;
    start ??= now;
    let f = Math.min(1, (now - start) / (step * last));
    if (calm()) f = Math.floor(f * last) / last; // round by round, without the glide
    chart.$reveal.at = f;
    chart.draw();
    const round = Math.min(last, Math.floor(f * last + 1e-6));
    if (round !== run.round) showRound((run.round = round));
    if (f < 1) run.raf = requestAnimationFrame(frame);
    else setTimeout(() => replay === run && finishReplay(), 900);
  };
  run.raf = requestAnimationFrame(frame);
}

/** Ends the replay: the whole chart, the official top five and the button back. */
function finishReplay() {
  const run = replay;
  stopReplay();
  if (!run?.chart.canvas) return;
  run.chart.$reveal.at = 1;
  run.chart.options.plugins.tooltip.enabled = true;
  run.chart.update("none");
  slideRows(() => {
    run.body.innerHTML = run.all
      .slice(0, 5)
      .map((t) =>
        standingsRow(
          t,
          true,
          Math.max(1, ...run.all.map((r) => r.points ?? 0)),
        ),
      )
      .join("");
  });
}

/** Stops a replay in progress without redrawing anything (a new render follows). */
function stopReplay() {
  if (!replay) return;
  cancelAnimationFrame(replay.raf);
  replay.label.remove();
  const button = $("replay");
  if (button) {
    button.classList.remove("is-playing");
    button.querySelector(".replay-label").textContent = "Replay";
  }
  replay = null;
}

/* ---------- Exports and chart controls ---------- */

/**
 * Downloads a chart as a PNG with a title, the selected season and a source
 * line. The legend is shown temporarily so the image is self-explanatory.
 */
function exportChart(button) {
  const chart = charts.find((c) => c.canvas.id === button.dataset.chart);
  // A chart that has not drawn in yet (or is mid-way) is exported whole.
  cancelAnimationFrame(chart.$reveal.raf);
  chart.$reveal.at = 1;
  chart.$reveal.done = true;
  chart.options.plugins.legend.display = true;
  chart.options.plugins.legend.labels = { color: token("--ink") };
  chart.update("none");

  // Draw the chart onto a larger canvas with room for a header and footer.
  const canvas = document.createElement("canvas");
  canvas.width = chart.canvas.width;
  canvas.height = chart.canvas.height + 70;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = token("--surface");
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = token("--ink");
  ctx.font = "600 16px Inter, Arial, sans-serif";
  const title = button.closest(".panel").querySelector("h2").textContent;
  ctx.fillText(
    `${title} · ${year}${rescored() ? " · 2025 points system" : ""}`,
    20,
    25,
  );
  ctx.drawImage(chart.canvas, 0, 40);
  ctx.fillStyle = token("--muted");
  ctx.font = "11px Inter, Arial, sans-serif";
  ctx.fillText(
    `PITWALL · Archive through ${data.meta.through}`,
    20,
    canvas.height - 10,
  );
  download(
    canvas.toDataURL("image/png"),
    `pitwall-${button.dataset.chart}-${year}.png`,
  );

  chart.options.plugins.legend.display = false;
  chart.update("none");
}

/** Shows or hides one data series when its legend button is clicked. */
function toggleSeries(button) {
  const chart = charts.find((c) => c.canvas.id === button.dataset.toggleChart);
  const index = Number(button.dataset.series);
  const visible = !chart.isDatasetVisible(index);
  chart.setDatasetVisibility(index, visible);
  button.setAttribute("aria-pressed", String(visible));
  button.style.opacity = visible ? "1" : ".45";
  chart.update();
}

/** Downloads the rows shown on the current page as a CSV file. */
function exportCsv() {
  const columns = [
    "name",
    "season",
    "rank",
    "points",
    "share",
    "wins",
    "podiums",
    "races",
    "average",
    "excluded",
    "complete",
    "scoring",
    "officialRank",
    "officialPoints",
  ];
  const blob = new Blob([csv(exportedRows, columns)], {
    type: "text/csv;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  download(url, `pitwall-${page}-${year}.csv`);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Starts a file download from a URL (data: or blob:). */
function download(url, filename) {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
}

/* ---------- Filters ---------- */

/** Fills the constructor dropdown with the teams of the selected season. */
function updateConstructors() {
  const old = $("constructor").value;
  const teams = stats(year);
  $("constructor").innerHTML =
    '<option value="all">All constructors</option>' +
    teams
      .map((t) => `<option value="${t.id}">${escape(t.name)}</option>`)
      .join("");
  // Keep the previous choice if that team also raced in the new season.
  $("constructor").value = teams.some((t) => String(t.id) === old)
    ? old
    : "all";
}

/** Fills the season dropdown, newest first; partial seasons are labelled. */
function fillSeasons() {
  $("season").innerHTML = [...data.seasons]
    .reverse()
    .map(
      (s) =>
        `<option value="${s.year}">${s.year}${s.complete ? "" : " · partial"}</option>`,
    )
    .join("");
  $("season").value = year;
}

/* ---------- Start-up ---------- */

/** Loads the dataset, sets up the filters and event handlers, then renders. */
async function init() {
  // The header works while the data loads: the theme switch redraws only once there is a page.
  setupTheme($("theme-toggle"), () => data && render());
  setupHeader(document.querySelector(".site-header"));
  try {
    if (window.PITWALL_DATA) {
      // Standalone Pitwall.html: the dataset is embedded in the page.
      data = window.PITWALL_DATA;
    } else {
      // Use the API when the Node server is running, otherwise the static snapshot.
      let response = await fetch("api/data");
      if (response.status === 404) response = await fetch("data.json");
      if (!response.ok) throw new Error("Unable to retrieve the dataset");
      data = await response.json();
    }
    if (!data.seasons?.length) throw new Error("No seasons have been imported");
    if (!window.Chart) throw new Error("The chart library could not load");

    // Default to the latest complete season.
    year =
      [...data.seasons].reverse().find((s) => s.complete)?.year ??
      data.seasons.at(-1).year;
    fillSeasons();
    // How current the data is, e.g. "Results through 22 Nov 2026 · 2026: 21 of 23 rounds".
    const latest = data.seasons.at(-1);
    const through = new Date(
      `${data.meta.through}T00:00:00Z`,
    ).toLocaleDateString("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
      timeZone: "UTC",
    });
    $("data-label").textContent =
      `Results through ${through} · ${latest.complete ? `${latest.year} season complete` : `${latest.year}: ${latest.races} of ${latest.scheduled} rounds`}`;
    $("footer-coverage").textContent =
      `${data.seasons[0].year}–${latest.year} · updated after every race weekend`;
    updateConstructors();

    // Theme switch (charts and team colours are redrawn for the new theme) and sticky header.
    Chart.defaults.font.family = token("--font-sans");

    // Filter form: changes apply immediately, so it is never submitted.
    $("filter-form").addEventListener("submit", (event) =>
      event.preventDefault(),
    );
    $("season").addEventListener("change", () => {
      year = Number($("season").value);
      selected = null;
      updateConstructors();
      render("change");
    });
    $("constructor").addEventListener("change", () => render("change"));
    // Points system: official or re-scored with today's (2025) points.
    // Each points list stays on one line (class "nowrap") so numbers never split.
    $("scoring-note").innerHTML =
      `Re-scored with today's points: <strong class="nowrap">${POINTS_2025.grandPrix.join("-")}</strong> ` +
      `for the top ten in every Grand Prix and <strong class="nowrap">${POINTS_2025.sprint.join("-")}</strong> ` +
      `in sprints. Every race counts, both cars score, and there is no fastest-lap point. ` +
      `▲ and ▼ show the change from the official position.`;
    for (const input of document.querySelectorAll('input[name="scoring"]'))
      input.addEventListener("change", () => {
        scoring = input.value;
        saveScoring();
        updateConstructors();
        render("rescore");
      });
    $("export").addEventListener("click", exportCsv);
    window.addEventListener("hashchange", () => render("enter"));
    // Printing shows everything whole, including parts not scrolled to yet.
    window.addEventListener("beforeprint", finishWaiting);

    $("filter-form").inert = false;
    $("export").disabled = false;
    render("enter");
  } catch (error) {
    // Show a readable message instead of an empty page.
    $("app").hidden = true;
    $("status").hidden = false;
    $("status").className = "status error";
    $("status").textContent =
      `${error.message}. Reload to retry, or check the local server.`;
  }
}

init();
