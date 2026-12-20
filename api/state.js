// Shared storage for the pool. CommonJS for maximum compatibility with
// Vercel's zero-config function runtime. No npm packages.

const URL_BASE = process.env.KV_REST_API_URL || process.env.kv_KV_REST_API_URL ||
                 process.env.UPSTASH_REDIS_REST_URL || process.env.KV_URL;
const TOKEN = process.env.KV_REST_API_TOKEN || process.env.kv_KV_REST_API_TOKEN ||
              process.env.UPSTASH_REDIS_REST_TOKEN;
const KEY = "pool:state";

async function redis(command) {
  const r = await fetch(URL_BASE, {
    method: "POST",
    headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify(command),
  });
  if (!r.ok) throw new Error("redis " + r.status);
  return r.json();
}

// Look up a game's spread from ESPN's odds service. Unlike the scoreboard, this
// keeps the line after the game is over, so finished games can still be graded.
async function oddsFor(eventId) {
  const u = "https://sports.core.api.espn.com/v2/sports/football/leagues/nfl/events/" +
    eventId + "/competitions/" + eventId + "/odds";
  const r = await fetch(u);
  if (!r.ok) return null;
  const d = await r.json();
  const items = (d && d.items) || [];
  for (const o of items) {
    const det = String(o.details || "").trim();
    let m = /^([A-Z]{2,4})\s+-\s*([0-9]+(?:\.[0-9]+)?)$/.exec(det);
    if (m) return { fav: m[1], line: parseFloat(m[2]), details: det };
    if (/^(EVEN|PK|PICK)$/i.test(det)) return { fav: null, line: 0, pickem: true, details: det };
  }
  return null;
}

// Every write reads the whole blob, changes one spot, and writes it back. Without
// a lock, two phones saving at the same moment can wipe out each other's change.
async function withLock(fn) {
  const token = String(Math.random()).slice(2);
  const until = Date.now() + 6000;
  while (Date.now() < until) {
    const got = await redis(["SET", KEY + ":lock", token, "NX", "PX", "3000"]);
    if (got.result === "OK") {
      try { return await fn(); }
      finally {
        const cur = await redis(["GET", KEY + ":lock"]);
        if (cur.result === token) await redis(["DEL", KEY + ":lock"]);
      }
    }
    await new Promise(function(r){ setTimeout(r, 40 + Math.random() * 60); });
  }
  throw new Error("busy, try again");
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  const q = (req.query) || {};

  // Raw export: /api/state?csv=omw  (or chandni). One row per player per game,
  // straight from the database, points computed the same way the app does.
  if (req.method === "GET" && q.csv) {
    try {
      const out = await redis(["GET", KEY]);
      const state = out.result ? JSON.parse(out.result) : {};
      const L = ((state.lg || {})[String(q.csv)]) || {};
      const results = L.res || {}, picks = L.picks || {}, mlock = L.mlock || {};
      const weeks = Object.keys(Object.assign({}, results, picks)).sort(function(a, b){
        return (parseInt(a.slice(1), 10) || 0) - (parseInt(b.slice(1), 10) || 0);
      });
      const esc = function(v){ v = v == null ? "" : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
      const rows = [["week","game_id","away","home","away_score","home_score","favorite","spread","covered","player","pick","mortal_lock","points"]];
      weeks.forEach(function(wk){
        const r = results[wk] || {}, pk = picks[wk] || {}, ml = mlock[wk] || {};
        const gids = Object.keys(r);
        Object.keys(pk).forEach(function(p){ Object.keys(pk[p] || {}).forEach(function(g){ if (gids.indexOf(g) < 0) gids.push(g); }); });
        gids.sort();
        gids.forEach(function(gid){
          const g = r[gid] || {};
          Object.keys(pk).sort().forEach(function(p){
            const pick = (pk[p] || {})[gid];
            if (!pick) return;
            const lock = ml[p] === gid;
            let pts = "";
            if (g.ats) pts = g.ats === "PUSH" ? 0 : (g.ats === pick ? (lock ? 2 : 1) : 0);
            rows.push([wk, gid, g.away, g.home, g.as, g.hs, g.fav, g.line, g.ats, p, pick, lock ? "yes" : "", pts]);
          });
        });
      });
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", "attachment; filename=" + String(q.csv).replace(/[^a-z]/gi, "") + "-picks.csv");
      return res.status(200).send(rows.map(function(r){ return r.map(esc).join(","); }).join("\n"));
    } catch (e) {
      return res.status(200).json({ ok: false, reason: String((e && e.message) || e) });
    }
  }

  if (req.method === "GET" && q.odds) {
    try {
      const id = String(q.odds).replace(/[^0-9]/g, "");
      const o = id ? await oddsFor(id) : null;
      return res.status(200).json({ ok: true, odds: o });
    } catch (e) {
      return res.status(200).json({ ok: false, reason: String((e && e.message) || e) });
    }
  }

  if (!URL_BASE || !TOKEN) {
    return res.status(200).json({
      ok: false,
      reason: "Database not connected. Add the Redis store, then redeploy.",
      sawUrl: !!URL_BASE, sawToken: !!TOKEN,
    });
  }

  try {
    if (req.method === "GET") {
      const out = await redis(["GET", KEY]);
      let state = out.result ? JSON.parse(out.result) : {};
      let dirty = false;

      // the old single league build kept chandni at the root
      if (!state.lg && (state.picks || state.surv || state.pin)) {
        state = { lg: { chandni: state } };
        dirty = true;
      }
      if (!state.lg) { state.lg = {}; dirty = true; }

      // the standalone OMW build wrote to its own key: pull it in once
      if (!state.lg.omw) {
        try {
          const old = await redis(["GET", "omw:state"]);
          if (old.result) {
            const parsed = JSON.parse(old.result);
            if (parsed && (parsed.picks || parsed.surv || parsed.pin)) {
              state.lg.omw = parsed;
              dirty = true;
            }
          }
        } catch (e) { /* nothing to bring over */ }
      }

      if (dirty) await redis(["SET", KEY, JSON.stringify(state)]);
      return res.status(200).json({ ok: true, state: state });
    }

    if (req.method === "POST") {
      let body = req.body;
      if (typeof body === "string") body = JSON.parse(body);
      if (!body) {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      }
      // one write, or a batch of them applied together under one lock
      const ops = Array.isArray(body.ops) ? body.ops : [{ path: body.path, value: body.value }];
      if (!ops.length || ops.some(function(o){ return !o || !o.path; })) return res.status(400).json({ ok: false, reason: "no path" });
      if (ops.length > 400) return res.status(400).json({ ok: false, reason: "too many" });

      return await withLock(async function(){
      const current = await redis(["GET", KEY]);
      const state = current.result ? JSON.parse(current.result) : {};
      ops.forEach(function(o){
        const parts = String(o.path).split(".");
        let node = state;
        for (let i = 0; i < parts.length - 1; i++) {
          if (typeof node[parts[i]] !== "object" || node[parts[i]] === null) node[parts[i]] = {};
          node = node[parts[i]];
        }
        if (o.value === null) delete node[parts[parts.length - 1]];
        else node[parts[parts.length - 1]] = o.value;
      });

      await redis(["SET", KEY, JSON.stringify(state)]);
      return res.status(200).json({ ok: true, state });
      });
    }

    return res.status(405).json({ ok: false, reason: "bad method" });
  } catch (e) {
    return res.status(200).json({ ok: false, reason: String((e && e.message) || e) });
  }
};
