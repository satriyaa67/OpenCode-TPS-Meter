'use strict';

const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { URL } = require('node:url');

const PORT = Number(process.env.OPENCHAMBER_SERVICE_PORT || 0);
const TOKEN = process.env.OPENCHAMBER_SERVICE_TOKEN || '';
const OPENCODE_URL = String(process.env.OPENCHAMBER_OPENCODE_URL || '').replace(/\/+$/, '');

if (!PORT || !TOKEN) {
  console.error('[tps] OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required');
  process.exit(1);
}

const DELTA_TYPES = new Set([
  'session.reasoning.delta',
  'session.text.delta',
  'session.tool.input.delta',
]);
const FILTER_TYPES = [
  ...DELTA_TYPES,
  'session.step.started',
  'session.step.first-token',
  'session.step.ended',
  'session.usage.updated',
];

const CHART_SECONDS = 30;
const AVG_SECONDS = 60;
const KEEP_SECONDS = Math.max(CHART_SECONDS, AVG_SECONDS) + 5;
const RATE_WINDOW_MS = 2000;
const IDLE_AFTER_MS = 2500;
const RECENT_KEEP_MS = 6000;
const MAX_SESSIONS = 256;
const DEFAULT_RATIO = 0.25; // tokens per character, calibrated per session
const STREAM_IDLE_MS = 17000;
const PROJECT_TTL_MS = 4000;
const PROJECT_DIRTY_MIN_MS = 2000;

let globalRatio = DEFAULT_RATIO;
/** @type {Map<string, number>} */
const modelRatios = new Map();

/** @type {{ at: number, data: any[] | null, error: string | null }} */
let projectCache = { at: 0, data: null, error: null };
let projectDirty = false;
/** @type {Promise<any[] | null> | null} */
let projectInflight = null;

function modelKey(model) {
  if (!model) return '';
  const id = String(model.id || '');
  if (!id) return '';
  const provider = String(model.providerID || '');
  return provider ? `${provider}/${id}` : id;
}

/** @type {Map<string, any>} */
const sessions = new Map();

function nowMs() {
  return Date.now();
}

