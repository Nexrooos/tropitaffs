// Marché aux Pokémon : l'équipe met en vente des Pokémon déjà capturés (data/market.json),
// les joueurs proposent un prix, l'équipe accepte ou refuse.
// Redis : "mkitems" (statut de chaque Pokémon : vendu / réservé), "mkoffers" (offres, clé "<pokémon>:<joueur>").
const ITEMS = require("../data/market.json");
const { ADMINS, redis, BANNED, BAN_MSG } = require("./_team.js");
const crypto = require("crypto");

const BY_ID = new Map(ITEMS.map((x) => [x.id, x]));
const MAX_OPEN = 10; // offres en attente maximum par joueur
const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const fmt = (n) => n.toLocaleString("fr-FR").replace(/ | /g, " ") + " $";
const label = (it) => (it.lvl ? `${it.name} Nv. ${it.lvl}` : it.name);

async function notify(hook, payload) {
  if (!hook) return false;
  try {
    const r = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "TropiTaffs Marché", ...payload }) });
    return r.ok;
  } catch { return false; }
}
const parse = (h) => { const o = {}; for (let i = 0; i + 1 < (h || []).length; i += 2) { try { o[h[i]] = JSON.parse(h[i + 1]); } catch {} } return o; };

async function state(user, isAdmin) {
  const [st, of] = await Promise.all([redis(["HGETALL", "mkitems"]), redis(["HGETALL", "mkoffers"])]);
  const status = parse(st), offers = Object.values(parse(of));
  const items = ITEMS.filter((it) => !(status[it.id] && status[it.id].hidden)).map((it) => {
    const s = status[it.id] || {};
    const pending = offers.filter((o) => o.item === it.id && o.status === "pending");
    return { ...it, status: s.status || "available", soldPrice: s.status === "sold" ? s.price : null, offers: pending.length };
  });
  const out = { items };
  if (user) out.mine = offers.filter((o) => o.uid === user.id).map(({ item, price, status, at }) => ({ item, price, status, at }));
  if (isAdmin) {
    out.isAdmin = true;
    out.offers = offers.filter((o) => o.status === "pending" || o.status === "accepted").sort((a, b) => b.price - a.price);
  }
  return out;
}

