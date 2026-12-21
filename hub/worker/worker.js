// Home Hub backend — a single-file Cloudflare Worker.
//
// It keeps the secrets (calendar feed URLs, Todoist token) out of the public
// GitHub Pages repo and does the heavy lifting (ICS parsing, recurring-event
// expansion) so the old iPad only has to draw JSON.
//
// Environment (set in the Cloudflare dashboard → Worker → Settings → Variables,
// mark the sensitive ones as "Secret"):
//   HUB_KEY          secret  any long random string; the iPad sends it on every request
//   TODOIST_TOKEN    secret  Todoist → Settings → Integrations → Developer → API token
//   CALENDARS        secret  JSON array: [{"name":"Ben","url":"https://…/basic.ics","color":"#4f8cff"}, …]
//   HOME_TZ          plain   e.g. America/Chicago
//   CHORES_PROJECT   plain   Todoist project name for chores   (default "Chores")
//   GROCERY_PROJECT  plain   Todoist project name for groceries (default "Groceries")
//   FAMILY           secret  optional JSON for personal greetings, e.g.
//                            {"parents":["Mom","Dad"],"kids":["A","B"],"nicknames":["Ace"],"dog":"Rex"}
//   KIDS_QUICK_ADD   plain   optional JSON array of one-tap buttons for the Kids card's +,
//                            e.g. ["A school clothes","B school clothes"]
//   WORK_CALENDARS   secret  optional calendars only the office TV shows (work stays off the
//                            family iPad): just a calendar's ICS link, or a JSON list like CALENDARS
//   TV_CALENDARS     plain   optional CALENDARS names the office TV also shows, as JSON or a
//                            comma list, e.g. ["Ben"] or Ben, Family. With neither of these set,
//                            the TV shows every CALENDARS entry; with only WORK_CALENDARS, just those
//
// Optional Nest thermostats (Google Device Access — see hub/README.md):
//   NEST_PROJECT_ID     plain   Device Access project ID
//   NEST_CLIENT_ID      plain   Google Cloud OAuth client ID
//   NEST_CLIENT_SECRET  secret  Google Cloud OAuth client secret
//   NEST_REFRESH_TOKEN  secret  from visiting /nest/connect once (it shows you the token)
//
// Optional Spotify "now playing" (developer.spotify.com — see hub/README.md):
//   SPOTIFY_CLIENT_ID      plain   Spotify app client ID
//   SPOTIFY_CLIENT_SECRET  secret  Spotify app client secret
//   SPOTIFY_REFRESH_TOKEN  secret  from visiting /spotify/connect once (it shows you the token)
//
// Routes (all require header  X-Hub-Key: <HUB_KEY>, except the two Nest setup pages):
//   GET  /calendar?days=7              add &for=tv for the office TV's (WORK_CALENDARS + TV_CALENDARS)
//   GET  /countdowns                   next year of emoji-led or "⏳"-tagged events and birthdays
//   GET  /todoist/lists
//   POST /todoist/close   {"id": "..."}
//   POST /todoist/add     {"list": "chores"|"grocery", "content": "..."}
//   GET  /family                       personal greeting names (null when FAMILY isn't set)
//                                      and the Kids quick-add buttons
//   GET  /nest                         thermostats (null when Nest isn't configured)
//   POST /nest/set        {"id": "...", "heatC": 20.5, "coolC": 24}   (either or both)
//   POST /nest/mode       {"id": "...", "mode": "HEAT"|"COOL"|"HEATCOOL"|"OFF"|"ECO"}
//   GET  /nest/connect    (browser, no key) start Google sign-in
//   GET  /nest/callback   (browser, no key) shows the refresh token to save
//   GET  /spotify                      now playing (null when Spotify isn't configured)
//   POST /spotify/control {"action": "play"|"pause"|"next"|"previous"|"volume"|"shuffle"|"repeat", ...}
//   GET  /health                       deployed Worker version + configured integrations
//   GET  /spotify/library              playlists, recents, recent songs, Liked Songs, + speakers
//   POST /spotify/play    {"deviceId": "...", "uri": "spotify:playlist:…"}   (uri optional: just move playback)
//   GET  /spotify/connect, /spotify/callback   (browser, no key) one-time sign-in
//   GET  /sports                       last/live/next game for each team (ESPN's free feeds)
//   GET  /news                         recent ESPN headlines about those teams
//   GET  /headlines                    those, plus top news, celebrity and good-news headlines (RSS)
//
// Optional NEWS_FEEDS (plain) replaces the RSS feeds behind /headlines, e.g.
//   {"news":["https://feeds.npr.org/1001/rss.xml"],"celebrity":[…],"good":[…]}
//   (each section merges whichever of its feeds answer; a section with none is left out)
//
// Optional SPORTS_TEAMS (plain) overrides the default Chicago teams, e.g.
//   [{"key":"bears","name":"Bears","emoji":"🐻","path":"football/nfl","id":"3"}]
//   (logos come from ESPN; add "logo":"https://…" to a team to use your own image)

const WORKER_VERSION = "2026-12-21.4";
const TODOIST = "https://api.todoist.com/api/v1";
const SDM = "https://smartdevicemanagement.googleapis.com/v1";

export default {
  async fetch(request, env) {
    const reply = (body, status = 200) => json(body, status, request);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(request) });

    // One-time Nest sign-in pages. They're opened in a normal browser (which can't
    // send the hub key) and only ever reveal a token to the person who just signed in.
    const path = new URL(request.url).pathname;
    if (path === "/nest/connect") return nestConnect(request, env);
    if (path === "/nest/callback") return nestCallback(request, env);
    if (path === "/spotify/connect") return spotifyConnect(request, env);
    if (path === "/spotify/callback") return spotifyCallback(request, env);

    if (!env.HUB_KEY || !timingSafeEqual(request.headers.get("X-Hub-Key") || "", env.HUB_KEY)) {
      return reply({ error: "unauthorized" }, 401);
    }

    const url = new URL(request.url);
    try {
      if (url.pathname === "/health" && request.method === "GET") {
        return reply(health(env));
      }
      if (url.pathname === "/calendar" && request.method === "GET") {
        const days = clamp(parseInt(url.searchParams.get("days") || "7", 10), 1, 31);
        const forTv = url.searchParams.get("for") === "tv";
        const list = forTv ? tvCalendarList(env) : null;
        const key = `calendar:${forTv ? "tv" : "family"}:${days}:${localDateKey(env)}`;
        return reply(await cachedJson(key, 2 * 60e3, () => calendar(env, days, null, list), {
          staleMs: 30 * 60e3,
          // If every feed failed, keep serving the last good calendar instead of
          // replacing it with an empty one for the next cache window.
          reject: (value) => value.errors && value.errors.length && !value.events.length,
        }));
      }
      if (url.pathname === "/countdowns" && request.method === "GET") {
        const key = `countdowns:${localDateKey(env)}`;
        return reply(await cachedJson(key, 5 * 60e3, () => countdowns(env), {
          staleMs: 60 * 60e3,
          reject: (value) => value.errors && value.errors.length && !value.events.length,
        }));
      }
      if (url.pathname === "/todoist/lists" && request.method === "GET") {
        return reply(await todoistLists(env));
      }
      if (url.pathname === "/todoist/close" && request.method === "POST") {
        const { id } = await readJson(request);
        if (typeof id !== "string" || !/^[\w-]{1,100}$/.test(id)) return reply({ error: "bad task id" }, 400);
        await todoist(env, `/tasks/${encodeURIComponent(id)}/close`, { method: "POST" });
        return reply({ ok: true });
      }
      if (url.pathname === "/todoist/add" && request.method === "POST") {
        const { list, content } = await readJson(request);
        if (!["chores", "grocery"].includes(list)) return reply({ error: "bad list" }, 400);
        if (typeof content !== "string" || !content.trim() || content.trim().length > 500) return reply({ error: "empty or too long" }, 400);
        const projects = await projectIds(env);
        const project_id = list === "grocery" ? projects.grocery : projects.chores;
        if (!project_id) return reply({ error: "project not found" }, 404);
        const task = await todoist(env, "/tasks", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: content.trim(), project_id }),
        });
        return reply(trimTask(task));
      }
      if (url.pathname === "/sports" && request.method === "GET") {
        return reply(await cachedJson("sports", 45e3, () => sports(env), { staleMs: 10 * 60e3 }));
      }
      if (url.pathname === "/news" && request.method === "GET") {
        return reply(await cachedJson("news", 10 * 60e3, () => news(env), { staleMs: 60 * 60e3 }));
      }
      if (url.pathname === "/headlines" && request.method === "GET") {
        return reply(await cachedJson("headlines", 10 * 60e3, () => headlines(env), { staleMs: 60 * 60e3 }));
      }
      if (url.pathname === "/family" && request.method === "GET") {
        return reply({ family: family(env), kidsQuickAdd: kidsQuickAdd(env) });
      }
      if (url.pathname === "/spotify" && request.method === "GET") {
        return reply({ spotify: await cachedSpotifyNow(env) });
      }
      if (url.pathname === "/spotify/library" && request.method === "GET") {
        return reply(await spotifyLibrary(env, url.searchParams.get("refresh") === "1"));
      }
      if (url.pathname === "/spotify/play" && request.method === "POST") {
        const { deviceId, uri } = await readJson(request);
        await spotifyPlay(env, deviceId, uri);
        invalidateCache("spotify:now");
        return reply({ ok: true });
      }
      if (url.pathname === "/spotify/control" && request.method === "POST") {
        const body = await readJson(request);
        await spotifyControl(env, body);
        invalidateCache("spotify:now");
        return reply({ ok: true });
      }
      if (url.pathname === "/nest" && request.method === "GET") {
        const thermostats = nestConfigured(env)
          ? await cachedJson("nest", 75e3, () => nestThermostats(env), { staleMs: 10 * 60e3 })
          : null;
        return reply({ thermostats });
      }
      if (url.pathname === "/nest/set" && request.method === "POST") {
        const { id, heatC, coolC } = await readJson(request);
        await nestSetpoint(env, id, heatC, coolC);
        invalidateCache("nest");
        return reply({ ok: true });
      }
      if (url.pathname === "/nest/mode" && request.method === "POST") {
        const { id, mode } = await readJson(request);
        await nestMode(env, id, mode);
        invalidateCache("nest");
        return reply({ ok: true });
      }
      return reply({ error: "not found" }, 404);
    } catch (err) {
      const status = err && Number.isInteger(err.httpStatus) ? err.httpStatus : 502;
      return reply({ error: String(err && err.message || err) }, status);
    }
  },
};

