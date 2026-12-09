// Jeu de piste TropiTaffs : des énigmes cachées sur le site, le premier joueur qui résout la dernière gagne.
// Les énigmes et les réponses ne sont PAS dans ce fichier (le dépôt est public) : l'équipe les envoie
// une fois avec l'action "setup", elles sont gardées dans Redis ("hunt:cfg").
// Redis : "hunt:cfg" (énigmes), "hunt:prog" (avancée de chaque joueur), "hunt:win" (gagnant), "hunt:rl:<id>" (anti-spam).
const { ADMINS, redis, BANNED, BAN_MSG } = require("./_team.js");

const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const norm = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
const fmt = (n) => n.toLocaleString("fr-FR").replace(/ | /g, " ") + " $";
const getJSON = async (k) => { const v = await redis(["GET", k]); try { return v ? JSON.parse(v) : null; } catch { return null; } };
const parse = (h) => { const o = {}; for (let i = 0; i + 1 < (h || []).length; i += 2) { try { o[h[i]] = JSON.parse(h[i + 1]); } catch {} } return o; };

async function announce(payload) {
  const hook = (process.env.WEBHOOK_URL || "").trim();
  if (!hook) return;
  await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "TropiTaffs Jeu de piste", allowed_mentions: { parse: [], users: payload.users || [] }, content: payload.content }) }).catch(() => {});
}