module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ error: "Méthode non autorisée" });
  const hook = (process.env.WEBHOOK_URL || "").trim();
  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
  body = body || {};
  const action = str(body.action, 10) || "state";

  // Connexion Discord facultative pour voir le marché, obligatoire pour le reste
  let user = null;
  const token = str(body.token, 200);
  if (token) {
    try {
      const r = await fetch("https://discord.com/api/users/@me", { headers: { Authorization: "Bearer " + token } });
      if (r.ok) user = await r.json();
      else if (action !== "state") return res.status(401).json({ error: "Ta connexion Discord a expiré, reconnecte-toi." });
    } catch { if (action !== "state") return res.status(502).json({ error: "Discord ne répond pas, réessaie." }); }
  }
  const isAdmin = !!user && ADMINS.includes(user.id);

  try {
    if (action === "state") return res.status(200).json(await state(user, isAdmin));
    if (!user) return res.status(401).json({ error: "Connecte-toi avec Discord pour faire une offre." });
    if (BANNED.includes(user.id)) return res.status(403).json({ error: BAN_MSG, banned: true });

    const it = BY_ID.get(str(body.item, 10));
    if (!it) return res.status(404).json({ error: "Ce Pokémon n'est plus sur le marché." });
    const st = parse(await redis(["HGETALL", "mkitems"]));
    const sold = st[it.id] && st[it.id].status === "sold";

    // ---------- Joueur ----------
    if (action === "offer") {
      if (sold) return res.status(409).json({ error: "Trop tard, ce Pokémon vient d'être vendu." });
      const price = Math.floor(Number(body.price));
      if (!(price >= 1 && price <= 100000000)) return res.status(400).json({ error: "Indique un prix valide." });
      const mc = str(body.mc, 16);
      if (!/^[A-Za-z0-9_]{3,16}$/.test(mc)) return res.status(400).json({ error: "Indique ton pseudo Tropimon." });
      const all = Object.values(parse(await redis(["HGETALL", "mkoffers"])));
      const prev = all.find((o) => o.item === it.id && o.uid === user.id);
      if (!prev || prev.status !== "pending") {
        if (all.filter((o) => o.uid === user.id && o.status === "pending").length >= MAX_OPEN)
          return res.status(429).json({ error: `Tu as déjà ${MAX_OPEN} offres en attente. Retires-en une avant d'en faire une autre.` });
      }
      const o = { item: it.id, uid: user.id, name: user.username, display: user.global_name || user.username, mc, price, at: Date.now(), status: "pending" };
      await redis(["HSET", "mkoffers", `${it.id}:${user.id}`, JSON.stringify(o)]);
      await notify(hook, { allowed_mentions: { parse: [] }, embeds: [{ color: 0xf2b134,
        title: prev && prev.status === "pending" ? "💰 Offre modifiée sur le marché" : "💰 Nouvelle offre sur le marché",
        description: `**${o.display}** (${mc}) propose **${fmt(price)}** pour **${label(it)}**${prev && prev.status === "pending" ? ` (avant : ${fmt(prev.price)})` : ""}.\nÀ accepter ou refuser sur le site, section Marché.` }] });
      return res.status(200).json(await state(user, isAdmin));
    }
    if (action === "withdraw") {
      const key = `${it.id}:${user.id}`, o = parse(await redis(["HGETALL", "mkoffers"]))[key];
      if (o && o.status === "pending") await redis(["HDEL", "mkoffers", key]);
      return res.status(200).json(await state(user, isAdmin));
    }

    // ---------- Équipe ----------
    if (!isAdmin) return res.status(403).json({ error: "Réservé à l'équipe TropiTaffs." });
    const offersH = parse(await redis(["HGETALL", "mkoffers"]));
    if (action === "accept" || action === "refuse") {
      const key = `${it.id}:${str(body.uid, 30)}`, o = offersH[key];
      if (!o || o.status !== "pending") return res.status(404).json({ error: "Offre introuvable ou déjà traitée." });
      if (action === "refuse") {
        o.status = "refused"; o.done = Date.now();
        await redis(["HSET", "mkoffers", key, JSON.stringify(o)]);
        return res.status(200).json(await state(user, isAdmin));
      }
      if (sold) return res.status(409).json({ error: "Ce Pokémon est déjà vendu." });
      const seller = user.global_name || user.username, now = Date.now();
      o.status = "accepted"; o.done = now; o.seller = seller;
      const cmds = [["HSET", "mkoffers", key, JSON.stringify(o)],
        ["HSET", "mkitems", it.id, JSON.stringify({ status: "sold", price: o.price, buyer: o.uid, buyerMc: o.mc, seller, at: now })]];
      // Les autres offres sur ce Pokémon sont refusées automatiquement
      for (const [k, x] of Object.entries(offersH)) if (x.item === it.id && x.status === "pending" && k !== key) { x.status = "refused"; x.done = now; cmds.push(["HSET", "mkoffers", k, JSON.stringify(x)]); }
      // Vente ajoutée à l'historique public « Dernières ventes »
      const w = { id: crypto.randomBytes(4).toString("hex"), at: now, uid: "market", buyerId: o.uid, name: o.name, mc: o.mc, n: parseInt(it.pid, 10), pid: it.pid, pokemon: it.name,
        shiny: false, iv: it.iv, talent: it.tc ? `${it.ab} (talent caché)` : it.ab, tc: !!it.tc, price: o.price, notes: "Marché", status: "sold",
        soldPrice: o.price, soldAt: now, seller, hunter: seller, hunterId: user.id, market: it.id };
      cmds.push(["HSET", "wanted", w.id, JSON.stringify(w)]);
      for (const c of cmds) await redis(c);
      await notify(hook, { content: `<@${o.uid}> ✅ Ton offre de **${fmt(o.price)}** pour **${label(it)}** est acceptée ! ${seller} va te contacter pour l'échange en jeu.`,
        allowed_mentions: { parse: [], users: [o.uid] } });
      return res.status(200).json(await state(user, isAdmin));
    }
    if (action === "relist") {
      const cur = st[it.id];
      await redis(["HDEL", "mkitems", it.id]);
      if (cur && cur.buyer) {
        const k = `${it.id}:${cur.buyer}`, o = offersH[k];
        if (o && o.status === "accepted") { o.status = "refused"; await redis(["HSET", "mkoffers", k, JSON.stringify(o)]); }
        // Retire la vente de l'historique public
        const w = parse(await redis(["HGETALL", "wanted"]));
        for (const [id, x] of Object.entries(w)) if (x.market === it.id && x.status === "sold") await redis(["HDEL", "wanted", id]);
      }
      return res.status(200).json(await state(user, isAdmin));
    }
    if (action === "hide") {
      await redis(["HSET", "mkitems", it.id, JSON.stringify({ ...(st[it.id] || {}), hidden: true })]);
      return res.status(200).json(await state(user, isAdmin));
    }
    return res.status(400).json({ error: "Action inconnue." });
  } catch (e) {
    console.error("market", e);
    return res.status(503).json({ error: "Marché indisponible, réessaie." });
  }
};