// ---------------------------------------------------------------- helpers

const ALLOWED_ORIGINS = new Set([
  "https://benmcbratney.github.io",
  "https://benmcbratney.com",
  "https://www.benmcbratney.com",
]);

function allowedOrigin(request) {
  const origin = request && request.headers.get("Origin");
  if (!origin) return null;
  if (ALLOWED_ORIGINS.has(origin)) return origin;
  try {
    const u = new URL(origin);
    if ((u.protocol === "http:" || u.protocol === "https:") &&
        (u.hostname === "localhost" || u.hostname === "127.0.0.1")) return origin;
  } catch {}
  return null;
}

function cors(request) {
  const origin = allowedOrigin(request);
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Hub-Key",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
  if (origin) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function json(body, status = 200, request = null) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Hub-Worker-Version": WORKER_VERSION,
      ...cors(request),
    },
  });
}

function timingSafeEqual(a, b) {
  const left = String(a || ""), right = String(b || "");
  let diff = left.length ^ right.length;
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i++) {
    diff |= (left.charCodeAt(i % Math.max(1, left.length)) || 0) ^
      (right.charCodeAt(i % Math.max(1, right.length)) || 0);
  }
  return diff === 0;
}

async function readJson(request) {
  const type = request.headers.get("Content-Type") || "";
  if (type && !/^application\/json\b/i.test(type)) {
    const err = new Error("expected JSON");
    err.httpStatus = 400;
    throw err;
  }
  try {
    const body = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("bad JSON body");
    return body;
  } catch {
    const err = new Error("bad JSON body");
    err.httpStatus = 400;
    throw err;
  }
}

function health(env) {
  let calendars = 0, workCalendarsCount = 0;
  try { calendars = JSON.parse(env.CALENDARS || "[]").length; } catch {}
  try { workCalendarsCount = workCalendars(env).length; } catch {}
  return {
    ok: true,
    version: WORKER_VERSION,
    timezone: env.HOME_TZ || "America/Chicago",
    configured: {
      todoist: !!env.TODOIST_TOKEN,
      calendars,
      workCalendars: workCalendarsCount,
      family: !!env.FAMILY,
      nest: nestConfigured(env),
      spotify: spotifyConfigured(env),
    },
    cacheEntries: responseCache.size,
    tokenRotationPending: {
      spotify: !!spotifyTokenRotationPending,
      nest: !!nestTokenRotationPending,
    },
  };
}

// Upstream fetch with a bounded wait. Idempotent GETs get one retry on a
// network failure, 429, or 5xx; writes are never replayed automatically.
async function fetchUpstream(url, init = {}, options = {}) {
  const method = String(init.method || "GET").toUpperCase();
  const retryable = options.retry !== false && (method === "GET" || method === "HEAD");
  const timeoutMs = options.timeoutMs || 8000;
  let lastError = null;
  for (let attempt = 0; attempt < (retryable ? 2 : 1); attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...init, signal: controller.signal });
      if (!retryable || attempt > 0 || !(res.status === 429 || res.status >= 500)) return res;
      const retryAfter = Number(res.headers.get("Retry-After"));
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(2000, retryAfter * 1000)
        : 350;
      await res.arrayBuffer().catch(() => null);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    } catch (err) {
      lastError = err && err.name === "AbortError"
        ? new Error(`upstream timed out after ${Math.round(timeoutMs / 1000)}s`)
        : err;
      if (!retryable || attempt > 0) throw lastError;
      await new Promise((resolve) => setTimeout(resolve, 350));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError || new Error("upstream request failed");
}

function base64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function oauthState(env, service) {
  const secret = env.HUB_KEY || env.SPOTIFY_CLIENT_SECRET || env.NEST_CLIENT_SECRET || "home-hub";
  const payload = `${service}.${Date.now() + 10 * 60e3}.${crypto.randomUUID()}`;
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return `${payload}.${base64Url(new Uint8Array(sig))}`;
}

async function verifyOauthState(env, service, state) {
  const parts = String(state || "").split(".");
  if (parts.length !== 4 || parts[0] !== service || Number(parts[1]) < Date.now()) return false;
  const secret = env.HUB_KEY || env.SPOTIFY_CLIENT_SECRET || env.NEST_CLIENT_SECRET || "home-hub";
  const payload = parts.slice(0, 3).join(".");
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return timingSafeEqual(parts[3], base64Url(new Uint8Array(sig)));
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, isNaN(n) ? lo : n));
}

// Small in-memory cache for this Worker instance. The wall iPad, Office TV and
// Study often ask for the same thing a few seconds apart; coalescing those
// requests avoids repeating ICS parsing and upstream API calls. Entries also
// serve stale-if-error for a bounded window, so a brief upstream outage does
// not blank a display. This is deliberately not Cache API/KV: no extra setup,
// and a redeploy naturally clears it.
const responseCache = new Map();

function cloneJson(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function pruneCache(now = Date.now()) {
  for (const [key, entry] of responseCache) {
    if (!entry.promise && entry.staleUntil <= now) responseCache.delete(key);
  }
  // The key space is tiny, but keep a hard bound if query parameters grow.
  while (responseCache.size > 50) {
    const oldest = responseCache.keys().next().value;
    if (oldest === undefined) break;
    responseCache.delete(oldest);
  }
}

function invalidateCache(key) {
  const entry = responseCache.get(key);
  if (entry) {
    entry.expires = 0;
    entry.staleUntil = 0;
    entry.value = undefined;
    entry.hasValue = false;
  }
}

async function cachedJson(key, ttlMs, load, options = {}) {
  const now = Date.now();
  pruneCache(now);
  let entry = responseCache.get(key);
  if (entry && entry.hasValue && entry.expires > now) return cloneJson(entry.value);
  if (entry && entry.promise) return cloneJson(await entry.promise);

  if (!entry) {
    entry = { hasValue: false, value: undefined, expires: 0, staleUntil: 0, promise: null };
    responseCache.set(key, entry);
  }

  const staleValue = entry.hasValue && entry.staleUntil > now ? entry.value : undefined;
  const hasStale = staleValue !== undefined;
  entry.promise = (async () => {
    try {
      const value = await load();
      if (options.reject && options.reject(value)) {
        if (hasStale) return staleValue;
        // Do not cache an all-feeds-down response when there is nothing older
        // to serve; the next poll should be able to recover immediately.
        entry.expires = 0;
        entry.staleUntil = 0;
        entry.hasValue = false;
        entry.value = undefined;
        return value;
      }
      const ttl = typeof options.ttlMs === "function" ? options.ttlMs(value) : ttlMs;
      entry.value = cloneJson(value);
      entry.hasValue = true;
      entry.expires = Date.now() + ttl;
      entry.staleUntil = entry.expires + (options.staleMs || 0);
      return entry.value;
    } catch (err) {
      if (hasStale) return staleValue;
      throw err;
    } finally {
      entry.promise = null;
    }
  })();

  try {
    return cloneJson(await entry.promise);
  } catch (err) {
    if (!entry.hasValue) responseCache.delete(key);
    throw err;
  }
}

function localDateKey(env) {
  const tz = env.HOME_TZ || "America/Chicago";
  const p = wallParts(new Date(), tz);
  return `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

// ---------------------------------------------------------------- Todoist

async function todoist(env, path, init = {}) {
  const res = await fetchUpstream(TODOIST + path, {
    ...init,
    headers: { Authorization: `Bearer ${env.TODOIST_TOKEN}`, ...(init.headers || {}) },
  });
  if (!res.ok) throw new Error(`Todoist ${res.status} on ${path}`);
  return res.status === 204 ? null : res.json();
}

async function todoistAll(env, path) {
  const out = [];
  let cursor = null;
  do {
    const sep = path.includes("?") ? "&" : "?";
    const page = await todoist(env, path + (cursor ? `${sep}cursor=${encodeURIComponent(cursor)}` : ""));
    out.push(...(page.results || []));
    cursor = page.next_cursor;
  } while (cursor);
  return out;
}

async function projectIds(env) {
  const choresName = env.CHORES_PROJECT || "Chores";
  const groceryName = env.GROCERY_PROJECT || "Groceries";
  const key = `todoist:projects:${choresName.toLowerCase()}:${groceryName.toLowerCase()}`;
  return cachedJson(key, 24 * 60 * 60e3, async () => {
    const projects = await todoistAll(env, "/projects");
    const find = (name) => {
      const p = projects.find((x) => x.name.toLowerCase() === name.toLowerCase());
      return p ? p.id : null;
    };
    return {
      chores: find(choresName),
      grocery: find(groceryName),
    };
  }, {
    staleMs: 24 * 60 * 60e3,
    // If a project has not been created/renamed yet, retry soon instead of
    // remembering the miss for a day.
    ttlMs: (ids) => ids.chores && ids.grocery ? 24 * 60 * 60e3 : 60e3,
  });
}

function trimTask(t) {
  return {
    id: t.id,
    content: t.content,
    due: t.due ? t.due.date : null,
    recurring: !!(t.due && t.due.is_recurring),
    priority: t.priority,
    order: t.child_order,
  };
}

async function todoistLists(env) {
  const ids = await projectIds(env);
  const load = async (id) => {
    if (!id) return null;
    const tasks = await todoistAll(env, `/tasks?project_id=${encodeURIComponent(id)}`);
    return tasks.map(trimTask).sort((a, b) => a.order - b.order);
  };
  const [chores, grocery] = await Promise.all([load(ids.chores), load(ids.grocery)]);
  return { chores, grocery };
}

// ---------------------------------------------------------------- Spotify (now playing)

const SPOTIFY_SCOPES =
  "user-read-playback-state user-read-currently-playing user-modify-playback-state playlist-read-private playlist-read-collaborative " +
  "user-read-recently-played user-library-read";

function spotifyConfigured(env) {
  return !!(env.SPOTIFY_CLIENT_ID && env.SPOTIFY_CLIENT_SECRET && env.SPOTIFY_REFRESH_TOKEN);
}

function spotifyBasicAuth(env) {
  return "Basic " + btoa(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET || ""}`);
}

