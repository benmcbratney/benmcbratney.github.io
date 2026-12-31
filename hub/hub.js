// Home Hub — front end. Plain JS, no build step, written for Safari 15 on an iPad Air 2.
(function () {
  "use strict";

  // ------------------------------------------------------------- settings

  var DEFAULTS = {
    workerUrl: "",
    hubKey: "",
    placeName: "Lake Forest",
    lat: "42.2586",
    lon: "-87.8406",
    nightStart: "23",
    nightEnd: "6",
    days: "5",
    calendarStyle: "list",
    photoUrl: "",
    skin: "rotate",
  };
  var STORE = "homehub.settings";

  function loadSettings() {
    var saved = {};
    try { saved = JSON.parse(localStorage.getItem(STORE) || "{}"); } catch (e) {}
    var s = {};
    for (var k in DEFAULTS) s[k] = saved[k] != null && saved[k] !== "" ? String(saved[k]) : DEFAULTS[k];
    // Allow saved-but-blank backend fields (demo mode).
    s.workerUrl = saved.workerUrl || "";
    s.hubKey = saved.hubKey || "";
    s.photoUrl = saved.photoUrl || "";
    return s;
  }

  function saveSettings(s) {
    try { localStorage.setItem(STORE, JSON.stringify(s)); } catch (e) {}
  }

  // One-time setup link: …/hub/#worker=https://…&key=… saves and then strips itself,
  // so you don't have to type a long key on the iPad keyboard.
  (function importFromHash() {
    if (location.hash.length < 2) return;
    var params = new URLSearchParams(location.hash.slice(1));
    if (!params.has("worker") && !params.has("key")) return;
    var s = loadSettings();
    if (params.has("worker")) s.workerUrl = params.get("worker");
    if (params.has("key")) s.hubKey = params.get("key");
    saveSettings(s);
    history.replaceState(null, "", location.pathname);
  })();

  var settings = loadSettings();
  var demo = !settings.workerUrl;

  // ------------------------------------------------------------- utilities

  var $ = function (id) { return document.getElementById(id); };
  var DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  var MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function ymd(d) { return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
  function addDays(d, n) { var x = new Date(d.getFullYear(), d.getMonth(), d.getDate() + n); return x; }
  function parseWall(s) {
    // "2026-10-06T09:00" or "2026-10-06" → local Date (the iPad lives in the same tz as the family).
    var p = s.split(/[-T:]/).map(Number);
    return new Date(p[0], p[1] - 1, p[2], p[3] || 0, p[4] || 0);
  }
  function fmtTime(d) {
    var h = d.getHours(), m = d.getMinutes();
    var h12 = h % 12 || 12;
    return h12 + (m ? ":" + pad(m) : "") + (h < 12 ? "a" : "p");
  }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function api(path, opts) {
    opts = opts || {};
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, 15000);
    var headers = { "X-Hub-Key": settings.hubKey };
    if (opts.body) headers["Content-Type"] = "application/json";
    return fetch(settings.workerUrl.replace(/\/+$/, "") + path, {
      method: opts.method || "GET",
      headers: headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: ctrl.signal,
      cache: "no-store",
    }).then(function (res) {
      clearTimeout(timer);
      if (res.ok) return res.json();
      // Keep the Worker's own explanation (e.g. "Spotify Premium is needed…").
      return res.json().catch(function () { return {}; }).then(function (body) {
        throw new Error(path + " → HTTP " + res.status + (body && body.error ? ": " + body.error : ""));
      });
    }, function (err) {
      clearTimeout(timer);
      throw err;
    });
  }

  // ------------------------------------------------------------- snapshots + render guards
  // Last-known-good data for reloads and brief Wi-Fi/API outages. Snapshots are
  // tied to this Worker's URL (and weather location/calendar length where those
  // matter), so changing setup does not resurrect another household's data.
  var SNAPSHOT_KEY = "homehub.snapshots.v1";
  var snapshotAt = {}; // source -> epoch ms of the data currently on screen
  var snapshots = {};
  try { snapshots = JSON.parse(localStorage.getItem(SNAPSHOT_KEY) || "{}") || {}; } catch (e) { snapshots = {}; }

  function snapshotScope(name) {
    var scope = settings.workerUrl.replace(/\/+$/, "");
    if (name === "weather") scope += "|" + settings.lat + "," + settings.lon;
    if (name === "calendar") scope += "|" + calendarDays();
    return scope;
  }

  function saveSnapshot(name, data) {
    if (demo || !data) return;
    try {
      var copy = JSON.parse(JSON.stringify(data));
      // Event notes can be long and are the most private part of a calendar;
      // the wall only needs titles/times/locations to stay useful offline.
      if (name === "calendar" && copy.events) {
        copy.events.forEach(function (e) { e.description = null; });
      }
      var encoded = JSON.stringify(copy);
      if (encoded.length > 250000) return;
      snapshots[name] = { at: Date.now(), scope: snapshotScope(name), data: copy };
      snapshotAt[name] = snapshots[name].at;
      localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(snapshots));
    } catch (e) {}
  }

  function readSnapshot(name, maxAgeMs) {
    if (demo) return null;
    var snap = snapshots[name];
    if (!snap || snap.scope !== snapshotScope(name) || !snap.at) return null;
    if (Date.now() - snap.at > maxAgeMs) return null;
    snapshotAt[name] = snap.at;
    try { return JSON.parse(JSON.stringify(snap.data)); } catch (e) { return null; }
  }

  function staleNote(name) {
    return snapshotAt[name] ? " · showing " + fmtTime(new Date(snapshotAt[name])) + " data" : "";
  }

  // Cheap unchanged-render guard. Callers include the time/skin inputs that can
  // change what is drawn, so this skips DOM rebuilding only when the visible
  // result would be identical.
  var renderSignatures = {};
  function unchangedRender(name, value) {
    var sig;
    try { sig = JSON.stringify(value); } catch (e) { return false; }
    if (renderSignatures[name] === sig) return true;
    renderSignatures[name] = sig;
    return false;
  }
  function forgetRender(name) { delete renderSignatures[name]; }

  // ------------------------------------------------------------- status line

  var problems = {};
  var lastSync = null;
  // Every loader reports here; a clean report also means fresh data, so bump "Updated".
  function setProblem(key, msg) {
    if (msg) problems[key] = msg; else { delete problems[key]; lastSync = new Date(); }
    renderStatus();
  }
  function renderStatus() {
    var keys = Object.keys(problems);
    var t = $("status-text");
    var cls = keys.length ? "warn" : "";
    var text = keys.length
      ? "Trouble with " + keys.map(function (k) { return k + " (" + problems[k] + ")"; }).join(", ")
      : demo ? "Demo data — tap ⚙︎ to connect your calendar and Todoist"
      : lastSync ? "Updated " + fmtTime(lastSync) : "Loading…";
    if (t.className !== cls) t.className = cls;
    if (t.textContent !== text) t.textContent = text;
  }

  // ------------------------------------------------------------- Now / Next + layout mode
  // The kitchen glance: what is happening now, or the next thing that needs the
  // family. The strip stays in the header across every skin; each skin dresses it
  // in its own material. Layout mode is separate from skin: morning gives What to
  // Wear room, music promotes Spotify, a live game promotes Scores, and evening
  // quiets the whole board down.
  function relativeWhen(date, now) {
    var mins = Math.round((date - now) / 60000);
    if (mins <= 0) return "now";
    if (mins < 60) return "in " + mins + " min";
    var hrs = Math.floor(mins / 60), rem = mins % 60;
    return "in " + hrs + " hr" + (rem ? " " + rem + " min" : "");
  }

  function renderNowNext(now) {
    now = now || new Date();
    var strip = $("now-next");
    var label = $("now-next-label"), title = $("now-next-title"), meta = $("now-next-meta");
    if (!strip || !label || !title || !meta) return;
    var timed = (events || []).filter(function (e) { return !e.allDay; })
      .sort(function (a, b) { return a.start - b.start; });
    var current = timed.filter(function (e) { return e.start <= now && e.end > now; })[0];
    var horizon = addDays(new Date(now.getFullYear(), now.getMonth(), now.getDate()), 2);
    var next = timed.filter(function (e) { return e.start > now && e.start < horizon; })[0];
    var allDay = (events || []).filter(function (e) {
      return e.allDay && ymd(e.start) === ymd(now);
    })[0];
    var chosen = current || next || allDay;
    // No current/next/all-day item: remove the whole strip instead of spending
    // header space announcing that the calendar is clear. The separate rain
    // heads-up pill below it is unaffected.
    strip.hidden = !chosen;
    if (!chosen) return;
    label.textContent = current ? "Now" : next ? "Next" : "Today";
    title.textContent = chosen.title || "Untitled event";
    var bits = [];
    if (current) bits.push("until " + fmtTime(chosen.end));
    else if (next) {
      var tomorrow = ymd(next.start) !== ymd(now);
      bits.push((tomorrow ? "tomorrow " : "") + fmtTime(next.start) + " · " + relativeWhen(next.start, now));
    } else bits.push("all day");
    if (chosen.location) bits.push(chosen.location);
    meta.textContent = bits.join(" · ");
  }

  function updateLayoutMode(now) {
    now = now || new Date();
    var h = now.getHours();
    var mode = h < 11 ? "morning" : h < 17 ? "day" : h < 20 ? "evening" : "quiet";
    ["morning", "day", "evening", "quiet"].forEach(function (name) {
      document.body.classList.toggle("mode-" + name, name === mode);
    });
    document.body.classList.toggle("is-music", !!(spotify && spotify.active && spotify.playing));
    document.body.classList.toggle("is-game", !!(sports || []).some(function (t) { return !!t.live; }));
  }

  // ------------------------------------------------------------- clock + night mode

  var wakeUntil = 0;
  function isNightHour(h) {
    var a = +settings.nightStart, b = +settings.nightEnd;
    if (a === b) return false;
    return a < b ? h >= a && h < b : h >= a || h < b;
  }

  // Flip clock: hours and minutes on dark split cards that flip down when they change,
  // and the date as split-flap letter tiles. Plain bold text, no fonts or images to load.
  function flipCard(cls) {
    var card = el("div", "flip " + (cls || ""));
    card.innerHTML = '<div class="fl-half fl-top"><span></span></div><div class="fl-half fl-bot"><span></span></div>';
    return card;
  }

  function setFlip(card, value, animate) {
    var old = card.getAttribute("data-v");
    if (old === value) return;
    card.setAttribute("data-v", value);
    var top = card.querySelector(".fl-top span"), bot = card.querySelector(".fl-bot span");
    var flaps = card.querySelectorAll(".fl-flap");
    for (var i = 0; i < flaps.length; i++) flaps[i].remove();
    if (!animate || old == null || document.hidden) { top.textContent = bot.textContent = value; return; }
    // New value shows on the top half right away; the old top half folds down over the
    // bottom, then the new bottom half unfolds to cover the old one.
    top.textContent = value;
    var down = el("div", "fl-half fl-top fl-flap fl-down");
    down.appendChild(el("span", null, old));
    var up = el("div", "fl-half fl-bot fl-flap fl-up");
    up.appendChild(el("span", null, value));
    card.appendChild(down);
    card.appendChild(up);
    setTimeout(function () {
      if (card.getAttribute("data-v") !== value) return;
      bot.textContent = value;
      if (down.parentNode) down.remove();
      if (up.parentNode) up.remove();
    }, 700);
  }

  // Builds (once) and updates a clock: [hours card][minutes card], AM/PM tucked in a corner.
  function renderFlipClock(box, hours, minutes, ampm, animate) {
    if (!box.firstChild || !box.querySelector(".flip-h")) {
      box.innerHTML = "";
      var h = flipCard("flip-h"), m = flipCard("flip-m");
      h.appendChild(el("span", "flip-ampm"));
      box.appendChild(h);
      box.appendChild(m);
    }
    box.querySelector(".flip-ampm").textContent = ampm;
    setFlip(box.querySelector(".flip-h"), hours, animate);
    setFlip(box.querySelector(".flip-m"), minutes, animate);
  }

  // Date as small split-flap tiles: THU · OCT · 22.
  function renderFlipDate(box, words) {
    var key = words.join(" ");
    if (box.getAttribute("data-v") === key) return;
    box.setAttribute("data-v", key);
    box.innerHTML = "";
    words.forEach(function (w) {
      var group = el("span", "tile-word");
      w.split("").forEach(function (ch) { group.appendChild(el("span", "tile", ch)); });
      box.appendChild(group);
    });
  }

  var clockReady = false;

  function tickClock() {
    var now = new Date();
    var h = now.getHours();
    var timeText = (h % 12 || 12) + ":" + pad(now.getMinutes());
    var hh = String(h % 12 || 12), mm = pad(now.getMinutes()), ap = h < 12 ? "AM" : "PM";
    renderFlipClock($("time"), hh, mm, ap, clockReady);
    renderFlipClock($("night-time"), hh, mm, ap, clockReady && !$("night").hidden);
    clockReady = true;
    $("time").setAttribute("aria-label", timeText + " " + ap);
    renderFlipDate($("date"), [DAY_NAMES[now.getDay()].slice(0, 3), MONTHS[now.getMonth()].slice(0, 3), String(now.getDate())].map(function (w) { return w.toUpperCase(); }));
    $("date").setAttribute("aria-label", DAY_NAMES[now.getDay()] + ", " + MONTHS[now.getMonth()] + " " + now.getDate());
    renderPrecipAlert(now);
    renderNowNext(now);
    updateLayoutMode(now);
    updateHoliday(now);
    updateSkin(now);
    updateBackdrop();

    var night = isNightHour(h) && Date.now() > wakeUntil && $("settings").hidden && !nyeAwake(now); // stay up for midnight on NYE
    $("night").hidden = !night;
    document.body.classList.toggle("is-night", night);
    if (night) {
      $("night-next").textContent = nextEventLine(now);
      renderNightForecast($("night-wx"), now);
    }

    // Reload once a night to keep an old iPad's memory tidy and pick up code updates.
    if (h === 3 && now.getMinutes() === 30 && performance.now() > 120000 && !timers.length) freshReload(window.HUB_VERSION || "");
  }

  $("now-next").addEventListener("click", function () { openDay(new Date()); });

  $("night").addEventListener("click", function () {
    wakeUntil = Date.now() + 2 * 60 * 1000;
    tickClock();
  });

  // ------------------------------------------------------------- holidays
  // The hub dresses up for a few holidays (by the iPad's own date), then switches
  // itself back at midnight:
  //   Halloween     Oct 31: moonlit sky, bats, cobwebs and a dangling spider
  //   Thanksgiving  Wed–Fri of Thanksgiving week: autumn sunset and falling leaves
  //   Christmas     all of December: snowy night sky and twinkling string lights
  //   New Year's    Jan 1: midnight sky and gold fireworks
  //   Valentine's   Feb 14: rosy sky and floating hearts
  //   St. Patrick's Mar 17: emerald sky, a rainbow and drifting shamrocks
  //   4th of July   Jul 4: red, white and blue fireworks under bunting
  // Each one swaps in its own sky for the weather photo, tints the glass, recolors
  // the flip clock, swaps the card icons and puts a greeting in the footer. Add
  // ?halloween, ?thanksgiving, ?christmas, ?newyear, ?valentines, ?stpatricks or
  // ?july4 to the address to preview one.

  var holidayPreview = (location.search.match(/(?:^|[?&])(halloween|thanksgiving|christmas|newyear|valentines|stpatricks|july4)\b/) || [])[1] || "";
  var holidayOn = ""; // name of the holiday showing, or ""
  var BAT_SVG = '<svg viewBox="0 0 100 34"><path d="M50 30C46 25 44 23 41 26C38 21 32 20 28 24C26 19 20 17 14 20C16 14 14 9 8 6C22 2 36 4 43 12L45 6L48 10L52 10L55 6L57 12C64 4 78 2 92 6C86 9 84 14 86 20C80 17 74 19 72 24C68 20 62 21 59 26C56 23 54 25 50 30Z"/></svg>';
  var WEB_SVG = '<svg viewBox="0 0 100 100" fill="none" stroke="currentColor" stroke-width="1.2">' +
    '<path d="M0 0L100 0M0 0L96 40M0 0L72 72M0 0L40 96M0 0L0 100"/>' +
    '<path d="M24 0Q20 8 23 10Q18 16 17 17Q12 19 10 23Q6 22 0 24"/>' +
    '<path d="M50 0Q42 14 46 20Q37 30 34 34Q24 38 20 46Q12 44 0 50"/>' +
    '<path d="M78 0Q66 22 70 30Q56 46 52 52Q36 58 30 70Q18 66 0 78"/></svg>';
  var LEAF_SVG = '<svg viewBox="0 0 100 100"><path d="M50 4L56 20L63 16L61 33L73 23L77 30L87 28L83 41L93 45L79 55L83 61L64 61L66 71L53 64L52 94L48 94L47 64L34 71L36 61L17 61L21 55L7 45L17 41L13 28L23 30L27 23L39 33L37 16L44 20Z"/>' +
    '<path d="M50 30V92M50 60L30 48M50 60L70 48" fill="none" stroke="rgba(0,0,0,0.25)" stroke-width="2"/></svg>';
  var HEART_SVG = '<svg viewBox="0 0 100 92"><path d="M50 88C20 66 4 48 4 30C4 16 15 6 28 6C38 6 46 12 50 20C54 12 62 6 72 6C85 6 96 16 96 30C96 48 80 66 50 88Z"/></svg>';
  var SHAMROCK_LEAF = '<path d="M50 50C40 42 30 36 30 26C30 18 36 13 42 13C46 13 49 16 50 19C51 16 54 13 58 13C64 13 70 18 70 26C70 36 60 42 50 50Z"/>';
  var SHAMROCK_SVG = '<svg viewBox="0 0 100 100"><path d="M50 50Q54 72 64 92" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round"/>' +
    SHAMROCK_LEAF + '<g transform="rotate(120 50 50)">' + SHAMROCK_LEAF + '</g><g transform="rotate(240 50 50)">' + SHAMROCK_LEAF + '</g></svg>';

  // Leaves, hearts, shamrocks: drawn shapes that fall (or rise) across the screen,
  // swaying as they go. Negative delays mean they're already on their way at load.
  function addDrifters(front, svg, colors, count, minSize, maxSize, rise) {
    for (var i = 0; i < count; i++) {
      var d = el("div", "drift" + (rise ? " rise" : ""));
      var dur = 16 + Math.random() * 10;
      d.style.left = (i * (100 / count) + Math.random() * 6) + "%";
      d.style.width = (minSize + Math.random() * (maxSize - minSize)) + "px";
      d.style.animationDuration = dur + "s";
      d.style.animationDelay = (-Math.random() * dur) + "s";
      var sway = el("div", "drift-sway");
      sway.style.animationDuration = (3 + Math.random() * 2) + "s";
      sway.style.color = colors[i % colors.length];
      sway.innerHTML = svg;
      d.appendChild(sway);
      front.appendChild(d);
    }
  }

  // Fireworks: a few bursts of sparks, each popping somewhere new every cycle.
  function addFireworks(front, colors) {
    for (var b = 0; b < 4; b++) {
      var burst = el("div", "burst");
      var place = function (node) {
        node.style.left = (12 + Math.random() * 76) + "%";
        node.style.top = (10 + Math.random() * 50) + "%";
      };
      place(burst);
      var color = colors[b % colors.length];
      var size = 0.8 + Math.random() * 0.5;
      for (var k = 0; k < 20; k++) {
        var spark = el("span", "spark");
        spark.style.setProperty("--a", (k * 18) + "deg");
        spark.style.setProperty("--r", Math.round((k % 2 ? 90 : 66) * size) + "px"); // two rings
        spark.style.background = spark.style.color = k % 2 ? color : colors[(b + 1) % colors.length];
        spark.style.animationDelay = (b * 1.2) + "s";
        burst.appendChild(spark);
      }
      burst.firstChild.addEventListener("animationiteration", place.bind(null, burst));
      front.appendChild(burst);
    }
  }

  // Christmas art, drawn here: a decorated tree (tiers of branches, a gold garland,
  // glass ornaments, twinkling lights, a glowing star, presents underneath) and a
  // Santa hat for the clock.
  function christmasTreeSVG() {
    var o = ['<svg viewBox="0 0 400 600" preserveAspectRatio="xMidYMax meet"><defs>' +
      '<linearGradient id="xtGreen" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2e8b4e"/><stop offset="1" stop-color="#14532d"/></linearGradient>' +
      '<radialGradient id="xtGlow"><stop offset="0" stop-color="#ffe9a0" stop-opacity=".9"/><stop offset="1" stop-color="#ffd24a" stop-opacity="0"/></radialGradient>' +
      '</defs>'];
    var tiers = [[64, 186, 80], [136, 290, 120], [218, 400, 158], [306, 508, 194]]; // top, bottom, half-width
    var lights = [], ornaments = [];
    // Bottom tier first so each tier above overlaps the one below.
    for (var i = tiers.length - 1; i >= 0; i--) {
      var t = tiers[i], top = t[0], bot = t[1], hw = t[2];
      o.push('<path d="M200 ' + top + 'L' + (200 - hw) + ' ' + bot + 'Q200 ' + (bot + 22) + ' ' + (200 + hw) + ' ' + bot + 'Z" fill="url(#xtGreen)"/>');
      o.push('<path d="M200 ' + top + 'L' + (200 + hw) + ' ' + bot + 'Q' + (200 + hw / 2) + ' ' + (bot + 16) + ' 200 ' + (bot + 11) + 'Z" fill="#000" fill-opacity=".16"/>');
      // A gold garland swooping across the tier.
      var gy = top + (bot - top) * 0.62, gw = hw * 0.62;
      o.push('<path d="M' + (200 - gw) + ' ' + (gy - 10) + 'Q200 ' + (gy + 26) + ' ' + (200 + gw) + ' ' + (gy - 16) + '" fill="none" stroke="#f4c95d" stroke-width="3" stroke-linecap="round"/>');
      // Ornaments and lights scattered inside the tier's triangle.
      for (var k = 0; k < 4 + i * 2; k++) {
        var fy = top + 30 + Math.random() * (bot - top - 34), span = hw * (fy - top) / (bot - top) * 0.85;
        var fx = 200 + (Math.random() * 2 - 1) * span;
        if (k % 2) {
          var c = ["#d6303a", "#f4c95d", "#2a6fdb", "#e9e9e9", "#c040c0"][(k + i) % 5];
          ornaments.push('<circle cx="' + fx.toFixed(1) + '" cy="' + fy.toFixed(1) + '" r="' + (7 + i) + '" fill="' + c + '"/>' +
            '<circle cx="' + (fx - 2.5).toFixed(1) + '" cy="' + (fy - 2.5).toFixed(1) + '" r="2.2" fill="#fff" fill-opacity=".7"/>');
        } else {
          var lc = ["#fff4c2", "#ff6b6b", "#7ad1ff", "#ffd24a"][(k + i) % 4];
          lights.push('<circle class="xt-light" style="animation-delay:' + (-Math.random() * 2.4).toFixed(2) + 's" cx="' + fx.toFixed(1) + '" cy="' + fy.toFixed(1) +
            '" r="3.4" fill="' + lc + '"/>');
        }
      }
    }
    o.push(ornaments.join(""), lights.join(""));
    // Trunk, presents and the star.
    o.push('<rect x="184" y="516" width="32" height="40" fill="#5a3418"/>');
    [[96, 520, 70, 56, "#d6303a", "#f4c95d"], [252, 528, 64, 48, "#2a6fdb", "#ffffff"], [150, 548, 56, 40, "#f4c95d", "#d6303a"],
      [214, 552, 46, 36, "#1f8a4c", "#f4c95d"]].forEach(function (g) {
      o.push('<rect x="' + g[0] + '" y="' + g[1] + '" width="' + g[2] + '" height="' + g[3] + '" rx="3" fill="' + g[4] + '"/>' +
        '<rect x="' + (g[0] + g[2] / 2 - 4) + '" y="' + g[1] + '" width="8" height="' + g[3] + '" fill="' + g[5] + '"/>' +
        '<rect x="' + g[0] + '" y="' + (g[1] + g[3] / 2 - 4) + '" width="' + g[2] + '" height="8" fill="' + g[5] + '"/>' +
        '<path d="M' + (g[0] + g[2] / 2) + ' ' + g[1] + 'q-14 -14 -18 -2q4 8 18 2q14 6 18 -2q-4 -12 -18 2z" fill="' + g[5] + '"/>');
    });
    var star = [];
    for (var p = 0; p < 10; p++) {
      var a = -Math.PI / 2 + p * Math.PI / 5, r = p % 2 ? 11 : 26;
      star.push((200 + r * Math.cos(a)).toFixed(1) + " " + (52 + r * Math.sin(a)).toFixed(1));
    }
    o.push('<circle class="xt-star-glow" cx="200" cy="52" r="52" fill="url(#xtGlow)"/>');
    o.push('<path d="M' + star.join("L") + 'Z" fill="#ffd24a" stroke="#fff3c4" stroke-width="2"/>');
    o.push('</svg>');
    return o.join("");
  }

  var SANTA_HAT_SVG = '<svg viewBox="0 0 120 92">' +
    '<defs><linearGradient id="shRed" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#e8343f"/><stop offset="1" stop-color="#a3141f"/></linearGradient></defs>' +
    '<path d="M12 70Q24 24 66 12Q98 4 112 40Q98 30 86 34Q68 44 62 70Z" fill="url(#shRed)"/>' +
    '<path d="M40 30Q62 16 86 18" fill="none" stroke="#ff8a92" stroke-opacity=".5" stroke-width="3" stroke-linecap="round"/>' +
    '<rect x="4" y="60" width="78" height="22" rx="11" fill="#f7f4ee"/>' +
    '<path d="M12 66Q24 62 36 66T60 66T78 66" fill="none" stroke="#d9d3c7" stroke-width="2"/>' +
    '<circle cx="110" cy="44" r="11" fill="#f7f4ee"/><circle cx="107" cy="41" r="4" fill="#fff"/></svg>';

  function thanksgivingDay(year) { return nthWeekday(year, 10, 4, 4); } // 4th Thursday of November

  var HOLIDAYS = {
    halloween: {
      on: function (d) { return d.getMonth() === 9 && d.getDate() === 31; },
      icons: { agenda: "🦇", scores: "💀", nest: "🕸️", wear: "🎃" },
      greeting: function () { return ["🎃", " Happy Halloween!"]; },
      confetti: ["#ff7a1a", "#8e44ad", "#1b1b1f", "#9be15d", "#ffb347", "#ffffff"],
      build: function (scene, front) {
        scene.appendChild(el("div", "hd-moon"));
        for (var i = 0; i < 4; i++) {
          var bat = el("div", "bat bat-" + i);
          var wings = el("div", "bat-wings");
          wings.innerHTML = BAT_SVG;
          bat.appendChild(wings);
          front.appendChild(bat);
        }
        ["web web-l", "web web-r"].forEach(function (cls) {
          var web = el("div", cls);
          web.innerHTML = WEB_SVG;
          front.appendChild(web);
        });
        var spider = el("div", "spider");
        spider.appendChild(el("div", "spider-thread"));
        spider.appendChild(el("div", "spider-body", "🕷️"));
        front.appendChild(spider);
      },
    },
    thanksgiving: {
      day: function (d) { return d.getMonth() === 10 && d.getDate() === thanksgivingDay(d.getFullYear()); },
      on: function (d) {
        if (d.getMonth() !== 10) return false;
        var t = thanksgivingDay(d.getFullYear());
        return d.getDate() >= t - 1 && d.getDate() <= t + 1;
      },
      icons: { agenda: "🦃", scores: "🏈", nest: "🍂", wear: "🥧" },
      greeting: function (d) {
        var diff = d.getDate() - thanksgivingDay(d.getFullYear());
        if (diff < 0) return ["🦃", " Thanksgiving tomorrow!"];
        if (diff > 0) return ["🥧", " Happy Thanksgiving weekend!"];
        return ["🦃", " Happy Thanksgiving!"];
      },
      confetti: ["#d9541e", "#e8a323", "#b5381f", "#c7782a", "#7a5230", "#f6e3b4"],
      build: function (scene, front) {
        addDrifters(front, LEAF_SVG, ["#d9541e", "#e8a323", "#b5381f", "#c7782a", "#e06d2c", "#a8322a"], 9, 38, 56);
      },
    },
    christmas: {
      day: function (d) { return d.getMonth() === 11 && d.getDate() === 25; },
      on: function (d) { return d.getMonth() === 11 && d.getDate() <= 25; }, // Dec 1 through Christmas Day
      date: function (y) { return new Date(y, 11, 25); }, // for a Christmas look pinned in Settings
      icons: { agenda: "🎄", scores: "⭐", nest: "🔥", wear: "🧣" },
      // A countdown to Christmas (the look can be pinned in the run-up), then greetings
      // for Christmas Eve and the day.
      greeting: function (d) {
        var day = d.getDate(), dec = d.getMonth() === 11;
        if (dec && day === 24) return ["🎅", " Merry Christmas Eve!"];
        if (dec && day === 25) return ["🎄", " Merry Christmas!"];
        var today = new Date(d.getFullYear(), d.getMonth(), day);
        var days = Math.round((new Date(d.getFullYear(), 11, 25) - today) / 864e5); // round() absorbs DST
        return ["🎄", " " + days + (days === 1 ? " day" : " days") + " until Christmas!"];
      },
      confetti: ["#d6303a", "#1f8a4c", "#f4c95d", "#ffffff", "#2a6fdb", "#e9e9e9"],
      build: function (scene, front) {
        scene.appendChild(el("div", "hd-stars"));
        var tree = el("div", "hd-tree");
        tree.innerHTML = christmasTreeSVG();
        scene.appendChild(tree);
        // A Santa hat perched on the corner of the clock panel (shown only at Christmas).
        var hat = el("div", "hd-santa-hat");
        hat.innerHTML = SANTA_HAT_SVG;
        document.querySelector(".clock-unit").appendChild(hat);
        for (var i = 0; i < 28; i++) {
          var flake = el("div", "flake");
          var size = 3 + Math.random() * 5;
          var dur = 10 + Math.random() * 12;
          flake.style.left = Math.random() * 100 + "%";
          flake.style.width = flake.style.height = size + "px";
          flake.style.opacity = 0.45 + Math.random() * 0.5;
          flake.style.animationDuration = dur + "s";
          flake.style.animationDelay = (-Math.random() * dur) + "s";
          front.appendChild(flake);
        }
        // String lights along the top edge, sagging between hooks.
        var lights = el("div", "lights");
        lights.innerHTML = '<svg viewBox="0 0 300 30" preserveAspectRatio="none"><path d="M0 2Q50 30 100 2Q150 30 200 2Q250 30 300 2"/></svg>';
        var colors = ["#ff4b4b", "#ffd34d", "#4bd16f", "#4b9bff", "#ff8ad8"];
        var n = 18;
        for (var j = 0; j < n; j++) {
          var bulb = el("span", "bulb");
          var x = (j + 0.5) / n;
          var t = (x * 3) % 1; // position within its scallop
          bulb.style.left = x * 100 + "%";
          bulb.style.top = (2 + 56 * t * (1 - t)) + "px"; // on the wire's curve
          bulb.style.background = bulb.style.color = colors[j % colors.length];
          bulb.style.animationDelay = (-Math.random() * 3) + "s";
          lights.appendChild(bulb);
        }
        front.appendChild(lights);
      },
    },
    newyear: {
      on: function (d) { return (d.getMonth() === 0 && d.getDate() === 1) || (d.getMonth() === 11 && d.getDate() === 31); }, // NYE and the day
      icons: { agenda: "🎆", scores: "🏆", nest: "❄️", wear: "🎩" },
      greeting: function (d) {
        if (d.getMonth() === 11) return ["🎉", " Happy New Year's Eve!"];
        return ["🥂", " Happy New Year " + d.getFullYear() + "!"];
      },
      confetti: ["#f4c95d", "#ffffff", "#c9a227", "#b9c3d6", "#ffe8a3", "#1b1b2a"],
      build: function (scene, front) {
        scene.appendChild(el("div", "hd-stars"));
        addFireworks(front, ["#ffd66b", "#ffffff", "#ffb347", "#f9e7b0"]);
      },
    },
    valentines: {
      on: function (d) { return d.getMonth() === 1 && d.getDate() === 14; },
      icons: { agenda: "💌", scores: "💘", nest: "💗", wear: "🌹" },
      greeting: function () { return ["💝", " Happy Valentine's Day!"]; },
      confetti: ["#ff4f7b", "#ff9fbf", "#d81b4a", "#ffffff", "#ffc2d4", "#a3123a"],
      build: function (scene, front) {
        addDrifters(front, HEART_SVG, ["#ff4f7b", "#ff8fb1", "#e0245e", "#ffc2d4", "#ff6b9a"], 10, 22, 44, true);
      },
    },
    stpatricks: {
      on: function (d) { return d.getMonth() === 2 && d.getDate() === 17; },
      icons: { agenda: "☘️", scores: "🍀", nest: "🌈", wear: "🎩" },
      greeting: function () { return ["☘️", " Happy St. Patrick's Day!"]; },
      confetti: ["#2fa84f", "#7fdc8e", "#f4c95d", "#ffffff", "#1b6e34", "#ffd34d"],
      build: function (scene, front) {
        scene.appendChild(el("div", "hd-rainbow"));
        addDrifters(front, SHAMROCK_SVG, ["#3fbf5f", "#2fa84f", "#7fdc8e", "#25913f"], 9, 30, 48);
      },
    },
    july4: {
      on: function (d) { return d.getMonth() === 6 && d.getDate() === 4; },
      icons: { agenda: "🇺🇸", scores: "⚾", nest: "🎆", wear: "🌭" },
      greeting: function () { return ["🎆", " Happy 4th of July!"]; },
      confetti: ["#c81e2c", "#ffffff", "#1e3a8a", "#ff5a5a", "#9cc4ff", "#f4c95d"],
      build: function (scene, front) {
        scene.appendChild(el("div", "hd-stars"));
        addFireworks(front, ["#ff4d4d", "#ffffff", "#5b8cff"]);
        // Bunting along the top edge.
        var bunting = el("div", "bunting");
        for (var i = 0; i < 5; i++) bunting.appendChild(el("span", "drape"));
        front.appendChild(bunting);
      },
    },
  };

  // Who wins, highest first:
  //   1. a holiday's actual day (Thanksgiving Day, Christmas Day, Halloween, New Year's
  //      Eve and Day...), over everything, Bears games included
  //   2. a Bears game day
  //   3. a look picked in Settings (⚙︎ → Look), anything but "New each day"
  //   4. the days around a holiday (the Wed/Fri of Thanksgiving week, Dec 1-24)
  // A Christmas look picked in Settings counts as a holiday only in the two months
  // up to Christmas, so it can't keep the hub on Christmas into January.
  function activeHoliday(now) {
    if (holidayPreview) return holidayPreview;
    var game = !skinPreview && bearsGame(now);
    var pinned = !skinPreview && settings.skin && settings.skin !== "rotate";
    for (var name in HOLIDAYS) {
      var h = HOLIDAYS[name];
      if (!h.on(now)) continue;
      if ((h.day || h.on)(now)) return name;
      return game || (pinned && !HOLIDAYS[settings.skin]) ? "" : name;
    }
    var ph = pinned && !game && HOLIDAYS[settings.skin];
    if (ph && ph.date) {
      var today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      var until = Math.round((ph.date(now.getFullYear()) - today) / 864e5); // round() absorbs DST
      if (until >= 0 && until <= 60) return settings.skin;
    }
    return "";
  }



  function updateHoliday(now) {
    var name = activeHoliday(now);
    if (name && !document.querySelector(".hd-scene.hd-" + name)) {
      var scene = el("div", "hd-scene hd-" + name), front = el("div", "hd-front hd-" + name);
      scene.setAttribute("aria-hidden", "true");
      front.setAttribute("aria-hidden", "true");
      HOLIDAYS[name].build(scene, front);
      document.body.insertBefore(scene, $("hub"));
      document.body.appendChild(front);
    }
    if (name && !$("hd-pill")) {
      var pill = el("span", "hd-pill");
      pill.id = "hd-pill";
      pill.appendChild(el("span", "hd-pill-icon"));
      pill.appendChild(el("span", "hd-pill-text"));
      $("status-text").parentNode.insertBefore(pill, $("status-text"));
    }
    if (name) {
      var g = HOLIDAYS[name].greeting(now);
      $("hd-pill").firstChild.textContent = g[0];
      $("hd-pill").lastChild.textContent = g[1];
    }
    if (name === holidayOn) return;
    if (holidayOn) document.body.classList.remove(holidayOn);
    if (name) document.body.classList.add(name);
    document.body.classList.toggle("holiday", !!name);
    holidayOn = name;
    ["agenda", "scores", "nest", "wear"].forEach(function (card) {
      var icon = document.querySelector("." + card + " h2 .icon");
      if (!icon) return;
      if (!icon.getAttribute("data-icon")) icon.setAttribute("data-icon", icon.textContent);
      icon.textContent = name ? HOLIDAYS[name].icons[card] : icon.getAttribute("data-icon");
    });
  }

  // ------------------------------------------------------------- skins
  // Five looks for the hub, one per day in rotation (⚙︎ → Look can pin one instead):
  //   glass  the weather photo behind frosted-glass panels (the original)
  //   record   a record shop after hours: black vinyl, orange labels, shelf cards
  //   garage   Winnie's garage: British racing green, cream gauges, a roadster
  //   diner    a chrome-and-teal diner menu with neon and checkerboard trim
  //   scrapbook taped family-photo cards, washi tape, doodles and handwriting
  // Bears game days (any day the Bears play, from the Scores feed) get their own
  // look all day, ahead of everything but a holiday's actual day (Thanksgiving Day,
  // Christmas Day, Halloween...; see activeHoliday):
  //   bears     navy and orange, sleeve stripes, a "Bear Down!" pennant on the clock,
  //             a footer pill following the game, and a football spiraling by
  // Weekends are for the kids, swapping every hour on the hour:
  //   hero      comic book: halftone dots, black outlines, POW!, a caped hero flying by
  //   princess  pastel castle in the clouds: gold trim, a crown, sparkles, a unicorn
  //   cars      asphalt with lane lines, road-sign cards, a license-plate clock, and
  //             cars and trucks driving across in their lanes
  // Every evening from 8 to 11pm (ahead of the rotation and the kids' looks, behind
  // Bears games, holidays and a look pinned in Settings):
  //   afterdark  a lamp-lit art deco salon: black walls with gold deco panels, sconces
  //              and crystal chandeliers, a sunburst mirror over a fireplace with a
  //              live fire, emerald velvet and cream sofa, candles; gold-framed cards
  // All but glass swap the photo for a plain page and turn darker once the sun is
  // down (the "evening" class). Holidays bring their own look and use glass. Add
  // ?skin=record (or glass, garage, diner, scrapbook, hero, princess, cars,
  // kids, bears, afterdark)
  // to preview one.

  var SKINS = ["glass", "record", "garage", "diner", "scrapbook"]; // the daily rotation
  var WILDCARDS = ["hero", "princess", "cars"]; // weekends, taking turns hourly
  var ALL_SKINS = SKINS.concat(WILDCARDS, ["bears", "afterdark"]);
  var AFTER_DARK = [20, 23]; // 8pm until 11pm
  var skinPreview = (location.search.match(/(?:^|[?&])skin=(\w+)/) || [])[1] || "";
  var skinOn = "";

  // Today's (or a live, past-midnight) Bears game, or null.
  function bearsGame(now) {
    var team = (sports || []).filter(function (t) { return t.key === "bears"; })[0];
    if (!team) return null;
    return [team.live, team.next, team.last].filter(function (g) {
      return g && (g.state === "in" || ymd(new Date(g.start)) === ymd(now));
    })[0] || null;
  }

  // The game after "🐻 Bear Down!": " · Kickoff 12p vs Packers", " · 17–10 vs Packers ·
  // 3rd 8:12" or " · W 24–20 vs Packers" (blank without a game, e.g. a preview).
  function bearsDetail(now) {
    var g = bearsGame(now);
    if (!g) return "";
    var vs = (g.home ? "vs " : "@ ") + g.them;
    if (g.state === "pre") return " · Kickoff " + fmtTime(new Date(g.start)) + " " + vs;
    var score = g.usScore + "–" + g.themScore;
    if (g.state === "in") return " · " + score + " " + vs + (g.detail ? " · " + g.detail : "");
    return " · " + (g.won ? "W " : g.won === false ? "L " : "") + score + " " + vs;
  }

  function activeSkin(now) {
    if (holidayOn) return "glass";
    if (ALL_SKINS.indexOf(skinPreview) < 0 && skinPreview !== "kids" && bearsGame(now)) return "bears";
    var pick = ALL_SKINS.indexOf(skinPreview) >= 0 || skinPreview === "kids" ? skinPreview : settings.skin;
    if (ALL_SKINS.indexOf(pick) >= 0) return pick;
    var kidsNow = WILDCARDS[now.getHours() % WILDCARDS.length]; // Superhero, Princess, Cars, Superhero…
    if (pick === "kids") return kidsNow;
    if (now.getHours() >= AFTER_DARK[0] && now.getHours() < AFTER_DARK[1]) return "afterdark";
    // Days since Jan 1 2026 (round() absorbs DST's 23/25-hour days), so each day of the
    // week doesn't always get the same look.
    var day = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()) - new Date(2026, 0, 1)) / 864e5);
    if (now.getDay() === 0 || now.getDay() === 6) return kidsNow;
    return SKINS[((day % SKINS.length) + SKINS.length) % SKINS.length];
  }

  // Drawn decorations for the kids' skins: .sk-scene sits still behind the panels,
  // .sk-front moves over everything (taps go straight through).
  var HERO_SVG = '<svg viewBox="0 0 120 44" stroke="#111" stroke-width="1.6" stroke-linejoin="round">' +
    '<path d="M90 16C74 4 52 0 26 5C38 11 36 17 24 24C46 27 70 27 90 25Z" fill="#e8322f"/>' + // cape
    '<path d="M40 18L62 17L62 25L40 25Z" fill="#1d3fbf"/>' + // legs
    '<path d="M60 16L92 15L92 26L60 26Z" fill="#1d3fbf"/>' + // body
    '<path d="M76 18L80 21L76 24L72 21Z" fill="#ffd23f" stroke-width="1"/>' + // emblem
    '<path d="M91 16L113 13L114 18L92 21Z" fill="#f2c28b"/><circle cx="115" cy="15" r="3.2" fill="#f2c28b"/>' + // arm, fist
    '<circle cx="99" cy="20" r="6.5" fill="#f2c28b"/><path d="M93 17Q99 11 105 17L104 19Q99 16 94 19Z" fill="#111"/></svg>'; // head, hair
  var CASTLE_SVG = '<svg viewBox="0 -12 400 182" fill="#fff"><path d="M60 170V96H340V170Z"/>' +
    '<path d="M40 170V62H92V170Z"/><path d="M34 64L66 8L98 64Z" fill="#f7a8cf"/>' +
    '<path d="M308 170V62H360V170Z"/><path d="M302 64L334 8L366 64Z" fill="#f7a8cf"/>' +
    '<path d="M166 170V44H234V170Z"/><path d="M158 46L200 -10L242 46Z" fill="#c9a6ff"/>' +
    '<path d="M110 96V80H124V90H138V80H152V90H166V96ZM234 96V90H248V80H262V90H276V80H290V96Z"/>' +
    '<path d="M186 170V136Q200 118 214 136V170Z" fill="#f3c6de"/></svg>';

  // The bear-head logo for the Bears look (bears-logo.png, next to this file): the
  // backdrop of the whole hub, and on the pennant and pill. If it doesn't load, the
  // pennant and pill fall back to 🐻.
  var BEARS_LOGO = "bears-logo.png?v=2";

  function bearsLogo(cls) {
    var box = el("span", cls);
    var img = new Image();
    img.alt = "";
    img.onerror = function () { box.textContent = "🐻"; };
    img.src = BEARS_LOGO;
    box.appendChild(img);
    return box;
  }

  // After dark's room, drawn here as one picture (1200×800, anchored bottom-center):
  // a symmetrical art deco salon. Black walls with gold deco panels and a cream cornice,
  // glowing wall sconces, crystal chandeliers, a gold sunburst mirror over a black-and-
  // gold fireplace with a live fire and candles on the mantel, an emerald velvet armchair,
  // a curved cream sofa with black-and-gold cushions, a geometric rug, a round coffee
  // table with candles, palms and candle lanterns. Fire, candles, sconces and crystals
  // are animated in hub.css (.lg-flame, .rm-candle, .rm-glow, .rm-crystal).
  function decoSalonSVG() {
    var o = [];
    var GOLD = "#c9a35a";
    function line(d, w, op) { o.push('<path d="' + d + '" fill="none" stroke="' + GOLD + '" stroke-width="' + (w || 1.5) + '" stroke-opacity="' + (op || 1) + '"/>'); }
    function candle(x, base, h, scale) {
      scale = scale || 1;
      o.push('<circle class="rm-glow" cx="' + x + '" cy="' + (base - h - 6) + '" r="' + (18 * scale) + '" fill="url(#rmCandleGlow)"/>');
      o.push('<rect x="' + (x - 3 * scale) + '" y="' + (base - h) + '" width="' + (6 * scale) + '" height="' + h + '" rx="1.5" fill="#f2e4c4"/>');
      o.push('<ellipse class="rm-candle" cx="' + x + '" cy="' + (base - h - 5 * scale) + '" rx="' + (2.6 * scale) + '" ry="' + (5.5 * scale) + '" fill="#ffd27a"/>');
    }
    // Tall wall panel: gold frame with a stepped deco motif inside.
    function panel(x, y, w, h) {
      o.push('<rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" fill="#0d0b08" stroke="' + GOLD + '" stroke-width="2"/>');
      var cx = x + w / 2, i = 12;
      line("M" + (x + i) + " " + (y + h - i) + "V" + (y + 70) + "H" + (cx - 22) + "V" + (y + 40) + "H" + (cx + 22) + "V" + (y + 70) + "H" + (x + w - i) + "V" + (y + h - i) + "Z", 1.4, 0.8);
      line("M" + (x + 24) + " " + (y + h - 24) + "V" + (y + 90) + "H" + (cx - 10) + "V" + (y + 62) + "H" + (cx + 10) + "V" + (y + 90) + "H" + (x + w - 24) + "V" + (y + h - 24), 1, 0.5);
      line("M" + cx + " " + (y + 100) + "V" + (y + h - 40), 1, 0.45);
      for (var k = 0; k < 3; k++) {
        var dy = y + 150 + k * ((h - 220) / 2);
        o.push('<path d="M' + cx + ' ' + (dy - 8) + 'L' + (cx + 8) + ' ' + dy + 'L' + cx + ' ' + (dy + 8) + 'L' + (cx - 8) + ' ' + dy + 'Z" fill="' + GOLD + '" fill-opacity=".7"/>');
      }
    }
    function sconce(x) {
      o.push('<circle class="rm-glow" cx="' + x + '" cy="150" r="58" fill="url(#rmSconceGlow)"/>');
      o.push('<rect x="' + (x - 10) + '" y="104" width="20" height="96" rx="3" fill="#2a2216" stroke="' + GOLD + '" stroke-width="1.5"/>');
      o.push('<rect x="' + (x - 6) + '" y="116" width="12" height="70" rx="6" fill="url(#rmTube)"/>');
      line("M" + (x - 12) + " 104H" + (x + 12) + "M" + (x - 12) + " 200H" + (x + 12), 3);
    }
    function chandelier(cx) {
      o.push('<circle class="rm-glow" cx="' + cx + '" cy="80" r="120" fill="url(#rmSconceGlow)" opacity=".7"/>');
      line("M" + cx + " 0V58", 2);
      o.push('<circle cx="' + cx + '" cy="62" r="6" fill="' + GOLD + '"/>');
      for (var t = 0; t < 3; t++) {
        var rx = 74 - t * 20, ty = 70 + t * 30, n = 11 - t * 3;
        line("M" + (cx - rx) + " " + ty + "Q" + cx + " " + (ty + 22) + " " + (cx + rx) + " " + ty, 1.6, 0.9);
        for (var k = 0; k < n; k++) {
          var a = Math.PI * k / (n - 1), px = cx - rx * Math.cos(a), py = ty + 11 * Math.sin(a);
          o.push('<path d="M' + px.toFixed(1) + ' ' + py.toFixed(1) + 'V' + (py + 12).toFixed(1) + '" stroke="#e8d6a8" stroke-opacity=".6" stroke-width=".8"/>');
          o.push('<path class="rm-crystal" style="animation-delay:' + (-Math.random() * 3).toFixed(2) + 's" d="M' + px.toFixed(1) + ' ' + (py + 12).toFixed(1) +
            'l3 5-3 6-3-6z" fill="#fff4d6"/>');
        }
      }
    }
    function palm(x, flip) {
      var s = flip ? -1 : 1;
      o.push('<g transform="translate(' + x + ' 560) scale(' + s + ' 1)" fill="#0f2a1c" stroke="#2f5a3a" stroke-width="1">');
      [[-70, -150], [-30, -190], [20, -200], [60, -160], [80, -100], [-90, -90]].forEach(function (p) {
        o.push('<path d="M0 0Q' + (p[0] * 0.4) + ' ' + (p[1] * 0.6) + ' ' + p[0] + ' ' + p[1] + 'Q' + (p[0] * 0.5 + 12) + ' ' + (p[1] * 0.5) + ' 0 0Z"/>');
      });
      o.push('</g>');
      o.push('<path d="M' + (x - 26) + ' 560H' + (x + 26) + 'L' + (x + 20) + ' 600H' + (x - 20) + 'Z" fill="#1a1510" stroke="' + GOLD + '" stroke-width="1.5"/>');
    }
    function lantern(x) {
      o.push('<rect x="' + (x - 26) + '" y="680" width="52" height="96" fill="none" stroke="#1a1714" stroke-width="5"/>');
      o.push('<path d="M' + (x - 30) + ' 680L' + x + ' 660L' + (x + 30) + ' 680Z" fill="#1a1714"/>');
      candle(x - 8, 772, 46, 1.2); candle(x + 10, 772, 30, 1);
    }

    o.push('<svg viewBox="0 0 1200 800" preserveAspectRatio="xMidYMax slice"><defs>' +
      '<linearGradient id="rmWall" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2a2014"/><stop offset="1" stop-color="#140e08"/></linearGradient>' +
      '<linearGradient id="rmFloor" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2a1d12"/><stop offset="1" stop-color="#120c07"/></linearGradient>' +
      '<radialGradient id="rmCandleGlow"><stop offset="0" stop-color="#ffd27a" stop-opacity=".55"/><stop offset="1" stop-color="#ffb347" stop-opacity="0"/></radialGradient>' +
      '<radialGradient id="rmSconceGlow"><stop offset="0" stop-color="#ffe2a0" stop-opacity=".6"/><stop offset="1" stop-color="#ffb347" stop-opacity="0"/></radialGradient>' +
      '<linearGradient id="rmTube" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#f5c46a"/><stop offset=".5" stop-color="#fff6d8"/><stop offset="1" stop-color="#f5c46a"/></linearGradient>' +
      '<radialGradient id="rmMirror" cx=".4" cy=".35"><stop offset="0" stop-color="#fff7e0"/><stop offset=".6" stop-color="#c9b48a"/><stop offset="1" stop-color="#6b5a3a"/></radialGradient>' +
      '<radialGradient id="lgEmber" cx=".5" cy=".9" r=".6"><stop offset="0" stop-color="#ffb347" stop-opacity=".95"/><stop offset=".5" stop-color="#e2561b" stop-opacity=".55"/><stop offset="1" stop-color="#5a1406" stop-opacity="0"/></radialGradient>' +
      '<linearGradient id="lgFlameO" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#ff6a14"/><stop offset=".6" stop-color="#ff9a2e"/><stop offset="1" stop-color="#ffd36a" stop-opacity=".2"/></linearGradient>' +
      '<linearGradient id="lgFlameI" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#ffe9a8"/><stop offset="1" stop-color="#ffc24a" stop-opacity=".3"/></linearGradient>' +
      '<linearGradient id="rmVelvet" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1f5a44"/><stop offset="1" stop-color="#0c2a1f"/></linearGradient>' +
      '<linearGradient id="rmCream" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#efe3cc"/><stop offset="1" stop-color="#b9a685"/></linearGradient>' +
      '</defs>');
    // Walls, cornice and floor.
    o.push('<rect width="1200" height="580" fill="url(#rmWall)"/>');
    o.push('<rect width="1200" height="34" fill="#5c4a2c"/>'); line("M0 34H1200", 2); line("M0 40H1200", 1, 0.6);
    o.push('<rect y="560" width="1200" height="240" fill="url(#rmFloor)"/>'); line("M0 560H1200", 2);
    // Gold deco wall panels, symmetrical about the fireplace.
    panel(30, 80, 170, 460); panel(250, 80, 90, 460); panel(860, 80, 90, 460); panel(1000, 80, 170, 460);
    sconce(225); sconce(975); sconce(365); sconce(835);
    // The fireplace wall: a sunburst mirror above the mantel.
    o.push('<rect x="390" y="60" width="420" height="250" fill="#0d0b08" stroke="' + GOLD + '" stroke-width="2"/>');
    for (var r = 0; r < 48; r++) {
      var ang = r * Math.PI / 24, r2 = r % 2 ? 108 : 84;
      line("M" + (600 + 42 * Math.cos(ang)).toFixed(1) + " " + (182 + 42 * Math.sin(ang)).toFixed(1) + "L" +
        (600 + r2 * Math.cos(ang)).toFixed(1) + " " + (182 + r2 * Math.sin(ang)).toFixed(1), r % 2 ? 1.6 : 2.6);
    }
    o.push('<circle cx="600" cy="182" r="38" fill="url(#rmMirror)" stroke="' + GOLD + '" stroke-width="4"/>');
    // Mantel with candles and a few deco vases.
    o.push('<rect x="380" y="306" width="440" height="16" fill="#1a1510" stroke="' + GOLD + '" stroke-width="2"/>');
    candle(410, 306, 34); candle(428, 306, 22); candle(772, 306, 22); candle(790, 306, 34);
    o.push('<path d="M470 306V280Q470 270 480 268Q478 258 486 256Q494 258 492 268Q502 270 502 280V306Z" fill="#2a2216" stroke="' + GOLD + '" stroke-width="1.2"/>');
    o.push('<path d="M700 306V286Q700 276 712 272V262H720V272Q732 276 732 286V306Z" fill="#2a2216" stroke="' + GOLD + '" stroke-width="1.2"/>');
    // The fireplace: black surround with gold deco steps and fans, and a live fire.
    o.push('<rect x="410" y="322" width="380" height="238" fill="#0b0907" stroke="' + GOLD + '" stroke-width="2"/>');
    line("M430 540V350H770V540", 1.2, 0.7);
    for (var f = 0; f < 4; f++) line("M" + (470 + f * 12) + " 350V" + (372 + f * 10) + "M" + (730 - f * 12) + " 350V" + (372 + f * 10), 1.2, 0.7);
    line("M540 360L600 340L660 360M555 372L600 356L645 372", 1.4, 0.9);
    o.push('<path d="M500 560V430Q500 400 530 400H670Q700 400 700 430V560Z" fill="#050302" stroke="' + GOLD + '" stroke-width="2"/>');
    o.push('<ellipse class="lg-embers" cx="600" cy="552" rx="96" ry="44" fill="url(#lgEmber)"/>');
    o.push('<path class="lg-flame f1" d="M552 548C532 524 548 504 552 476C562 500 574 520 566 548Z" fill="url(#lgFlameO)"/>');
    o.push('<path class="lg-flame f2" d="M574 550C552 512 578 482 590 446C604 482 622 512 606 550Z" fill="url(#lgFlameO)"/>');
    o.push('<path class="lg-flame f3" d="M612 548C604 518 622 500 630 474C640 502 648 522 632 548Z" fill="url(#lgFlameO)"/>');
    o.push('<path class="lg-flame f4" d="M580 550C572 526 586 508 590 486C600 508 610 526 600 550Z" fill="url(#lgFlameI)"/>');
    o.push('<path class="lg-flame f5" d="M554 550C550 536 557 526 559 514C565 528 569 538 563 550Z" fill="url(#lgFlameI)"/>');
    o.push('<rect x="540" y="544" width="130" height="12" rx="6" fill="#3b2416" transform="rotate(-4 605 550)"/>');
    o.push('<rect x="532" y="548" width="140" height="11" rx="5" fill="#4a2c1a" transform="rotate(5 602 553)"/>');
    // Chandeliers in the top corners.
    chandelier(170); chandelier(1030);
    // Palms behind the furniture.
    palm(110, false); palm(1090, true);
    // The rug: black with gold deco geometry, in perspective.
    o.push('<path d="M300 600H900L1060 800H140Z" fill="#0c0a07" stroke="' + GOLD + '" stroke-width="2"/>');
    line("M330 616H870L1010 790H190Z", 1.2, 0.8);
    line("M360 632H840L960 780H240Z", 1, 0.5);
    line("M600 616V790M330 616L600 700L870 616M190 790L600 700L1010 790", 1, 0.5);
    for (var g = 0; g < 4; g++) line("M" + (420 + g * 30) + " 632L" + (360 + g * 50) + " 780M" + (780 - g * 30) + " 632L" + (840 - g * 50) + " 780", 0.8, 0.35);
    // The coffee table: round, black glass with a gold rim, candles on top.
    o.push('<path d="M520 712L530 770H670L680 712Z" fill="#14100b" stroke="' + GOLD + '" stroke-width="1.5"/>');
    o.push('<ellipse cx="600" cy="706" rx="120" ry="26" fill="#0e0b08" stroke="' + GOLD + '" stroke-width="3"/>');
    o.push('<ellipse cx="600" cy="702" rx="96" ry="16" fill="none" stroke="#fff3d0" stroke-opacity=".12" stroke-width="2"/>');
    candle(560, 706, 26); candle(578, 706, 16); candle(640, 706, 20);
    // The emerald velvet armchair at the left: a rounded barrel back, a cushion, a gold base.
    o.push('<path d="M40 640Q40 560 120 556H230Q300 560 300 640V700H40Z" fill="url(#rmVelvet)"/>');
    o.push('<path d="M62 590Q120 572 160 574M200 574Q250 572 280 590" fill="none" stroke="#3f8a6c" stroke-opacity=".5" stroke-width="3"/>');
    o.push('<rect x="70" y="650" width="200" height="54" rx="16" fill="#185040"/>');
    o.push('<rect x="128" y="606" width="86" height="56" rx="10" fill="#8a6a2e"/><path d="M140 620L171 640L202 620M140 646L171 626L202 646" stroke="#e8c97a" stroke-width="1.5" fill="none"/>');
    o.push('<rect x="36" y="700" width="268" height="14" rx="3" fill="' + GOLD + '"/><rect x="50" y="714" width="10" height="26" fill="' + GOLD + '"/><rect x="280" y="714" width="10" height="26" fill="' + GOLD + '"/>');
    // The curved cream sofa at the right, with black-and-gold cushions.
    o.push('<path d="M880 600Q900 572 960 570H1150Q1190 572 1196 610V720H900Q872 690 880 600Z" fill="url(#rmCream)"/>');
    o.push('<path d="M900 660Q910 640 950 640H1190V730H930Q898 706 900 660Z" fill="#e7dac0"/>');
    [[930, 600], [1000, 596], [1070, 596], [1140, 600]].forEach(function (c, i) {
      o.push('<rect x="' + c[0] + '" y="' + c[1] + '" width="56" height="50" rx="8" fill="' + (i % 2 ? "#14110d" : "#d8c49a") + '" transform="rotate(' + (i % 2 ? 6 : -5) + ' ' + (c[0] + 28) + ' ' + (c[1] + 25) + ')"/>');
      if (i % 2) o.push('<path d="M' + (c[0] + 10) + ' ' + (c[1] + 25) + 'L' + (c[0] + 28) + ' ' + (c[1] + 10) + 'L' + (c[0] + 46) + ' ' + (c[1] + 25) + 'L' + (c[0] + 28) + ' ' + (c[1] + 40) + 'Z" fill="none" stroke="' + GOLD + '" stroke-width="1.5" transform="rotate(6 ' + (c[0] + 28) + ' ' + (c[1] + 25) + ')"/>');
    });
    o.push('<rect x="904" y="726" width="292" height="10" rx="3" fill="' + GOLD + '"/>');
    // Candle lanterns on the floor in the front corners.
    lantern(36); lantern(1164);
    o.push('</svg>');
    return o.join("");
  }

  var WINNIE_SVG = '<svg viewBox="0 0 520 190" fill="none" stroke-linejoin="round" stroke-linecap="round">' +
    '<path d="M42 132C70 104 118 96 168 94L214 58C232 45 270 43 302 55L348 92C410 94 458 105 484 126L478 143H430A42 42 0 0 0 346 143H176A42 42 0 0 0 92 143H48Z" fill="#175c3a" stroke="#e8ddc2" stroke-width="5"/>' +
    '<path d="M222 61L196 92H292L306 61C280 52 246 52 222 61Z" fill="#b9d6d2" stroke="#e8ddc2" stroke-width="4"/>' +
    '<path d="M70 124H455M176 143H346" stroke="#e8ddc2" stroke-width="4"/>' +
    '<circle cx="134" cy="143" r="34" fill="#151515" stroke="#e8ddc2" stroke-width="6"/><circle cx="388" cy="143" r="34" fill="#151515" stroke="#e8ddc2" stroke-width="6"/>' +
    '<circle cx="134" cy="143" r="13" fill="#c9a45c"/><circle cx="388" cy="143" r="13" fill="#c9a45c"/>' +
    '<path d="M134 116V170M107 143H161M388 116V170M361 143H415" stroke="#e8ddc2" stroke-width="3"/>' +
    '<circle cx="462" cy="116" r="10" fill="#ffe6a3" stroke="#e8ddc2" stroke-width="3"/><path d="M52 118h24" stroke="#c9a45c" stroke-width="7"/></svg>';

  var SKIN_DECOR = {
    record: function (scene) {
      scene.appendChild(el("div", "record-vinyl"));
      scene.appendChild(el("div", "record-tonearm"));
      var shelf = el("div", "record-shelf");
      ["JAZZ", "SOUL", "HOUSE", "COUNTRY", "CHICAGO"].forEach(function (name) {
        shelf.appendChild(el("span", null, name));
      });
      scene.appendChild(shelf);
      scene.appendChild(el("div", "record-sign", "DJ FLIPTURN · 33⅓"));
    },
    garage: function (scene) {
      var car = el("div", "garage-car");
      car.innerHTML = WINNIE_SVG;
      scene.appendChild(car);
      scene.appendChild(el("div", "garage-sign", "WINNIE'S GARAGE"));
      scene.appendChild(el("div", "garage-route"));
    },
    diner: function (scene) {
      scene.appendChild(el("div", "diner-neon", "EAT"));
      scene.appendChild(el("div", "diner-arch"));
      scene.appendChild(el("div", "diner-checker"));
    },
    scrapbook: function (scene) {
      [["🌊", "lake days"], ["🚙", "Bessie rides"], ["🎵", "kitchen dance party"], ["🐶", "Dewey, obviously"]].forEach(function (item, i) {
        var photo = el("div", "scrap-photo scrap-photo-" + (i + 1));
        photo.appendChild(el("div", "scrap-picture", item[0]));
        photo.appendChild(el("div", "scrap-caption", item[1]));
        scene.appendChild(photo);
      });
      scene.appendChild(el("div", "scrap-doodle scrap-doodle-a", "✦"));
      scene.appendChild(el("div", "scrap-doodle scrap-doodle-b", "♡"));
      scene.appendChild(el("div", "scrap-doodle scrap-doodle-c", "☀"));
    },
    afterdark: function (scene, front) {
      // The salon picture, a warm glow from the fire and candles that breathes over it,
      // and sparks drifting up out of the fireplace.
      var room = el("div", "rm-room");
      room.innerHTML = decoSalonSVG();
      scene.appendChild(room);
      scene.appendChild(el("div", "lg-fireglow"));
      for (var i = 0; i < 9; i++) {
        var spark = el("div", "lg-spark");
        spark.style.left = (46 + Math.random() * 8) + "%";
        spark.style.animationDuration = (2.8 + Math.random() * 3) + "s";
        spark.style.animationDelay = (-Math.random() * 6) + "s";
        spark.style.setProperty("--sway", (Math.random() * 50 - 25) + "px");
        scene.appendChild(spark);
      }
    },
    bears: function (scene, front) {
      var bg = el("div", "bears-bg");
      bg.style.backgroundImage = "url(\"" + BEARS_LOGO + "\")";
      scene.appendChild(bg);
      front.appendChild(el("div", "sk-football", "🏈"));
      // "BEAR DOWN!" pennant with the logo, leading the pill row under the header.
      var pennant = el("div", "bears-pennant");
      pennant.appendChild(bearsLogo("bears-logo"));
      pennant.appendChild(el("span", "bears-pennant-text", "BEAR DOWN!"));
      $("pill-row").insertBefore(pennant, $("pill-row").firstChild);
      var pill = el("span", "bears-pill");
      pill.id = "bears-pill";
      pill.appendChild(bearsLogo("bears-pill-logo"));
      pill.appendChild(el("span", null, "Bear Down!"));
      pill.appendChild(el("span", "bears-detail"));
      $("status-text").parentNode.insertBefore(pill, $("status-text"));
    },
    cars: function (scene, front) {
      // Four lanes, each sending a vehicle across now and then, a different one each
      // pass. Emoji vehicles face left, so the left-to-right lanes flip them around.
      var FLEET = ["🏎️", "🚒", "🚜", "🚚", "🚓", "🚑", "🛻", "🚌", "🚛", "🚕", "🚙", "🚗"];
      [
        { top: "0", dur: 30, delay: -4, ltr: false, size: 34, fleet: ["🚁", "🚒", "🏎️"] }, // skims the top edge
        { top: "29%", dur: 24, delay: -14, ltr: true, size: 50 },
        { top: "58%", dur: 27, delay: -2, ltr: false, size: 54 },
        { top: "83%", dur: 33, delay: -21, ltr: true, size: 46 },
      ].forEach(function (lane, i) {
        var list = lane.fleet || FLEET, n = (i * 3) % list.length;
        var car = el("div", "car-lane " + (lane.ltr ? "car-ltr" : "car-rtl"));
        car.style.top = lane.top;
        car.style.fontSize = lane.size + "px";
        car.style.animationDuration = lane.dur + "s";
        car.style.animationDelay = lane.delay + "s";
        var body = el("div", "car-body", list[n]);
        car.appendChild(body);
        car.addEventListener("animationiteration", function (ev) {
          // Only when the lane's own run starts over (off-screen), not on every bounce
          // of the car inside it, whose iteration events bubble up here too.
          if (ev.target !== car) return;
          n = (n + 1) % list.length;
          body.textContent = list[n];
        });
        front.appendChild(car);
      });
    },
    hero: function (scene, front) {
      var hero = el("div", "sk-flyer");
      hero.innerHTML = HERO_SVG;
      front.appendChild(hero);
    },
    princess: function (scene, front) {
      var castle = el("div", "sk-castle");
      castle.innerHTML = CASTLE_SVG;
      scene.appendChild(castle);
      for (var i = 0; i < 14; i++) {
        var spark = el("div", "sk-sparkle", "✦");
        spark.style.left = (4 + Math.random() * 92) + "%";
        spark.style.top = (4 + Math.random() * 88) + "%";
        spark.style.fontSize = (12 + Math.random() * 14) + "px";
        spark.style.animationDelay = (-Math.random() * 4) + "s";
        scene.appendChild(spark); // behind the panels, so they never twinkle over words
      }
      front.appendChild(el("div", "sk-unicorn", "🦄"));
    },
  };

  function updateSkin(now) {
    var name = activeSkin(now);
    if ($("bears-pill")) $("bears-pill").lastChild.textContent = bearsDetail(now);
    if (name === skinOn) return;
    var prevSkin = skinOn;
    if (skinOn) document.body.classList.remove("skin-" + skinOn);
    document.body.classList.add("skin-" + name);
    skinOn = name;
    if (name === "bears" || prevSkin === "bears") renderWearCard(); // the jersey comes and goes
    if (SKIN_DECOR[name] && !document.querySelector(".sk-scene.sk-" + name)) {
      var scene = el("div", "sk-scene sk-" + name), front = el("div", "sk-front sk-" + name);
      scene.setAttribute("aria-hidden", "true");
      front.setAttribute("aria-hidden", "true");
      SKIN_DECOR[name](scene, front);
      document.body.insertBefore(scene, $("hub"));
      document.body.appendChild(front);
      if ($("bears-pill")) $("bears-pill").lastChild.textContent = bearsDetail(now);
    }
    syncPillRow();
  }

  // ------------------------------------------------------------- photo backdrop
  // A freely licensed Wikimedia Commons photo that matches the current weather
  // (photographers are credited in README.md rather than on the wall),
  // loaded by the iPad at runtime. At night the photo is dimmed (or swapped for a
  // starry sky when it's clear).

  var PHOTOS = {
    clear: { file: "Gfp-illinois-chicago-lake-michigan-horizon.jpg", credit: "Yinan Chen, public domain" },
    partly: { file: "Blue-skies-cumulus-clouds.jpg", credit: "Cbuske46" },
    night: { file: "Starry night sky.jpg", credit: "Eddie Basler" },
    cloudy: { file: "Grey cloudy sky.jpg", credit: "Gnu-Bricoleur, CC BY 4.0" },
    fog: { file: "Early morning fog.jpg", credit: "public domain" },
    rain: { file: "Raindrops on a window.jpg", credit: "Andromeda2064" },
    snow: { file: "Winter forest after snow storm (45643768335).jpg", credit: "Tom Ek" },
    storm: { file: "Lightning cloud to cloud (aka).jpg", credit: "André Karwath, CC BY-SA 2.5" },
  };
  var sun = null; // { rise: Date, set: Date } from the weather feed
  var currentWx = null; // { code, isDay } from the weather feed
  var shownPhoto = null;
  var frontLayer = "bg-a";
  var failedPhotos = {}; // url -> time to try again

  function commonsUrl(file, width) {
    return "https://commons.wikimedia.org/wiki/Special:FilePath/" + encodeURIComponent(file.replace(/ /g, "_")) + "?width=" + width;
  }

  // WMO weather code → photo.
  function photoKind(code, isDay) {
    if (code >= 95) return "storm";
    if ((code >= 71 && code <= 77) || code === 85 || code === 86) return "snow";
    if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return "rain";
    if (code === 45 || code === 48) return "fog";
    if (code === 3) return "cloudy";
    if (!isDay) return code === 2 ? "cloudy" : "night";
    return code === 2 ? "partly" : "clear";
  }

  function currentPhoto() {
    if (skinOn && skinOn !== "glass") return null; // the other skins use a plain page
    if (settings.photoUrl) return { url: settings.photoUrl };
    if (!currentWx) return null; // keep the plain gradient until the first forecast arrives
    var p = PHOTOS[photoKind(currentWx.code, currentWx.isDay)];
    return { url: commonsUrl(p.file, 1920) };
  }

  function updateBackdrop() {
    // Dim photos after dark, except the starry sky, which is already dark.
    var dim = !!currentWx && !currentWx.isDay && !settings.photoUrl &&
      photoKind(currentWx.code, currentWx.isDay) !== "night";
    document.querySelector(".backdrop").classList.toggle("dim", dim);
    // Smoky dark panels with light text once the sun is down (any photo).
    document.body.classList.toggle("glass-dark", !!currentWx && !currentWx.isDay && !settings.photoUrl && skinOn === "glass");
    // The other skins' darker evening versions.
    document.body.classList.toggle("evening", !!currentWx && !currentWx.isDay);
    var photo = currentPhoto();
    if (!photo || shownPhoto === photo.url) return;
    if (failedPhotos[photo.url] > Date.now()) return;
    shownPhoto = photo.url;
    // Preload, then crossfade, so the wall never flashes blank.
    var img = new Image();
    img.onload = function () {
      if (shownPhoto !== photo.url) return;
      var back = frontLayer === "bg-a" ? "bg-b" : "bg-a";
      $(back).style.backgroundImage = "url(\"" + photo.url + "\")";
      $(back).classList.add("show");
      $(frontLayer).classList.remove("show");
      frontLayer = back;
    };
    img.onerror = function () {
      failedPhotos[photo.url] = Date.now() + 10 * 60 * 1000; // try again in 10 minutes
      if (shownPhoto === photo.url) shownPhoto = null;
    };
    img.src = photo.url;
  }

  function nthWeekday(year, month, weekday, n) {
    var first = new Date(year, month, 1).getDay();
    return 1 + ((weekday - first + 7) % 7) + (n - 1) * 7;
  }

  // ------------------------------------------------------------- family
  // The Worker's /family also carries the Kids list's one-tap buttons.

  function applyFamily(data) {
    kidsQuickAdd = data.kidsQuickAdd || [];
    if (!$("picker").hidden && pickerList === "chores") renderChips();
  }

  function loadFamily() {
    if (demo) {
      kidsQuickAdd = ["Kid One school clothes", "Kid Two school clothes", "More pull-ups"];
      return Promise.resolve();
    }
    return api("/family").then(function (data) {
      saveSnapshot("family", data);
      applyFamily(data);
    }).catch(function () {});
  }

  // ------------------------------------------------------------- weather (Open-Meteo, no key)

  var WMO = {
    0: ["☀️", "Clear"], 1: ["🌤️", "Mostly clear"], 2: ["⛅️", "Partly cloudy"], 3: ["☁️", "Cloudy"],
    45: ["🌫️", "Fog"], 48: ["🌫️", "Freezing fog"],
    51: ["🌦️", "Light drizzle"], 53: ["🌦️", "Drizzle"], 55: ["🌧️", "Heavy drizzle"],
    56: ["🌧️", "Freezing drizzle"], 57: ["🌧️", "Freezing drizzle"],
    61: ["🌦️", "Light rain"], 63: ["🌧️", "Rain"], 65: ["🌧️", "Heavy rain"],
    66: ["🌧️", "Freezing rain"], 67: ["🌧️", "Freezing rain"],
    71: ["🌨️", "Light snow"], 73: ["🌨️", "Snow"], 75: ["❄️", "Heavy snow"], 77: ["🌨️", "Snow grains"],
    80: ["🌦️", "Showers"], 81: ["🌧️", "Showers"], 82: ["⛈️", "Heavy showers"],
    85: ["🌨️", "Snow showers"], 86: ["❄️", "Snow showers"],
    95: ["⛈️", "Thunderstorms"], 96: ["⛈️", "T-storms + hail"], 99: ["⛈️", "T-storms + hail"],
  };
  // The icon for day i of the daily forecast, judged from its daytime hours (7am–7pm).
  // Open-Meteo's daily code is the most severe condition at any hour, so a little fog
  // at 5am or late at night would label a sunny day "fog". Here: rain/snow/storms win
  // if they cover 2+ daytime hours (worst one shown); otherwise the sky condition that
  // covers the most of the day.
  // Clear vs. cloudy by cloud cover, not Open-Meteo's label: its cloud cover counts thin
  // high cirrus too, so sunny days often came back "overcast". Only over 90% is Cloudy.
  // Fog, drizzle, rain, snow and storms keep their own codes.
  function skyCode(code, cover) {
    if (code > 3 || cover == null) return code;
    return cover > 90 ? 3 : cover > 60 ? 2 : cover > 25 ? 1 : 0;
  }

  // The icon for day i of the daily forecast, judged from its daytime hours (7am–7pm).
  // Open-Meteo's daily code is the most severe condition at any hour, so a little fog
  // at 5am or late at night would label a sunny day "fog". Here: rain/snow/storms win
  // if they cover 2+ daytime hours (worst one shown); fog if it covers half the day;
  // otherwise clear/cloudy from the average daytime cloud cover (skyCode).
  function daytimeCode(i) {
    var fallback = dailyWx.weather_code[i];
    if (!hourlyWx || !hourlyWx.time || !hourlyWx.weather_code) return fallback;
    var key = dailyWx.time[i], wet = [], fog = 0, hours = 0, cover = 0, coverN = 0, sky = {};
    hourlyWx.time.forEach(function (t, j) {
      if (t.slice(0, 10) !== key) return;
      var hr = +t.slice(11, 13);
      if (hr < 7 || hr >= 19) return;
      var c = hourlyWx.weather_code[j];
      hours++;
      if (c >= 51) wet.push(c);
      else if (c === 45 || c === 48) fog++;
      else sky[c] = (sky[c] || 0) + 1;
      if (hourlyWx.cloud_cover && hourlyWx.cloud_cover[j] != null) { cover += hourlyWx.cloud_cover[j]; coverN++; }
    });
    if (!hours) return fallback;
    if (wet.length >= 2) return Math.max.apply(null, wet);
    if (fog * 2 >= hours) return 45;
    if (coverN) return skyCode(0, cover / coverN);
    // No cloud-cover data: the most common sky code (ties go cloudier).
    var best = null;
    Object.keys(sky).forEach(function (c) {
      if (best === null || sky[c] > sky[best] || (sky[c] === sky[best] && +c > +best)) best = c;
    });
    return best === null ? fallback : +best;
  }

  // Drawn icons for the 5-day strip. On the wall iPad some emoji (☀️ in particular) came
  // out as blank boxes in that strip only, so it uses these instead of the emoji font.
  var SVG_SUN = '<circle cx="12" cy="12" r="5" fill="#ffc531"/><g stroke="#ffc531" stroke-width="2" stroke-linecap="round">' +
    '<path d="M12 2.5v2.5M12 19v2.5M2.5 12h2.5M19 12h2.5M5.3 5.3l1.8 1.8M16.9 16.9l1.8 1.8M5.3 18.7l1.8-1.8M16.9 7.1l1.8-1.8"/></g>';
  var SVG_CLOUD = '<path d="M10 27h14.5a5.5 5.5 0 0 0 .6-10.97A7.5 7.5 0 0 0 10.6 14.6 6.2 6.2 0 0 0 10 27z" fill="#fff" stroke="#c9d1db" stroke-width="1"/>';
  var SVG_CLOUD_DARK = '<path d="M10 23h14.5a5.5 5.5 0 0 0 .6-10.97A7.5 7.5 0 0 0 10.6 10.6 6.2 6.2 0 0 0 10 23z" fill="#e3e8ee" stroke="#aeb7c2" stroke-width="1"/>';
  function wxSvg(code) {
    var body;
    if (code === 0) body = '<g transform="translate(4 4)">' + SVG_SUN + '</g>';
    else if (code === 1 || code === 2) body = '<g transform="translate(-1 -1) scale(.9)">' + SVG_SUN + '</g>' + SVG_CLOUD;
    else if (code === 3) body = '<g transform="translate(0 -2)">' + SVG_CLOUD + '</g>';
    else if (code === 45 || code === 48) body = SVG_CLOUD_DARK + '<g stroke="#c9d1db" stroke-width="2" stroke-linecap="round"><path d="M7 26.5h18M10 30h14"/></g>';
    else if ((code >= 71 && code <= 77) || code === 85 || code === 86)
      body = SVG_CLOUD_DARK + '<g fill="#fff" stroke="#9fb3c8" stroke-width=".8"><circle cx="11" cy="27" r="1.8"/><circle cx="17" cy="29" r="1.8"/><circle cx="23" cy="27" r="1.8"/></g>';
    else if (code >= 95)
      body = SVG_CLOUD_DARK + '<path d="M17 22l-4 6h4l-2 4 6-7h-4l2-3z" fill="#ffc531"/>';
    else if (code >= 51)
      body = SVG_CLOUD_DARK + '<g stroke="#4a90d9" stroke-width="2" stroke-linecap="round"><path d="M11 26l-1.2 3M17 26l-1.2 3M23 26l-1.2 3"/></g>';
    else body = SVG_CLOUD;
    return '<svg viewBox="0 0 32 32" width="40" height="40" aria-hidden="true">' + body + '</svg>';
  }

  function wmo(code, isDay) {
    var w = WMO[code] || ["🌡️", ""];
    if (!isDay && (code === 0 || code === 1)) return ["🌙", w[1]];
    return w;
  }

  function applyWeather(d) {
    var c = d.current, day = d.daily;
    // Re-label clear/cloudy codes by cloud-cover % (see skyCode) everywhere they're shown.
    c.weather_code = skyCode(c.weather_code, c.cloud_cover);
    if (d.hourly && d.hourly.weather_code && d.hourly.cloud_cover) {
      d.hourly.weather_code = d.hourly.weather_code.map(function (code, j) { return skyCode(code, d.hourly.cloud_cover[j]); });
    }
    dailyWx = day;
    hourlyWx = d.hourly;
    currentWx = { code: c.weather_code, isDay: !!c.is_day, tempF: c.temperature_2m };
    updateBackdrop();
    storePrecip(d);
    if (day.sunrise && day.sunset) {
      sun = { rise: parseWall(day.sunrise[0]), set: parseWall(day.sunset[0]) };
      updateBackdrop();
    }
    if (unchangedRender("weather", [
      ymd(new Date()), new Date().getHours(), settings.placeName,
      c.temperature_2m, c.apparent_temperature, c.weather_code, c.is_day, c.wind_speed_10m,
      day, d.hourly && d.hourly.weather_code, d.hourly && d.hourly.cloud_cover,
    ])) {
      renderWearCard();
      if (!$("hourly").hidden) renderHourly();
      return;
    }
    var now = wmo(c.weather_code, c.is_day);
    var box = $("weather");
    box.innerHTML = "";

    // 5-day strip: today + the next four days.
    var strip = el("div", "wx-strip");
    for (var i = 0; i < Math.min(5, day.time ? day.time.length : 0); i++) {
      var dd = parseWall(day.time[i]);
      var cell = el("div", "fc-day" + (i === 0 ? " today" : ""));
      cell.appendChild(el("div", "fc-name", i === 0 ? "Today" : DAY_NAMES[dd.getDay()].slice(0, 3)));
      var ic = el("div", "fc-icon");
      var dc = daytimeCode(i);
      ic.innerHTML = wxSvg(dc);
      ic.title = wmo(dc, 1)[1];
      cell.appendChild(ic);
      var temps = el("div", "fc-temp");
      temps.appendChild(el("b", null, Math.round(day.temperature_2m_max[i]) + "°"));
      temps.appendChild(document.createTextNode(" " + Math.round(day.temperature_2m_min[i]) + "°"));
      cell.appendChild(temps);
      var pop = day.precipitation_probability_max[i];
      cell.appendChild(el("div", "fc-pop", pop >= 20 ? "💧" + pop + "%" : "\u00a0"));
      strip.appendChild(cell);
    }

    // Left: big icon + temperature with the details underneath. Right: the 5-day strip.
    var nowBox = el("div", "wx-now");
    nowBox.appendChild(el("span", "wx-icon", now[0]));
    nowBox.appendChild(el("span", "wx-temp", Math.round(c.temperature_2m) + "°"));

    var detail = el("div", "wx-detail");
    detail.appendChild(el("b", null, now[1]));
    detail.appendChild(document.createTextNode(" · feels " + Math.round(c.apparent_temperature) + "°"));
    var line2 = "Wind " + Math.round(c.wind_speed_10m) + " mph";
    if (sun) {
      var t = new Date();
      line2 += " · " + (t < sun.rise ? "Sunrise " + fmtTime(sun.rise) : t < sun.set ? "Sunset " + fmtTime(sun.set) : settings.placeName);
    }
    detail.appendChild(el("div", null, line2));

    var left = el("div", "wx-left");
    left.appendChild(nowBox);
    left.appendChild(detail);
    box.appendChild(left);
    box.appendChild(strip);
    renderWearCard();
    if (!$("hourly").hidden) renderHourly();
  }

  function loadWeather() {
    var url = "https://api.open-meteo.com/v1/forecast?latitude=" + encodeURIComponent(settings.lat) +
      "&longitude=" + encodeURIComponent(settings.lon) +
      "&current=temperature_2m,apparent_temperature,weather_code,is_day,wind_speed_10m,cloud_cover" +
      "&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset,uv_index_max" +
      "&hourly=precipitation_probability,temperature_2m,apparent_temperature,weather_code,is_day,wind_speed_10m,cloud_cover&minutely_15=precipitation,snowfall&forecast_minutely_15=8" +
      "&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=auto&forecast_days=5";
    return fetch(url, { cache: "no-store" })
      .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then(function (d) {
        saveSnapshot("weather", d);
        applyWeather(d);
        setProblem("weather", null);
      })
      .catch(function (e) { setProblem("weather", e.message + staleNote("weather")); });
  }

  // ------------------------------------------------------------- what to wear
  // Picture-first clothing tips for the kids, from the "feels like" temperatures,
  // rain/snow chances, wind and UV across the daytime (7am–7pm). From 5pm it
  // looks ahead to tomorrow, so it's ready for getting dressed in the morning.

  function outfit(now) {
    if (!hourlyWx || !hourlyWx.time || !dailyWx) return null;
    var tomorrow = now.getHours() >= 17;
    var day = tomorrow ? addDays(now, 1) : now;
    var key = ymd(day), from = 7, to = 19;
    var feels = [], pop = 0, wind = 0, snowy = false, rainy = false;
    hourlyWx.time.forEach(function (t, i) {
      var at = parseWall(t);
      if (ymd(at) !== key || at.getHours() < from || at.getHours() >= to) return;
      if (!tomorrow && at.getTime() + 3600e3 < now.getTime()) return; // rest of today only
      var feel = hourlyWx.apparent_temperature ? hourlyWx.apparent_temperature[i] : hourlyWx.temperature_2m[i];
      feels.push(feel);
      var p = hourlyWx.precipitation_probability[i] || 0, c = hourlyWx.weather_code[i];
      pop = Math.max(pop, p);
      wind = Math.max(wind, hourlyWx.wind_speed_10m[i] || 0);
      var snowCode = (c >= 71 && c <= 77) || c === 85 || c === 86;
      if (p >= 40 && snowCode) snowy = true;
      if (p >= 40 && !snowCode && ((c >= 51 && c <= 67) || (c >= 80 && c <= 82) || c >= 95)) rainy = true;
    });
    if (!feels.length) return null;
    var lo = Math.min.apply(null, feels), hi = Math.max.apply(null, feels);
    var di = dailyWx.time.indexOf(key);
    var uv = di >= 0 && dailyWx.uv_index_max ? dailyWx.uv_index_max[di] : 0;

    var items = [];
    var bigCoat = lo < 33; // what's under the big coat goes without saying
    if (bigCoat) items.push(["🧥", "Big coat"], ["hat", "Hat"]); // a drawn knit beanie (see WEAR_SVG)
    else if (lo < 50) items.push(["🧥", "Coat"]);
    else if (lo < 60) items.push(["🧥", "Light jacket"]);
    if (hi >= 70) items.push(["👕", "T-shirt"], ["🩳", "Shorts"]);
    else if (!bigCoat) {
      items.push(["longsleeve", "Long sleeves"]); // a drawn long-sleeve tee (see WEAR_SVG)
      if (!snowy) items.push(["👖", "Pants"]);
    }
    if (snowy) items.push(["👖", "Snow pants"], ["🥾", "Snow boots"], ["🧤", "Mittens"]); // mittens only for snow
    else if (rainy) items.push(["☂️", "Umbrella"], ["🥾", "Rain boots"]);
    else if (pop >= 40) items.push(["☂️", "Umbrella"]);
    if (uv >= 6 && hi >= 60) items.push(["🧴", "Sunscreen"]);
    if (wind >= 20) items.push(["💨", "Windy!"]);
    return { when: tomorrow ? "Tomorrow" : "Today", items: items.slice(0, 7), lo: Math.round(lo), hi: Math.round(hi) };
  }

  function outfitRow(wear, cls) {
    var row = el("div", cls);
    row.appendChild(el("span", "wear-when", wear.when + ", wear"));
    wear.items.forEach(function (it) {
      var item = el("span", "wear-item");
      item.appendChild(wearIcon(el("span", "wear-icon"), it[0]));
      item.appendChild(el("span", "wear-label", it[1]));
      row.appendChild(item);
    });
    return row;
  }

  // Big "What to wear" card in the right column, sized for kids across the room.
  // Drawn icons for clothes with no good emoji: a plain long-sleeve tee (👔 is a shirt
  // and tie, which no kid wears), a knit hat, and on Bears game days the jersey below.
  var LONGSLEEVE_SVG = '<svg viewBox="0 0 64 64" class="wear-svg">' +
    '<path d="M22 8Q32 13 42 8L52 12Q58 16 60 30L61 50L54 51L51 30L48 25V58H16V25L13 30L10 51L3 50L4 30Q6 16 12 12Z" ' +
    'fill="#5b9be0" stroke="#2f5f9a" stroke-width="1.6" stroke-linejoin="round"/>' +
    '<path d="M24 8.6Q32 15 40 8.6" fill="none" stroke="#2f5f9a" stroke-width="2.6" stroke-linecap="round"/>' +
    '<path d="M3.3 46.5L10.5 47.5M60.7 46.5L53.5 47.5M16 54.5H48" fill="none" stroke="#2f5f9a" stroke-width="2.2"/></svg>';

  // On Bears game days the shirt becomes a jersey: navy, orange-and-white sleeve
  // stripes, a white 18. Drawn here (no team marks), sized like the emoji tiles.
  var JERSEY_SVG = '<svg viewBox="0 0 64 64" class="wear-svg">' +
    '<path d="M20 7L26 4Q32 10 38 4L44 7L59 15L54 28L47 25V59H17V25L10 28L5 15Z" fill="#0b162a" stroke="#fff" stroke-width="2" stroke-linejoin="round"/>' +
    '<path d="M8 19.5L14.5 22.6L13.4 25.4L6.9 22.4Z M56 19.5L49.5 22.6L50.6 25.4L57.1 22.4Z" fill="#c83803" stroke="#fff" stroke-width="0.9"/>' +
    '<path d="M26 4Q32 10 38 4L36.4 7.5Q32 13 27.6 7.5Z" fill="#fff"/><path d="M28.4 7Q32 11.2 35.6 7" fill="none" stroke="#c83803" stroke-width="1.4"/>' +
    '<text x="32" y="47" text-anchor="middle" font-size="20" font-weight="900" fill="#fff" stroke="#c83803" stroke-width="1.1" ' +
    'letter-spacing="-0.5" font-family="Futura-CondensedExtraBold, Futura, Impact, Arial Black, sans-serif">18</text></svg>';
  // A red knit beanie with a pom-pom (there's no winter-hat emoji).
  var HAT_SVG = '<svg viewBox="0 0 64 64" class="wear-svg">' +
    '<path d="M11 42Q11 15 32 15Q53 15 53 42Z" fill="#d64545" stroke="#9e2b2b" stroke-width="1.6" stroke-linejoin="round"/>' +
    '<path d="M22 41Q21 26 27 18M32 41V16M42 41Q43 26 37 18" fill="none" stroke="#ee7a7a" stroke-width="2" stroke-linecap="round"/>' +
    '<rect x="8" y="39" width="48" height="14" rx="4" fill="#b83232" stroke="#9e2b2b" stroke-width="1.6"/>' +
    '<path d="M14 41V51M20 41V51M26 41V51M32 41V51M38 41V51M44 41V51M50 41V51" stroke="#d64545" stroke-width="2"/>' +
    '<circle cx="32" cy="11" r="7.5" fill="#f4ece0" stroke="#cbbfae" stroke-width="1.4"/></svg>';
  var WEAR_SVG = { longsleeve: LONGSLEEVE_SVG, jersey: JERSEY_SVG, hat: HAT_SVG };

  // Fills a wear icon box with an emoji or one of the drawn icons above.
  function wearIcon(box, icon) {
    if (WEAR_SVG[icon]) box.innerHTML = WEAR_SVG[icon];
    else box.textContent = icon;
    return box;
  }

  function renderWearCard() {
    var wear = outfit(new Date());
    $("wear-card").hidden = !wear;
    layoutColumns();
    if (!wear) { forgetRender("wear"); return; }
    if (unchangedRender("wear", [skinOn, wear])) return;
    $("wear-title").textContent = "What to wear " + wear.when.toLowerCase();
    var box = $("wear-items");
    box.innerHTML = "";
    var items = wear.items;
    if (skinOn === "bears") {
      items = items.map(function (it) {
        return it[0] === "👕" || it[0] === "longsleeve" ? ["jersey", "Bears jersey"] : it;
      });
      // Big-coat days skip the shirt, but a game day still gets the jersey (after the hat).
      if (!items.some(function (it) { return it[0] === "jersey"; })) items.splice(2, 0, ["jersey", "Bears jersey"]);
    }
    box.className = "wear-grid" + (items.length > 4 ? " many" : ""); // 5+ items: two rows of smaller tiles
    items.forEach(function (it) {
      var item = el("div", "wear-tile");
      item.appendChild(wearIcon(el("div", "wear-tile-icon"), it[0]));
      item.appendChild(el("div", "wear-tile-label", it[1]));
      box.appendChild(item);
    });
    $("wear-sub").textContent = "Feels like " + wear.lo + "° to " + wear.hi + "°";
  }

  // ------------------------------------------------------------- hourly forecast pop-up
  // Tap the weather in the header: the next 24 hours as columns, with each hour's
  // temperature riding higher or lower so the day's curve is easy to see.

  var hourlyWx = null;
  var HOURS_SHOWN = 24;

  function renderHourly() {
    var box = $("hourly-list");
    box.innerHTML = "";
    if (!hourlyWx || !hourlyWx.time) { box.appendChild(el("div", "music-note", "Forecast is still loading…")); return; }
    var now = new Date();
    var thisHour = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours());
    var hours = [];
    hourlyWx.time.forEach(function (t, i) {
      var at = parseWall(t);
      if (at >= thisHour && hours.length < HOURS_SHOWN) hours.push({ at: at, i: i });
    });
    if (!hours.length) return;
    var temps = hours.map(function (h) { return hourlyWx.temperature_2m[h.i]; });
    var hi = Math.max.apply(null, temps), lo = Math.min.apply(null, temps);

    // Sunrise/sunset markers that fall inside the window.
    var marks = [];
    if (dailyWx && dailyWx.sunrise) {
      dailyWx.sunrise.forEach(function (t) { marks.push({ at: parseWall(t), icon: "🌅", label: "Sunrise" }); });
      dailyWx.sunset.forEach(function (t) { marks.push({ at: parseWall(t), icon: "🌇", label: "Sunset" }); });
    }
    var end = new Date(hours[hours.length - 1].at.getTime() + 3600e3);

    var lastDay = thisHour.getDate();
    hours.forEach(function (h, n) {
      var i = h.i, temp = Math.round(hourlyWx.temperature_2m[i]);
      var icon = wmo(hourlyWx.weather_code[i], hourlyWx.is_day[i])[0];
      // "Now" matches the big current reading in the header.
      if (n === 0 && currentWx) { temp = Math.round(currentWx.tempF); icon = wmo(currentWx.code, currentWx.isDay)[0]; }
      var col = el("div", "hr-col" + (n === 0 ? " now" : ""));
      var label = n === 0 ? "Now" : fmtTime(h.at);
      if (h.at.getDate() !== lastDay) { col.className += " new-day"; label = DAY_NAMES[h.at.getDay()].slice(0, 3) + " " + label; lastDay = h.at.getDate(); }
      col.appendChild(el("div", "hr-time", label));
      col.appendChild(el("div", "hr-icon", icon));
      // Higher temperature = sits higher in its 60px lane.
      var lane = el("div", "hr-lane");
      var t = el("div", "hr-temp", temp + "°");
      t.style.top = (hi === lo ? 30 : Math.round((hi - hourlyWx.temperature_2m[i]) / (hi - lo) * 60)) + "px";
      lane.appendChild(t);
      col.appendChild(lane);
      var pop = hourlyWx.precipitation_probability[i] || 0;
      var bar = el("div", "hr-bar");
      var fill = el("div", "hr-fill");
      fill.style.height = pop + "%";
      bar.appendChild(fill);
      col.appendChild(bar);
      col.appendChild(el("div", "hr-pop", pop >= 10 ? pop + "%" : "\u00a0"));
      col.appendChild(el("div", "hr-wind", Math.round(hourlyWx.wind_speed_10m[i]) + " mph"));
      box.appendChild(col);

      marks.forEach(function (m) {
        if (m.at >= h.at && m.at < new Date(h.at.getTime() + 3600e3) && m.at > now && m.at < end) {
          var mk = el("div", "hr-col hr-mark");
          mk.appendChild(el("div", "hr-time", fmtTime(m.at)));
          mk.appendChild(el("div", "hr-icon", m.icon));
          mk.appendChild(el("div", "hr-mark-label", m.label));
          box.appendChild(mk);
        }
      });
    });

    var wearBox = $("hourly-wear");
    wearBox.innerHTML = "";
    var wear = outfit(now);
    if (wear) {
      wearBox.appendChild(outfitRow(wear, "wear-big"));
      wearBox.lastChild.appendChild(el("span", "wear-feels", "Feels like " + wear.lo + "°–" + wear.hi + "°"));
    }

    var summary = settings.placeName + " · next 24 hours: high " + Math.round(hi) + "°, low " + Math.round(lo) + "°";
    var maxPop = Math.max.apply(null, hours.map(function (h) { return hourlyWx.precipitation_probability[h.i] || 0; }));
    if (maxPop >= 30) summary += " · up to " + maxPop + "% chance of precipitation";
    $("hourly-summary").textContent = summary;
  }

  $("weather").addEventListener("click", function () {
    renderHourly();
    $("hourly").hidden = false;
    $("hourly-list").scrollLeft = 0;
  });
  $("hourly-done").addEventListener("click", function () { $("hourly").hidden = true; });

  // ------------------------------------------------------------- rain / snow in the next hour
  // Open-Meteo's 15-minute data (NOAA HRRR in the US). Each value is the total for
  // the 15 minutes *ending* at its timestamp.

  var precip = null;

  function storePrecip(d) {
    var m = d.minutely_15, hr = d.hourly;
    precip = {
      tempF: d.current ? d.current.temperature_2m : null,
      slots: m && m.time ? m.time.map(function (t, i) {
        return { end: parseWall(t), mm: m.precipitation[i] || 0, snowCm: m.snowfall ? m.snowfall[i] || 0 : 0 };
      }) : [],
      hours: hr && hr.time ? hr.time.map(function (t, i) {
        return { start: parseWall(t), prob: hr.precipitation_probability[i] };
      }) : [],
    };
    renderPrecipAlert(new Date());
  }

  function precipMessage(now) {
    if (!precip) return null;
    var Q = 15 * 60 * 1000, H = 60 * 60 * 1000;
    var horizon = new Date(now.getTime() + H);
    var slots = precip.slots.filter(function (s) { return s.end > now && s.end - Q < horizon; });
    var wet = function (s) { return s.mm >= 0.1 || s.snowCm >= 0.05; };
    var firstWet = -1;
    for (var i = 0; i < slots.length; i++) if (wet(slots[i])) { firstWet = i; break; }

    if (firstWet >= 0) {
      var run = slots.slice(firstWet);
      var snow = run.some(function (s) { return wet(s) && s.snowCm >= 0.05; });
      var word = snow ? "Snow" : "Rain";
      var icon = snow ? "🌨️" : "☔";
      var start = new Date(slots[firstWet].end - Q);
      if (start <= now) {
        // Already falling: say when it lets up, if that's within the hour.
        for (var j = 0; j < run.length; j++) {
          if (!wet(run[j])) return { text: icon + " " + word + " now · letting up around " + fmtTime(run[j - 1].end), snow: snow };
        }
        return { text: icon + " " + word + " now · grab an umbrella", snow: snow };
      }
      return { text: icon + " " + word + " starting around " + fmtTime(start), snow: snow };
    }

    // Nothing in the 15-minute data: fall back to the hourly chance of precipitation.
    var best = 0;
    precip.hours.forEach(function (hr) {
      if (hr.start < horizon && hr.start.getTime() + H > now.getTime()) best = Math.max(best, hr.prob || 0);
    });
    if (best >= 50) {
      var cold = precip.tempF != null && precip.tempF <= 34;
      return { text: (cold ? "🌨️ " : "☔ ") + best + "% chance of " + (cold ? "snow" : "rain") + " this hour", snow: cold };
    }
    return null;
  }

  function renderPrecipAlert(now) {
    var msg = precipMessage(now);
    var box = $("precip-alert");
    box.hidden = !msg;
    if (msg) {
      box.textContent = msg.text;
      box.className = "precip-alert" + (msg.snow ? " snow" : "");
    }
    syncPillRow();
  }

  // The pill row under the header holds the rain heads-up (and the Bears pennant on
  // game days); hide
  // it (and its gap) when there is nothing to show.
  function syncPillRow() {
    $("pill-row").hidden = $("precip-alert").hidden && skinOn !== "bears"; // the Bears pennant lives here too
  }

  // ------------------------------------------------------------- sports scores
  // From the Worker's /sports (ESPN). A Scores card under the calendar shows each
  // active team's live/last result and next game; tap it for the full pop-up.

  var sports = null;
  var DAY_MS = 864e5;

  function applySports(data) {
    sports = data.teams || [];
    layoutColumns();
    tickClock(); // a Bears game day switches the look right away
    if (!$("scores-modal").hidden) renderScores();
  }

  function loadSports() {
    var p = demo ? Promise.resolve(demoSports()) : api("/sports");
    return p.then(function (data) {
      saveSnapshot("sports", data);
      applySports(data);
      setProblem("scores", null);
    }).catch(function (e) {
      if (/HTTP 404/.test(e.message)) { sports = null; layoutColumns(); return; } // older Worker
      setProblem("scores", e.message + staleNote("sports"));
    });
  }

  function sportsLive() {
    return !!sports && sports.some(function (t) { return t.live; });
  }

  function gameWhen(ms, now) {
    var d = new Date(ms);
    var today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    var days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - today) / DAY_MS);
    var day = days === 0 ? "Today" : days === 1 ? "Tomorrow" : days === -1 ? "Yesterday"
      : days > 1 && days < 7 ? DAY_NAMES[d.getDay()].slice(0, 3) : MONTHS[d.getMonth()].slice(0, 3) + " " + d.getDate();
    return days < 0 ? day : day + " " + fmtTime(d);
  }

  function vsLine(g) { return (g.home ? "vs " : "@ ") + g.them; }

  var SHORT_NAMES = { Blackhawks: "Hawks", Northwestern: "NU" };

  // Team logo from ESPN (via the Worker), or the team's emoji if there isn't one or it
  // fails to load. Northwestern has two teams, so its logo keeps the sport emoji beside it.
  function teamMark(t, cls) {
    var box = el("span", cls);
    if (!t.logo) { box.textContent = t.emoji; return box; }
    var img = document.createElement("img");
    img.alt = "";
    img.src = t.logo;
    img.onerror = function () { box.textContent = t.emoji; };
    box.appendChild(img);
    return box;
  }
  function needsSport(t) {
    return !!t.logo && sports.filter(function (x) { return x.name === t.name; }).length > 1;
  }
  // "Today 6p" / "Tmrw 12p" (tiles only ever show today's and tomorrow's games).
  function shortWhen(ms, now) {
    return gameWhen(ms, now).replace("Tomorrow", "Tmrw");
  }

  // Compact two-column grid under the calendar (today/tomorrow's games only). Returns false
  // when nobody's playing, which hides the card.
  var scoreCardShown = false;
  function renderScoreCard() {
    var box = $("scores-mini");
    if (unchangedRender("scores-mini", [ymd(new Date()), sports])) return scoreCardShown;
    box.innerHTML = "";
    if (!sports) { scoreCardShown = false; return false; }
    var now = new Date();
    // Only teams with a game yesterday, today or tomorrow.
    var today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    var within = function (g, from, to) { return !!(g && g.start && g.start >= from && g.start < to); };
    var shown = sports.filter(function (t) {
      return !t.error && (t.live || within(t.next, today, today + 2 * DAY_MS) || within(t.last, today - DAY_MS, today + DAY_MS));
    });
    // One line per team showing just one game, in this order: live now, finished today,
    // yesterday's final, else the next game ("🐻 Bears @ GB · Tmrw 12p"). Sorted the same
    // way; the game clock and TV channel are in the pop-up.
    var opp = function (x) { return (x.home ? "vs " : "@ ") + (x.themAbbr || x.them); };
    var rank = function (t) {
      return t.live ? 0 : within(t.last, today, today + DAY_MS) ? 1 : within(t.last, today - DAY_MS, today) ? 2 : 3;
    };
    shown.sort(function (a, b) { return rank(a) - rank(b); });
    shown = shown.slice(0, 4); // the card is a glance; the pop-up has every team
    shown.forEach(function (t) {
      var r = rank(t);
      var final = r === 1 || r === 2 ? t.last : null;
      var g = t.live || final || t.next;
      var tile = el("div", "sm-tile" + (t.live ? " live" : ""));
      tile.appendChild(teamMark(t, "sm-emoji"));
      var info = el("span", "sm-name", (SHORT_NAMES[t.name] || t.name) + (needsSport(t) ? " " + t.emoji : ""));
      info.appendChild(el("span", "sm-opp", " " + opp(g)));
      tile.appendChild(info);
      var main = el("span", "sm-result");
      if (t.live || final) {
        if (r === 2) main.appendChild(el("span", "sm-when", "Yest "));
        if (t.live) main.appendChild(el("span", "sc-badge live", "LIVE"));
        else main.appendChild(el("b", "sm-wl " + (g.won ? "win" : g.won === false ? "loss" : ""), g.won ? "W" : g.won === false ? "L" : "T"));
        main.appendChild(el("b", null, " " + g.usScore + "–" + g.themScore));
      } else {
        main.appendChild(el("b", null, shortWhen(g.start, now)));
      }
      tile.appendChild(main);
      box.appendChild(tile);
    });
    scoreCardShown = shown.length > 0;
    return scoreCardShown;
  }
  $("scores-card").addEventListener("click", function () { openScores(); });

  function renderScores() {
    if (unchangedRender("scores-list", [ymd(new Date()), sports])) return;
    var box = $("scores-list");
    box.innerHTML = "";
    if (!sports) { box.appendChild(el("div", "music-note", "Loading scores…")); return; }
    var now = new Date();
    sports.forEach(function (t) {
      var row = el("div", "sc-row" + (t.live ? " live" : ""));
      var who = el("div", "sc-team");
      who.appendChild(teamMark(t, "sc-emoji"));
      var nm = el("div", "sc-name", t.name + (needsSport(t) ? " " + t.emoji : ""));
      if (t.record) nm.appendChild(el("span", "sc-record", t.record));
      who.appendChild(nm);
      row.appendChild(who);

      if (t.error) { row.appendChild(el("div", "sc-cell sc-muted", "Couldn't load (" + t.error + ")")); box.appendChild(row); return; }

      var lastCell = el("div", "sc-cell");
      if (t.live) {
        lastCell.appendChild(el("span", "sc-badge live", "LIVE"));
        lastCell.appendChild(el("b", null, " " + t.live.usScore + "–" + t.live.themScore + " "));
        lastCell.appendChild(document.createTextNode(vsLine(t.live) + " · " + t.live.detail));
      } else if (t.last) {
        var res = t.last.won ? "W" : t.last.won === false ? "L" : "T";
        lastCell.appendChild(el("span", "sc-badge " + (t.last.won ? "win" : t.last.won === false ? "loss" : ""), res));
        lastCell.appendChild(el("b", null, " " + t.last.usScore + "–" + t.last.themScore + " "));
        lastCell.appendChild(document.createTextNode(vsLine(t.last) + " · " + gameWhen(t.last.start, now)));
      } else lastCell.appendChild(el("span", "sc-muted", "No games yet"));
      row.appendChild(lastCell);

      var nextCell = el("div", "sc-cell");
      if (t.next) {
        nextCell.appendChild(el("span", "sc-label", "Next "));
        nextCell.appendChild(document.createTextNode(vsLine(t.next) + " · " + gameWhen(t.next.start, now) + (t.next.tv ? " · " + t.next.tv : "")));
      } else nextCell.appendChild(el("span", "sc-muted", t.live ? "" : "Off-season"));
      row.appendChild(nextCell);
      box.appendChild(row);
    });
  }

  function openScores() {
    renderScores();
    $("scores-modal").hidden = false;
    loadSports();
  }
  $("scores-done").addEventListener("click", function () { $("scores-modal").hidden = true; });

  function demoSports() {
    var now = Date.now(), H = 3600e3;
    var g = function (o) { return Object.assign({ id: String(Math.random()), tv: null, won: null, usScore: null, themScore: null, detail: "" }, o); };
    return { teams: [
      { key: "bears", name: "Bears", emoji: "🐻", record: "3-2", live: g({ state: "in", start: now - 2 * H, home: true, them: "Packers", usScore: "17", themScore: "10", detail: "3rd 8:12", tv: "FOX" }),
        last: g({ state: "post", start: now - 7 * DAY_MS, home: false, them: "Lions", usScore: "24", themScore: "20", won: true }), next: null },
      { key: "cubs", name: "Cubs", emoji: "⚾", record: "92-70", live: null,
        last: g({ state: "post", start: now - 14 * H, home: true, them: "Brewers", usScore: "5", themScore: "3", won: true }),
        next: g({ state: "pre", start: now + 26 * H, home: false, them: "Brewers", tv: "TBS" }) },
      { key: "bulls", name: "Bulls", emoji: "🐂", record: null, live: null, last: null,
        next: g({ state: "pre", start: now + 11 * DAY_MS, home: true, them: "Pistons", tv: "CHSN" }) },
      { key: "blackhawks", name: "Blackhawks", emoji: "🏒", record: "1-1-0", live: null,
        last: g({ state: "post", start: now - 2 * DAY_MS, home: true, them: "Blues", usScore: "2", themScore: "4", won: false }),
        next: g({ state: "pre", start: now + 4 * H, home: false, them: "Wild" }) },
      { key: "nu-football", name: "Northwestern", emoji: "🏈", record: "3-2", live: null,
        last: g({ state: "post", start: now - 7 * DAY_MS, home: true, them: "Purdue", usScore: "31", themScore: "17", won: true }),
        next: g({ state: "pre", start: now + DAY_MS, home: false, them: "Iowa", tv: "BTN" }) },
      { key: "nu-hoops", name: "Northwestern", emoji: "🏀", record: null, live: null, last: null, next: null },
    ] };
  }

  // ------------------------------------------------------------- calendar

  var events = [];

  function applyCalendar(data) {
    events = (data.events || []).map(function (e) {
      return {
        title: e.title, location: e.location, allDay: e.allDay, color: e.color, calendar: e.calendar,
        description: e.description || null,
        start: parseWall(e.start), end: parseWall(e.end || e.start),
      };
    });
    renderAgenda();
    if (!$("day-modal").hidden) renderDay();
    tickClock(); // refresh the night screen's "Next:" line
  }

  function loadCalendar() {
    var days = calendarDays();
    var p = demo ? Promise.resolve(demoCalendar()) : api("/calendar?days=" + days);
    return p.then(function (data) {
      // A response with some feed errors still has useful events; an all-feeds
      // failure should not overwrite the last good snapshot.
      if (!data.errors || !data.errors.length || (data.events && data.events.length)) {
        saveSnapshot("calendar", data);
      }
      applyCalendar(data);
      setProblem("calendar", data.errors && data.errors.length
        ? data.errors.join("; ") + staleNote("calendar") : null);
    }).catch(function (e) { setProblem("calendar", e.message + staleNote("calendar")); });
  }

  // ---- day pop-up: tap a day in any calendar style for a big view with every detail

  var dayModalDate = null;

  function dayTap(elem, day) {
    elem.classList.add("tappable");
    elem.addEventListener("click", function () { openDay(day); });
  }

  function calendarDays() { return Math.max(1, Math.min(14, +settings.days || 5)); }

  function openDay(day) {
    dayModalDate = new Date(day.getFullYear(), day.getMonth(), day.getDate());
    $("day-modal").hidden = false;
    renderDay();
  }
  function closeDay() { dayModalDate = null; $("day-modal").hidden = true; }

  function shiftDay(delta) {
    if (!dayModalDate) return;
    var now = new Date(), today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    var next = addDays(dayModalDate, delta);
    var offset = Math.round((next - today) / 864e5);
    if (offset < 0 || offset >= calendarDays()) return; // only the days that are loaded
    dayModalDate = next;
    renderDay();
  }

  function renderDay() {
    var day = dayModalDate;
    if (!day) return;
    var now = new Date(), today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    var offset = Math.round((day - today) / 864e5);
    var rel = offset === 0 ? "Today · " : offset === 1 ? "Tomorrow · " : "";
    $("dm-title").textContent = rel + DAY_NAMES[day.getDay()] + ", " + MONTHS[day.getMonth()] + " " + day.getDate();
    $("dm-prev").disabled = offset <= 0;
    $("dm-next").disabled = offset >= calendarDays() - 1;

    var list = eventsOn(day);
    $("dm-sub").textContent = list.length ? list.length + (list.length === 1 ? " event" : " events") : "";
    var box = $("dm-list");
    box.innerHTML = "";
    if (!list.length) {
      box.appendChild(el("div", "dm-empty", offset === 0 ? "Nothing on the calendar today 🎉" : "Nothing on the calendar. Free day!"));
      return;
    }
    list.forEach(function (e) {
      var live = !e.allDay && e.start <= now && e.end > now, past = !e.allDay && e.end <= now;
      var row = el("div", "dm-event" + (live ? " now" : "") + (past ? " past" : ""));
      var bar = el("span", "dm-bar");
      bar.style.background = e.color || "#8a8076";
      row.appendChild(bar);

      var when = el("div", "dm-when");
      if (e.allDay) {
        when.appendChild(el("b", null, "All day"));
        var lastDay = addDays(e.end, -1);
        if (!sameDate(lastDay, e.start)) when.appendChild(el("span", null, "through " + DAY_NAMES[lastDay.getDay()].slice(0, 3) + " " + MONTHS[lastDay.getMonth()].slice(0, 3) + " " + lastDay.getDate()));
      } else {
        when.appendChild(el("b", null, fmtTime(e.start)));
        when.appendChild(el("span", null, "to " + fmtTime(e.end)));
        var mins = Math.round((e.end - e.start) / 60000);
        if (mins > 0) when.appendChild(el("span", "dm-dur", mins < 60 ? mins + " min" : (Math.round(mins / 30) / 2) + " hr"));
      }
      row.appendChild(when);

      var info = el("div", "dm-info");
      var title = el("div", "dm-title", e.title);
      if (live) title.appendChild(el("span", "pill", "Now"));
      else if (!e.allDay && e.start > now && e.start - now <= 3600e3) title.appendChild(el("span", "pill", untilText(e.start - now)));
      info.appendChild(title);
      if (e.location) info.appendChild(el("div", "dm-where", "📍 " + e.location));
      if (e.calendar) {
        var cal = el("div", "dm-cal");
        var dot = el("i", "fx-dot");
        dot.style.background = e.color || "#8a8076";
        cal.appendChild(dot);
        cal.appendChild(document.createTextNode(e.calendar));
        info.appendChild(cal);
      }
      if (e.description) info.appendChild(el("div", "dm-notes", e.description));
      row.appendChild(info);
      box.appendChild(row);
    });
  }

  $("dm-close").addEventListener("click", closeDay);
  $("dm-prev").addEventListener("click", function () { shiftDay(-1); });
  $("dm-next").addEventListener("click", function () { shiftDay(1); });

  // ---- calendar layouts (⚙︎ Settings → Calendar style)

  function eventsOn(day) {
    var next = addDays(day, 1);
    return events.filter(function (e) {
      return e.allDay ? e.start < next && e.end > day : e.start >= day && e.start < next;
    }).sort(function (a, b) { return (b.allDay - a.allDay) || (a.start - b.start); });
  }

  function tint(hex, alpha) {
    var m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || "");
    return m ? "rgba(" + parseInt(m[1], 16) + "," + parseInt(m[2], 16) + "," + parseInt(m[3], 16) + "," + alpha + ")" : "rgba(120,120,120," + alpha + ")";
  }

  function untilText(ms) {
    var min = Math.max(1, Math.round(ms / 60000));
    if (min < 60) return "in " + min + " min";
    var h = Math.floor(min / 60), m = min % 60;
    return "in " + h + " hr" + (m ? " " + m + " min" : "");
  }

  // Week: one column per day, events as colored chips (a Skylight-style week view).
  function renderWeek(box, now, today, days) {
    var grid = el("div", "wk");
    grid.style.gridTemplateColumns = "repeat(" + Math.min(days, 5) + ", minmax(0, 1fr))";
    for (var i = 0; i < Math.min(days, 5); i++) {
      var day = addDays(today, i);
      var col = el("div", "wk-col" + (i === 0 ? " today" : ""));
      dayTap(col, day);
      var head = el("div", "wk-head");
      head.appendChild(el("div", "wk-dow", i === 0 ? "Today" : DAY_NAMES[day.getDay()].slice(0, 3)));
      head.appendChild(el("div", "wk-date", String(day.getDate())));
      col.appendChild(head);
      var list = eventsOn(day);
      if (!list.length) col.appendChild(el("div", "wk-free", "Free"));
      list.forEach(function (e) {
        var chip = el("div", "wk-chip" + (e.allDay ? " allday" : "") + (!e.allDay && e.end <= now ? " past" : ""));
        chip.style.borderLeftColor = e.color || "#8a8076";
        chip.style.background = tint(e.color, e.allDay ? 0.55 : 0.18);
        if (!e.allDay) chip.appendChild(el("div", "wk-time", fmtTime(e.start)));
        chip.appendChild(el("div", "wk-title", e.title));
        col.appendChild(chip);
      });
      grid.appendChild(col);
    }
    box.appendChild(grid);
  }

  // Timeline: today on an hour ruler with a "now" line, then a one-line peek at the next days.
  function renderTimeline(box, now, today, days) {
    var PX = 34, startH = Math.max(6, Math.min(now.getHours() - 1, 15)), endH = startH + 8;
    var todays = eventsOn(today);
    var allDay = todays.filter(function (e) { return e.allDay; });
    var head = el("div", "tl-headline");
    dayTap(head, today);
    head.appendChild(el("b", null, "Today"));
    allDay.forEach(function (e) {
      var p = el("span", "tl-allday", e.title);
      p.style.background = tint(e.color, 0.55);
      head.appendChild(p);
    });
    box.appendChild(head);

    var track = el("div", "tl");
    dayTap(track, today);
    track.style.height = (endH - startH) * PX + "px";
    for (var h = startH; h <= endH; h++) {
      var line = el("div", "tl-hour");
      line.style.top = (h - startH) * PX + "px";
      line.appendChild(el("span", null, (h % 12 || 12) + (h < 12 || h === 24 ? "a" : "p")));
      track.appendChild(line);
    }
    var y = function (d) { return ((d.getHours() + d.getMinutes() / 60) - startH) * PX; };
    todays.filter(function (e) { return !e.allDay; }).forEach(function (e) {
      var top = y(e.start), bottom = y(e.end);
      if (bottom <= 0 || top >= (endH - startH) * PX) return;
      top = Math.max(0, top);
      var b = el("div", "tl-event" + (e.end <= now ? " past" : ""));
      b.style.top = top + "px";
      b.style.height = Math.max(24, Math.min(bottom, (endH - startH) * PX) - top - 2) + "px";
      b.style.borderLeftColor = e.color || "#8a8076";
      b.style.background = tint(e.color, 0.35);
      b.appendChild(el("b", null, e.title));
      b.appendChild(el("span", null, " " + fmtTime(e.start) + (e.location ? " · " + e.location : "")));
      track.appendChild(b);
    });
    var ny = y(now);
    if (ny >= 0 && ny <= (endH - startH) * PX) {
      var nl = el("div", "tl-now");
      nl.style.top = ny + "px";
      track.appendChild(nl);
    }
    box.appendChild(track);

    var peek = el("div", "tl-peek");
    for (var i = 1; i < Math.min(days, 5); i++) {
      var day = addDays(today, i), list = eventsOn(day);
      var row = el("div", "tl-peek-row");
      dayTap(row, day);
      row.appendChild(el("b", null, i === 1 ? "Tomorrow" : DAY_NAMES[day.getDay()].slice(0, 3)));
      row.appendChild(el("span", null, list.length ? list.slice(0, 2).map(function (e) {
        return (e.allDay ? "" : fmtTime(e.start) + " ") + e.title;
      }).join(" · ") + (list.length > 2 ? "  +" + (list.length - 2) : "") : "Free"));
      peek.appendChild(row);
    }
    box.appendChild(peek);
  }

  // Focus: a big "up next" card with a countdown, the rest of today as chips, then a compact week.
  function renderFocus(box, now, today, days) {
    var upcoming = events.filter(function (e) { return !e.allDay && e.end > now; }).sort(function (a, b) { return a.start - b.start; });
    var next = upcoming[0];
    var hero = el("div", "fx-hero");
    dayTap(hero, next ? new Date(next.start.getFullYear(), next.start.getMonth(), next.start.getDate()) : today);
    if (next) {
      hero.style.background = "linear-gradient(135deg, " + tint(next.color, 0.85) + ", " + tint(next.color, 0.55) + ")";
      var live = next.start <= now;
      hero.appendChild(el("div", "fx-kicker", live ? "Happening now" : sameDate(next.start, now) ? "Up next" : "Next up · " + DAY_NAMES[next.start.getDay()]));
      hero.appendChild(el("div", "fx-title", next.title));
      hero.appendChild(el("div", "fx-meta", fmtTime(next.start) + "–" + fmtTime(next.end) + (next.location ? " · " + next.location : "")));
      hero.appendChild(el("div", "fx-count", live ? "until " + fmtTime(next.end) : untilText(next.start - now)));
    } else {
      hero.appendChild(el("div", "fx-kicker", "All clear"));
      hero.appendChild(el("div", "fx-title", "Nothing else on the calendar"));
    }
    box.appendChild(hero);

    var rest = eventsOn(today).filter(function (e) { return e !== next && (e.allDay || e.start > now); });
    if (rest.length) {
      var chips = el("div", "fx-chips");
      dayTap(chips, today);
      chips.appendChild(el("span", "fx-label", "Later today"));
      rest.forEach(function (e) {
        var c = el("span", "fx-chip", (e.allDay ? "" : fmtTime(e.start) + " ") + e.title);
        c.style.background = tint(e.color, 0.25);
        chips.appendChild(c);
      });
      box.appendChild(chips);
    }

    var wk = el("div", "fx-week");
    for (var i = 1; i < Math.min(days, 5); i++) {
      var day = addDays(today, i), list = eventsOn(day);
      var row = el("div", "fx-day");
      dayTap(row, day);
      var d = el("div", "fx-daylabel");
      d.appendChild(el("b", null, i === 1 ? "Tmrw" : DAY_NAMES[day.getDay()].slice(0, 3)));
      d.appendChild(el("span", null, String(day.getDate())));
      row.appendChild(d);
      var evs = el("div", "fx-dayevents");
      if (!list.length) evs.appendChild(el("span", "fx-free", "Free"));
      list.forEach(function (e) {
        var c = el("span", "fx-dot-item");
        var dot = el("i", "fx-dot");
        dot.style.background = e.color || "#8a8076";
        c.appendChild(dot);
        c.appendChild(document.createTextNode((e.allDay ? "" : fmtTime(e.start) + " ") + e.title));
        evs.appendChild(c);
      });
      row.appendChild(evs);
      wk.appendChild(row);
    }
    box.appendChild(wk);
  }

  function sameDate(a, b) { return a.toDateString() === b.toDateString(); }

  function renderAgenda() {
    var style = settings.calendarStyle || "list";
    var now = new Date();
    var today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    var days = calendarDays();
    // Most minutes change nothing visible. Only include the minute when a
    // countdown/now line/past-or-now state can actually move.
    var minuteSensitive = style === "timeline" || style === "focus" || events.some(function (e) {
      return !e.allDay && (
        (e.start <= now && e.end > now) ||
        (e.start > now && e.start - now <= 60 * 60 * 1000) ||
        Math.abs(e.start - now) < 2 * 60 * 1000 ||
        Math.abs(e.end - now) < 2 * 60 * 1000
      );
    });
    if (unchangedRender("agenda", [
      style, days, ymd(today), minuteSensitive ? Math.floor(now.getTime() / 60000) : "", events,
    ])) return;
    $("agenda").className = "agenda-list cal-" + style;
    if (style !== "list") {
      var bx = $("agenda");
      bx.innerHTML = "";
      if (style === "week") renderWeek(bx, now, today, days);
      else if (style === "timeline") renderTimeline(bx, now, today, days);
      else renderFocus(bx, now, today, days);
      return;
    }
    var box = $("agenda");
    box.innerHTML = "";

    for (var i = 0; i < days; i++) {
      var day = addDays(today, i);
      var next = addDays(today, i + 1);
      var todays = events.filter(function (e) {
        return e.allDay ? e.start < next && e.end > day : e.start >= day && e.start < next;
      }).sort(function (a, b) { return (b.allDay - a.allDay) || (a.start - b.start); });

      var wrap = el("div", "day");
      dayTap(wrap, day);
      var name = el("h3", "day-name", i === 0 ? "Today" : i === 1 ? "Tomorrow" : DAY_NAMES[day.getDay()]);
      name.appendChild(el("span", null, MONTHS[day.getMonth()].slice(0, 3) + " " + day.getDate()));
      wrap.appendChild(name);

      if (!todays.length) wrap.appendChild(el("div", "day-empty", i === 0 ? "Nothing on the calendar" : "Free"));
      todays.forEach(function (e) {
        var row = el("div", "event");
        if (!e.allDay && e.end <= now) row.className += " past";
        if (!e.allDay && e.start <= now && e.end > now) row.className += " now";
        var bar = el("span", "bar");
        if (e.color) bar.style.background = e.color;
        row.appendChild(bar);
        row.appendChild(el("span", "when", e.allDay ? "All day" : fmtTime(e.start)));
        var what = el("span", "what", e.title);
        if (e.location) what.appendChild(el("span", "where", e.location));
        row.appendChild(what);
        if (!e.allDay && e.start <= now && e.end > now) {
          row.appendChild(el("span", "pill", "Now"));
        } else if (!e.allDay && e.start > now && e.start - now <= 60 * 60 * 1000) {
          row.appendChild(el("span", "pill", "in " + Math.max(1, Math.round((e.start - now) / 60000)) + " min"));
        }
        wrap.appendChild(row);
      });
      box.appendChild(wrap);
    }
  }

  // Before midnight the next day is "tomorrow" (daily[1]); after midnight it's today (daily[0]).
  var dailyWx = null;
  // Night screen forecast: a drawn icon (emoji drew as blank boxes on the wall iPad)
  // followed by "Tomorrow: Clear · 66° / 41° · 10% precip".
  function renderNightForecast(box, now) {
    if (unchangedRender("night-forecast", [ymd(now), now.getHours() < 12, dailyWx])) return;
    box.innerHTML = "";
    if (!dailyWx || !dailyWx.time) return;
    var target = now.getHours() < 12 ? now : addDays(now, 1);
    var i = dailyWx.time.indexOf(ymd(target));
    if (i < 0) return;
    var label = now.getHours() < 12 ? "Today" : "Tomorrow";
    var icon = el("span", "night-wx-icon");
    var dc = daytimeCode(i);
    icon.innerHTML = wxSvg(dc);
    box.appendChild(icon);
    box.appendChild(document.createTextNode(label + ": " + wmo(dc, 1)[1] + " · " +
      Math.round(dailyWx.temperature_2m_max[i]) + "° / " + Math.round(dailyWx.temperature_2m_min[i]) + "° · " +
      dailyWx.precipitation_probability_max[i] + "% precip"));
  }

  function nextEventLine(now) {
    var tomorrowEnd = addDays(new Date(now.getFullYear(), now.getMonth(), now.getDate()), 2);
    var next = events.filter(function (e) { return !e.allDay && e.start > now && e.start < tomorrowEnd; })
      .sort(function (a, b) { return a.start - b.start; })[0];
    if (!next) return "";
    var isToday = next.start.getDate() === now.getDate();
    return "Next: " + next.title + " · " + (isToday ? "" : "tomorrow ") + fmtTime(next.start);
  }

  // ------------------------------------------------------------- countdown flip
  // Now and then the calendar card flips over (like The Study's scoreboard) to a
  // countdown: big day counts to the next two calendar events whose titles start with
  // an emoji ("🏝️ Mexico"). It shows the calendar for a minute, then the countdown
  // for a minute; tap the countdown to flip back early. With no tagged events it never flips.

  var tagged = []; // [{ icon, label, start: Date, end: Date, allDay }]
  var LEAD_EMOJI = /^((?:\p{Extended_Pictographic}|\p{Regional_Indicator})(?:️|‍|\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator})*)\s*/u;
  var CAL_SECONDS = 60, COUNTDOWN_SECONDS = 60;
  var showingCountdown = false, flipping = false;

  function applyTagged(data) {
    tagged = [];
    (data.events || []).forEach(function (e) {
      var m = LEAD_EMOJI.exec((e.title || "").trim());
      if (!m) return;
      var label = e.title.trim().slice(m[0].length).replace(/⏳️?|\bcountdown\b\s*:?/ig, "").trim();
      tagged.push({ icon: m[1], label: label || e.title, allDay: e.allDay, start: parseWall(e.start), end: parseWall(e.end || e.start) });
    });
    if (showingCountdown) renderCountdown();
  }

  function loadTagged() {
    var p = demo ? Promise.resolve(demoTagged()) : api("/countdowns");
    return p.then(function (data) {
      if (!data.errors || !data.errors.length || (data.events && data.events.length)) {
        saveSnapshot("countdowns", data);
      }
      applyTagged(data);
    }).catch(function () {}); // an older Worker without /countdowns: the card just never flips
  }

  // The next two tagged events that haven't ended, soonest first.
  function nextTagged(now) {
    return tagged.filter(function (e) { return e.allDay ? e.end > now || ymd(e.start) === ymd(now) : e.end > now; })
      .sort(function (a, b) { return a.start - b.start; }).slice(0, 2);
  }

  function renderCountdown() {
    var now = new Date(), today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    var list = nextTagged(now);
    if (unchangedRender("countdown", [ymd(today), list])) return;
    var box = $("countdown-list");
    box.innerHTML = "";
    box.className = "countdown-list" + (list.length === 1 ? " one" : "");
    list.forEach(function (e) {
      var d = new Date(e.start.getFullYear(), e.start.getMonth(), e.start.getDate());
      var days = Math.max(0, Math.round((d - today) / 864e5)); // round() absorbs DST's 23/25-hour days
      var item = el("div", "cdn-item");
      item.appendChild(el("div", "cdn-icon", e.icon));
      item.appendChild(el("div", "cdn-num" + (days === 0 ? " today" : ""), days === 0 ? "Today!" : String(days)));
      item.appendChild(el("div", "cdn-unit", days === 0 ? "" : days === 1 ? "day until" : "days until"));
      item.appendChild(el("div", "cdn-label", e.label));
      item.appendChild(el("div", "cdn-date", DAY_NAMES[e.start.getDay()].slice(0, 3) + ", " + MONTHS[e.start.getMonth()].slice(0, 3) + " " + e.start.getDate()));
      box.appendChild(item);
    });
    fitCountdown();
  }

  // Start at full size and shrink until nothing spills out of the card: it's shorter on
  // days the Scores card or the rain/Bears row takes some of the column.
  function fitCountdown() {
    var box = $("countdown-list"), size = 16;
    box.style.fontSize = size + "px";
    while (size > 7 && (box.scrollHeight > box.clientHeight + 1 || box.scrollWidth > box.clientWidth + 1)) {
      size -= 0.5;
      box.style.fontSize = size + "px";
    }
  }
  window.addEventListener("resize", function () { if (showingCountdown) fitCountdown(); });

  // Turn the card edge-on, swap sides while it's invisible, and turn it back.
  function flipCalendar(toCountdown) {
    if (flipping || toCountdown === showingCountdown) return;
    var card = document.querySelector(".card.agenda");
    flipping = true;
    card.classList.add("flip-out");
    setTimeout(function () {
      showingCountdown = toCountdown;
      card.classList.toggle("show-countdown", toCountdown); // shown first, so it can be measured
      if (toCountdown) renderCountdown();
      card.classList.remove("flip-out");
      card.classList.add("flip-in");
      setTimeout(function () { card.classList.remove("flip-in"); flipping = false; }, 420);
    }, 420);
  }

  var flipSeconds = 0;
  function tickCountdownFlip() {
    flipSeconds += 5;
    if (nyeShown) return; // New Year's Eve countdown has the card
    if (showingCountdown && !flipping) fitCountdown(); // the card may have changed height
    var busy = document.querySelector(".modal:not([hidden])") || !$("night").hidden;
    if (showingCountdown) {
      if (flipSeconds >= COUNTDOWN_SECONDS || !nextTagged(new Date()).length) { flipSeconds = 0; flipCalendar(false); }
    } else if (flipSeconds >= CAL_SECONDS) {
      flipSeconds = 0;
      if (!busy && nextTagged(new Date()).length) flipCalendar(true);
    }
  }
  $("countdown-face").addEventListener("click", function () { flipSeconds = 0; flipCalendar(false); });

  // ------------------------------------------------------------- New Year's countdown
  // On New Year's Eve the calendar card becomes a live countdown to midnight (hours,
  // minutes, seconds), and the emoji countdown flip waits. At midnight it turns into
  // "Happy New Year!" with confetti for half an hour, then the calendar comes back.
  // The night clock holds off until 12:30am so it doesn't cover the big moment.

  function nyeMode(now) {
    if (now.getMonth() === 11 && now.getDate() === 31) return "count";
    if (now.getMonth() === 0 && now.getDate() === 1 && now.getHours() === 0 && now.getMinutes() < 30) return "cheer";
    return "";
  }
  function nyeAwake(now) { return !!nyeMode(now); }

  var nyeShown = "";
  function tickNye() {
    var now = new Date(), mode = nyeMode(now), card = document.querySelector(".card.agenda"), box = $("nye-face");
    if (mode !== nyeShown) {
      nyeShown = mode;
      card.classList.toggle("nye", !!mode);
      box.hidden = !mode;
      box.innerHTML = "";
      if (mode === "count") {
        box.appendChild(el("h2", null, "🎆 Countdown to " + (now.getFullYear() + 1)));
        box.appendChild(el("div", "nye-time"));
        box.appendChild(el("div", "nye-sub", "until midnight"));
      } else if (mode === "cheer") {
        box.appendChild(el("div", "nye-cheer-icon", "🎉"));
        box.appendChild(el("div", "nye-cheer", "Happy New Year!"));
        box.appendChild(el("div", "nye-year", String(now.getFullYear())));
        nyeConfetti();
        tickClock(); // flip the clock, date and footer greeting over to the new year right away
      }
      if (mode && showingCountdown) { showingCountdown = false; card.classList.remove("show-countdown"); }
    }
    if (mode === "count") {
      var left = Math.max(0, Math.ceil((new Date(now.getFullYear() + 1, 0, 1) - now) / 1000));
      var h = Math.floor(left / 3600), m = Math.floor(left % 3600 / 60), sec = left % 60;
      var t = box.querySelector(".nye-time");
      t.textContent = left <= 60 ? String(left) : h + ":" + pad(m) + ":" + pad(sec);
      t.classList.toggle("final", left <= 60);
      box.querySelector(".nye-sub").textContent = left <= 60 ? "seconds to go!" : "until midnight";
    }
  }

  function nyeConfetti() {
    var card = document.querySelector(".card.agenda");
    var colors = ["#f4c95d", "#ffffff", "#ff5a5a", "#5b8cff", "#7fe09a", "#ff8ad8"];
    for (var i = 0; i < 80; i++) {
      var c = el("span", "confetti");
      c.style.left = Math.random() * 100 + "%";
      c.style.background = colors[i % colors.length];
      c.style.animationDelay = Math.random() * 1.5 + "s";
      c.style.setProperty("--drift", (Math.random() * 160 - 80) + "px");
      card.appendChild(c);
    }
    setTimeout(function () {
      var bits = card.querySelectorAll(".confetti");
      for (var j = 0; j < bits.length; j++) bits[j].remove();
    }, 4500);
  }

  // ------------------------------------------------------------- Todoist lists

  var lists = { chores: [], grocery: [] };

  function applyLists(data) {
    lists.chores = data.chores || [];
    lists.grocery = data.grocery || [];
    learnGroceries(lists.grocery);
    if (!$("picker").hidden) renderChips();
    renderList("chores");
    renderList("grocery");
  }

  var demoLoaded = false;
  function loadLists() {
    if (demo && demoLoaded) return Promise.resolve(); // keep demo taps from resetting
    demoLoaded = demo;
    var p = demo ? Promise.resolve(demoLists()) : api("/todoist/lists");
    return p.then(function (data) {
      saveSnapshot("lists", data);
      applyLists(data);
      var missing = [];
      if (data.chores === null) missing.push("Chores");
      if (data.grocery === null) missing.push("Groceries");
      setProblem("todoist", missing.length ? "no project named " + missing.join(" / ") : null);
    }).catch(function (e) { setProblem("todoist", e.message + staleNote("lists")); });
  }

  function visibleChores() {
    // Show chores due today, overdue, or undated. Completing a recurring chore pushes
    // its due date forward in Todoist, so it drops off until it's due again.
    var today = ymd(new Date());
    return lists.chores.filter(function (t) { return !t.due || t.due.slice(0, 10) <= today; });
  }

  // Kids and Groceries live in footer pills with a count; tapping one opens a pop-up
  // with the list (tap to check off) and the one-tap add buttons.
  function renderList(name) {
    var items = name === "chores" ? visibleChores() : lists.grocery;
    $(name + "-count").textContent = items.length;
    $("pill-" + name).classList.toggle("has-items", items.length > 0);
    if ($("picker").hidden || pickerList !== name) {
      forgetRender("list-" + name);
      return;
    }
    if (unchangedRender("list-" + name, [ymd(new Date()), items])) return;
    var ul = $("picker-tasks");
    ul.innerHTML = "";
    if (!items.length) {
      ul.appendChild(el("li", "empty", name === "chores" ? "All caught up 🎉" : "List is empty"));
      return;
    }
    var today = ymd(new Date());
    items.forEach(function (t) {
      var li = el("li", "task");
      li.appendChild(el("span", "box"));
      li.appendChild(el("span", "label", t.content));
      if (name === "chores" && t.due && t.due.slice(0, 10) < today) li.appendChild(el("span", "due", "overdue"));
      li.addEventListener("click", function () { completeTask(name, t, li); });
      ul.appendChild(li);
    });
  }

  // Left: calendar, Scores, Spotify. Right: thermostats and What to wear. If nothing's
  // on the right, the left column takes the full width.
  function layoutColumns() {
    $("scores-card").hidden = !renderScoreCard();
    var cards = document.querySelectorAll(".col-right > .card");
    var any = false;
    for (var i = 0; i < cards.length; i++) if (!cards[i].hidden) any = true;
    $("hub").classList.toggle("right-empty", !any);
  }

  function completeTask(name, task, li) {
    if (li.classList.contains("done")) return;
    li.classList.add("done");
    li.querySelector(".box").textContent = "✓";
    var p = demo ? Promise.resolve() : api("/todoist/close", { method: "POST", body: { id: task.id } });
    p.then(function () {
      setTimeout(function () { li.classList.add("leaving"); }, 900);
      setTimeout(function () {
        if (demo || !task.recurring) {
          lists[name] = lists[name].filter(function (t) { return t !== task; });
          saveSnapshot("lists", lists);
          renderList(name);
          if (name === "chores" && !visibleChores().length) celebrate();
        } else {
          loadLists(); // recurring chore: fetch its new due date
        }
      }, 1400);
    }).catch(function (e) {
      li.classList.remove("done");
      li.querySelector(".box").textContent = "";
      setProblem("todoist", e.message);
    });
  }

  function celebrate() {
    var card = document.querySelector(".list-card");
    var colors = holidayOn ? HOLIDAYS[holidayOn].confetti :
      ["#c8553d", "#f2b134", "#4f8cff", "#7a9e7e", "#b07cc6", "#ffffff"];
    for (var i = 0; i < 36; i++) {
      var c = el("span", "confetti");
      c.style.left = Math.random() * 100 + "%";
      c.style.background = colors[i % colors.length];
      c.style.animationDelay = Math.random() * 0.5 + "s";
      c.style.setProperty("--drift", (Math.random() * 120 - 60) + "px");
      card.appendChild(c);
    }
    setTimeout(function () {
      var bits = card.querySelectorAll(".confetti");
      for (var j = 0; j < bits.length; j++) bits[j].remove();
    }, 3200);
  }

  // ------------------------------------------------------------- one-tap groceries
  // The wall iPad's keyboard is unreliable (an iPadOS home-screen app bug), so + opens
  // a grid of one-tap items: the household staples first, then anything else that's
  // shown up on the list before, most frequent first. "Type something else…" uses the
  // system prompt for when the keyboard cooperates.

  var GROCERY_STAPLES = [
    "Milk", "Sandy bread", "Kids yogurt", "Dad yogurt", "Bagels", "Mofns",
    "Bananas", "Strawberries", "Blueberries", "Turkey", "Cheese",
    "Egg sandies", "Cold brew", "French toast stix", "Chips",
  ];
  var HISTORY_KEY = "homehub.groceryHistory";
  var groceryHistory = { counts: {}, seen: [] };
  try { groceryHistory = JSON.parse(localStorage.getItem(HISTORY_KEY)) || groceryHistory; } catch (e) {}
  var pendingAdds = {}; // "list:lowercased name" -> true while the add is in flight

  function norm(name) { return String(name).trim().toLowerCase(); }

  // Learn items as they appear on the list (including ones added from a phone).
  function learnGroceries(items) {
    var seen = groceryHistory.seen || [];
    var changed = false;
    items.forEach(function (t) {
      if (!t.id || seen.indexOf(t.id) >= 0) return;
      seen.push(t.id);
      var key = (t.content || "").trim();
      if (!key) return;
      groceryHistory.counts[key] = (groceryHistory.counts[key] || 0) + 1;
      changed = true;
    });
    if (!changed) return;
    groceryHistory.seen = seen.slice(-500);
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(groceryHistory)); } catch (e) {}
  }

  function groceryChoices() {
    var staples = {};
    GROCERY_STAPLES.forEach(function (n) { staples[norm(n)] = true; });
    var learned = Object.keys(groceryHistory.counts)
      .filter(function (n) { return !staples[norm(n)]; })
      .sort(function (a, b) { return groceryHistory.counts[b] - groceryHistory.counts[a]; })
      .slice(0, 9);
    return GROCERY_STAPLES.concat(learned);
  }

  // Kids quick-adds come from the Worker's KIDS_QUICK_ADD variable (they name the
  // kids, so they stay out of this public repo).
  var kidsQuickAdd = [];
  var PICKERS = {
    grocery: { title: "🛒 Groceries", choices: groceryChoices },
    chores: { title: "🧒 Kids", choices: function () { return kidsQuickAdd; } },
  };
  var pickerList = "grocery";

  function onList(list, name) {
    var n = norm(name);
    return lists[list].some(function (t) { return norm(t.content) === n; });
  }

  function renderChips() {
    var list = pickerList, box = $("picker-chips");
    var choices = PICKERS[list].choices();
    if (unchangedRender("chips", [
      list, choices,
      choices.map(function (name) { return onList(list, name); }),
      pendingAdds,
    ])) return;
    box.innerHTML = "";
    if (!choices.length) box.appendChild(el("div", "empty", "No quick-add buttons yet — see KIDS_QUICK_ADD in the README."));
    choices.forEach(function (name) {
      var on = onList(list, name), busy = pendingAdds[list + ":" + norm(name)];
      var chip = el("button", "chip" + (on ? " on" : "") + (busy ? " busy" : ""), (on ? "✓ " : "") + name);
      chip.type = "button";
      chip.addEventListener("click", function () {
        if (onList(list, name) || pendingAdds[list + ":" + norm(name)]) return;
        addTask(list, name);
      });
      box.appendChild(chip);
    });
  }

  function addTask(list, content) {
    content = String(content).trim();
    if (!content) return;
    var key = list + ":" + norm(content);
    pendingAdds[key] = true;
    renderChips();
    var p = demo
      ? Promise.resolve({ id: "demo-" + Date.now(), content: content })
      : api("/todoist/add", { method: "POST", body: { list: list, content: content } });
    p.then(function (task) {
      lists[list].push(task);
      saveSnapshot("lists", lists);
      if (list === "grocery") learnGroceries([task]);
      renderList(list);
    }).catch(function (e) {
      setProblem("todoist", "couldn't add \"" + content + "\": " + e.message);
    }).then(function () {
      delete pendingAdds[key];
      if (!$("picker").hidden) renderChips();
    });
  }

  function openPicker(list) {
    pickerList = list;
    $("picker-title").textContent = PICKERS[list].title;
    $("picker").hidden = false;
    renderList(list);
    renderChips();
  }

  $("pill-chores").addEventListener("click", function () { openPicker("chores"); });
  $("pill-grocery").addEventListener("click", function () { openPicker("grocery"); });
  $("picker-done").addEventListener("click", function () { $("picker").hidden = true; });
  $("picker-type").addEventListener("click", function () {
    var list = pickerList;
    var content = (window.prompt("Add to " + PICKERS[list].title.replace(/^\S+ /, "")) || "").trim();
    if (content) addTask(list, content);
  });

  // ------------------------------------------------------------- Nest thermostats

  var thermostats = [];
  var pendingSet = {}; // id -> { heatF, coolF, timer }
  var demoThermostatList = null;

  function deg(f) { return f == null ? "--" : f + "°"; }
  function cToF(c) { return Math.round(c * 9 / 5 + 32); }
  function fToC(f) { return Math.round((f - 32) * 5 / 9 * 100) / 100; }

  function applyNest(data) {
    thermostats = data.thermostats || [];
    renderNest();
  }

  function loadNest() {
    if (demo && !demoThermostatList) demoThermostatList = demoThermostats(); // keep demo taps
    var p = demo ? Promise.resolve({ thermostats: demoThermostatList }) : api("/nest");
    return p.then(function (data) {
      saveSnapshot("nest", data);
      applyNest(data);
      setProblem("thermostat", null);
    }).catch(function (e) {
      // An older Worker without Nest support answers 404: just hide the card.
      if (/HTTP 404/.test(e.message)) { thermostats = []; renderNest(); return; }
      setProblem("thermostat", e.message + staleNote("nest"));
    });
  }

  function targets(t) {
    var p = pendingSet[t.id];
    return {
      heatF: p && p.heatF != null ? p.heatF : t.heatC != null ? cToF(t.heatC) : null,
      coolF: p && p.coolF != null ? p.coolF : t.coolC != null ? cToF(t.coolC) : null,
      pending: !!p,
    };
  }

  function renderNest() {
    var card = $("nest-card");
    var show = thermostats.length > 0;
    card.hidden = !show;
    layoutColumns();
    if (!show) { forgetRender("nest"); return; }
    var pending = {};
    Object.keys(pendingSet).forEach(function (id) {
      pending[id] = { heatF: pendingSet[id].heatF, coolF: pendingSet[id].coolF };
    });
    if (unchangedRender("nest", [thermostats, pending, pendingMode, nestModalId])) return;
    $("nest-title").textContent = thermostats.length > 1 ? "Thermostats" : "Thermostat";

    var box = $("nest");
    box.innerHTML = "";
    thermostats.forEach(function (t) {
      var tg = targets(t);
      var adjustable = t.online && !t.eco && t.mode !== "OFF";
      var row = el("div", "tstat" + (t.hvac === "HEATING" ? " heating" : t.hvac === "COOLING" ? " cooling" : ""));

      // Tap anywhere but the −/+ for the full controls (mode, Eco, off).
      row.addEventListener("click", function (ev) {
        if (!ev.target.closest(".t-ctrl")) openNestModal(t.id);
      });

      var info = el("div", "t-info");
      info.appendChild(el("div", "t-name", t.name));
      var status = nestStatus(t);
      if (t.humidity != null) status += " · 💧" + Math.round(t.humidity) + "%";
      info.appendChild(el("div", "t-status", status));
      row.appendChild(info);

      row.appendChild(el("div", "t-now", t.ambientC != null ? cToF(t.ambientC) + "°" : "--"));

      var ctrl = el("div", "t-ctrl");
      var minus = el("button", null, "−");
      var plus = el("button", null, "+");
      minus.setAttribute("aria-label", "Lower " + t.name);
      plus.setAttribute("aria-label", "Raise " + t.name);
      var label;
      if (t.mode === "OFF") label = "Off";
      else if (t.eco) label = "Eco";
      else if (t.mode === "HEATCOOL") label = deg(tg.heatF) + "–" + deg(tg.coolF);
      else if (t.mode === "COOL") label = deg(tg.coolF);
      else label = deg(tg.heatF);
      var target = el("span", "t-target" + (t.mode === "HEATCOOL" ? " range" : "") + (tg.pending ? " pending" : ""), label);
      // Right after a mode switch the new setpoint isn't known until the next refresh.
      minus.disabled = plus.disabled = !adjustable || label.indexOf("--") >= 0;
      minus.addEventListener("click", function () { nudge(t, -1); });
      plus.addEventListener("click", function () { nudge(t, 1); });
      ctrl.appendChild(minus);
      ctrl.appendChild(target);
      ctrl.appendChild(plus);
      row.appendChild(ctrl);

      box.appendChild(row);
    });
    renderNestModal();
  }

  function nestStatus(t) {
    return !t.online ? "Offline"
      : t.hvac === "HEATING" ? "🔥 Heating"
      : t.hvac === "COOLING" ? "❄️ Cooling"
      : t.mode === "OFF" ? "Off"
      : t.eco ? "Eco"
      : "Holding";
  }

  // `which` ("heat"/"cool") moves one end of a Heat·Cool range; the card's −/+ moves both.
  var RANGE_GAP_F = 3; // Nest keeps heat and cool setpoints at least this far apart
  function nudge(t, delta, which) {
    var tg = targets(t);
    if ((t.mode === "HEAT" || t.mode === "HEATCOOL") && tg.heatF == null) return;
    if ((t.mode === "COOL" || t.mode === "HEATCOOL") && tg.coolF == null) return;
    var clamp = function (f) { return Math.max(50, Math.min(90, f)); };
    var p = pendingSet[t.id] || {};
    if (t.mode === "HEAT" || (t.mode === "HEATCOOL" && which !== "cool")) p.heatF = clamp(tg.heatF + delta);
    if (t.mode === "COOL" || (t.mode === "HEATCOOL" && which !== "heat")) p.coolF = clamp(tg.coolF + delta);
    if (t.mode === "HEATCOOL") {
      // A range has to go out as both ends (SetRange), even if only one moved.
      if (p.heatF == null) p.heatF = tg.heatF;
      if (p.coolF == null) p.coolF = tg.coolF;
      if (p.coolF - p.heatF < RANGE_GAP_F) {
        if (which === "cool") p.heatF = p.coolF - RANGE_GAP_F; else p.coolF = p.heatF + RANGE_GAP_F;
      }
    }
    clearTimeout(p.timer);
    // Wait for the taps to stop, then send one change (Google rate-limits commands).
    p.timer = setTimeout(function () { sendSetpoint(t, p); }, 1200);
    pendingSet[t.id] = p;
    renderNest();
  }

  function sendSetpoint(t, p) {
    var body = { id: t.id };
    if (p.heatF != null) body.heatC = fToC(p.heatF);
    if (p.coolF != null) body.coolC = fToC(p.coolF);
    var send = demo ? Promise.resolve().then(function () {
      if (body.heatC != null) t.heatC = body.heatC;
      if (body.coolC != null) t.coolC = body.coolC;
    }) : api("/nest/set", { method: "POST", body: body });
    send.then(function () {
      if (pendingSet[t.id] === p) delete pendingSet[t.id];
      if (body.heatC != null) t.heatC = body.heatC;
      if (body.coolC != null) t.coolC = body.coolC;
      saveSnapshot("nest", { thermostats: thermostats });
      renderNest();
      if (!demo) setTimeout(loadNest, 3000);
    }).catch(function (e) {
      if (pendingSet[t.id] === p) delete pendingSet[t.id];
      renderNest();
      setProblem("thermostat", e.message + staleNote("nest"));
    });
  }

  // Thermostat pop-up: mode buttons (whatever this thermostat supports, plus Eco)
  // and big setpoint controls.
  var NEST_MODES = [["HEAT", "🔥", "Heat"], ["COOL", "❄️", "Cool"], ["HEATCOOL", "🔥❄️", "Heat · Cool"], ["OFF", "💤", "Off"]];
  var nestModalId = null;
  var pendingMode = {}; // id -> mode being sent

  function openNestModal(id) {
    nestModalId = id;
    $("tstat-modal").hidden = false;
    renderNestModal();
  }

  function closeNestModal() {
    nestModalId = null;
    $("tstat-modal").hidden = true;
  }
  $("tm-done").addEventListener("click", closeNestModal);

  function setpointRow(t, label, value, which) {
    var row = el("div", "tm-row");
    row.appendChild(el("div", "tm-label", label));
    var minus = el("button", "tm-btn", "−"), plus = el("button", "tm-btn", "+");
    minus.type = plus.type = "button";
    minus.disabled = plus.disabled = value == null || !!pendingMode[t.id];
    minus.addEventListener("click", function () { nudge(t, -1, which); });
    plus.addEventListener("click", function () { nudge(t, 1, which); });
    row.appendChild(minus);
    row.appendChild(el("div", "tm-temp" + (targets(t).pending ? " pending" : ""), deg(value)));
    row.appendChild(plus);
    return row;
  }

  function renderNestModal() {
    if (!nestModalId) return;
    var t = thermostats.filter(function (x) { return x.id === nestModalId; })[0];
    if (!t) { closeNestModal(); return; }
    var current = t.eco ? "ECO" : t.mode, sending = pendingMode[t.id];
    var tg = targets(t);

    $("tm-name").textContent = t.name;
    var info = "Inside " + (t.ambientC != null ? cToF(t.ambientC) + "°" : "--");
    if (t.humidity != null) info += " · " + Math.round(t.humidity) + "% humidity";
    $("tm-status").textContent = info + " · " + nestStatus(t);

    var modes = $("tm-modes");
    modes.innerHTML = "";
    var options = NEST_MODES.filter(function (m) { return (t.modes || ["HEAT", "COOL", "HEATCOOL", "OFF"]).indexOf(m[0]) >= 0; });
    if (t.ecoAvailable) options.push(["ECO", "🍃", "Eco"]);
    options.forEach(function (m) {
      var on = (sending || current) === m[0];
      var b = el("button", "tm-mode" + (on ? " on" : "") + (sending === m[0] ? " busy" : ""));
      b.type = "button";
      b.appendChild(el("span", "tm-mode-icon", m[1]));
      b.appendChild(el("span", null, m[2]));
      b.disabled = !t.online || !!sending;
      b.addEventListener("click", function () { if (m[0] !== current) setNestMode(t, m[0]); });
      modes.appendChild(b);
    });

    var set = $("tm-set");
    set.innerHTML = "";
    if (sending) set.appendChild(el("div", "tm-note", "Switching to " + options.filter(function (m) { return m[0] === sending; })[0][2] + "…"));
    else if (!t.online) set.appendChild(el("div", "tm-note", "This thermostat is offline."));
    else if (t.eco) set.appendChild(el("div", "tm-note", "Eco holds it between " + deg(tg.heatF) + " and " + deg(tg.coolF) +
      " to save energy. Pick a mode to take it off Eco."));
    else if (t.mode === "OFF") set.appendChild(el("div", "tm-note", "Heating and cooling are off."));
    else {
      if (t.mode === "HEAT" || t.mode === "HEATCOOL") set.appendChild(setpointRow(t, "🔥 Heat to", tg.heatF, "heat"));
      if (t.mode === "COOL" || t.mode === "HEATCOOL") set.appendChild(setpointRow(t, "❄️ Cool to", tg.coolF, "cool"));
    }
  }

  function setNestMode(t, mode) {
    if (pendingMode[t.id]) return;
    pendingMode[t.id] = mode;
    var p = pendingSet[t.id];
    if (p) { clearTimeout(p.timer); delete pendingSet[t.id]; } // the mode change wins
    renderNest();
    var send = demo ? Promise.resolve() : api("/nest/mode", { method: "POST", body: { id: t.id, mode: mode } });
    send.then(function () {
      // Show the new mode right away; the real setpoints arrive with the next refresh.
      if (mode === "ECO") t.eco = true;
      else {
        t.eco = false;
        t.mode = mode;
        if (demo) {
          if (t.heatC == null) t.heatC = 20;
          if (t.coolC == null) t.coolC = 24.4;
        }
      }
      t.hvac = "OFF";
      delete pendingMode[t.id];
      saveSnapshot("nest", { thermostats: thermostats });
      renderNest();
      if (!demo) setTimeout(loadNest, 3000);
    }).catch(function (e) {
      delete pendingMode[t.id];
      renderNest();
      setProblem("thermostat", e.message + staleNote("nest"));
    });
  }

  // ------------------------------------------------------------- kitchen timers
  // Timers are saved with their end time, so a reload doesn't lose them. The chime
  // uses Web Audio, which iPadOS only allows after a tap, so audio is unlocked on the
  // tap that starts a timer (and on any later tap).

  var TIMER_KEY = "homehub.timers";
  var timers = [];
  try { timers = JSON.parse(localStorage.getItem(TIMER_KEY) || "[]") || []; } catch (e) { timers = []; }
  var audio = null;
  var lastChime = 0;

  function saveTimers() {
    try { localStorage.setItem(TIMER_KEY, JSON.stringify(timers)); } catch (e) {}
  }

  function unlockAudio() {
    var Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!audio) { try { audio = new Ctx(); } catch (e) { return; } }
    if (audio.state === "suspended" && audio.resume) audio.resume();
  }
  document.addEventListener("touchend", unlockAudio);
  document.addEventListener("click", unlockAudio);

  // Urgent alarm: four fast, piercing square-wave beeps (like a kitchen timer's piezo
  // buzzer), alternating pitch. Square waves sit in the range small tablet speakers
  // reproduce loudest, so this cuts through a noisy kitchen far better than a chime.
  function alarm() {
    if (!audio || audio.state !== "running") return;
    var t0 = audio.currentTime + 0.01;
    for (var i = 0; i < 4; i++) {
      var start = t0 + i * 0.15;
      var osc = audio.createOscillator(), gain = audio.createGain();
      osc.type = "square";
      osc.frequency.value = i % 2 ? 2637 : 2093;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.linearRampToValueAtTime(0.5, start + 0.005);
      gain.gain.setValueAtTime(0.5, start + 0.095);
      gain.gain.linearRampToValueAtTime(0.0001, start + 0.1);
      osc.connect(gain); gain.connect(audio.destination);
      osc.start(start); osc.stop(start + 0.11);
    }
  }

  function fmtLeft(ms) {
    var s = Math.max(0, Math.ceil(ms / 1000));
    var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return (h ? h + ":" + pad(m) : m) + ":" + pad(sec);
  }

  function addTimer(minutes, label) {
    unlockAudio();
    timers.push({ id: Date.now() + "-" + Math.random().toString(36).slice(2, 6), label: label, ends: Date.now() + minutes * 60000 });
    saveTimers();
    renderTimers();
  }

  function removeTimer(id) {
    timers = timers.filter(function (t) { return t.id !== id; });
    saveTimers();
    renderTimers();
  }

  // Build the pills only when timers are added or removed; the 1-second tick just
  // updates text, so a tap never lands on a pill that's being swapped out.
  var timerRows = {};

  function renderTimers() {
    var box = $("timers");
    box.innerHTML = "";
    timerRows = {};
    timers.forEach(function (t) {
      var row = el("div", "timer");
      var left = el("span", "t-left");
      var label = el("span", "t-label");
      var x = el("button", "t-x", "✕");
      x.type = "button";
      x.addEventListener("click", function (ev) { ev.stopPropagation(); removeTimer(t.id); });
      row.appendChild(left); row.appendChild(label); row.appendChild(x);
      box.appendChild(row);
      timerRows[t.id] = { row: row, left: left, label: label, x: x, t: t, done: null };
    });
    updateTimerText();
  }

  function updateTimerText() {
    var now = Date.now(), doneLabels = [];
    Object.keys(timerRows).forEach(function (id) {
      var r = timerRows[id], done = now >= r.t.ends;
      if (done) doneLabels.push(r.t.label);
      if (r.done !== done) {
        r.done = done;
        r.row.style.display = done ? "none" : ""; // finished timers move to the full-screen alert
        r.label.textContent = r.t.label;
        r.x.setAttribute("aria-label", "Cancel timer");
      }
      if (!done) {
        var text = fmtLeft(r.t.ends - now);
        if (r.left.textContent !== text) r.left.textContent = text;
      }
    });
    // Full-screen "time's up" over everything (including the night clock).
    var alertBox = $("timer-alert");
    var wasHidden = alertBox.hidden;
    alertBox.hidden = !doneLabels.length;
    if (doneLabels.length) {
      var text = doneLabels.join(" · ") + (doneLabels.length > 1 ? " timers" : " timer");
      if ($("ta-label").textContent !== text) $("ta-label").textContent = text;
      if (wasHidden) lastChime = 0; // ring immediately
    }
  }

  function dismissDoneTimers() {
    var now = Date.now();
    timers = timers.filter(function (t) { return now < t.ends; });
    saveTimers();
    renderTimers();
  }
  $("ta-dismiss").addEventListener("click", function (ev) { ev.stopPropagation(); dismissDoneTimers(); });
  $("timer-alert").addEventListener("click", dismissDoneTimers);

  function tickTimers() {
    if (!timers.length) return;
    updateTimerText();
    var now = Date.now();
    // Beep-beep-beep-beep every second while a finished timer is up, for up to 10 minutes.
    var ringing = timers.some(function (t) { return now >= t.ends && now - t.ends < 10 * 60000; });
    if (ringing && now - lastChime >= 950) { lastChime = now; alarm(); }
  }

  function openTimerPicker() { unlockAudio(); $("timer-picker").hidden = false; }
  function closeTimerPicker() { $("timer-picker").hidden = true; }
  $("open-timers").addEventListener("click", openTimerPicker);
  $("timer-close").addEventListener("click", closeTimerPicker);
  var presetButtons = document.querySelectorAll("#timer-picker [data-min]");
  for (var pb = 0; pb < presetButtons.length; pb++) {
    presetButtons[pb].addEventListener("click", function (ev) {
      var min = +ev.currentTarget.getAttribute("data-min");
      addTimer(min, min >= 60 ? min / 60 + " hour" : min + " min");
      closeTimerPicker();
    });
  }
  $("timer-custom").addEventListener("click", function () {
    var raw = window.prompt("Timer length in minutes");
    var min = parseFloat(raw);
    if (!(min > 0) || min > 24 * 60) return;
    addTimer(min, (Math.round(min * 10) / 10) + " min");
    closeTimerPicker();
  });

  // ------------------------------------------------------------- Spotify now playing

  var spotify = null;       // last state from the Worker
  var spotifyAt = 0;        // when it arrived (for smooth progress between polls)
  var spotifyPolls = 0;

  function loadSpotify() {
    var p = demo ? Promise.resolve({ spotify: spotify && spotify.demo ? spotify : demoSpotify() }) : api("/spotify");
    return p.then(function (data) {
      spotify = data.spotify || null;
      spotifyAt = Date.now();
      renderSpotify();
      setProblem("spotify", null);
    }).catch(function (e) {
      if (/HTTP 404/.test(e.message)) { spotify = null; renderSpotify(); return; } // older Worker
      setProblem("spotify", e.message);
    });
  }

  // The card only shows while something's loaded on Spotify (playing or paused). With
  // nothing playing it hides, and a 🎵 Music button in the footer opens the picker instead.
  function renderSpotify() {
    updateLayoutMode(new Date());
    var show = !!(spotify && spotify.active);
    $("spotify-card").hidden = !show;
    $("open-music").hidden = !spotify || show;
    if (!show) { forgetRender("spotify"); return; }
    if (unchangedRender("spotify", [
      spotify.title, spotify.artist, spotify.album, spotify.art, spotify.playing,
      spotify.device, spotify.deviceId, spotify.volumePercent, spotify.supportsVolume,
      spotify.shuffle, spotify.repeat, spotify.contextUri, spotify.uri,
    ])) {
      renderSpotifyProgress();
      return;
    }
    $("sp-title").textContent = spotify.title || "";
    $("sp-artist").textContent = spotify.artist || "";
    $("sp-art").style.backgroundImage = spotify.art ? "url(\"" + spotify.art + "\")" : "";
    $("spotify-card").classList.toggle("paused", !spotify.playing);
    $("sp-icon-play").style.display = spotify.playing ? "none" : "";
    $("sp-icon-pause").style.display = spotify.playing ? "" : "none";
    $("sp-device").textContent = spotify.device ? "🔊 " + spotify.device : "";
    $("sp-shuffle").classList.toggle("on", !!spotify.shuffle);
    $("sp-repeat").classList.toggle("on", !!spotify.repeat && spotify.repeat !== "off");
    $("sp-repeat").textContent = spotify.repeat === "track" ? "↻¹" : "↻";
    var canVolume = !!spotify.supportsVolume && spotify.volumePercent != null;
    $("sp-vol-down").disabled = $("sp-vol-up").disabled = !canVolume;
    $("sp-volume").textContent = canVolume ? spotify.volumePercent + "%" : "";
    renderSpotifyProgress();
  }

  function renderSpotifyProgress() {
    if (!spotify || !spotify.active || !spotify.durationMs) return;
    var ms = spotify.progressMs + (spotify.playing ? Date.now() - spotifyAt : 0);
    $("sp-progress").style.width = Math.min(100, (ms / spotify.durationMs) * 100) + "%";
    // Song probably ended: check sooner than the next scheduled poll.
    if (spotify.playing && ms > spotify.durationMs + 1500 && Date.now() - spotifyAt > 3000) loadSpotify();
  }

  function sendSpotifyControl(body, optimistic) {
    if (optimistic) optimistic();
    renderSpotify();
    if (!$("music").hidden) renderMusic();
    if (demo) return Promise.resolve(true);
    return api("/spotify/control", { method: "POST", body: body })
      .then(function () { setTimeout(loadSpotify, 700); return true; })
      .catch(function (e) {
        setProblem("spotify", e.message);
        if (!$("music").hidden) musicError("Spotify said no: " + e.message);
        loadSpotify();
        return false;
      });
  }

  function spotifyControl(action) {
    if (!spotify) return;
    if (action === "toggle") action = spotify.playing ? "pause" : "play";
    sendSpotifyControl({ action: action, deviceId: spotify.deviceId || undefined }, function () {
      if (action === "pause" || action === "play") {
        spotify.progressMs += spotify.playing ? Date.now() - spotifyAt : 0;
        spotifyAt = Date.now();
        spotify.playing = action === "play";
      }
    });
  }
  var spButtons = document.querySelectorAll("#spotify-card [data-sp]");
  for (var sb = 0; sb < spButtons.length; sb++) {
    spButtons[sb].addEventListener("click", function (ev) {
      ev.stopPropagation();
      spotifyControl(ev.currentTarget.getAttribute("data-sp"));
    });
  }
  $("sp-shuffle").addEventListener("click", function (ev) {
    ev.stopPropagation();
    if (!spotify) return;
    var next = !spotify.shuffle;
    sendSpotifyControl({ action: "shuffle", state: next, deviceId: spotify.deviceId || undefined }, function () {
      spotify.shuffle = next;
    });
  });
  $("sp-repeat").addEventListener("click", function (ev) {
    ev.stopPropagation();
    if (!spotify) return;
    var next = spotify.repeat === "off" ? "context" : spotify.repeat === "context" ? "track" : "off";
    sendSpotifyControl({ action: "repeat", state: next, deviceId: spotify.deviceId || undefined }, function () {
      spotify.repeat = next;
    });
  });
  function stepSpotifyVolume(delta) {
    if (!spotify || spotify.volumePercent == null) return;
    var next = Math.max(0, Math.min(100, spotify.volumePercent + delta));
    sendSpotifyControl({ action: "volume", volumePercent: next, deviceId: spotify.deviceId || undefined }, function () {
      spotify.volumePercent = next;
      syncMusicVolume(next);
    });
  }
  $("sp-vol-down").addEventListener("click", function (ev) { ev.stopPropagation(); stepSpotifyVolume(-10); });
  $("sp-vol-up").addEventListener("click", function (ev) { ev.stopPropagation(); stepSpotifyVolume(10); });

  // ------------------------------------------------------------- music picker
  // Tap the Spotify card: pick a speaker or speaker group ("Play on"), then
  // something recent, a recent song, Liked Songs, or a playlist. Spotify's API
  // accepts only one Connect target; Alexa/Google/Sonos groups are that target.

  var library = null;       // { playlists, recents, recentTracks, likedSongs, devices } from the Worker
  var musicDevice = null;   // chosen speaker/group id
  var musicBusy = null;     // playlist uri or device id being sent
  var musicQuery = "";
  var musicVolumeTimer = null;
  var musicPins = [];
  try { musicPins = JSON.parse(localStorage.getItem("homehub.musicPins") || "[]") || []; } catch (e) { musicPins = []; }
  var rememberedMusicDevice = null;
  try { rememberedMusicDevice = localStorage.getItem("homehub.musicDevice"); } catch (e) {}
  var DEVICE_ICONS = { Computer: "💻", Smartphone: "📱", Tablet: "📱", Speaker: "🔊", TV: "📺", CastAudio: "🔊",
    CastVideo: "📺", AVR: "📻", STB: "📺", AudioDongle: "🔌", GameConsole: "🎮", Automobile: "🚗" };

  function openMusic() {
    unlockAudio();
    $("music").hidden = false;
    $("music-error").hidden = true;
    loadLibrary(false);
  }
  function closeMusic() { $("music").hidden = true; }

  function musicError(msg) {
    var e = $("music-error");
    e.textContent = msg;
    e.hidden = !msg;
  }

  function selectedMusicDevice() {
    if (!library) return null;
    return library.devices.filter(function (d) { return d.id === musicDevice; })[0] || null;
  }

  function deviceRank(d) {
    var name = String(d.name || "").toLowerCase();
    return (d.active ? 0 : 100) +
      (d.id === rememberedMusicDevice ? 0 : 20) +
      (d.likelyGroup ? 0 : 10) +
      (/kitchen/.test(name) ? 0 : 5);
  }

  function loadLibrary(force) {
    if (!library) renderMusic(); // "Loading…"
    var p = demo ? Promise.resolve(demoLibrary()) : api("/spotify/library" + (force ? "?refresh=1" : ""));
    $("music-refresh").classList.add("spin");
    return p.then(function (data) {
      library = data;
      library.devices = (library.devices || []).slice().sort(function (a, b) {
        return deviceRank(a) - deviceRank(b) || String(a.name).localeCompare(String(b.name));
      });
      var ids = library.devices.map(function (d) { return d.id; });
      if (ids.indexOf(musicDevice) < 0) {
        var remembered = library.devices.filter(function (d) { return d.id === rememberedMusicDevice && !d.restricted; })[0];
        var active = library.devices.filter(function (d) { return d.active; })[0];
        var kitchen = library.devices.filter(function (d) { return /kitchen/i.test(d.name) && !d.restricted; })[0];
        musicDevice = remembered ? remembered.id : active ? active.id : kitchen ? kitchen.id : null;
      }
      renderMusic();
      if (library.warnings && library.warnings.length) musicError(library.warnings.join(" "));
    }).catch(function (e) {
      musicError("Couldn't load your music: " + e.message +
        (/403|scope|Insufficient/i.test(e.message) ? " — re-run /spotify/connect to allow playlists." : ""));
    }).then(function () { $("music-refresh").classList.remove("spin"); });
  }

  function musicMatches(item) {
    if (!musicQuery) return true;
    var hay = [item.name, item.artist, item.album, item.owner, item.kind].join(" ").toLowerCase();
    return musicQuery.toLowerCase().split(/\s+/).every(function (word) { return hay.indexOf(word) >= 0; });
  }

  function syncMusicVolume(volume) {
    var input = $("music-volume");
    if (input && document.activeElement !== input) input.value = volume;
    $("music-volume-value").textContent = volume + "%";
    var device = selectedMusicDevice();
    if (device) device.volumePercent = volume;
  }

  function renderMusicControls() {
    var device = selectedMusicDevice();
    var show = !!(spotify && spotify.active);
    $("music-controls").hidden = !show;
    if (!show) return;
    $("music-shuffle").classList.toggle("on", !!spotify.shuffle);
    $("music-repeat").classList.toggle("on", !!spotify.repeat && spotify.repeat !== "off");
    $("music-repeat").textContent = spotify.repeat === "track" ? "↻ Repeat one" : "↻ Repeat";
    var volume = device && device.volumePercent != null ? device.volumePercent : spotify.volumePercent;
    var canVolume = !!(device ? device.supportsVolume : spotify.supportsVolume) && volume != null;
    $("music-volume-wrap").hidden = !canVolume;
    if (canVolume) syncMusicVolume(volume);
  }

  function renderMusicRow(boxId, labelId, items, emptyText) {
    var box = $(boxId), label = $(labelId);
    box.innerHTML = "";
    var hide = items === undefined;
    box.hidden = label.hidden = hide;
    if (hide) return;
    var visible = (items || []).filter(musicMatches);
    box.style.display = visible.length ? "" : "block";
    if (!visible.length) {
      box.appendChild(el("div", "music-note", musicQuery ? "No matches." : emptyText));
      return;
    }
    visible.forEach(function (item) { box.appendChild(musicTile(item)); });
  }

  function renderMusic() {
    var devBox = $("music-devices"), plBox = $("music-playlists");
    devBox.innerHTML = "";
    plBox.innerHTML = "";
    if (!library) {
      plBox.appendChild(el("div", "music-note", "Loading…"));
      $("music-controls").hidden = true;
      return;
    }

    if (!library.devices.length) {
      devBox.appendChild(el("div", "music-note",
        "No speakers awake right now. Open Spotify on a phone or speaker (or say \"Alexa, open Spotify\"), then tap ↻."));
    }
    library.devices.forEach(function (d) {
      var b = el("button", "music-dev" + (d.id === musicDevice ? " on" : "") + (musicBusy === d.id ? " busy" : ""));
      b.type = "button";
      b.disabled = d.restricted;
      b.appendChild(el("span", "music-dev-icon", d.likelyGroup ? "🔊🔊" : DEVICE_ICONS[d.type] || "🔈"));
      b.appendChild(el("span", null, d.name));
      if (d.likelyGroup) b.appendChild(el("span", "music-dev-group", "Group"));
      if (d.active) b.appendChild(el("span", "music-dev-live", "playing"));
      b.addEventListener("click", function () { pickDevice(d); });
      devBox.appendChild(b);
    });
    renderMusicControls();

    if (library.recents === null) {
      var recBox = $("music-recents");
      recBox.innerHTML = "";
      recBox.hidden = $("music-recents-label").hidden = false;
      recBox.style.display = "block";
      recBox.appendChild(el("div", "music-note",
        "To see recents and Liked Songs here, reconnect Spotify once: open your Worker's /spotify/connect page and update SPOTIFY_REFRESH_TOKEN."));
      $("music-songs").hidden = $("music-songs-label").hidden = true;
    } else {
      renderMusicRow("music-recents", "music-recents-label", library.recents, "Nothing played lately.");
      renderMusicRow("music-songs", "music-songs-label", library.recentTracks, "No recent songs.");
    }

    var playlists = (library.playlists || []).slice().sort(function (a, b) {
      var ap = musicPins.indexOf(a.uri), bp = musicPins.indexOf(b.uri);
      if (ap >= 0 || bp >= 0) return (ap < 0 ? 999 : ap) - (bp < 0 ? 999 : bp);
      return String(a.name).localeCompare(String(b.name));
    });
    var tiles = [];
    if (library.likedSongs && library.likedSongs.available) tiles.push(library.likedSongs);
    tiles = tiles.concat(playlists).filter(musicMatches);
    if (!tiles.length) {
      plBox.appendChild(el("div", "music-note", musicQuery ? "No playlist matches." : "No playlists found on this Spotify account."));
    }
    tiles.forEach(function (pl) { plBox.appendChild(musicTile(pl, true)); });
    if (library.likedSongs && library.likedSongs.needsReconnect && !musicQuery) {
      plBox.appendChild(el("div", "music-note",
        "Liked Songs needs one Spotify reconnect: open your Worker's /spotify/connect page and update SPOTIFY_REFRESH_TOKEN."));
    }
  }

  function musicSubtitle(item) {
    if (item.kind === "Song") return item.artist || item.album || "Song";
    if (item.kind === "Album") return item.artist ? "Album · " + item.artist : "Album";
    if (item.kind === "Liked Songs") return item.totalTracks != null ? item.totalTracks + " songs" : "Liked Songs";
    if (item.kind === "Playlist") {
      var bits = [];
      if (musicPins.indexOf(item.uri) >= 0) bits.push("Pinned");
      if (item.totalTracks != null) bits.push(item.totalTracks + " songs");
      else if (item.owner) bits.push(item.owner);
      return bits.join(" · ") || "Playlist";
    }
    return item.kind || "";
  }

  // A cover tile for a playlist, album, artist, song, or Liked Songs.
  function musicTile(pl, pinnable) {
    var playing = !!(spotify && spotify.active && (spotify.contextUri === pl.uri || spotify.uri === pl.uri));
    var b = el("button", "music-pl" + (musicBusy === pl.uri ? " busy" : "") + (playing ? " playing" : ""));
    b.type = "button";
    var cover = el("div", "music-cover" + (pl.kind === "Artist" ? " artist" : ""),
      pl.image ? null : pl.kind === "Artist" ? "🎤" : pl.kind === "Album" ? "💿" : pl.kind === "Liked Songs" ? "♥" : pl.kind === "Song" ? "🎵" : "🎵");
    if (pl.image) cover.style.backgroundImage = "url(\"" + pl.image + "\")";
    b.appendChild(cover);
    if (playing) b.appendChild(el("span", "music-playing-badge", "Playing"));
    if (pinnable && pl.kind === "Playlist") {
      var pinned = musicPins.indexOf(pl.uri) >= 0;
      var pin = el("span", "music-pin" + (pinned ? " on" : ""), "📌");
      pin.setAttribute("role", "button");
      pin.setAttribute("aria-label", pinned ? "Unpin playlist" : "Pin playlist");
      pin.addEventListener("click", function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        toggleMusicPin(pl.uri);
      });
      b.appendChild(pin);
    }
    b.appendChild(el("div", "music-pl-name", pl.name));
    var subtitle = musicSubtitle(pl);
    if (subtitle) b.appendChild(el("div", "music-kind", subtitle));
    b.addEventListener("click", function () { playPlaylist(pl); });
    return b;
  }

  function toggleMusicPin(uri) {
    var i = musicPins.indexOf(uri);
    if (i >= 0) musicPins.splice(i, 1);
    else musicPins.unshift(uri);
    musicPins = musicPins.slice(0, 24);
    try { localStorage.setItem("homehub.musicPins", JSON.stringify(musicPins)); } catch (e) {}
    renderMusic();
  }

  function musicSend(body, busyKey) {
    musicBusy = busyKey;
    musicError("");
    renderMusic();
    var p = demo ? new Promise(function (r) { setTimeout(r, 400); }) : api("/spotify/play", { method: "POST", body: body });
    return p.then(function () {
      library.devices.forEach(function (d) { d.active = d.id === body.deviceId; });
      return true;
    }).catch(function (e) {
      musicError(/PREMIUM|Premium/.test(e.message) ? "Spotify Premium is needed to start music from here."
        : /404/.test(e.message) ? "That speaker went to sleep — wake it up and tap ↻."
        : "Spotify said no: " + e.message);
      return false;
    }).then(function (ok) {
      musicBusy = null;
      renderMusic();
      setTimeout(loadSpotify, 1200);
      return ok;
    });
  }

  function pickDevice(d) {
    if (musicBusy) return;
    musicDevice = d.id;
    rememberedMusicDevice = d.id;
    try { localStorage.setItem("homehub.musicDevice", d.id); } catch (e) {}
    musicError("");
    // Something's already playing somewhere else? Move it over.
    if (spotify && spotify.active && !d.active) musicSend({ deviceId: d.id }, d.id);
    else renderMusic();
  }

  function playPlaylist(pl) {
    if (musicBusy) return;
    if (!musicDevice) { musicError("Pick a speaker under \"Play on\" first."); return; }
    musicSend({ deviceId: musicDevice, uri: pl.uri }, pl.uri).then(function (ok) {
      if (ok) setTimeout(closeMusic, 600);
    });
  }

  $("spotify-card").addEventListener("click", function (ev) {
    if (!ev.target.closest(".sp-ctrl") && !ev.target.closest(".sp-meta")) openMusic();
  });
  $("music-done").addEventListener("click", closeMusic);
  $("open-music").addEventListener("click", openMusic);
  $("music-refresh").addEventListener("click", function () { loadLibrary(true); });
  $("music-search").addEventListener("input", function (ev) {
    musicQuery = ev.target.value.trim();
    renderMusic();
  });
  $("music-shuffle").addEventListener("click", function () {
    if (!spotify) return;
    var next = !spotify.shuffle;
    sendSpotifyControl({ action: "shuffle", state: next, deviceId: musicDevice || spotify.deviceId || undefined }, function () {
      spotify.shuffle = next;
    });
  });
  $("music-repeat").addEventListener("click", function () {
    if (!spotify) return;
    var next = spotify.repeat === "off" ? "context" : spotify.repeat === "context" ? "track" : "off";
    sendSpotifyControl({ action: "repeat", state: next, deviceId: musicDevice || spotify.deviceId || undefined }, function () {
      spotify.repeat = next;
    });
  });
  $("music-volume").addEventListener("input", function (ev) {
    var volume = Number(ev.target.value);
    $("music-volume-value").textContent = volume + "%";
    clearTimeout(musicVolumeTimer);
    musicVolumeTimer = setTimeout(function () {
      sendSpotifyControl({ action: "volume", volumePercent: volume, deviceId: musicDevice || (spotify && spotify.deviceId) || undefined }, function () {
        if (spotify) spotify.volumePercent = volume;
        syncMusicVolume(volume);
      });
    }, 250);
  });

  function demoLibrary() {
    var names = ["Saturday Morning", "Dinner Jazz", "Kids Dance Party", "Bears Game Day", "Chill Sunday", "Road Trip",
      "Focus", "90s Hits", "Christmas Classics", "Lullabies"];
    return {
      playlists: names.map(function (n, i) {
        return { uri: "spotify:playlist:demo" + i, name: n, image: null, kind: "Playlist", totalTracks: 24 + i };
      }),
      likedSongs: { available: true, uri: "spotify:collection:tracks", name: "Liked Songs", image: null, kind: "Liked Songs", totalTracks: 428 },
      recents: [
        { uri: "spotify:playlist:demo2", name: "Kids Dance Party", image: null, kind: "Playlist", totalTracks: 26 },
        { uri: "spotify:album:demoA", name: "A Charlie Brown Christmas", image: null, kind: "Album", artist: "Vince Guaraldi Trio" },
        { uri: "spotify:artist:demoB", name: "The Beatles", image: null, kind: "Artist" },
        { uri: "spotify:playlist:demo8", name: "Christmas Classics", image: null, kind: "Playlist", totalTracks: 32 },
        { uri: "spotify:album:demoC", name: "Encanto", image: null, kind: "Album", artist: "Cast" },
        { uri: "spotify:playlist:demo4", name: "Chill Sunday", image: null, kind: "Playlist", totalTracks: 28 },
      ],
      recentTracks: [
        { uri: "spotify:track:demo1", name: "Sweet Home Chicago", artist: "The Blues Brothers", image: null, kind: "Song" },
        { uri: "spotify:track:demo2", name: "Levels", artist: "Avicii", image: null, kind: "Song" },
        { uri: "spotify:track:demo3", name: "Espresso", artist: "Sabrina Carpenter", image: null, kind: "Song" },
      ],
      devices: [
        { id: "d1", name: "Kitchen Echo", type: "Speaker", active: true, restricted: false, volumePercent: 45, supportsVolume: true },
        { id: "d2", name: "Downstairs Group", type: "Speaker", active: false, restricted: false, volumePercent: 40, supportsVolume: true, likelyGroup: true },
        { id: "d3", name: "Living Room TV", type: "TV", active: false, restricted: false, volumePercent: null, supportsVolume: false },
        { id: "d4", name: "Ben's iPhone", type: "Smartphone", active: false, restricted: false, volumePercent: 70, supportsVolume: true },
      ],
      warnings: [],
    };
  }

  function demoSpotify() {
    return { demo: true, active: true, playing: true, title: "Sweet Home Chicago", artist: "The Blues Brothers",
      album: "The Blues Brothers", art: null, progressMs: 72000, durationMs: 330000,
      device: "Kitchen Echo", deviceId: "d1", volumePercent: 45, supportsVolume: true,
      shuffle: false, repeat: "off", contextUri: "spotify:playlist:demo2", uri: "spotify:track:demo1" };
  }

  // ------------------------------------------------------------- settings modal

  function openSettings() {
    var f = $("settings-form");
    for (var k in DEFAULTS) if (f.elements[k]) f.elements[k].value = settings[k];
    $("settings").hidden = false;
    var version = $("worker-version");
    if (demo || !settings.workerUrl) {
      version.textContent = "Hub " + (window.HUB_VERSION || "unknown") + " · demo data";
      return;
    }
    version.textContent = "Hub " + (window.HUB_VERSION || "unknown") + " · checking Worker…";
    api("/health").then(function (health) {
      var configured = health.configured || {};
      var bits = [];
      if (configured.spotify) bits.push("Spotify");
      if (configured.nest) bits.push("Nest");
      if (configured.todoist) bits.push("Todoist");
      if (configured.calendars) bits.push(configured.calendars + " calendar" + (configured.calendars === 1 ? "" : "s"));
      version.textContent = "Hub " + (window.HUB_VERSION || "unknown") + " · Worker " + (health.version || "unknown") +
        (bits.length ? " · " + bits.join(", ") : "");
      if (health.tokenRotationPending && (health.tokenRotationPending.spotify || health.tokenRotationPending.nest)) {
        version.textContent += " · reconnect Spotify/Nest soon to refresh its token";
      }
    }).catch(function () {
      version.textContent = "Hub " + (window.HUB_VERSION || "unknown") + " · Worker version unavailable (older Worker?)";
    });
  }
  $("open-settings").addEventListener("click", openSettings);
  $("settings-cancel").addEventListener("click", function () { $("settings").hidden = true; });
  $("settings-form").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var f = ev.target, s = {};
    for (var k in DEFAULTS) s[k] = f.elements[k] ? f.elements[k].value.trim() : settings[k];
    saveSettings(s);
    location.reload();
  });

  // ------------------------------------------------------------- demo data

  function demoTagged() {
    var d = new Date();
    return {
      events: [
        { title: "🏖️ Florida trip", allDay: true, start: ymd(addDays(d, 12)), end: ymd(addDays(d, 19)) },
        { title: "🏝️ Mexico", allDay: true, start: ymd(addDays(d, 20)), end: ymd(addDays(d, 26)) },
      ],
    };
  }

  function demoCalendar() {
    var d = new Date();
    function at(dayOffset, h, m) {
      var x = addDays(d, dayOffset);
      return ymd(x) + "T" + pad(h) + ":" + pad(m || 0);
    }
    return {
      events: [
        { title: "School pickup", start: at(0, 15, 15), end: at(0, 15, 45), color: "#c8553d" },
        { title: "Soccer practice", location: "Lovelace Park", start: at(0, 17, 0), end: at(0, 18, 30), color: "#4f8cff" },
        { title: "Trash & recycling out", start: at(0, 19, 30), end: at(0, 19, 45), color: "#7a9e7e" },
        { title: "Garbage pickup", allDay: true, start: ymd(addDays(d, 1)), end: ymd(addDays(d, 2)), color: "#7a9e7e" },
        { title: "Dentist", location: "Central St.", start: at(1, 9, 30), end: at(1, 10, 30), color: "#c8553d" },
        { title: "Date night", start: at(2, 19, 0), end: at(2, 21, 30), color: "#b07cc6" },
        { title: "Cubs watch party", start: at(3, 18, 5), end: at(3, 21, 0), color: "#4f8cff" },
        { title: "Farmers market", start: at(4, 8, 0), end: at(4, 10, 0), color: "#7a9e7e" },
      ],
    };
  }

  function demoThermostats() {
    return [
      { id: "demo-up", name: "Upstairs", online: true, ambientC: 21.1, humidity: 44, mode: "HEAT", hvac: "HEATING", eco: false, heatC: 22.2,
        modes: ["HEAT", "COOL", "HEATCOOL", "OFF"], ecoAvailable: true },
      { id: "demo-down", name: "Downstairs", online: true, ambientC: 21.7, humidity: 41, mode: "HEAT", hvac: "OFF", eco: false, heatC: 20.6,
        modes: ["HEAT", "COOL", "HEATCOOL", "OFF"], ecoAvailable: true },
    ];
  }

  function demoLists() {
    var today = ymd(new Date()), yesterday = ymd(addDays(new Date(), -1));
    return {
      chores: [
        { id: "c1", content: "Empty the dishwasher", due: today },
        { id: "c2", content: "Feed the dog", due: today },
        { id: "c3", content: "Water the plants", due: yesterday },
        { id: "c4", content: "Take out recycling", due: today },
      ],
      grocery: [
        { id: "g1", content: "Milk" },
        { id: "g2", content: "Eggs" },
        { id: "g3", content: "Bananas" },
        { id: "g4", content: "Coffee beans" },
      ],
    };
  }

  // ------------------------------------------------------------- self-update
  // Wall displays never get "refreshed" by a person, and iPads hold on to cached
  // files. Every 10 minutes, ask for version.json (uncached); if a newer version is
  // published, reload through a fresh URL so the new index.html and assets load.

  function freshReload(version) {
    location.replace(location.pathname + "?v=" + encodeURIComponent(version || Date.now()));
  }

  function checkForUpdate() {
    if (!window.HUB_VERSION || !window.fetch) return;
    fetch("version.json?t=" + Date.now(), { cache: "no-store" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (v) {
        if (!v || !v.version || v.version === window.HUB_VERSION) return;
        // A reload would lose the timer chime (iPad audio needs a tap to unlock); wait.
        if (timers.length) return;
        // Don't yank the page out from under someone typing or in settings.
        var active = document.activeElement;
        if ((active && active.tagName === "INPUT") || document.querySelector(".modal:not([hidden])")) return;
        // If we already reloaded for this same version and still aren't running it, a
        // cache is serving stale files: try that version again at most every 30 minutes
        // so the iPad can't loop. A newer version than the last try loads right away.
        var last = 0, lastVersion = "";
        try {
          last = +localStorage.getItem("homehub.updateReload") || 0;
          lastVersion = localStorage.getItem("homehub.updateReloadVersion") || "";
        } catch (e) {}
        if (lastVersion === v.version && Date.now() - last < 30 * 60 * 1000) return;
        try {
          localStorage.setItem("homehub.updateReload", String(Date.now()));
          localStorage.setItem("homehub.updateReloadVersion", v.version);
        } catch (e) {}
        freshReload(v.version);
      })
      .catch(function () {});
  }

  // ------------------------------------------------------------- boot + refresh loop

  // Paint last-known-good data immediately, then refreshAll replaces it. This
  // keeps the kitchen display useful through a reload or a short outage.
  function restoreSnapshots() {
    if (demo) return;
    var family = readSnapshot("family", 30 * 24 * 60 * 60 * 1000);
    if (family) applyFamily(family);
    var weather = readSnapshot("weather", 6 * 60 * 60 * 1000);
    if (weather) applyWeather(weather);
    var calendar = readSnapshot("calendar", 24 * 60 * 60 * 1000);
    if (calendar) applyCalendar(calendar);
    var listsData = readSnapshot("lists", 24 * 60 * 60 * 1000);
    if (listsData) applyLists(listsData);
    var nest = readSnapshot("nest", 6 * 60 * 60 * 1000);
    if (nest) applyNest(nest);
    var sportsData = readSnapshot("sports", 12 * 60 * 60 * 1000);
    if (sportsData) applySports(sportsData);
    var countdowns = readSnapshot("countdowns", 7 * 24 * 60 * 60 * 1000);
    if (countdowns) applyTagged(countdowns);
  }

  function refreshAll() {
    return Promise.all([loadWeather(), loadCalendar(), loadLists(), loadNest(), loadFamily(), loadSpotify(), loadSports(), loadTagged()]).then(function () {
      lastSync = new Date();
      renderStatus();
    });
  }

  restoreSnapshots();
  renderStatus();
  tickClock();
  refreshAll();

  setInterval(tickClock, 1000 * 10);
  setInterval(loadLists, 60 * 1000);
  setInterval(function () { if (!Object.keys(pendingSet).length) loadNest(); }, 2 * 60 * 1000);
  setInterval(loadCalendar, 5 * 60 * 1000);
  setInterval(loadTagged, 60 * 60 * 1000);
  setInterval(tickCountdownFlip, 5 * 1000);
  setInterval(loadWeather, 15 * 60 * 1000);
  // Scores: every minute during a game, every 5 minutes otherwise.
  var sportsTicks = 0;
  setInterval(function () { sportsTicks++; if (sportsLive() || sportsTicks % 5 === 0) loadSports(); }, 60 * 1000);
  setInterval(function () { renderAgenda(); renderWearCard(); renderStatus(); }, 60 * 1000); // keep "now"/"past" styling current
  setInterval(checkForUpdate, 10 * 60 * 1000);
  setInterval(function () { tickTimers(); renderSpotifyProgress(); tickNye(); }, 1000);
  // Spotify: every 10s while something's playing, every 30s otherwise.
  setInterval(function () {
    spotifyPolls++;
    if ((spotify && spotify.playing) || spotifyPolls % 3 === 0) loadSpotify();
  }, 10 * 1000);
  renderTimers();
  setTimeout(checkForUpdate, 30 * 1000);
  document.addEventListener("visibilitychange", function () { if (!document.hidden) { refreshAll(); checkForUpdate(); } });
})();