function eventTime(event) {
  const t = Number(event && event.created);
  const now = nowMs();
  if (Number.isFinite(t) && t > 0 && Math.abs(now - t) < 120000) return t;
  return now;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function evictOldestSession() {
  let oldestId = null;
  let oldestAt = Infinity;
  for (const [id, s] of sessions) {
    if (s.lastEventAt < oldestAt) {
      oldestAt = s.lastEventAt;
      oldestId = id;
    }
  }
  if (oldestId !== null) sessions.delete(oldestId);
}

function getSession(id) {
  const key = String(id || '');
  if (!key) return null;
  let s = sessions.get(key);
  if (!s) {
    s = {
      id: key,
      model: null,
      agent: null,
      buckets: new Map(),
      firstBucketSec: 0,
      recent: [],
      ratio: globalRatio,
      current: null,
      burstStartAt: 0,
      lastDeltaAt: 0,
      lastEventAt: nowMs(),
      lastStep: null,
    };
    sessions.set(key, s);
    if (sessions.size > MAX_SESSIONS) evictOldestSession();
  }
  return s;
}

function pruneSession(s, ts) {
  const cutoffSec = Math.floor(ts / 1000) - KEEP_SECONDS;
  for (const sec of s.buckets.keys()) {
    if (sec < cutoffSec) s.buckets.delete(sec);
  }
  const cutoffMs = ts - RECENT_KEEP_MS;
  while (s.recent.length > 0 && s.recent[0].ts < cutoffMs) s.recent.shift();
}

function beginMessage(s, msgId, startedAt, ts) {
  s.current = {
    id: msgId || null,
    startedAt: startedAt > 0 ? startedAt : ts,
    firstTokenAt: 0,
    firstDeltaAt: 0,
    chars: 0,
  };
}

function handleEvent(event) {
  if (!event || typeof event.type !== 'string') return;
  const type = event.type;
  const d = event.data && typeof event.data === 'object' ? event.data : {};
  const ts = eventTime(event);

  if (type === 'session.step.started') {
    const s = getSession(d.sessionID);
    if (!s) return;
    s.lastEventAt = ts;
    if (d.agent) s.agent = String(d.agent);
    if (d.model && typeof d.model === 'object') {
      s.model = {
        id: String(d.model.id || ''),
        providerID: String(d.model.providerID || ''),
        variant: d.model.variant != null ? String(d.model.variant) : null,
      };
      const key = modelKey(s.model);
      if (key && modelRatios.has(key) && (!s.current || s.current.chars === 0)) {
        s.ratio = modelRatios.get(key);
      }
    }
    if (!s.current || s.current.id !== d.assistantMessageID) {
      beginMessage(s, d.assistantMessageID, num(d.started), ts);
    } else if (!s.current.startedAt) {
      s.current.startedAt = num(d.started) || ts;
    }
    return;
  }

  if (type === 'session.step.first-token') {
    const s = getSession(d.sessionID);
    if (!s) return;
    s.lastEventAt = ts;
    if (s.current && s.current.id === d.assistantMessageID) {
      s.current.firstTokenAt = ts;
    }
    return;
  }

  if (DELTA_TYPES.has(type)) {
    const text = typeof d.delta === 'string' ? d.delta : '';
    if (!text) return;
    const s = getSession(d.sessionID);
    if (!s) return;
    s.lastEventAt = ts;

    if (!s.current || s.current.id !== d.assistantMessageID) {
      beginMessage(s, d.assistantMessageID, ts, ts);
    }
    const msg = s.current;
    msg.chars += text.length;
    if (!msg.firstDeltaAt) msg.firstDeltaAt = ts;

    if (s.lastDeltaAt === 0 || ts - s.lastDeltaAt > 1500 || ts < s.lastDeltaAt) {
      s.burstStartAt = ts;
    }
    if (ts > s.lastDeltaAt) s.lastDeltaAt = ts;

    const tokens = text.length * s.ratio;
    const sec = Math.floor(ts / 1000);
    if (!s.firstBucketSec) s.firstBucketSec = sec;
    s.buckets.set(sec, num(s.buckets.get(sec)) + tokens);
    s.recent.push({ ts, tokens });
    pruneSession(s, ts);
    return;
  }

  if (type === 'session.step.ended') {
    const s = getSession(d.sessionID);
    if (!s) return;
    s.lastEventAt = ts;
    const tok = d.tokens && typeof d.tokens === 'object' ? d.tokens : {};
    const generated = Math.max(0, num(tok.output) + num(tok.reasoning));
    if (s.current && s.current.id === d.assistantMessageID) {
      const chars = s.current.chars;
      if (chars >= 20 && generated > 0) {
        const observed = generated / chars;
        if (observed >= 0.12 && observed <= 0.6) {
          const blended = clamp(s.ratio * 0.4 + observed * 0.6, 0.15, 0.5);
          s.ratio = blended;
          globalRatio = clamp(globalRatio * 0.5 + observed * 0.5, 0.15, 0.5);
          const key = modelKey(s.model);
          if (key) {
            const prev = modelRatios.get(key);
            modelRatios.set(key, prev === undefined ? observed : clamp(prev * 0.4 + observed * 0.6, 0.15, 0.5));
          }
        }
      }
      s.lastStep = {
        id: d.assistantMessageID,
        generated,
        chars,
        at: ts,
        finish: d.finish != null ? String(d.finish) : null,
      };
      s.current = null;
    }
    projectDirty = true;
    return;
  }

  if (type === 'session.usage.updated') {
    projectDirty = true;
    if (projectCache.data && d.sessionID && d.tokens && typeof d.tokens === 'object') {
      const list = projectCache.data;
      for (let i = 0; i < list.length; i++) {
        const row = list[i];
        if (row && row.id === d.sessionID) {
          list[i] = { ...row, tokens: d.tokens, cost: d.cost != null ? d.cost : row.cost };
          break;
        }
      }
    }
  }
}

function sessionRate(s, now) {
  if (!s || !s.lastDeltaAt) return 0;
  if (now - s.lastDeltaAt > IDLE_AFTER_MS) return 0;
  const cutoff = now - RATE_WINDOW_MS;
  let tokens = 0;
  for (const p of s.recent) {
    if (p.ts > cutoff && p.ts <= now + 250) tokens += p.tokens;
  }
  if (tokens <= 0) return 0;
  const burstAge = Math.max(0, now - s.burstStartAt);
  const denomMs = Math.max(250, Math.min(RATE_WINDOW_MS, burstAge > 0 ? burstAge : 250));
  return tokens / (denomMs / 1000);
}

function windowTokens(s, now, seconds) {
  const nowSec = Math.floor(now / 1000);
  const fromSec = nowSec - seconds + 1;
  let tokens = 0;
  for (const [sec, v] of s.buckets) {
    if (sec < fromSec || sec > nowSec) continue;
    let t = num(v);
    if (sec === nowSec && s.lastDeltaAt > 0 && now - s.lastDeltaAt <= IDLE_AFTER_MS) {
      const elapsed = Math.max(200, now - nowSec * 1000);
      t *= 1000 / elapsed;
    }
    tokens += t;
  }
  return tokens;
}

// Rolling average over the last 60s. A session younger than 60s divides by its own span,
// so a fresh stream is not under-reported; once it ages past 60s the window is the full minute.
function sessionMinuteAverage(s, now) {
  if (!s || !s.firstBucketSec) return 0;
  const nowSec = Math.floor(now / 1000);
  const tokens = windowTokens(s, now, AVG_SECONDS);
  if (tokens <= 0) return 0;
  const fromSec = nowSec - AVG_SECONDS + 1;
  const startSec = Math.max(fromSec, s.firstBucketSec);
  const span = Math.max(1, nowSec - startSec + 1);
  return tokens / span;
}

function formatRate(rate) {
  if (!Number.isFinite(rate) || rate <= 0) return '0';
  if (rate < 10) return (Math.round(rate * 10) / 10).toFixed(1).replace(/\.0$/, '');
  return String(Math.round(rate));
}

function round1(v) {
  return Math.round(Math.max(0, v) * 10) / 10;
}

function buildChart(s, now, allSessions) {
  const nowSec = Math.floor(now / 1000);
  const firstSec = nowSec - CHART_SECONDS + 1;
  const values = [];
  let peak = 0;

  const anyLive = allSessions
    ? Array.from(sessions.values()).some((st) => st.lastDeltaAt > 0 && now - st.lastDeltaAt <= IDLE_AFTER_MS)
    : Boolean(s && s.lastDeltaAt > 0 && now - s.lastDeltaAt <= IDLE_AFTER_MS);

  for (let sec = firstSec; sec <= nowSec; sec++) {
    let raw = 0;
    if (allSessions) {
      for (const st of sessions.values()) raw += num(st.buckets.get(sec));
    } else if (s) {
      raw = num(s.buckets.get(sec));
    }
    let v = raw;
    if (sec === nowSec) {
      if (!anyLive) {
        v = 0;
      } else {
        const elapsed = Math.max(200, now - sec * 1000);
        v = raw * (1000 / elapsed);
      }
    }
    v = round1(v);
    if (v > peak) peak = v;
    values.push(v);
  }

  const max = Math.max(10, Math.ceil(peak * 1.12));
  return { values, max };
}

const IS_WIN = process.platform === 'win32';

function normalizeDir(value) {
  if (value == null) return '';
  let d = String(value).trim();
  if (!d) return '';
  if (IS_WIN) {
    d = d.replace(/\//g, '\\').replace(/\\{2,}/g, '\\');
    while (d.length > 3 && d.endsWith('\\')) d = d.slice(0, -1);
    return d.toLowerCase();
  }
  d = d.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  while (d.length > 1 && d.endsWith('/')) d = d.slice(0, -1);
  return d;
}

function requestOpenCodeJson(pathname) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(`${OPENCODE_URL}${pathname}`);
    } catch (err) {
      reject(err);
      return;
    }
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(
      url,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          Accept: 'application/json',
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        res.setEncoding('utf8');
        let body = '';
        res.on('data', (chunk) => {
          if (body.length < 6_000_000) body += chunk;
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch (err) {
            reject(err);
          }
        });
        res.on('error', reject);
      }
    );
    req.setTimeout(6000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function loadAllSessions(now) {
  if (!OPENCODE_URL) return null;
  const c = projectCache;
  const age = now - c.at;
  if (c.data && age < PROJECT_TTL_MS && (!projectDirty || age < PROJECT_DIRTY_MIN_MS)) return c.data;
  if (projectInflight) {
    try {
      return await projectInflight;
    } catch {
      return projectCache.data;
    }
  }
  projectDirty = false;
  projectInflight = (async () => {
    try {
      const json = await requestOpenCodeJson('/api/session?limit=1000');
      const list = Array.isArray(json) ? json : json && Array.isArray(json.data) ? json.data : [];
      projectCache = { at: nowMs(), data: list, error: null };
      return list;
    } catch (err) {
      projectCache = { at: nowMs(), data: projectCache.data, error: err && err.message ? err.message : 'failed' };
      return projectCache.data;
    } finally {
      projectInflight = null;
    }
  })();
  return await projectInflight;
}

async function loadProjectContext(all, sessionId, directory) {
  let projectID = null;
  let dir = normalizeDir(directory);
  if (all && sessionId) {
    const cur = all.find((x) => x && x.id === sessionId);
    if (cur) {
      projectID = cur.projectID || null;
      if (!dir) dir = normalizeDir(cur.location && cur.location.directory);
    } else {
      try {
        const j = await requestOpenCodeJson(`/api/session/${encodeURIComponent(sessionId)}`);
        const d = j && j.data ? j.data : j;
        if (d && typeof d === 'object') {
          projectID = d.projectID || null;
          if (!dir) dir = normalizeDir(d.location && d.location.directory);
        }
      } catch {}
    }
  }
  return { projectID, dir };
}

function summarizeProject(all, projectID, dir) {
  const seen = new Set();
  let total = 0;
  let input = 0;
  let output = 0;
  let reasoning = 0;
  let cache = 0;
  let count = 0;
  for (const x of all) {
    if (!x || typeof x !== 'object') continue;
    const xdir = normalizeDir(x.location && x.location.directory);
    const match = (projectID && x.projectID === projectID) || (dir && xdir && xdir === dir);
    if (!match) continue;
    const key = x.id || Symbol();
    if (seen.has(key)) continue;
    seen.add(key);
    const t = x.tokens && typeof x.tokens === 'object' ? x.tokens : {};
    const c = t.cache && typeof t.cache === 'object' ? t.cache : {};
    input += num(t.input);
    output += num(t.output);
    reasoning += num(t.reasoning);
    cache += num(c.read) + num(c.write);
    count += 1;
  }
  total = input + output + reasoning + cache;
  return { total, input, output, reasoning, cache, count };
}

function fmtCompact(n) {
  const v = Math.max(0, num(n));
  if (v < 1000) return String(Math.round(v));
  const units = ['K', 'M', 'B', 'T'];
  let u = -1;
  let x = v;
  while (x >= 1000 && u < units.length - 1) {
    x /= 1000;
    u += 1;
  }
  const fixed = x >= 100 ? x.toFixed(0) : x.toFixed(1);
  return `${fixed.replace(/\.0$/, '')}${units[u]}`;
}

function baseName(dir) {
  if (!dir) return '';
  const parts = String(dir).replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : '';
}

async function buildView(query) {
  const sessionId = query.get('sessionId') || query.get('sessionID') || '';
  const directory = query.get('directory') || '';
  if (!OPENCODE_URL) {
    return {
      rows: [
        {
          kind: 'note',
          id: 'unavailable',
          text: 'OpenCode stream unavailable. Approve the opencode capability for Token Speed, then reopen this section.',
          tone: 'error',
        },
      ],
      summary: 'unavailable',
    };
  }

  const now = nowMs();
  const s = sessionId ? sessions.get(sessionId) || null : null;
  const allSessions = !sessionId;

  let rate = 0;
  if (allSessions) {
    for (const st of sessions.values()) rate += sessionRate(st, now);
  } else {
    rate = sessionRate(s, now);
  }

  const live = rate > 0;

  let avgRate = 0;
  if (allSessions) {
    for (const st of sessions.values()) avgRate += sessionMinuteAverage(st, now);
  } else {
    avgRate = sessionMinuteAverage(s, now);
  }

  const chart = buildChart(s, now, allSessions);
  const shown = formatRate(rate);
  const avgShown = formatRate(avgRate);

  let tooltip = 'Live output token rate over the last 2s';
  let avgTip = 'Average output token rate over the last 60s';
  if (allSessions) {
    tooltip = 'All sessions · live rate over the last 2s';
    avgTip = 'All sessions · average output token rate over the last 60s';
  } else if (s && s.model && s.model.id) {
    const variant = s.model.variant ? ` (${s.model.variant})` : '';
    tooltip = `${s.model.id}${variant} · live rate over the last 2s`;
    avgTip = `${s.model.id}${variant} · average output token rate over the last 60s`;
  } else if (sessionId) {
    tooltip = live ? 'Live rate over the last 2s' : 'Waiting for stream deltas on this session';
  }
  if (tooltip.length > 200) tooltip = tooltip.slice(0, 197) + '...';
  if (avgTip.length > 200) avgTip = avgTip.slice(0, 197) + '...';

  const rows = [
    {
      kind: 'line',
      id: 'tps',
      label: 'tokens/s',
      icon: 'speed-up',
      dot: live ? 'success' : 'muted',
      value: `${shown} tok/s`,
      valueTone: 'accent',
      tooltip,
    },
    {
      kind: 'line',
      id: 'avg-1m',
      label: 'avg 1m',
      icon: 'equalizer-2',
      value: `${avgShown} tok/s`,
      valueTone: 'success',
      tooltip: avgTip,
    },
    {
      kind: 'line',
      id: 'history',
      label: 'last 30s',
      content: {
        kind: 'chart',
        values: chart.values,
        max: chart.max,
        tone: 'accent',
      },
    },
  ];

  let project = null;
  let projectLabel = '';
  try {
    const all = await loadAllSessions(now);
    if (all) {
      const ctx = await loadProjectContext(all, sessionId, directory);
      if (ctx.projectID || ctx.dir) {
        const stats = summarizeProject(all, ctx.projectID, ctx.dir);
        project = stats;
        projectLabel = baseName(directory) || baseName(ctx.dir) || 'project';
        let ptip = `${projectLabel} · ${stats.count} session${stats.count === 1 ? '' : 's'} · in ${fmtCompact(stats.input)} · out ${fmtCompact(stats.output)} · think ${fmtCompact(stats.reasoning)} · cache ${fmtCompact(stats.cache)}`;
        if (ptip.length > 200) ptip = ptip.slice(0, 197) + '...';
        rows.push({
          kind: 'line',
          id: 'project-total',
          label: 'project tokens',
          icon: 'database-2',
          value: `${fmtCompact(stats.total)} tok`,
          valueTone: 'info',
          tooltip: ptip,
        });
      }
    }
  } catch {}

  // The host clips the header summary to ~60% of the panel width (~22 chars); keep it to rate + 1m average.
  let summary = `${shown} tok/s · 1m ${avgShown}`;
  if (summary.length > 60) summary = summary.slice(0, 60);

  // Structured snapshot for the status frame (status/main.js); `rows` stays for host-drawn fallback.
  const stats = {
    live,
    rate: round1(rate),
    avg1m: round1(avgRate),
    rateText: `${shown} tok/s`,
    avgText: `${avgShown} tok/s`,
    tipRate: tooltip,
    tipAvg: avgTip,
    chart: { values: chart.values, max: chart.max },
    project: project
      ? {
          label: projectLabel,
          value: `${fmtCompact(project.total)} tok`,
          tip: `${projectLabel} · ${project.count} session${project.count === 1 ? '' : 's'} · in ${fmtCompact(project.input)} · out ${fmtCompact(project.output)} · think ${fmtCompact(project.reasoning)} · cache ${fmtCompact(project.cache)}`.slice(0, 200),
        }
      : null,
  };

  return { rows, summary, stats };
}

let currentReq = null;
let reconnectTimer = null;
let reconnectDelay = 300;
let watchdog = null;

function scheduleReconnect(healthy) {
  if (reconnectTimer) return;
  const delay = healthy ? 150 : reconnectDelay;
  if (healthy) reconnectDelay = 300;
  else reconnectDelay = Math.min(reconnectDelay * 2, 5000);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectStream();
  }, delay);
  if (reconnectTimer.unref) reconnectTimer.unref();
}