async function spotifyConnect(request, env) {
  if (!env.SPOTIFY_CLIENT_ID) {
    return html("<h2>Almost there</h2><p>Add <code>SPOTIFY_CLIENT_ID</code> and <code>SPOTIFY_CLIENT_SECRET</code> to the Worker first.</p>", 400);
  }
  const auth = new URL("https://accounts.spotify.com/authorize");
  auth.search = new URLSearchParams({
    client_id: env.SPOTIFY_CLIENT_ID,
    response_type: "code",
    redirect_uri: new URL("/spotify/callback", request.url).toString(),
    scope: SPOTIFY_SCOPES,
    state: await oauthState(env, "spotify"),
    show_dialog: "true",
  }).toString();
  return Response.redirect(auth.toString(), 302);
}

async function spotifyCallback(request, env) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  if (!(await verifyOauthState(env, "spotify", url.searchParams.get("state")))) {
    return html("<h2>Sign-in link expired</h2><p>Open <code>/spotify/connect</code> again and finish within 10 minutes.</p>", 400);
  }
  if (!code) return html(`<h2>Sign-in didn't finish</h2><p>${escapeHtml(url.searchParams.get("error") || "No code returned.")}</p>`, 400);
  const res = await fetchUpstream("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: spotifyBasicAuth(env) },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: new URL("/spotify/callback", request.url).toString(),
    }),
  }, { retry: false });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.refresh_token) {
    return html(`<h2>Couldn't get a token</h2><pre style="white-space:pre-wrap">${escapeHtml(JSON.stringify(data, null, 2))}</pre>`, 502);
  }
  return html(
    `<h2>Connected ✅</h2><p>Copy this into the Worker as a <b>Secret</b> named <code>SPOTIFY_REFRESH_TOKEN</code>, then deploy. ` +
      `Treat it like a password and close this tab when you're done.</p>` +
      `<textarea readonly style="width:100%;height:120px;font:14px monospace" onclick="this.select()">${escapeHtml(data.refresh_token)}</textarea>`
  );
}