module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ error: "Méthode non autorisée" });
  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
  body = body || {};
  const action = str(body.action, 10) || "state";

  let user = null;
  const token = str(body.token, 200);
  if (token) {
    try {
      const r = await fetch("https://discord.com/api/users/@me", { headers: { Authorization: "Bearer " + token } });
      if (r.ok) user = await r.json();
      else if (action !== "state") return res.status(401).json({ error: "Ta connexion Discord a expiré, reconnecte-toi." });
    } catch { if (action !== "state") return res.status(502).json({ error: "Discord ne répond pas, réessaie." }); }
  }
  if (action !== "state" && !user) return res.status(401).json({ error: "Connecte-toi avec Discord pour jouer." });
  const isAdmin = !!user && ADMINS.includes(user.id);

  try {
    const [cfg, win] = await Promise.all([getJSON("hunt:cfg"), getJSON("hunt:win")]);
    const steps = (cfg && cfg.steps) || [];
    const N = steps.length;
    const on = !!(cfg && cfg.on && N);
    const prize = (cfg && cfg.prize) || 5000;
    const me = async () => (user ? getJSON0(await redis(["HGET", "hunt:prog", user.id])) : null);
    const view = (p) => {
      if (!p) return null;
      if (p.step >= N) return { step: N, total: N, done: true, mc: p.mc };
      return { step: p.step, total: N, clue: steps[p.step].q, mc: p.mc };
    };

    // ---------- Équipe ----------
    if (action === "setup" || action === "stop" || action === "reset") {
      if (!isAdmin) return res.status(403).json({ error: "Réservé à l'équipe." });
      if (action === "setup") {
        const s = Array.isArray(body.steps) ? body.steps : [];
        const clean = s.map((x) => ({ q: str(x && x.q, 600), a: (Array.isArray(x && x.a) ? x.a : []).map(norm).filter(Boolean) })).filter((x) => x.q && x.a.length);
        if (!clean.length) return res.status(400).json({ error: "Aucune énigme valide." });
        // Pages cachées (/noel/<slug>) : visibles seulement à partir d'une certaine énigme
        const pages = {};
        for (const [k, v] of Object.entries(body.pages || {})) {
          const slug = str(k, 40).toLowerCase();
          if (/^[a-z0-9-]+$/.test(slug) && v) pages[slug] = { step: Math.max(0, Math.floor(+v.step || 0)), title: str(v.title, 120), html: str(v.html, 20000) };
        }
        await redis(["SET", "hunt:cfg", JSON.stringify({ on: true, prize: Math.max(1, Math.floor(+body.prize || 5000)), steps: clean, pages, start: Date.now() })]);
        return res.json({ ok: true, steps: clean.length });
      }
      if (action === "stop") { if (cfg) await redis(["SET", "hunt:cfg", JSON.stringify({ ...cfg, on: false })]); return res.json({ ok: true }); }
      await redis(["DEL", "hunt:prog", "hunt:win"]);
      return res.json({ ok: true });
    }

    // ---------- État ----------
    if (action === "state") {
      const out = { on: on && !win, prize, total: N, winner: win ? { name: win.name, mc: win.mc, at: win.at } : null, me: null, isAdmin };
      const all = parse(await redis(["HGETALL", "hunt:prog"]));
      out.players = Object.keys(all).filter((id) => !ADMINS.includes(id)).length;
      if (user) out.me = view(all[user.id]) ;
      if (isAdmin) out.board = Object.entries(all).filter(([id]) => !ADMINS.includes(id)).map(([id, p]) => ({ id, name: p.name, mc: p.mc, step: p.step, t: p.t })).sort((a, b) => b.step - a.step || a.t - b.t);
      return res.json(out);
    }

    // ---------- Page cachée ----------
    if (action === "page") {
      const pg = cfg && cfg.pages && cfg.pages[str(body.slug, 40).toLowerCase()];
      if (!pg) return res.status(404).json({ error: "Il n'y a rien ici… que de la neige." });
      const p = isAdmin ? null : await me();
      if (!isAdmin && !(p && p.step >= pg.step)) return res.status(403).json({ error: "Ce chemin est encore enneigé. Résous d'abord les énigmes précédentes." });
      return res.json({ title: pg.title, html: pg.html });
    }

    if (!on) return res.status(400).json({ error: "Il n'y a pas de jeu de piste en cours." });
    if (win) return res.status(400).json({ error: `Trop tard, le trésor a déjà été trouvé par ${win.mc}.` });
    if (BANNED.includes(user.id)) return res.status(403).json({ error: BAN_MSG });
    // L'équipe peut tester le jeu, mais sa victoire ne compte pas
    if (action === "restart") { await redis(["HDEL", "hunt:prog", user.id]); return res.json({ ok: true }); }

    // ---------- Commencer ----------
    if (action === "start") {
      const mc = str(body.mc, 16);
      if (!/^[A-Za-z0-9_]{3,16}$/.test(mc)) return res.status(400).json({ error: "Indique ton pseudo Tropimon (en jeu) pour qu'on puisse te payer." });
      let p = await me();
      if (!p) p = { step: 0, mc, name: user.global_name || user.username, t: Date.now() };
      else p.mc = mc;
      await redis(["HSET", "hunt:prog", user.id, JSON.stringify(p)]);
      return res.json({ me: view(p) });
    }

    // ---------- Répondre ----------
    if (action === "answer") {
      const p = await me();
      if (!p) return res.status(400).json({ error: "Trouve d'abord l'entrée du jeu de piste." });
      if (p.step >= N) return res.json({ me: view(p) });
      const ok1 = await redis(["SET", "hunt:rl:" + user.id, "1", "NX", "EX", "3"]);
      if (ok1 !== "OK") return res.status(429).json({ error: "Doucement ! Attends quelques secondes entre deux réponses." });
      const ans = norm(str(body.answer, 80));
      if (!ans || !steps[p.step].a.includes(ans)) return res.json({ wrong: true, me: view(p) });
      p.step += 1; p.t = Date.now();
      await redis(["HSET", "hunt:prog", user.id, JSON.stringify(p)]);
      if (p.step < N) return res.json({ right: true, me: view(p) });
      if (isAdmin) return res.json({ won: true, test: true, prize, me: view(p) });
      // Dernière énigme : le premier qui arrive ici gagne (verrou Redis)
      const w = { id: user.id, name: p.name, mc: p.mc, at: Date.now() };
      const got = await redis(["SET", "hunt:win", JSON.stringify(w), "NX"]);
      if (got !== "OK") { const other = await getJSON("hunt:win"); return res.json({ late: true, winner: other && { mc: other.mc }, me: view(p) }); }
      await announce({ content: `🏆 **Jeu de piste terminé !** <@${user.id}> (${p.mc} en jeu) a trouvé le trésor en premier et gagne **${fmt(prize)}**. Nexro, à toi de le payer !`, users: [user.id] });
      return res.json({ won: true, prize, me: view(p) });
    }

    return res.status(400).json({ error: "Action inconnue" });
  } catch (e) {
    return res.status(500).json({ error: "Erreur serveur : " + e.message });
  }
};
function getJSON0(v) { try { return v ? JSON.parse(v) : null; } catch { return null; } }
