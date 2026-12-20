// Upstairs Jukebox — Cloudflare Worker + D1
// Shared queue that the procurement team edits from the web page,
// and that the Raspberry Pi polls to know what to play.

const SEED_STATIONS = [
  ["triple j", "http://abc.streamguys1.com/live/triplejnsw/icecast.audio"],
  ["Double J", "http://abc.streamguys1.com/live/doublejnsw/icecast.audio"],
  ["triple j Unearthed", "http://abc.streamguys1.com/live/triplejunearthed/icecast.audio"],
  ["ABC Jazz", "http://abc.streamguys1.com/live/abcjazz/icecast.audio"],
  ["ABC Country", "http://abc.streamguys1.com/live/abccountry/icecast.audio"],
  ["ABC Classic", "http://abc.streamguys1.com/live/classicfmnsw/icecast.audio"],
];

const PLAYER_ONLINE_MS = 15000;
let schemaReady = false;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) {
      return new Response("Not found", { status: 404 });
    }
    try {
      await ensureSchema(env.DB);
      return await route(request, env, url);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      console.error(err);
      return json({ error: "Something went wrong on the server. Try again." }, 500);
    }
  },
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

async function body(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);

// ---------- schema ----------

async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS queue (
      id TEXT PRIMARY KEY, src TEXT NOT NULL, title TEXT, artist TEXT, thumb TEXT,
      needs_title INTEGER DEFAULT 0, added_by TEXT, added_client TEXT,
      added_at INTEGER, pos REAL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS stations (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL, favicon TEXT, pos REAL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY, v TEXT)`),
  ]);
  const { n } = await db.prepare("SELECT COUNT(*) AS n FROM stations").first();
  const seeded = await getState(db, "seeded");
  if (n === 0 && !seeded) {
    await db.batch([
      ...SEED_STATIONS.map(([name, u], i) =>
        db.prepare("INSERT INTO stations (id, name, url, favicon, pos) VALUES (?, ?, ?, NULL, ?)")
          .bind(uid(), name, u, i)
      ),
      setStateStmt(db, "seeded", "1"),
    ]);
  }
  schemaReady = true;
}

async function getState(db, k) {
  const row = await db.prepare("SELECT v FROM state WHERE k = ?").bind(k).first();
  return row ? row.v : null;
}

function setStateStmt(db, k, v) {
  return db.prepare("INSERT INTO state (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
    .bind(k, v == null ? null : String(v));
}

async function allState(db) {
  const { results } = await db.prepare("SELECT k, v FROM state").all();
  const s = Object.fromEntries(results.map((r) => [r.k, r.v]));
  return {
    now: s.now ? JSON.parse(s.now) : null,
    radio: s.radio || null,
    volume: s.volume != null ? Number(s.volume) : 60,
    paused: s.paused === "1",
    player: s.player ? JSON.parse(s.player) : null,
    history: s.history ? JSON.parse(s.history) : [],
  };
}

const HISTORY_LEN = 5;

// Record a finished/skipped track in "recently played" (newest first, last 5).
function historyStmt(db, history, track, skipped) {
  const entry = {
    hid: uid(), src: track.src, title: track.title, artist: track.artist || "",
    thumb: track.thumb || null, added_by: track.added_by || "", skipped: !!skipped, at: Date.now(),
  };
  return setStateStmt(db, "history", JSON.stringify([entry, ...history].slice(0, HISTORY_LEN)));
}

// ---------- auth ----------

function checkRoomPin(request, env) {
  if (!env.ROOM_PIN) return;
  if ((request.headers.get("x-pin") || "") !== String(env.ROOM_PIN)) {
    throw new HttpError(401, "Enter the room PIN to use the jukebox.");
  }
}

function checkPlayer(request, env, url) {
  const auth = request.headers.get("authorization") || "";
  const qtoken = url ? url.searchParams.get("token") : null;
  const ok = env.PLAYER_TOKEN && (auth === `Bearer ${env.PLAYER_TOKEN}` || qtoken === env.PLAYER_TOKEN);
  if (!ok) {
    throw new HttpError(401, "Player token missing or wrong.");
  }
}

// ---------- routing ----------

async function route(request, env, url) {
  const db = env.DB;
  const path = url.pathname;
  const method = request.method;

  if (path === "/api/player/poll" && method === "POST") {
    checkPlayer(request, env);
    return json(await playerPoll(db, await body(request)));
  }

  // Browser player: turn "some song name" into a YouTube video id.
  if (path === "/api/player/resolve" && method === "GET") {
    checkPlayer(request, env);
    return json(await resolveSearch(url.searchParams.get("q") || ""));
  }

  // Browser player: relay a station's stream over HTTPS, so http:// streams
  // aren't blocked as mixed content and HLS streams don't hit CORS limits.
  // Only stations in the list (and files on the same streaming host) can be relayed.
  let rm;
  if ((rm = path.match(/^\/api\/player\/radio\/([\w-]+)$/)) && method === "GET") {
    checkPlayer(request, env, url);
    const st = await db.prepare("SELECT url FROM stations WHERE id = ?").bind(rm[1]).first();
    if (!st) throw new HttpError(404, "Station not found.");
    let target = st.url;
    const part = url.searchParams.get("u");
    if (part) {
      const base = new URL(st.url).hostname.split(".").slice(1).join(".");
      const host = new URL(part).hostname;
      if (!base.includes(".") || !(host === base || host.endsWith("." + base))) {
        throw new HttpError(403, "That file isn't on this station's streaming server.");
      }
      target = part;
    }
    return relayStream(target, rm[1], url.searchParams.get("token") || "");
  }

  checkRoomPin(request, env);
  const client = (request.headers.get("x-client") || "").slice(0, 40);
  const skipNeeded = Math.max(1, Number(env.SKIP_VOTES || 2));

  if (path === "/api/state" && method === "GET") {
    return json(await publicState(db, skipNeeded));
  }

  if (path === "/api/add" && method === "POST") {
    const b = await body(request);
    const name = String(b.name || "Someone").trim().slice(0, 24) || "Someone";
    const input = String(b.input || "").trim();

    const listId = playlistIdFrom(input) || (b.wholeList ? playlistIdFrom(input, true) : null);
    if (listId) {
      const pl = await fetchPlaylist(listId);
      let items = pl.items.slice(0, PLAYLIST_MAX);
      if (b.shuffle) items = shuffle(items);
      const { maxpos } = await db.prepare("SELECT MAX(pos) AS maxpos FROM queue").first();
      const start = (maxpos ?? 0) + 1;
      const now = Date.now();
      await db.batch(items.map((it, i) =>
        db.prepare(`INSERT INTO queue (id, src, title, artist, thumb, needs_title, added_by, added_client, added_at, pos)
          VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`)
          .bind(uid(), `https://www.youtube.com/watch?v=${it.id}`, it.title, it.artist,
            `https://i.ytimg.com/vi/${it.id}/mqdefault.jpg`, name, client, now + i, start + i)
      ));
      return json({
        ok: true, playlist: true, count: items.length, title: pl.title,
        truncated: pl.items.length > PLAYLIST_MAX || pl.partial,
      });
    }

    const item = await resolveInput(input);
    const { maxpos } = await db.prepare("SELECT MAX(pos) AS maxpos FROM queue").first();
    await db.prepare(`INSERT INTO queue (id, src, title, artist, thumb, needs_title, added_by, added_client, added_at, pos)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(uid(), item.src, item.title, item.artist, item.thumb, item.needsTitle ? 1 : 0,
        name, client, Date.now(), (maxpos ?? 0) + 1)
      .run();
    return json({ ok: true, title: item.title });
  }

  let m;
  if ((m = path.match(/^\/api\/queue\/([\w-]+)\/next$/)) && method === "POST") {
    const { minpos } = await db.prepare("SELECT MIN(pos) AS minpos FROM queue").first();
    await db.prepare("UPDATE queue SET pos = ? WHERE id = ?").bind((minpos ?? 0) - 1, m[1]).run();
    return json({ ok: true });
  }

  if ((m = path.match(/^\/api\/queue\/([\w-]+)$/)) && method === "DELETE") {
    await db.prepare("DELETE FROM queue WHERE id = ?").bind(m[1]).run();
    return json({ ok: true });
  }

  if (path === "/api/skip" && method === "POST") {
    const s = await allState(db);
    if (!s.now) throw new HttpError(409, "Nothing from the queue is playing.");
    const votes = new Set(s.now.votes || []);
    votes.add(client || uid());
    const ownTrack = client && s.now.added_client === client;
    if (ownTrack || votes.size >= skipNeeded) {
      await db.batch([setStateStmt(db, "now", null), historyStmt(db, s.history, s.now, true)]);
      return json({ skipped: true });
    }
    s.now.votes = [...votes];
    await setStateStmt(db, "now", JSON.stringify(s.now)).run();
    return json({ skipped: false, votes: votes.size, needed: skipNeeded });
  }

  if ((m = path.match(/^\/api\/history\/([\w-]+)\/again$/)) && method === "POST") {
    const s = await allState(db);
    const h = s.history.find((x) => x.hid === m[1]);
    if (!h) throw new HttpError(404, "That song isn't in recently played any more.");
    const b = await body(request);
    const name = String(b.name || "Someone").trim().slice(0, 24) || "Someone";
    const { maxpos } = await db.prepare("SELECT MAX(pos) AS maxpos FROM queue").first();
    await db.prepare(`INSERT INTO queue (id, src, title, artist, thumb, needs_title, added_by, added_client, added_at, pos)
      VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`)
      .bind(uid(), h.src, h.title, h.artist, h.thumb, name, client, Date.now(), (maxpos ?? 0) + 1)
      .run();
    return json({ ok: true, title: h.title });
  }

  if (path === "/api/pause" && method === "POST") {
    const b = await body(request);
    await setStateStmt(db, "paused", b.paused ? "1" : "0").run();
    return json({ ok: true });
  }

  if (path === "/api/volume" && method === "POST") {
    const b = await body(request);
    const v = Math.max(0, Math.min(100, Math.round(Number(b.volume))));
    if (Number.isNaN(v)) throw new HttpError(400, "Volume must be a number from 0 to 100.");
    await setStateStmt(db, "volume", v).run();
    return json({ ok: true, volume: v });
  }

  if (path === "/api/radio" && method === "POST") {
    const b = await body(request);
    if (b.id) {
      const st = await db.prepare("SELECT id FROM stations WHERE id = ?").bind(b.id).first();
      if (!st) throw new HttpError(404, "That station isn't in the list any more.");
    }
    await setStateStmt(db, "radio", b.id || null).run();
    return json({ ok: true });
  }

  if (path === "/api/stations" && method === "POST") {
    const b = await body(request);
    const name = String(b.name || "").trim().slice(0, 60);
    const u = String(b.url || "").trim();
    if (!name || !/^https?:\/\//i.test(u)) throw new HttpError(400, "A station needs a name and a stream link.");
    const { maxpos } = await db.prepare("SELECT MAX(pos) AS maxpos FROM stations").first();
    const id = uid();
    await db.prepare("INSERT INTO stations (id, name, url, favicon, pos) VALUES (?, ?, ?, ?, ?)")
      .bind(id, name, u, b.favicon || null, (maxpos ?? 0) + 1).run();
    return json({ ok: true, id });
  }

  if ((m = path.match(/^\/api\/stations\/([\w-]+)$/)) && method === "DELETE") {
    const radio = await getState(db, "radio");
    const stmts = [db.prepare("DELETE FROM stations WHERE id = ?").bind(m[1])];
    if (radio === m[1]) stmts.push(setStateStmt(db, "radio", null));
    await db.batch(stmts);
    return json({ ok: true });
  }

  if (path === "/api/stations/search" && method === "GET") {
    return json(await searchStations(url.searchParams.get("q") || ""));
  }

  throw new HttpError(404, "Unknown API route.");
}

// ---------- state for the page ----------

async function publicState(db, skipNeeded) {
  const s = await allState(db);
  const [{ results: queue }, { results: stations }] = await Promise.all([
    db.prepare("SELECT id, title, artist, thumb, added_by, added_client FROM queue ORDER BY pos, added_at").all(),
    db.prepare("SELECT id, name, url, favicon FROM stations ORDER BY pos").all(),
  ]);
  const p = s.player;
  const online = !!p && Date.now() - p.seen < PLAYER_ONLINE_MS;
  const radioStation = s.radio ? stations.find((x) => x.id === s.radio) || null : null;
  let playing = null;
  if (s.now) {
    playing = {
      kind: "track", id: s.now.id, title: s.now.title, artist: s.now.artist, thumb: s.now.thumb,
      added_by: s.now.added_by, added_client: s.now.added_client,
      votes: (s.now.votes || []).length, voters: s.now.votes || [],
    };
  } else if (radioStation) {
    playing = { kind: "radio", id: radioStation.id, title: radioStation.name, thumb: radioStation.favicon };
  }
  const reportedKey = p ? p.key : "";
  const expectedKey = playing ? (playing.kind === "track" ? "t:" : "r:") + playing.id : "";
  return {
    playing,
    queue,
    stations,
    radio: s.radio,
    history: s.history.map(({ src, ...rest }) => rest),
    volume: s.volume,
    paused: s.paused,
    skipNeeded,
    player: {
      online,
      pos: online && reportedKey === expectedKey ? p.pos : null,
      dur: online && reportedKey === expectedKey ? p.dur : null,
      loading: online && reportedKey !== expectedKey,
    },
    serverTime: Date.now(),
  };
}

// ---------- the Pi's poll ----------

async function playerPoll(db, b) {
  const s = await allState(db);
  const key = String(b.key || "");
  const stmts = [];
  let now = s.now ? structuredClone(s.now) : null;

  if (now && key === "t:" + now.id) {
    if (b.finished) {
      stmts.push(historyStmt(db, s.history, now, false));
      now = null;
    } else if (now.needs_title && (b.title || b.ytid)) {
      if (b.title) now.title = String(b.title).slice(0, 200);
      if (b.artist) now.artist = cleanArtist(String(b.artist));
      if (b.ytid) now.thumb = `https://i.ytimg.com/vi/${b.ytid}/mqdefault.jpg`;
      now.needs_title = false;
    }
  }

  if (!now) {
    const next = await db.prepare("SELECT * FROM queue ORDER BY pos, added_at LIMIT 1").first();
    if (next) {
      now = { ...next, needs_title: !!next.needs_title, votes: [], started_at: Date.now() };
      stmts.push(db.prepare("DELETE FROM queue WHERE id = ?").bind(next.id));
    }
  }

  if (JSON.stringify(now) !== JSON.stringify(s.now)) {
    stmts.push(setStateStmt(db, "now", now ? JSON.stringify(now) : null));
  }

  stmts.push(setStateStmt(db, "player", JSON.stringify({
    seen: Date.now(),
    key,
    pos: Number.isFinite(b.pos) ? b.pos : null,
    dur: Number.isFinite(b.dur) ? b.dur : null,
  })));

  let want = { key: "", src: null, kind: null };
  if (now) {
    want = { key: "t:" + now.id, src: now.src, kind: "track" };
  } else if (s.radio) {
    const st = await db.prepare("SELECT id, url, name FROM stations WHERE id = ?").bind(s.radio).first();
    if (st) want = { key: "r:" + st.id, src: st.url, kind: "radio", name: st.name };
  }

  await db.batch(stmts);
  return { ...want, volume: s.volume, paused: s.paused };
}

