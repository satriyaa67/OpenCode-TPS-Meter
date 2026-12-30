// language: JavaScript, file: status/main.js (source), target: OpenChamber status section frame
// Bundled with esbuild to an IIFE (sandboxed frames load one classic script). Source of truth for the Work Status UI.
import { connectHost } from '@openchamber/sdk';
import { applyHostReady } from '@openchamber/sdk/ui';

const host = connectHost();

const TONE = {
  muted: 'var(--oc-muted)',
  accent: 'var(--oc-primary)',
  success: 'var(--oc-success-text)',
  info: 'var(--oc-info-text)',
  foreground: 'var(--oc-fg)',
};

const ICON_SPEED_UP =
  '<path d="M20 13C20 15.2091 19.1046 17.2091 17.6569 18.6569L19.0711 20.0711C20.8807 18.2614 22 15.7614 22 13 22 7.47715 17.5228 3 12 3 6.47715 3 2 7.47715 2 13 2 15.7614 3.11929 18.2614 4.92893 20.0711L6.34315 18.6569C4.89543 17.2091 4 15.2091 4 13 4 8.58172 7.58172 5 12 5 16.4183 5 20 8.58172 20 13ZM15.293 8.29297 10.793 12.793 12.2072 14.2072 16.7072 9.70718 15.293 8.29297Z" fill="currentColor"/>';
const ICON_EQUALIZER =
  '<path d="M5 7C5 6.17157 5.67157 5.5 6.5 5.5C7.32843 5.5 8 6.17157 8 7C8 7.82843 7.32843 8.5 6.5 8.5C5.67157 8.5 5 7.82843 5 7ZM6.5 3.5C4.567 3.5 3 5.067 3 7C3 8.933 4.567 10.5 6.5 10.5C8.433 10.5 10 8.933 10 7C10 5.067 8.433 3.5 6.5 3.5ZM12 8H20V6H12V8ZM16 17C16 16.1716 16.6716 15.5 17.5 15.5C18.3284 15.5 19 16.1716 19 17C19 17.8284 18.3284 18.5 17.5 18.5C16.6716 18.5 16 17.8284 16 17ZM17.5 13.5C15.567 13.5 14 15.067 14 17C14 18.933 15.567 20.5 17.5 20.5C19.433 20.5 21 18.933 21 17C21 15.067 19.433 13.5 17.5 13.5ZM4 16V18H12V16H4Z" fill="currentColor"/>';
const ICON_DATABASE =
  '<path d="M5 12.5C5 12.8134 5.46101 13.3584 6.53047 13.8931C7.91405 14.5849 9.87677 15 12 15C14.1232 15 16.0859 14.5849 17.4695 13.8931C18.539 13.3584 19 12.8134 19 12.5V10.3287C17.35 11.3482 14.8273 12 12 12C9.17273 12 6.64996 11.3482 5 10.3287V12.5ZM19 15.3287C17.35 16.3482 14.8273 17 12 17C9.17273 17 6.64996 16.3482 5 15.3287V17.5C5 17.8134 5.46101 18.3584 6.53047 18.8931C7.91405 19.5849 9.87677 20 12 20C14.1232 20 16.0859 19.5849 17.4695 18.8931C18.539 18.3584 19 17.8134 19 17.5V15.3287ZM3 17.5V7.5C3 5.01472 7.02944 3 12 3C16.9706 3 21 5.01472 21 7.5V17.5C21 19.9853 16.9706 22 12 22C7.02944 22 3 19.9853 3 17.5ZM12 10C14.1232 10 16.0859 9.58492 17.4695 8.89313C18.539 8.3584 19 7.81342 19 7.5C19 7.18658 18.539 6.6416 17.4695 6.10687C16.0859 5.41508 14.1232 5 12 5C9.87677 5 7.91405 5.41508 6.53047 6.10687C5.46101 6.6416 5 7.18658 5 7.5C5 7.81342 5.46101 8.3584 6.53047 8.89313C7.91405 9.58492 9.87677 10 12 10Z" fill="currentColor"/>';

const root = document.getElementById('root');