let spotifyToken = null;
let spotifyTokenPromise = null;
let spotifyTokenRotationPending = false;
async function spotifyAccessToken(env, forceRefresh = false) {
  if (!forceRefresh && spotifyToken && spotifyToken.expires > Date.now() + 60e3) return spotifyToken.value;
  if (spotifyTokenPromise) return spotifyTokenPromise;
  spotifyTokenPromise = (async () => {
    const res = await fetchUpstream("https://accounts.spotify.com/api/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: spotifyBasicAuth(env) },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: env.SPOTIFY_REFRESH_TOKEN }),
    }, { retry: false });
    if (!res.ok) {
      const err = new Error(`Spotify sign-in ${res.status} (re-run /spotify/connect if this persists)`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    if (data.refresh_token && data.refresh_token !== env.SPOTIFY_REFRESH_TOKEN) {
      // A Worker cannot rewrite its own secret. Surface this in /health so the
      // token can be replaced before the old one stops working.
      spotifyTokenRotationPending = true;
    }
    spotifyToken = { value: data.access_token, expires: Date.now() + data.expires_in * 1000 };
    return spotifyToken.value;
  })();
  try {
    return await spotifyTokenPromise;
  } finally {
    spotifyTokenPromise = null;
  }
}

async function spotifyApi(env, path, init = {}, retryAuth = true) {
  const res = await fetchUpstream("https://api.spotify.com/v1" + path, {
    ...init,
    headers: { Authorization: `Bearer ${await spotifyAccessToken(env)}`, ...(init.headers || {}) },
  });
  if (res.status === 401 && retryAuth) {
    spotifyToken = null;
    await spotifyAccessToken(env, true);
    return spotifyApi(env, path, init, false);
  }
  if (res.status === 204) return null;
  if (!res.ok) {
    const detail = await res.json().catch(() => null);
    const reason = detail && detail.error && (detail.error.reason || detail.error.message);
    let message;
    if (reason === "PREMIUM_REQUIRED") message = "Spotify Premium is needed for play/pause/skip";
    else if (reason === "NO_ACTIVE_DEVICE") message = "nothing is playing on a Spotify device";
    else message = `Spotify ${res.status}${reason ? ": " + reason : ""}`;
    const err = new Error(message);
    err.status = res.status;
    err.reason = reason || null;
    throw err;
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

function coverUrl(imgs, min = 120) {
  imgs = imgs || [];
  const img = imgs.filter((i) => !i.width || i.width >= min).pop() || imgs[0] || null;
  return img ? img.url : null;
}

async function spotifyNow(env) {
  if (!spotifyConfigured(env)) return null;
  const p = await spotifyApi(env, "/me/player?additional_types=episode");
  if (!p || !p.item) {
    return {
      active: false,
      playing: false,
      shuffle: !!(p && p.shuffle_state),
      repeat: (p && p.repeat_state) || "off",
      device: p && p.device ? p.device.name : null,
      deviceId: p && p.device ? p.device.id : null,
      volumePercent: p && p.device && typeof p.device.volume_percent === "number" ? p.device.volume_percent : null,
      supportsVolume: !!(p && p.device && p.device.supports_volume),
    };
  }
  const item = p.item;
  const images = (item.album && item.album.images) || item.images || (item.show && item.show.images) || [];
  return {
    active: true,
    playing: !!p.is_playing,
    title: item.name,
    artist: item.artists ? item.artists.map((a) => a.name).join(", ") : item.show ? item.show.name : "",
    album: item.album ? item.album.name : "",
    art: coverUrl(images, 200),
    progressMs: p.progress_ms || 0,
    durationMs: item.duration_ms || 0,
    device: p.device ? p.device.name : null,
    deviceId: p.device ? p.device.id : null,
    deviceType: p.device ? p.device.type : null,
    volumePercent: p.device && typeof p.device.volume_percent === "number" ? p.device.volume_percent : null,
    supportsVolume: !!(p.device && p.device.supports_volume),
    shuffle: !!p.shuffle_state,
    repeat: p.repeat_state || "off",
    contextUri: p.context ? p.context.uri : null,
    contextType: p.context ? p.context.type : null,
    uri: item.uri || null,
    explicit: !!item.explicit,
  };
}

// Every surface polls now-playing every 10 seconds while music plays. Cache
// one Worker-side answer briefly, advancing progress on cache hits so clients
// do not see the progress bar jump backwards.
async function cachedSpotifyNow(env) {
  if (!spotifyConfigured(env)) return null;
  const cached = await cachedJson("spotify:now", 8e3, async () => {
    const spotify = await spotifyNow(env);
    return { fetchedAt: Date.now(), spotify };
  }, { staleMs: 30e3 });
  const spotify = cached.spotify;
  if (spotify && spotify.active && spotify.playing && spotify.durationMs) {
    spotify.progressMs = Math.min(
      spotify.durationMs,
      (spotify.progressMs || 0) + Math.max(0, Date.now() - cached.fetchedAt)
    );
  }
  return spotify;
}

function validSpotifyDeviceId(deviceId) {
  return typeof deviceId === "string" && /^[\w-]{1,200}$/.test(deviceId);
}

async function spotifyControl(env, body) {
  if (!spotifyConfigured(env)) throw new Error("Spotify isn't configured");
  const action = body && body.action;
  const deviceId = body && body.deviceId;
  if (deviceId != null && !validSpotifyDeviceId(deviceId)) throw new Error("bad speaker");
  const deviceQuery = deviceId ? `?device_id=${encodeURIComponent(deviceId)}` : "";

  if (action === "volume") {
    const volume = Math.round(Number(body.volumePercent));
    if (!Number.isFinite(volume) || volume < 0 || volume > 100) throw new Error("bad volume");
    await spotifyApi(env, `/me/player/volume?volume_percent=${volume}${deviceId ? `&device_id=${encodeURIComponent(deviceId)}` : ""}`, { method: "PUT" });
    return;
  }
  if (action === "shuffle") {
    if (typeof body.state !== "boolean") throw new Error("bad shuffle state");
    await spotifyApi(env, `/me/player/shuffle?state=${body.state}${deviceId ? `&device_id=${encodeURIComponent(deviceId)}` : ""}`, { method: "PUT" });
    return;
  }
  if (action === "repeat") {
    if (!["off", "context", "track"].includes(body.state)) throw new Error("bad repeat state");
    await spotifyApi(env, `/me/player/repeat?state=${body.state}${deviceId ? `&device_id=${encodeURIComponent(deviceId)}` : ""}`, { method: "PUT" });
    return;
  }

  const routes = {
    play: ["PUT", "/me/player/play"],
    pause: ["PUT", "/me/player/pause"],
    next: ["POST", "/me/player/next"],
    previous: ["POST", "/me/player/previous"],
  };
  const r = routes[action];
  if (!r) throw new Error("bad action");
  await spotifyApi(env, r[1] + deviceQuery, { method: r[0] });
}

async function spotifyPlaylists(env) {
  const items = [];
  let offset = 0;
  while (offset < 200) {
    const page = await spotifyApi(env, `/me/playlists?limit=50&offset=${offset}`);
    const pageItems = (page && page.items) || [];
    items.push(...pageItems);
    if (!page || !page.next || pageItems.length < 50) break;
    offset += 50;
  }
  return items.filter(Boolean).map((pl) => ({
    uri: pl.uri,
    name: pl.name,
    image: coverUrl(pl.images),
    kind: "Playlist",
    owner: pl.owner ? pl.owner.display_name || pl.owner.id : null,
    totalTracks: pl.tracks && typeof pl.tracks.total === "number" ? pl.tracks.total : null,
    public: !!pl.public,
    collaborative: !!pl.collaborative,
  }));
}

async function spotifyDevices(env) {
  const devs = await spotifyApi(env, "/me/player/devices");
  return ((devs && devs.devices) || []).map((d) => ({
    id: d.id,
    name: d.name,
    type: d.type, // Computer, Smartphone, Speaker, TV, CastAudio, …
    active: !!d.is_active,
    restricted: !!d.is_restricted || !d.id,
    volumePercent: typeof d.volume_percent === "number" ? d.volume_percent : null,
    supportsVolume: !!d.supports_volume && typeof d.volume_percent === "number",
    // Spotify's API has no group flag and accepts only one Connect target.
    // Alexa/Google/Sonos groups arrive as one device; this name check only
    // lets the picker label and sort likely groups first.
    likelyGroup: /\b(group|everywhere|whole house|all speakers|downstairs|upstairs|main floor|first floor|second floor)\b/i.test(d.name || ""),
  })).sort((a, b) =>
    Number(b.active) - Number(a.active) ||
    Number(b.likelyGroup) - Number(a.likelyGroup) ||
    String(a.name).localeCompare(String(b.name))
  );
}

async function spotifyLikedSongs(env) {
  try {
    const page = await spotifyApi(env, "/me/tracks?limit=1");
    return {
      available: true,
      uri: "spotify:collection:tracks",
      name: "Liked Songs",
      image: null,
      kind: "Liked Songs",
      totalTracks: page && typeof page.total === "number" ? page.total : null,
    };
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      return { available: false, needsReconnect: true, uri: "spotify:collection:tracks", name: "Liked Songs", image: null, kind: "Liked Songs" };
    }
    throw err;
  }
}

async function spotifyRecentData(env) {
  let played;
  try {
    played = await spotifyApi(env, "/me/player/recently-played?limit=50");
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      return { recents: null, recentTracks: null, recentsError: "permission" };
    }
    throw err;
  }

  const contextSeen = new Set(), contextPicks = [];
  const trackSeen = new Set(), recentTracks = [];
  for (const it of (played && played.items) || []) {
    const t = it.track;
    if (!t) continue;
    const playedAt = Date.parse(it.played_at) || null;
    if (t.uri && !trackSeen.has(t.uri) && recentTracks.length < 12) {
      trackSeen.add(t.uri);
      recentTracks.push({
        uri: t.uri,
        name: t.name,
        artist: t.artists ? t.artists.map((a) => a.name).join(", ") : "",
        album: t.album ? t.album.name : "",
        image: coverUrl(t.album && t.album.images),
        kind: "Song",
        playedAt,
        explicit: !!t.explicit,
      });
    }
    const ctx = it.context && /^(playlist|album|artist)$/.test(it.context.type) ? it.context : null;
    const uri = ctx ? ctx.uri : t.album && t.album.uri;
    if (!uri || contextSeen.has(uri) || contextPicks.length >= 10) continue;
    contextSeen.add(uri);
    const kind = uri.split(":")[1];
    contextPicks.push({
      uri,
      kind,
      playedAt,
      album: kind === "album" && t.album && t.album.uri === uri ? t.album : null,
      artist: t.artists ? t.artists.map((a) => a.name).join(", ") : "",
    });
  }
  return { contextPicks, recentTracks, recentsError: null };
}

async function spotifyContextMeta(env, uri) {
  return cachedJson(`spotify:context:${uri}`, 24 * 60 * 60e3, async () => {
    const kind = uri.split(":")[1];
    const id = uri.split(":")[2];
    if (kind === "playlist") {
      const pl = await spotifyApi(env, `/playlists/${id}?fields=name,images,owner(display_name,id),tracks(total)`);
      return pl ? {
        uri, name: pl.name, image: coverUrl(pl.images), kind: "Playlist",
        owner: pl.owner ? pl.owner.display_name || pl.owner.id : null,
        totalTracks: pl.tracks && typeof pl.tracks.total === "number" ? pl.tracks.total : null,
      } : null;
    }
    if (kind === "artist") {
      const a = await spotifyApi(env, `/artists/${id}`);
      return a ? { uri, name: a.name, image: coverUrl(a.images), kind: "Artist" } : null;
    }
    if (kind === "album") {
      const album = await spotifyApi(env, `/albums/${id}`);
      return album ? {
        uri, name: album.name, image: coverUrl(album.images), kind: "Album",
        artist: album.artists ? album.artists.map((a) => a.name).join(", ") : "",
        totalTracks: typeof album.total_tracks === "number" ? album.total_tracks : null,
      } : null;
    }
    return null;
  }, { staleMs: 7 * 24 * 60 * 60e3 }).catch(() => null);
}

async function resolveSpotifyRecents(env, recentData, playlists) {
  if (!recentData || recentData.recents === null) {
    return { recents: null, recentTracks: null, recentsError: "permission" };
  }
  const mine = new Map((playlists || []).map((p) => [p.uri, p]));
  const recents = await Promise.all((recentData.contextPicks || []).map(async (pick) => {
    let item = null;
    if (mine.has(pick.uri)) item = { ...mine.get(pick.uri), kind: "Playlist" };
    else if (pick.album) {
      item = {
        uri: pick.uri,
        name: pick.album.name,
        image: coverUrl(pick.album.images),
        kind: "Album",
        artist: pick.artist,
        totalTracks: typeof pick.album.total_tracks === "number" ? pick.album.total_tracks : null,
      };
    } else item = await spotifyContextMeta(env, pick.uri);
    return item ? { ...item, playedAt: pick.playedAt } : null;
  }));
  return {
    recents: recents.filter(Boolean),
    recentTracks: recentData.recentTracks || [],
    recentsError: null,
  };
}

// Playlists/recents are cached; speakers are always fresh because Echo and
// other smart speakers only show up while they're awake/recently used.
// Sections fail independently so one Spotify hiccup does not blank the picker.
async function spotifyLibrary(env, refresh = false) {
  if (!spotifyConfigured(env)) throw new Error("Spotify isn't configured");
  if (refresh) {
    invalidateCache("spotify:playlists");
    invalidateCache("spotify:recent-data");
    invalidateCache("spotify:liked-songs");
  }
  const [playlistsResult, devicesResult, recentResult, likedResult] = await Promise.allSettled([
    cachedJson("spotify:playlists", 5 * 60e3, () => spotifyPlaylists(env), { staleMs: 30 * 60e3 }),
    spotifyDevices(env),
    cachedJson("spotify:recent-data", 5 * 60e3, () => spotifyRecentData(env), { staleMs: 30 * 60e3 }),
    cachedJson("spotify:liked-songs", 5 * 60e3, () => spotifyLikedSongs(env), { staleMs: 30 * 60e3 }),
  ]);

  const warnings = [];
  const playlists = playlistsResult.status === "fulfilled" ? playlistsResult.value : [];
  if (playlistsResult.status === "rejected") warnings.push("Playlists couldn't load.");
  const devices = devicesResult.status === "fulfilled" ? devicesResult.value : [];
  if (devicesResult.status === "rejected") warnings.push("Speakers couldn't load.");
  const likedSongs = likedResult.status === "fulfilled" ? likedResult.value : null;
  if (likedResult.status === "rejected") warnings.push("Liked Songs couldn't load.");

  let recents = [], recentTracks = [], recentsError = null;
  if (recentResult.status === "fulfilled") {
    ({ recents, recentTracks, recentsError } = await resolveSpotifyRecents(env, recentResult.value, playlists));
  } else {
    recents = [];
    recentTracks = [];
    recentsError = "unavailable";
    warnings.push("Recently played couldn't load.");
  }

  if (!playlists.length && !devices.length && !recents.length && !recentTracks.length && warnings.length >= 3) {
    throw new Error(warnings.join(" "));
  }
  return { playlists, recents, recentTracks, recentsError, likedSongs, devices, warnings };
}

async function spotifyPlay(env, deviceId, uri) {
  if (!spotifyConfigured(env)) throw new Error("Spotify isn't configured");
  if (!validSpotifyDeviceId(deviceId)) throw new Error("pick a speaker first");
  if (uri != null && (typeof uri !== "string" || !/^spotify:[a-z]+:[\w:.-]+$/i.test(uri))) {
    throw new Error("bad playlist, album, artist or song");
  }
  if (!uri) {
    await spotifyApi(env, "/me/player", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_ids: [deviceId], play: true }),
    });
    return;
  }

  let body;
  if (uri === "spotify:collection:tracks") {
    const page = await spotifyApi(env, "/me/tracks?limit=50");
    const uris = ((page && page.items) || []).map((it) => it.track && it.track.uri).filter(Boolean);
    if (!uris.length) throw new Error("No Liked Songs found");
    body = { uris };
  } else if (/^spotify:(track|episode):/.test(uri)) {
    body = { uris: [uri] };
  } else {
    body = { context_uri: uri };
  }
  await spotifyApi(env, `/me/player/play?device_id=${encodeURIComponent(deviceId)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

// ---------------------------------------------------------------- Sports (ESPN's public site API)
// No key needed. It's unofficial, so everything is read defensively: a team that
// fails just reports an error instead of breaking the rest.

const ESPN = "https://site.api.espn.com/apis/site/v2/sports/";
const DEFAULT_TEAMS = [
  { key: "bears", name: "Bears", emoji: "🐻", path: "football/nfl", id: "3" },
  { key: "cubs", name: "Cubs", emoji: "⚾", path: "baseball/mlb", id: "16" },
  { key: "bulls", name: "Bulls", emoji: "🐂", path: "basketball/nba", id: "4" },
  { key: "blackhawks", name: "Blackhawks", emoji: "🏒", path: "hockey/nhl", id: "4" },
  { key: "nu-football", name: "Northwestern", emoji: "🏈", path: "football/college-football", id: "77" },
  { key: "nu-hoops", name: "Northwestern", emoji: "🏀", path: "basketball/mens-college-basketball", id: "77" },
];

async function espn(path, ttl = 60) {
  const res = await fetchUpstream(ESPN + path, { cf: { cacheTtl: ttl, cacheEverything: true } });
  if (!res.ok) throw new Error(`ESPN ${res.status}`);
  return res.json();
}

// Scores come as "24" on some endpoints and {value, displayValue} on others.
function espnScore(s) {
  if (s == null) return null;
  if (typeof s === "object") return s.displayValue != null ? String(s.displayValue) : s.value != null ? String(s.value) : null;
  return String(s);
}

function espnGame(ev, teamId) {
  const comp = (ev && ev.competitions && ev.competitions[0]) || ev;
  if (!comp || !comp.competitors) return null;
  const us = comp.competitors.find((c) => String(c.id || (c.team && c.team.id)) === String(teamId));
  const them = comp.competitors.find((c) => c !== us);
  if (!us || !them) return null;
  const status = (comp.status || ev.status || {}).type || {};
  const tv = ((comp.broadcasts || [])[0] || {});
  const t = them.team || {};
  return {
    id: String(ev.id || comp.id),
    start: Date.parse(ev.date || comp.date) || null,
    state: status.state || "pre", // pre | in | post
    detail: status.shortDetail || status.detail || "",
    home: us.homeAway === "home",
    usScore: espnScore(us.score),
    themScore: espnScore(them.score),
    them: t.shortDisplayName || t.displayName || t.abbreviation || "?",
    themAbbr: t.abbreviation || "",
    themLogo: t.logo || (t.logos && t.logos[0] && t.logos[0].href) || null,
    won: status.state === "post" && us.winner != null ? !!us.winner : null,
    tv: (tv.media && tv.media.shortName) || (tv.names && tv.names[0]) || null,
  };
}

async function sportsTeam(t) {
  const [info, sched] = await Promise.all([
    espn(`${t.path}/teams/${t.id}`).catch(() => null),
    espn(`${t.path}/teams/${t.id}/schedule`).catch(() => null),
  ]);
  if (!info && !sched) throw new Error("no data");
  const games = ((sched && sched.events) || []).map((ev) => espnGame(ev, t.id)).filter(Boolean);
  const nextEv = info && info.team && info.team.nextEvent && info.team.nextEvent[0];
  const next = nextEv ? espnGame(nextEv, t.id) : null;
  if (next && !games.some((g) => g.id === next.id)) games.push(next); // e.g. postseason games
  if (next) games.forEach((g, i) => { if (g.id === next.id) games[i] = next; }); // fresher status

  // A game in progress: ask for its live box score.
  let live = games.find((g) => g.state === "in") || null;
  if (live) {
    const sum = await espn(`${t.path}/summary?event=${encodeURIComponent(live.id)}`).catch(() => null);
    const fresh = sum && sum.header && espnGame({ ...sum.header, id: live.id, date: live.start && new Date(live.start).toISOString() }, t.id);
    if (fresh) live = { ...live, ...fresh, start: live.start, themLogo: fresh.themLogo || live.themLogo };
    // ESPN's live win probability (football and basketball mostly), as our side's %.
    const wp = sum && Array.isArray(sum.winprobability) && sum.winprobability[sum.winprobability.length - 1];
    if (wp && typeof wp.homeWinPercentage === "number") {
      const home = wp.homeWinPercentage, tie = wp.tiePercentage || 0;
      live.winPct = Math.round(100 * (live.home ? home : 1 - home - tie));
    }
  }
  const now = Date.now();
  const last = games.filter((g) => g.state === "post").sort((a, b) => b.start - a.start)[0] || null;
  const upcoming = games.filter((g) => g.state === "pre" && g.start && g.start > now - 6 * 3600e3).sort((a, b) => a.start - b.start)[0] || null;
  const rec = info && info.team && info.team.record && info.team.record.items && info.team.record.items[0];
  return { key: t.key, name: t.name, emoji: t.emoji, logo: t.logo || espnLogo(info), record: rec ? rec.summary : null, live, last, next: upcoming };
}

// The team's logo, shrunk to 80px through ESPN's image resizer so the old iPad isn't
// decoding 500px PNGs. (The hub falls back to the emoji if it doesn't load.)
function espnLogo(info) {
  const logos = (info && info.team && info.team.logos) || [];
  const pick = logos.find((l) => (l.rel || []).includes("default")) || logos[0];
  if (!pick || !pick.href) return null;
  const m = /^https:\/\/a\.espncdn\.com(\/i\/teamlogos\/[^?]+\.png)$/.exec(pick.href);
  return m ? `https://a.espncdn.com/combiner/i?img=${encodeURIComponent(m[1])}&w=80&h=80` : pick.href;
}