// ---------- turning what people paste into something playable ----------

function youtubeId(u) {
  const host = u.hostname.replace(/^www\./, "");
  if (host === "youtu.be") return u.pathname.slice(1).split("/")[0] || null;
  if (/(^|\.)youtube\.com$/.test(host) || host === "youtube-nocookie.com") {
    if (u.searchParams.get("v")) return u.searchParams.get("v");
    const m = u.pathname.match(/^\/(shorts|live|embed|v)\/([\w-]{6,})/);
    if (m) return m[2];
  }
  return null;
}

function cleanArtist(a) {
  return a.replace(/\s*-\s*Topic$/i, "").replace(/VEVO$/i, "").trim().slice(0, 120);
}

async function resolveInput(raw) {
  const input = raw.trim();
  if (!input) throw new HttpError(400, "Paste a YouTube link or type a song name.");
  if (input.length > 500) throw new HttpError(400, "That's too long. Paste just the link.");

  if (/^https?:\/\//i.test(input)) {
    let u;
    try {
      u = new URL(input);
    } catch {
      throw new HttpError(400, "That link doesn't look right. Copy it again from YouTube.");
    }
    const id = youtubeId(u);
    if (!id && u.searchParams.get("list") && /youtube\.com$/.test(u.hostname)) {
      throw new HttpError(400, "That playlist link didn't work. Copy it again from YouTube's Share button.");
    }
    if (id) {
      const watch = `https://www.youtube.com/watch?v=${id}`;
      const item = { src: watch, title: "YouTube video", artist: "", thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`, needsTitle: true };
      try {
        const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(watch)}`);
        if (r.ok) {
          const o = await r.json();
          item.title = o.title || item.title;
          item.artist = cleanArtist(o.author_name || "");
          item.needsTitle = false;
        } else if (r.status === 404 || r.status === 400) {
          throw new HttpError(400, "YouTube says that video doesn't exist. Check the link.");
        }
      } catch (e) {
        if (e instanceof HttpError) throw e;
      }
      return item;
    }
    // Any other link: let yt-dlp on the Pi deal with it.
    return { src: u.toString(), title: u.hostname.replace(/^www\./, "") + u.pathname, artist: "", thumb: null, needsTitle: true };
  }

  // Plain text: play the top YouTube result.
  return { src: `ytsearch1:${input}`, title: input, artist: "Top YouTube result", thumb: null, needsTitle: true };
}