function connectStream() {
  if (!OPENCODE_URL || currentReq) return;
  let url;
  try {
    url = new URL(`${OPENCODE_URL}/api/event`);
  } catch (err) {
    console.error(`[tps] bad OPENCHAMBER_OPENCODE_URL: ${err.message}`);
    return;
  }
  for (const type of FILTER_TYPES) url.searchParams.append('types', type);

  const lib = url.protocol === 'https:' ? https : http;
  let settled = false;
  let healthy = false;
  let resRef = null;

  const clearWatchdog = () => {
    if (watchdog) {
      clearTimeout(watchdog);
      watchdog = null;
    }
  };
  const kickWatchdog = () => {
    clearWatchdog();
    watchdog = setTimeout(() => {
      try {
        if (resRef) resRef.destroy(new Error('event stream idle'));
        else if (currentReq) currentReq.destroy(new Error('event stream idle'));
      } catch {}
    }, STREAM_IDLE_MS);
    if (watchdog.unref) watchdog.unref();
  };
  const finish = (reason) => {
    if (settled) return;
    settled = true;
    clearWatchdog();
    if (currentReq === req) currentReq = null;
    try {
      if (resRef) resRef.destroy();
    } catch {}
    if (reason) console.error(`[tps] event stream ended: ${reason}`);
    scheduleReconnect(healthy);
  };

  const req = lib.request(
    url,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        Accept: 'text/event-stream',
        'Cache-Control': 'no-cache',
      },
    },
    (res) => {
      resRef = res;
      if (res.statusCode !== 200) {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (body.length < 600) body += chunk;
        });
        res.on('end', () => {
          finish(`HTTP ${res.statusCode} ${body.slice(0, 200)}`);
        });
        res.on('error', (err) => finish(err.message));
        return;
      }

      res.setEncoding('utf8');
      let buf = '';
      let dataLines = [];
      kickWatchdog();

      const dispatch = () => {
        if (dataLines.length === 0) return;
        const payload = dataLines.join('\n');
        dataLines = [];
        if (!payload || payload === '[DONE]') return;
        try {
          const event = JSON.parse(payload);
          handleEvent(event);
        } catch {}
      };

      res.on('data', (chunk) => {
        healthy = true;
        kickWatchdog();
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          let line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (line.endsWith('\r')) line = line.slice(0, -1);
          if (line === '') {
            dispatch();
            continue;
          }
          if (line.startsWith(':')) continue;
          if (line.startsWith('data:')) {
            let value = line.slice(5);
            if (value.startsWith(' ')) value = value.slice(1);
            dataLines.push(value);
          }
        }
      });
      res.on('end', () => finish(null));
      res.on('close', () => finish(null));
      res.on('error', (err) => finish(err.message));
    }
  );

  currentReq = req;
  req.on('error', (err) => finish(err.message));
  req.end();
}

function sendJson(res, status, body) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function authorized(req) {
  const header = String(req.headers.authorization || '');
  const expected = `Bearer ${TOKEN}`;
  const a = Buffer.from(header, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

const server = http.createServer(async (req, res) => {
  if (!authorized(req)) {
    sendJson(res, 401, { error: 'unauthorized' });
    return;
  }
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (url.pathname === '/health') {
    sendJson(res, 200, { ok: true });
    return;
  }
  if (url.pathname === '/view') {
    if (req.method === 'POST') req.resume();
    if (req.method !== 'GET' && req.method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' });
      return;
    }
    try {
      sendJson(res, 200, await buildView(url.searchParams));
    } catch (err) {
      console.error(`[tps] view failed: ${err && err.message}`);
      sendJson(res, 500, { error: 'view failed' });
    }
    return;
  }
  req.resume();
  sendJson(res, 404, { error: 'not found' });
});

server.on('error', (err) => {
  console.error(`[tps] server error: ${err.message}`);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[tps] listening on 127.0.0.1:${PORT}`);
  connectStream();
});

function shutdown() {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (watchdog) clearTimeout(watchdog);
  try {
    if (currentReq) currentReq.destroy();
  } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