function sportsTeams(env) {
  if (!env.SPORTS_TEAMS) return DEFAULT_TEAMS;
  try { return JSON.parse(env.SPORTS_TEAMS).slice(0, 10); } catch { throw new Error("SPORTS_TEAMS isn't valid JSON"); }
}

async function sports(env) {
  const teams = sportsTeams(env);
  const out = await Promise.all(teams.map((t) =>
    sportsTeam(t).catch((err) => ({ key: t.key, name: t.name, emoji: t.emoji, error: err.message }))
  ));
  return { teams: out };
}

// Headlines: each league's ESPN news feed, kept to the articles tagged with one of our
// teams. Asks for the team's own feed first and falls back to the league's latest 50.
function newsTeamMatch(article, id) {
  return (article.categories || []).some((c) =>
    c.type === "team" && (String(c.teamId) === id || String(c.team && c.team.id) === id || new RegExp("~t:" + id + "$").test(c.uid || ""))
  );
}

async function newsForTeam(t) {
  const id = String(t.id);
  const pick = (data) => ((data && data.articles) || []).filter((a) => a.headline && newsTeamMatch(a, id));
  let articles = pick(await espn(`${t.path}/news?team=${encodeURIComponent(id)}&limit=20`, 600).catch(() => null));
  if (!articles.length) articles = pick(await espn(`${t.path}/news?limit=50`, 600).catch(() => null));
  return articles.slice(0, 5).map((a) => ({
    key: t.key, name: t.name, emoji: t.emoji,
    headline: a.headline,
    published: Date.parse(a.published || a.lastModified) || null,
    premium: !!a.premium,
  }));
}

// ---------------------------------------------------------------- Headlines (RSS)
// Plain RSS/Atom feeds, read with a small regex parser (Workers have no DOMParser).

const DEFAULT_FEEDS = {
  news: ["https://feeds.npr.org/1001/rss.xml", "https://feeds.bbci.co.uk/news/world/us_and_canada/rss.xml"],
  celebrity: ["https://www.usmagazine.com/feed/", "https://www.eonline.com/syndication/feeds/rssfeeds/topstories.xml"],
  good: ["https://www.goodnewsnetwork.org/feed/", "https://www.positive.news/feed/"],
};