// ---------- YouTube playlists ----------

const PLAYLIST_MAX = 100;

// A link counts as a playlist when it's a /playlist page, or a link with a list
// but no single video in it. (A watch?v=...&list=... link still adds just that song.)
function playlistIdFrom(input, evenWithVideo = false) {
  if (!/^https?:\/\//i.test(input)) return null;
  let u;
  try { u = new URL(input); } catch { return null; }
  if (!/(^|\.)youtube\.com$/.test(u.hostname)) return null;
  const list = u.searchParams.get("list");
  if (!list || !/^[\w-]{10,}$/.test(list)) return null;
  if (evenWithVideo || u.pathname === "/playlist" || !u.searchParams.get("v")) return list;
  return null;
}

function shuffle(a) {
  a = a.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const YT_HEADERS = {
  "accept-language": "en-AU,en;q=0.9",
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
  cookie: "SOCS=CAI; CONSENT=YES+",
};

async function fetchPlaylist(listId) {
  if (/^(UL|LL|WL)/.test(listId) || listId === "LM") {
    throw new HttpError(400, "That's one of your private lists (Liked videos, Watch later), which can't be read. Copy the songs into a public or unlisted playlist first.");
  }
  const isMix = listId.startsWith("RD");
  const seed = isMix && /^RD[\w-]{11}$/.test(listId) ? listId.slice(2) : null;
  const tried = [];

  // 1) YouTube's own JSON API (what youtube.com itself calls). Most reliable.
  try {
    const data = isMix
      ? await innertube("next", { playlistId: listId, ...(seed ? { videoId: seed } : {}) })
      : await innertube("browse", { browseId: "VL" + listId });
    const parsed = isMix ? walkMix(data) : walkPlaylist(data);
    if (parsed.items.length) return parsed;
    tried.push("api: no songs");
  } catch (e) { tried.push("api: " + e.message); }

  // 2) The web page, reading the data embedded in it.
  try {
    const url = isMix
      ? `https://www.youtube.com/watch?${seed ? `v=${seed}&` : ""}list=${encodeURIComponent(listId)}&hl=en`
      : `https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}&hl=en`;
    const r = await fetch(url, { headers: YT_HEADERS });
    if (r.ok) {
      const data = initialData(await r.text());
      const parsed = data ? (isMix ? walkMix(data) : walkPlaylist(data)) : { items: [] };
      if (parsed.items.length) return parsed;
      tried.push(data ? "page: no songs" : "page: no data");
    } else tried.push("page: HTTP " + r.status);
  } catch (e) { tried.push("page: " + e.message); }

  // 3) Playlists only: the official feed (first 15 songs).
  if (!isMix) {
    try {
      const r = await fetch(`https://www.youtube.com/feeds/videos.xml?playlist_id=${encodeURIComponent(listId)}`, { headers: YT_HEADERS });
      if (r.ok) {
        const parsed = parsePlaylistFeed(await r.text());
        if (parsed.items.length) return { ...parsed, partial: true };
        tried.push("feed: no songs");
      } else tried.push("feed: HTTP " + r.status);
    } catch (e) { tried.push("feed: " + e.message); }
  }

  console.log("playlist read failed", listId, tried.join(" | "));
  throw new HttpError(404, (isMix
    ? "Couldn't read that mix."
    : "Couldn't read that playlist. Check it's Public or Unlisted, not Private.") + ` (${tried.join("; ")})`);
}

async function innertube(endpoint, payload) {
  const r = await fetch(`https://www.youtube.com/youtubei/v1/${endpoint}?prettyPrint=false`, {
    method: "POST",
    headers: {
      ...YT_HEADERS,
      "content-type": "application/json",
      origin: "https://www.youtube.com",
      "x-youtube-client-name": "1",
      "x-youtube-client-version": "2.20251201.01.00",
    },
    body: JSON.stringify({
      context: { client: { clientName: "WEB", clientVersion: "2.20251201.01.00", hl: "en", gl: "AU" } },
      ...payload,
    }),
  });
  if (!r.ok) throw new Error("HTTP " + r.status);
  return r.json();
}

function initialData(html) {
  const m = html.match(/ytInitialData"?\]?\s*=\s*(\{.+?\});\s*(?:var |window|<\/script>)/s);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

const ytText = (t) => (t && (t.simpleText || t.content || (t.runs || []).map((r) => r.text).join(""))) || "";

// Mix: songs are playlistPanelVideoRenderer entries.
function walkMix(data) {
  const items = [];
  const seen = new Set();
  let title = "";
  (function walk(o) {
    if (!o || typeof o !== "object") return;
    if (Array.isArray(o)) { for (const x of o) walk(x); return; }
    const v = o.playlistPanelVideoRenderer;
    if (v && v.videoId && !seen.has(v.videoId)) {
      seen.add(v.videoId);
      items.push({ id: v.videoId, title: ytText(v.title) || "YouTube video", artist: cleanArtist(ytText(v.shortBylineText) || ytText(v.longBylineText)) });
    }
    if (!title && o.playlist && typeof o.playlist.title === "string") title = o.playlist.title;
    for (const k in o) walk(o[k]);
  })(data);
  return { title, items };
}

// Normal playlist: songs are playlistVideoRenderer entries.
function walkPlaylist(data) {
  const items = [];
  const seen = new Set();
  let title = "";
  (function walk(o) {
    if (!o || typeof o !== "object") return;
    if (Array.isArray(o)) { for (const x of o) walk(x); return; }
    const v = o.playlistVideoRenderer;
    if (v && v.videoId && !seen.has(v.videoId) && v.isPlayable !== false) {
      seen.add(v.videoId);
      items.push({ id: v.videoId, title: ytText(v.title) || "YouTube video", artist: cleanArtist(ytText(v.shortBylineText)) });
    }
    if (!title && o.playlistMetadataRenderer) title = o.playlistMetadataRenderer.title || "";
    if (!title && o.playlistHeaderRenderer) title = ytText(o.playlistHeaderRenderer.title);
    if (!title && o.pageHeaderViewModel && o.pageHeaderViewModel.title) title = ytText(o.pageHeaderViewModel.title.dynamicTextViewModel?.text);
    for (const k in o) walk(o[k]);
  })(data);
  return { title, items };
}

function parsePlaylistFeed(xml) {
  const unesc = (s) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  const title = unesc((xml.match(/<title>([^<]*)<\/title>/) || [])[1] || "");
  const items = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, e]) => ({
    id: (e.match(/<yt:videoId>([\w-]{11})<\/yt:videoId>/) || [])[1],
    title: unesc((e.match(/<title>([^<]*)<\/title>/) || [])[1] || "YouTube video"),
    artist: cleanArtist(unesc((e.match(/<name>([^<]*)<\/name>/) || [])[1] || "")),
  })).filter((x) => x.id);
  return { title, items };
}

// ---------- stream relay for the browser player ----------

function isPlaylist(u, type) {
  return /\.m3u8(\?|$)/i.test(u) || /mpegurl/i.test(type || "");
}

async function relayStream(target, sid, token) {
  const upstream = await fetch(target, { headers: { "user-agent": "upstairs-jukebox/1.0", "icy-metadata": "0" } });
  if (!upstream.ok || !upstream.body) throw new HttpError(502, "The station's stream isn't answering.");
  const type = upstream.headers.get("content-type") || "";
  if (isPlaylist(upstream.url || target, type)) {
    // Point every segment / sub-playlist back through this relay.
    const base = upstream.url || target;
    const text = await upstream.text();
    const out = text.split(/\r?\n/).map((line) => {
      const t = line.trim();
      if (!t || t.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/g, (_, u) =>
          `URI="/api/player/radio/${sid}?token=${encodeURIComponent(token)}&u=${encodeURIComponent(new URL(u, base).toString())}"`);
      }
      return `/api/player/radio/${sid}?token=${encodeURIComponent(token)}&u=${encodeURIComponent(new URL(t, base).toString())}`;
    }).join("\n");
    return new Response(out, { headers: { "content-type": "application/vnd.apple.mpegurl", "cache-control": "no-store" } });
  }
  return new Response(upstream.body, {
    headers: { "content-type": type || "audio/mpeg", "cache-control": "no-store" },
  });
}