function svg(iconPath, cls) {
  return `<svg class="${cls}" viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">${iconPath}</svg>`;
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function chartSvg(values, max) {
  const n = values.length;
  const W = 100;
  const H = 16;
  const top = max > 0 ? max : 1;
  const x = (i) => (n < 2 ? W : (i / (n - 1)) * W);
  const y = (v) => 15 - (Math.min(v, top) / top) * 14;
  let d = '';
  for (let i = 0; i < n; i++) d += `${i === 0 ? 'M' : 'L'}${x(i).toFixed(2)} ${y(values[i] ?? 0).toFixed(2)}`;
  const area = n > 0 ? `${d} L${W} ${H} L${x(0).toFixed(2)} ${H} Z` : '';
  const stroke = TONE.accent;
  const fill = 'color-mix(in srgb, var(--oc-primary) 18%, transparent)';
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">${
    n > 0
      ? `<path d="${area}" fill="${fill}"/><path d="${d}" fill="none" stroke="${stroke}" stroke-width="1.5" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>`
      : ''
  }</svg>`;
}

// Renders the four rows the host used to draw, one font-weight step bolder.
function render(stats) {
  if (!stats) {
    root.innerHTML = '<p class="note">Reading…</p>';
    return;
  }
  const live = !!stats.live;
  const dotColor = live ? TONE.success : TONE.muted;
  const rows = [];

  rows.push(
    `<div class="row" title="${esc(stats.tipRate || '')}">` +
      `<span class="dot" style="background:${dotColor}"></span>` +
      svg(ICON_SPEED_UP, 'icon') +
      `<span class="label">tokens/s</span>` +
      `<span class="value" style="color:${TONE.accent}">${esc(stats.rateText)}</span>` +
      `</div>`
  );

  rows.push(
    `<div class="row" title="${esc(stats.tipAvg || '')}">` +
      svg(ICON_EQUALIZER, 'icon') +
      `<span class="label">avg 1m</span>` +
      `<span class="value" style="color:${TONE.success}">${esc(stats.avgText)}</span>` +
      `</div>`
  );

  const chart = stats.chart || { values: [], max: 1 };
  rows.push(
    `<div class="row">` +
      `<span class="label label-chart">last 30s</span>` +
      chartSvg(chart.values, chart.max) +
      `</div>`
  );

  if (stats.project) {
    rows.push(
      `<div class="row" title="${esc(stats.project.tip || '')}">` +
        svg(ICON_DATABASE, 'icon') +
        `<span class="label">project tokens</span>` +
        `<span class="value" style="color:${TONE.info}">${esc(stats.project.value)}</span>` +
        `</div>`
    );
  }

  root.innerHTML = rows.join('');

  const h = Math.ceil(root.getBoundingClientRect().height);
  if (h > 0 && h !== lastHeight) {
    lastHeight = h;
    host.setHeight(h).catch(() => {});
  }
}

let lastHeight = 0;
let lastSummary = null;
let directory = null;
let sessionId = '';
let timer = null;
let inFlight = false;

function updateSummary(summary) {
  const text = typeof summary === 'string' && summary.trim() ? summary.trim().slice(0, 60) : null;
  if (text === lastSummary) return;
  lastSummary = text;
  host.setStatusSummary(text).catch(() => {});
}

async function poll() {
  if (inFlight) return;
  inFlight = true;
  try {
    const query = {};
    if (directory) query.directory = directory;
    if (sessionId) query.sessionId = sessionId;
    const res = await host.serviceRequest({ method: 'GET', path: '/view', query });
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    const data = JSON.parse(res.body);
    render(data && data.stats ? data.stats : null);
    if (data && typeof data.summary === 'string') updateSummary(data.summary);
  } catch {
    render(null);
    updateSummary(null);
  } finally {
    inFlight = false;
  }
}

function restart() {
  if (timer) clearInterval(timer);
  timer = setInterval(() => void poll(), 1000);
  void poll();
}

host.onReady((ctx) => {
  applyHostReady(ctx, document.documentElement);
  directory = ctx.directory || null;
  sessionId = ctx.session && ctx.session.id ? ctx.session.id : '';
  restart();
});

host.onDirectory((dir) => {
  if (dir === directory) return;
  directory = dir || null;
  void poll();
});

host.onSession((session) => {
  const id = session && session.id ? session.id : '';
  if (id === sessionId) return;
  sessionId = id;
  void poll();
});

// Status frames unmount with the panel; keep polling cheap while hidden.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  } else if (!timer) {
    restart();
  }
});