function xmlText(s) {
  return String(s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
    .replace(/<[^>]+>/g, "") // titles that were HTML-escaped ("&lt;i&gt;")
    .replace(/\s+/g, " ").trim();
}

function xmlTag(block, names) {
  for (const n of names) {
    const m = new RegExp("<" + n + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + n + ">", "i").exec(block);
    if (m) return xmlText(m[1]);
  }
  return "";
}

// Outlet names for the default feeds; anything else uses the feed's own title.
const FEED_NAMES = { "npr.org": "NPR", "bbci.co.uk": "BBC", "usmagazine.com": "Us Weekly", "eonline.com": "E! News", "goodnewsnetwork.org": "Good News Network", "positive.news": "Positive News" };

function parseFeed(xml, url) {
  const host = new URL(url).hostname;
  const known = Object.keys(FEED_NAMES).find((d) => host === d || host.endsWith("." + d));
  const source = known ? FEED_NAMES[known] : xmlTag(xml.replace(/<(item|entry)[\s>][\s\S]*$/i, ""), ["title"]);
  const blocks = xml.match(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi) || [];
  return blocks.slice(0, 10).map((b) => ({
    headline: xmlTag(b, ["title"]),
    published: Date.parse(xmlTag(b, ["pubDate", "published", "updated", "dc:date"])) || null,
    source,
  })).filter((a) => a.headline);
}

async function feedSection(urls) {
  const lists = await Promise.all(urls.map(async (u) => {
    try {
      const res = await fetchUpstream(u, { headers: { "User-Agent": "HomeHub/1.0 (+https://benmcbratney.github.io/hub/)" }, cf: { cacheTtl: 900, cacheEverything: true } });
      return res.ok ? parseFeed(await res.text(), u) : [];
    } catch { return []; }
  }));
  const seen = new Set();
  return lists.flat()
    .sort((a, b) => (b.published || 0) - (a.published || 0))
    .filter((a) => (seen.has(a.headline) ? false : seen.add(a.headline)))
    .slice(0, 8);
}

async function headlines(env) {
  let feeds = DEFAULT_FEEDS;
  if (env.NEWS_FEEDS) {
    try { feeds = { ...DEFAULT_FEEDS, ...JSON.parse(env.NEWS_FEEDS) }; } catch { throw new Error("NEWS_FEEDS isn't valid JSON"); }
  }
  const [sports, ...rest] = await Promise.all([
    news(env).then((n) => n.articles).catch(() => []),
    ...["news", "celebrity", "good"].map((k) => feedSection(feeds[k] || [])),
  ]);
  const sections = [{ key: "sports", items: sports }, { key: "news", items: rest[0] }, { key: "celebrity", items: rest[1] }, { key: "good", items: rest[2] }];
  return { sections: sections.filter((x) => x.items.length) };
}

async function news(env) {
  const lists = await Promise.all(sportsTeams(env).map((t) => newsForTeam(t).catch(() => [])));
  const seen = new Set();
  const articles = lists.flat()
    .sort((a, b) => (b.published || 0) - (a.published || 0))
    .filter((a) => (seen.has(a.headline) ? false : seen.add(a.headline)))
    .slice(0, 12);
  return { articles };
}

// ---------------------------------------------------------------- Family (personal greetings)

// Names live here, as a Worker secret, so they never land in the public repo.
function family(env) {
  if (!env.FAMILY) return null;
  let f;
  try {
    f = JSON.parse(env.FAMILY);
  } catch {
    throw new Error("FAMILY isn't valid JSON");
  }
  const names = (v) => (Array.isArray(v) ? v : v ? [v] : []).map((x) => String(x).trim()).filter(Boolean).slice(0, 12);
  return { parents: names(f.parents), kids: names(f.kids), nicknames: names(f.nicknames), dog: names(f.dog)[0] || null };
}

// One-tap buttons for the Kids card's + (they name the kids, so they live here too).
function kidsQuickAdd(env) {
  if (!env.KIDS_QUICK_ADD) return [];
  let list;
  try {
    list = JSON.parse(env.KIDS_QUICK_ADD);
  } catch {
    throw new Error("KIDS_QUICK_ADD isn't valid JSON");
  }
  return (Array.isArray(list) ? list : []).map((x) => String(x).trim()).filter(Boolean).slice(0, 24);
}

// ---------------------------------------------------------------- Nest (Google Smart Device Management)

function nestConfigured(env) {
  return !!(env.NEST_PROJECT_ID && env.NEST_CLIENT_ID && env.NEST_CLIENT_SECRET && env.NEST_REFRESH_TOKEN);
}

function html(body, status = 200) {
  return new Response(
    `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<body style="font:17px -apple-system,sans-serif;max-width:640px;margin:40px auto;padding:0 16px;line-height:1.5">${body}`,
    { status, headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
    } }
  );
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

async function nestConnect(request, env) {
  if (!env.NEST_PROJECT_ID || !env.NEST_CLIENT_ID) {
    return html("<h2>Almost there</h2><p>Add <code>NEST_PROJECT_ID</code> and <code>NEST_CLIENT_ID</code> to the Worker first.</p>", 400);
  }
  const redirect = new URL("/nest/callback", request.url).toString();
  const auth = new URL(`https://nestservices.google.com/partnerconnections/${encodeURIComponent(env.NEST_PROJECT_ID)}/auth`);
  auth.search = new URLSearchParams({
    redirect_uri: redirect,
    access_type: "offline",
    prompt: "consent",
    client_id: env.NEST_CLIENT_ID,
    response_type: "code",
    scope: "https://www.googleapis.com/auth/sdm.service",
    state: await oauthState(env, "nest"),
  }).toString();
  return Response.redirect(auth.toString(), 302);
}

async function nestCallback(request, env) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  if (!(await verifyOauthState(env, "nest", url.searchParams.get("state")))) {
    return html("<h2>Sign-in link expired</h2><p>Open <code>/nest/connect</code> again and finish within 10 minutes.</p>", 400);
  }
  if (!code) return html(`<h2>Sign-in didn't finish</h2><p>${escapeHtml(url.searchParams.get("error") || "No code returned.")}</p>`, 400);
  const res = await fetchUpstream("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.NEST_CLIENT_ID,
      client_secret: env.NEST_CLIENT_SECRET || "",
      code,
      grant_type: "authorization_code",
      redirect_uri: new URL("/nest/callback", request.url).toString(),
    }),
  }, { retry: false });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.refresh_token) {
    return html(`<h2>Couldn't get a token</h2><pre style="white-space:pre-wrap">${escapeHtml(JSON.stringify(data, null, 2))}</pre>`, 502);
  }
  return html(
    `<h2>Connected ✅</h2><p>Copy this into the Worker as a <b>Secret</b> named <code>NEST_REFRESH_TOKEN</code>, then deploy. ` +
      `Treat it like a password and close this tab when you're done.</p>` +
      `<textarea readonly style="width:100%;height:120px;font:14px monospace" onclick="this.select()">${escapeHtml(data.refresh_token)}</textarea>`
  );
}

// Access tokens last an hour; keep one per Worker instance and coalesce
// concurrent refreshes from the iPad/TV/Study.
let nestToken = null;
let nestTokenPromise = null;
let nestTokenRotationPending = false;
async function nestAccessToken(env, forceRefresh = false) {
  if (!forceRefresh && nestToken && nestToken.expires > Date.now() + 60e3) return nestToken.value;
  if (nestTokenPromise) return nestTokenPromise;
  nestTokenPromise = (async () => {
    const res = await fetchUpstream("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.NEST_CLIENT_ID,
        client_secret: env.NEST_CLIENT_SECRET,
        refresh_token: env.NEST_REFRESH_TOKEN,
        grant_type: "refresh_token",
      }),
    }, { retry: false });
    if (!res.ok) {
      const err = new Error(`Google sign-in ${res.status} (re-run /nest/connect if this persists)`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    if (data.refresh_token && data.refresh_token !== env.NEST_REFRESH_TOKEN) nestTokenRotationPending = true;
    nestToken = { value: data.access_token, expires: Date.now() + data.expires_in * 1000 };
    return nestToken.value;
  })();
  try {
    return await nestTokenPromise;
  } finally {
    nestTokenPromise = null;
  }
}