// ---------- search for the browser player ----------

async function resolveSearch(q) {
  q = q.replace(/^ytsearch\d*:/, "").trim();
  if (!q) throw new HttpError(400, "Nothing to search for.");
  const r = await fetch(`https://www.youtube.com/results?search_query=${encodeURIComponent(q)}&hl=en`, {
    headers: { "accept-language": "en-AU,en;q=0.9", "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36" },
  });
  if (!r.ok) throw new HttpError(502, "YouTube search didn't answer.");
  const html = await r.text();
  const m = html.match(/"videoRenderer":\{"videoId":"([\w-]{11})"/) || html.match(/"videoId":"([\w-]{11})"/);
  if (!m) throw new HttpError(404, "No YouTube result for that.");
  const id = m[1];
  let title = q, artist = "";
  try {
    const o = await (await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent("https://www.youtube.com/watch?v=" + id)}`)).json();
    title = o.title || title;
    artist = cleanArtist(o.author_name || "");
  } catch {}
  return { id, title, artist };
}

// ---------- station finder (radio-browser.info) ----------

async function searchStations(q) {
  q = q.trim();
  if (q.length < 2) return { results: [] };
  const base = "https://de1.api.radio-browser.info/json/stations/search";
  const run = async (extra) => {
    const params = new URLSearchParams({ name: q, hidebroken: "true", order: "clickcount", reverse: "true", limit: "12", ...extra });
    const r = await fetch(`${base}?${params}`, { headers: { "user-agent": "upstairs-jukebox/1.0" } });
    if (!r.ok) throw new HttpError(502, "The station directory isn't answering. Try again in a minute.");
    return r.json();
  };
  let rows = await run({ countrycode: "AU" });
  if (rows.length === 0) rows = await run({});
  return {
    results: rows
      .filter((r) => r.url_resolved)
      .map((r) => ({
        name: r.name.trim(),
        url: r.url_resolved,
        favicon: r.favicon && r.favicon.startsWith("https://") ? r.favicon : null,
        where: [r.state, r.country].filter(Boolean).join(", "),
        bitrate: r.bitrate || null,
      })),
  };
}