async function sdm(env, path, init = {}, retryAuth = true) {
  const res = await fetchUpstream(SDM + path, {
    ...init,
    headers: { Authorization: `Bearer ${await nestAccessToken(env)}`, ...(init.headers || {}) },
  });
  if (res.status === 401 && retryAuth) {
    nestToken = null;
    await nestAccessToken(env, true);
    return sdm(env, path, init, false);
  }
  if (!res.ok) {
    const detail = await res.json().catch(() => null);
    const err = new Error(`Nest ${res.status}: ${(detail && detail.error && detail.error.message) || path}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

async function nestThermostats(env) {
  if (!nestConfigured(env)) return null;
  const { devices = [] } = await sdm(env, `/enterprises/${encodeURIComponent(env.NEST_PROJECT_ID)}/devices`);
  return devices
    .filter((d) => d.type === "sdm.devices.types.THERMOSTAT")
    .map((d) => {
      const t = d.traits || {};
      const get = (trait, key) => (t["sdm.devices.traits." + trait] || {})[key];
      const room = (d.parentRelations && d.parentRelations[0] && d.parentRelations[0].displayName) || "";
      const eco = get("ThermostatEco", "mode") === "MANUAL_ECO";
      return {
        id: d.name,
        name: get("Info", "customName") || room || "Thermostat",
        online: get("Connectivity", "status") !== "OFFLINE",
        ambientC: get("Temperature", "ambientTemperatureCelsius"),
        humidity: get("Humidity", "ambientHumidityPercent"),
        mode: get("ThermostatMode", "mode") || "OFF", // HEAT, COOL, HEATCOOL, OFF
        modes: get("ThermostatMode", "availableModes") || ["HEAT", "COOL", "HEATCOOL", "OFF"],
        ecoAvailable: (get("ThermostatEco", "availableModes") || []).includes("MANUAL_ECO"),
        hvac: get("ThermostatHvac", "status") || "OFF", // HEATING, COOLING, OFF
        eco,
        heatC: eco ? get("ThermostatEco", "heatCelsius") : get("ThermostatTemperatureSetpoint", "heatCelsius"),
        coolC: eco ? get("ThermostatEco", "coolCelsius") : get("ThermostatTemperatureSetpoint", "coolCelsius"),
      };
    });
}

function checkThermostatId(env, id) {
  if (!nestConfigured(env)) throw new Error("Nest isn't configured");
  const prefix = `enterprises/${env.NEST_PROJECT_ID}/devices/`;
  if (typeof id !== "string" || !id.startsWith(prefix) || id.includes("..")) throw new Error("bad thermostat id");
}

function nestCommand(env, id, command, params) {
  return sdm(env, `/${id}:executeCommand`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ command: "sdm.devices.commands." + command, params }),
  });
}

// Heat / Cool / Heat·Cool / Off, or "ECO" for Nest's Eco temperatures. Picking a
// regular mode while Eco is on turns Eco off first, like the Nest app does.
async function nestMode(env, id, mode) {
  checkThermostatId(env, id);
  if (mode === "ECO") return nestCommand(env, id, "ThermostatEco.SetMode", { mode: "MANUAL_ECO" });
  if (!["HEAT", "COOL", "HEATCOOL", "OFF"].includes(mode)) throw new Error("bad mode");
  const device = await sdm(env, `/${id}`);
  const traits = device.traits || {};
  if ((traits["sdm.devices.traits.ThermostatEco"] || {}).mode === "MANUAL_ECO") {
    await nestCommand(env, id, "ThermostatEco.SetMode", { mode: "OFF" });
  }
  if ((traits["sdm.devices.traits.ThermostatMode"] || {}).mode !== mode) {
    await nestCommand(env, id, "ThermostatMode.SetMode", { mode });
  }
}

async function nestSetpoint(env, id, heatC, coolC) {
  checkThermostatId(env, id);
  const ok = (v) => typeof v === "number" && v >= 5 && v <= 35; // °C — Nest's own range is about 9–32
  let command, params;
  if (ok(heatC) && ok(coolC)) {
    command = "SetRange";
    params = { heatCelsius: heatC, coolCelsius: coolC };
  } else if (ok(heatC)) {
    command = "SetHeat";
    params = { heatCelsius: heatC };
  } else if (ok(coolC)) {
    command = "SetCool";
    params = { coolCelsius: coolC };
  } else {
    throw new Error("bad temperature");
  }
  await nestCommand(env, id, "ThermostatTemperatureSetpoint." + command, params);
}

// ---------------------------------------------------------------- Calendar

// `keep` optionally narrows which VEVENTs get expanded (see countdowns).
// The office TV's calendars: WORK_CALENDARS (read by nothing else, so work stays off the
// family iPad) plus any CALENDARS named in TV_CALENDARS. With neither set, all of CALENDARS.
function tvCalendarList(env) {
  const all = JSON.parse(env.CALENDARS || "[]");
  const work = workCalendars(env);
  const names = tvCalendars(env);
  if (!work.length && !names) return all;
  return work.concat(names ? all.filter((c) => names.includes(c.name)) : []);
}

// WORK_CALENDARS: a bare ICS link (shown as "Work"), or a JSON list like CALENDARS.
function workCalendars(env) {
  const raw = (env.WORK_CALENDARS || "").trim();
  if (!raw) return [];
  if (/^(https?|webcal):\/\//i.test(raw)) return [{ name: "Work", url: raw, color: "#4f8cff" }];
  try { return JSON.parse(raw); } catch { throw new Error("WORK_CALENDARS isn't an ICS link or valid JSON"); }
}

// TV_CALENDARS: which CALENDARS (by name) the office TV also shows. null means none chosen.
function tvCalendars(env) {
  const raw = (env.TV_CALENDARS || "").trim();
  if (!raw) return null;
  if (raw.startsWith("[")) {
    try { return JSON.parse(raw).map(String); } catch { throw new Error("TV_CALENDARS isn't valid JSON"); }
  }
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

// `list` is the calendars to read (default: all of CALENDARS).
async function calendar(env, days, keep, list) {
  const tz = env.HOME_TZ || "America/Chicago";
  const cals = list || JSON.parse(env.CALENDARS || "[]");

  const today = wallParts(new Date(), tz);
  const start = { y: today.y, m: today.m, d: today.d, h: 0, mi: 0, s: 0 };

  const results = await Promise.all(
    cals.map(async (cal) => {
      try {
        // webcal:// is just https:// that asks to be opened in a calendar app.
        const res = await fetchUpstream(String(cal.url).replace(/^webcal:/i, "https:"), { cf: { cacheTtl: 120 } });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const events = expandCalendar(await res.text(), start, days, tz, keep);
        return events.map((e) => ({ ...e, calendar: cal.name, color: cal.color || null }));
      } catch (err) {
        return [{ error: `${cal.name}: ${err.message}` }];
      }
    })
  );

  const flat = results.flat();
  return {
    tz,
    errors: flat.filter((e) => e.error).map((e) => e.error),
    events: flat
      .filter((e) => !e.error)
      .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.allDay ? -1 : 1)),
  };
}

// Countdowns: anything whose title starts with an emoji or has ⏳ or the word
// "countdown" in it, plus all-day birthdays, looking a year ahead. Only matching
// events are expanded, so the long window stays cheap. The iPad decides which of
// these become pills (and which birthdays are family).
const COUNTDOWN_RE = /⏳|\bcountdown\b/i;
const LEAD_EMOJI_RE = /^\s*(?:\p{Extended_Pictographic}|\p{Regional_Indicator})/u;
const BIRTHDAY_RE = /birthday|\bb-?day\b/i;

async function countdowns(env) {
  const data = await calendar(env, 366, (ev) =>
    COUNTDOWN_RE.test(ev.summary || "") || LEAD_EMOJI_RE.test(ev.summary || "") ||
    (ev.start.allDay && BIRTHDAY_RE.test(ev.summary || ""))
  );
  // Just the next occurrence of each (a weekly tagged event shouldn't fill the list).
  const seen = new Set();
  const events = data.events.filter((e) => {
    if (seen.has(e.title)) return false;
    seen.add(e.title);
    return true;
  }).map((e) => ({ title: e.title, allDay: e.allDay, start: e.start, end: e.end }));
  return { errors: data.errors, events };
}

// Expand one ICS document into event instances overlapping the `days` days
// starting at wall-clock date `startDay` in `tz`. Output times are wall-clock
// strings in `tz` ("2026-10-06T09:00"), or dates ("2026-10-06") for all-day
// events, so the iPad never has to do tz math.
function expandCalendar(text, startDay, days, tz, keep) {
  const endDay = addDays(startDay, days);
  // Timed events are compared as real instants; all-day events as floating dates.
  const timedWin = [toInstant(startDay, tz), toInstant(endDay, tz)];
  const dayWin = [Date.UTC(startDay.y, startDay.m - 1, startDay.d), Date.UTC(endDay.y, endDay.m - 1, endDay.d)];
  const vevents = parseIcs(text);
  const overrides = new Map(); // uid -> Set of recurrence-id instants (ms)
  for (const ev of vevents) {
    if (ev.recurrenceId) {
      if (!overrides.has(ev.uid)) overrides.set(ev.uid, new Set());
      overrides.get(ev.uid).add(ev.recurrenceId.instant);
    }
  }

  const out = [];
  for (const ev of vevents) {
    if (!ev.start || (keep && !keep(ev))) continue;
    const durMs = ev.end ? ev.end.instant - ev.start.instant : ev.start.allDay ? 864e5 : 0;
    const skip = overrides.get(ev.uid);
    const [winStart, winEnd] = ev.start.allDay ? dayWin : timedWin;

    const emit = (startInstant, startWall) => {
      if (ev.status === "CANCELLED") return;
      const endInstant = startInstant + durMs;
      const overlaps = durMs > 0 ? startInstant < winEnd && endInstant > winStart : startInstant >= winStart && startInstant < winEnd;
      if (!overlaps) return;
      if (ev.start.allDay) {
        const endWall = addDays(startWall, Math.max(1, Math.round(durMs / 864e5)));
        out.push({ title: ev.summary, location: ev.location, description: ev.description, allDay: true, start: fmtDate(startWall), end: fmtDate(endWall) });
      } else {
        out.push({
          title: ev.summary,
          location: ev.location,
          description: ev.description,
          attendees: ev.attendees,
          declined: ev.declined,
          allDay: false,
          start: fmtWall(wallParts(new Date(startInstant), tz)),
          end: fmtWall(wallParts(new Date(endInstant), tz)),
        });
      }
    };

    if (!ev.rrule || ev.recurrenceId) {
      emit(ev.start.instant, ev.start.wall);
      continue;
    }

    const exdates = new Set(ev.exdates.map((x) => x.instant));
    for (const wall of recurrences(ev.start.wall, ev.rrule, winStart - durMs, winEnd, ev.start.tz, ev.start.allDay)) {
      const instant = ev.start.allDay ? Date.UTC(wall.y, wall.m - 1, wall.d) : toInstant(wall, ev.start.tz);
      if (instant >= winEnd) break;
      if (exdates.has(instant) || (skip && skip.has(instant))) continue;
      emit(instant, wall);
    }
  }
  return out;
}

// --- ICS parsing

function parseIcs(text) {
  // Unfold continuation lines (RFC 5545 §3.1).
  const lines = text.replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "").split(/\r?\n/);
  const events = [];
  let cur = null;
  let calName = "";
  for (const line of lines) {
    // Google names a calendar's feed after its owner's email; used below to leave you off the attendee lists.
    if (!cur && /^X-WR-CALNAME:/i.test(line)) calName = line.slice(line.indexOf(":") + 1).trim().toLowerCase();
    if (line === "BEGIN:VEVENT") {
      cur = { exdates: [] };
      continue;
    }
    if (line === "END:VEVENT") {
      if (cur) events.push(cur);
      cur = null;
      continue;
    }
    if (!cur) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const [name, ...paramParts] = line.slice(0, colon).split(";");
    const params = {};
    for (const p of paramParts) {
      const [k, v] = p.split("=");
      params[k.toUpperCase()] = (v || "").replace(/^"|"$/g, "");
    }
    const value = line.slice(colon + 1);
    switch (name.toUpperCase()) {
      case "UID": cur.uid = value; break;
      case "SUMMARY": cur.summary = unescape(value); break;
      case "LOCATION": cur.location = unescape(value) || null; break;
      case "DESCRIPTION": cur.description = cleanDescription(value); break;
      case "STATUS": cur.status = value.toUpperCase(); break;
      case "DTSTART": cur.start = parseDate(value, params); break;
      case "DTEND": cur.end = parseDate(value, params); break;
      case "DURATION": cur.duration = value; break;
      case "RRULE": cur.rrule = parseRrule(value); break;
      case "RECURRENCE-ID": cur.recurrenceId = parseDate(value, params); break;
      case "EXDATE":
        for (const v of value.split(",")) cur.exdates.push(parseDate(v, params));
        break;
      case "ATTENDEE": {
        // People only (not rooms or other resources). Those who declined are kept apart, so
        // the TV can flag a meeting that everyone else has declined.
        const type = (params.CUTYPE || "INDIVIDUAL").toUpperCase();
        if (type !== "INDIVIDUAL" && type !== "UNKNOWN") break;
        const declined = (params.PARTSTAT || "").toUpperCase() === "DECLINED";
        const email = value.replace(/^mailto:/i, "").trim().toLowerCase();
        const name = unescape(params.CN || "") || email;
        // Meeting bots ("Fireflies.ai Notetaker", "Read AI Notetaker", …) aren't people.
        if (/note\s?taker/i.test(name + " " + email)) break;
        const list = declined ? "declined" : "attendees";
        (cur[list] = cur[list] || []).push({ name, email });
        break;
      }
    }
  }
  for (const ev of events) {
    if (!ev.end && ev.start && ev.duration) {
      ev.end = { instant: ev.start.instant + parseDuration(ev.duration) };
    }
    if (!ev.summary) ev.summary = "(busy)";
    for (const list of ["attendees", "declined"]) {
      if (!ev[list]) continue;
      const names = ev[list].filter((a) => !calName || a.email !== calName).map((a) => a.name);
      ev[list] = names.length ? names.slice(0, 12) : undefined;
    }
  }
  return events;
}

// Event notes for the hub's day pop-up: keep line breaks, drop HTML tags and Google's
// "Join with Google Meet" footer, and cap the length so the payload stays small.
function cleanDescription(value) {
  let s = value.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1");
  s = s.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li)>/gi, "\n").replace(/<[^>]+>/g, "");
  s = s.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  const cut = s.search(/-::~:~::~|Join with Google Meet|Join Zoom Meeting/);
  if (cut >= 0) s = s.slice(0, cut);
  s = s.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (s.length > 600) s = s.slice(0, 597).trimEnd() + "…";
  return s || null;
}

function unescape(s) {
  return s.replace(/\\n/gi, " ").replace(/\\([,;\\])/g, "$1").trim();
}

function parseDate(value, params) {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(value.trim());
  if (!m) return null;
  const wall = { y: +m[1], m: +m[2], d: +m[3], h: +(m[4] || 0), mi: +(m[5] || 0), s: +(m[6] || 0) };
  if (params.VALUE === "DATE" || !m[4]) {
    return { allDay: true, wall, tz: "UTC", instant: Date.UTC(wall.y, wall.m - 1, wall.d) };
  }
  const tz = m[7] ? "UTC" : params.TZID || "UTC";
  return { allDay: false, wall, tz, instant: toInstant(wall, tz) };
}

function parseDuration(s) {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(s);
  if (!m) return 0;
  const ms = (((+(m[2] || 0) * 7 + +(m[3] || 0)) * 24 + +(m[4] || 0)) * 60 + +(m[5] || 0)) * 60e3 + +(m[6] || 0) * 1e3;
  return m[1] === "-" ? -ms : ms;
}

function parseRrule(value) {
  const r = {};
  for (const part of value.split(";")) {
    const [k, v] = part.split("=");
    r[k.toUpperCase()] = v;
  }
  return {
    freq: r.FREQ,
    interval: parseInt(r.INTERVAL || "1", 10),
    count: r.COUNT ? parseInt(r.COUNT, 10) : null,
    until: r.UNTIL ? parseDate(r.UNTIL, {}) : null,
    byday: r.BYDAY ? r.BYDAY.split(",") : null,
    bymonthday: r.BYMONTHDAY ? r.BYMONTHDAY.split(",").map(Number) : null,
    bymonth: r.BYMONTH ? r.BYMONTH.split(",").map(Number) : null,
  };
}

// --- Recurrence expansion (DAILY / WEEKLY / MONTHLY / YEARLY with the common
// BY* parts). Iterates in the event's own wall-clock time so DST shifts keep
// "9am every Tuesday" at 9am.

const DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const MAX_INSTANCES = 2000;

function* recurrences(dtstart, rule, winStart, winEnd, tz, allDay) {
  const untilMs = rule.until ? rule.until.instant : Infinity;
  const toMs = (w) => (allDay ? Date.UTC(w.y, w.m - 1, w.d) : toInstant(w, tz));
  const startMs = toMs(dtstart);
  let produced = 0;

  // Without COUNT, nothing before the window matters, so jump close to it
  // (a daily event that started in 2012 shouldn't take 5,000 steps).
  let first = 0;
  if (rule.count === null && winStart > startMs) {
    const days = (winStart - startMs) / 864e5;
    // Use the longest possible period length so we always undershoot, never skip.
    const approx = { DAILY: 1, WEEKLY: 7, MONTHLY: 31, YEARLY: 366 }[rule.freq] || 1;
    first = Math.max(0, Math.floor(days / (approx * rule.interval)) - 2);
  }

  for (let period = first, steps = 0; steps < 5000; period++, steps++) {
    const candidates = periodCandidates(dtstart, rule, period);
    if (candidates === null) return;
    for (const w of candidates) {
      const ms = toMs(w);
      if (ms < startMs) continue;
      if (ms > untilMs) return;
      if (rule.count !== null && produced >= rule.count) return;
      produced++;
      if (produced > MAX_INSTANCES) return;
      yield w;
    }
    // Stop once whole periods are past the window.
    const periodStart = addPeriod(dtstart, rule, period);
    if (toMs(periodStart) >= winEnd + 31 * 864e5) return;
  }
}

function addPeriod(dtstart, rule, n) {
  const k = n * rule.interval;
  switch (rule.freq) {
    case "DAILY": return addDays(dtstart, k);
    case "WEEKLY": return addDays(dtstart, 7 * k);
    case "MONTHLY": return { ...dtstart, ...monthShift(dtstart.y, dtstart.m, k), d: 1 };
    case "YEARLY": return { ...dtstart, y: dtstart.y + k, m: 1, d: 1 };
    default: return null;
  }
}

function periodCandidates(dtstart, rule, n) {
  const time = { h: dtstart.h, mi: dtstart.mi, s: dtstart.s };
  const k = n * rule.interval;
  let list;

  if (rule.freq === "DAILY") {
    list = [addDays(dtstart, k)];
  } else if (rule.freq === "WEEKLY") {
    const anchor = addDays(dtstart, 7 * k);
    if (!rule.byday) {
      list = [anchor];
    } else {
      // Week starts Monday (RFC default WKST=MO).
      const dow = weekday(anchor);
      const monday = addDays(anchor, -((dow + 6) % 7));
      list = rule.byday
        .map((code) => DAYS.indexOf(code.slice(-2)))
        .filter((i) => i >= 0)
        .map((i) => addDays(monday, (i + 6) % 7))
        .sort(cmpWall);
    }
  } else if (rule.freq === "MONTHLY") {
    const { y, m } = monthShift(dtstart.y, dtstart.m, k);
    list = monthDays(y, m, rule, dtstart);
  } else if (rule.freq === "YEARLY") {
    const y = dtstart.y + k;
    const months = rule.bymonth || [dtstart.m];
    list = [];
    for (const m of months) {
      if (rule.byday || rule.bymonthday) list.push(...monthDays(y, m, rule, dtstart));
      else if (dtstart.d <= daysInMonth(y, m)) list.push({ y, m, d: dtstart.d });
    }
  } else {
    return null; // Unsupported FREQ (HOURLY etc.) — show only the first instance.
  }

  if (rule.bymonth && rule.freq !== "YEARLY") list = list.filter((w) => rule.bymonth.includes(w.m));
  return list.map((w) => ({ ...w, ...time }));
}

function monthDays(y, m, rule, dtstart) {
  const dim = daysInMonth(y, m);
  if (rule.bymonthday) {
    return rule.bymonthday
      .map((d) => (d < 0 ? dim + d + 1 : d))
      .filter((d) => d >= 1 && d <= dim)
      .sort((a, b) => a - b)
      .map((d) => ({ y, m, d }));
  }
  if (rule.byday) {
    const out = [];
    for (const code of rule.byday) {
      const mm = /^([+-]?\d+)?([A-Z]{2})$/.exec(code);
      if (!mm) continue;
      const target = DAYS.indexOf(mm[2]);
      const matches = [];
      for (let d = 1; d <= dim; d++) if (weekday({ y, m, d }) === target) matches.push(d);
      if (mm[1]) {
        const nth = parseInt(mm[1], 10);
        const d = nth > 0 ? matches[nth - 1] : matches[matches.length + nth];
        if (d) out.push({ y, m, d });
      } else {
        for (const d of matches) out.push({ y, m, d });
      }
    }
    return out.sort(cmpWall);
  }
  return dtstart.d <= dim ? [{ y, m, d: dtstart.d }] : [];
}

// --- Date / timezone utilities (wall-clock objects: {y, m, d, h, mi, s})

function daysInMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function monthShift(y, m, k) {
  const total = y * 12 + (m - 1) + k;
  return { y: Math.floor(total / 12), m: (total % 12) + 1 };
}

function addDays(w, n) {
  const t = new Date(Date.UTC(w.y, w.m - 1, w.d + n));
  return { ...w, y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

function weekday(w) {
  return new Date(Date.UTC(w.y, w.m - 1, w.d)).getUTCDay();
}

function cmpWall(a, b) {
  return Date.UTC(a.y, a.m - 1, a.d) - Date.UTC(b.y, b.m - 1, b.d);
}

const fmtCache = new Map();
function wallParts(date, tz) {
  if (!fmtCache.has(tz)) {
    fmtCache.set(tz, new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23",
      year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
    }));
  }
  const p = {};
  for (const { type, value } of fmtCache.get(tz).formatToParts(date)) p[type] = +value;
  return { y: p.year, m: p.month, d: p.day, h: p.hour, mi: p.minute, s: p.second };
}

// Wall-clock time in `tz` → epoch ms.
function toInstant(w, tz) {
  const guess = Date.UTC(w.y, w.m - 1, w.d, w.h || 0, w.mi || 0, w.s || 0);
  if (tz === "UTC" || tz === "Etc/UTC" || tz === "GMT") return guess;
  let tzSafe = tz;
  try { wallParts(new Date(guess), tz); } catch { tzSafe = "UTC"; }
  // Two passes handle DST boundaries.
  let instant = guess;
  for (let i = 0; i < 2; i++) {
    const seen = wallParts(new Date(instant), tzSafe);
    const seenMs = Date.UTC(seen.y, seen.m - 1, seen.d, seen.h, seen.mi, seen.s);
    instant += guess - seenMs;
  }
  return instant;
}

const pad = (n) => String(n).padStart(2, "0");
function fmtDate(w) {
  return `${w.y}-${pad(w.m)}-${pad(w.d)}`;
}
function fmtWall(w) {
  return `${fmtDate(w)}T${pad(w.h)}:${pad(w.mi)}`;
}
