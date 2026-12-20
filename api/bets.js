// Paris TropiTaffs sur les tournois Pokémon : pari mutuel (cagnotte).
// Toutes les mises validées d'un match vont dans une cagnotte. TropiTaffs garde 5 %, le reste est partagé
// entre ceux qui ont misé sur le gagnant, au prorata de leur mise. La cote d'un joueur = cagnotte × 0,95 / mises sur lui,
// elle bouge donc à chaque nouvelle mise. Les mises se paient en jeu à Nexro, qui les valide sur le site.
// Redis : hash "bets" (id du match -> match JSON, avec ses mises).
const crypto = require("crypto");
const { redis, BANNED, BAN_MSG } = require("./_team.js");

const SHARE = 0.05; // part gardée par TropiTaffs
const BET_ADMINS = ["390924523765104642"]; // seul Nexro gère les paris (il encaisse et paie)
const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const fmt = (n) => Math.round(n).toLocaleString("fr-FR").replace(/ | /g, " ") + " $";
const HOUSE = "tropitaffs"; // mises de départ de TropiTaffs : elles lancent les cotes dès l'ouverture
const rid = () => crypto.randomBytes(4).toString("hex");

function addSeed(e, amount) {
  const a = Math.floor(Number(amount));
  if (!(a >= 1 && a <= 1e9)) return false;
  for (const c of e.choices) e.bets.push({ id: rid(), uid: HOUSE, name: "TropiTaffs", mc: "TropiTaffs", choice: c.id, amount: a, status: "paid", at: Date.now(), seed: true });
  return true;
}

async function announce(content, users = []) {
  const hook = (process.env.WEBHOOK_URL || "").trim();
  if (!hook) return;
  await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "TropiTaffs Paris", content: content.slice(0, 1990), allowed_mentions: { parse: [], users: users.slice(0, 100) } }) }).catch(() => {});
}

const loadAll = async () => {
  const h = (await redis(["HGETALL", "bets"])) || [];
  const out = [];
  for (let i = 0; i + 1 < h.length; i += 2) { try { out.push(JSON.parse(h[i + 1])); } catch {} }
  return out;
};
const save = (e) => redis(["HSET", "bets", e.id, JSON.stringify(e)]);

// Cagnotte, mises par joueur et cotes (seulement les mises validées)
// Fermeture automatique des paris à l'heure prévue
const eff = (e) => (e.status === "open" && e.closeAt && Date.now() >= e.closeAt ? "closed" : e.status);

function pools(e) {
  const paid = e.bets.filter((b) => b.status === "paid");
  const total = paid.reduce((s, b) => s + b.amount, 0);
  const choices = e.choices.map((c) => {
    const mine = paid.filter((b) => b.choice === c.id);
    const pool = mine.reduce((s, b) => s + b.amount, 0);
    return { id: c.id, name: c.name, skin: c.skin || null, pool, bettors: new Set(mine.filter((b) => b.uid !== HOUSE).map((b) => b.uid)).size, odds: pool ? Math.max(1, (total * (1 - SHARE)) / pool) : null };
  });
  return { total, choices };
}

function publicEvent(e, uid, admin) {
  const p = pools(e);
  const o = { id: e.id, title: e.title, desc: e.desc, status: eff(e), closeAt: e.closeAt || null, startAt: e.startAt || null, at: e.at, winner: e.winner || null, total: p.total, choices: p.choices,
    bettors: new Set(e.bets.filter((b) => b.status === "paid" && b.uid !== HOUSE).map((b) => b.uid)).size,
    seed: e.bets.filter((b) => b.uid === HOUSE && b.status === "paid").reduce((t, b) => t + b.amount, 0) };
  if (e.status === "settled" || e.status === "cancelled")
    o.payouts = e.bets.filter((b) => b.status === "paid" && b.payout > 0 && b.uid !== HOUSE).map((b) => ({ mc: b.mc, amount: b.amount, payout: b.payout }));
  if (uid) o.mine = e.bets.filter((b) => b.uid === uid).map((b) => ({ id: b.id, choice: b.choice, amount: b.amount, status: b.status, refunded: !!b.refunded, payout: b.payout ?? null, paidOut: !!b.paidOut, at: b.at }));
  if (admin) { o.bets = e.bets; o.hidden = !!e.hidden; }
  return o;
}

module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ error: "Méthode non autorisée" });
  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
  body = body || {};
  const action = str(body.action, 12) || "state";

  let user = null;
  const token = str(body.token, 200);
  if (token) {
    try {
      const r = await fetch("https://discord.com/api/users/@me", { headers: { Authorization: "Bearer " + token } });
      if (r.ok) user = await r.json();
      else if (action !== "state") return res.status(401).json({ error: "Ta connexion Discord a expiré, reconnecte-toi." });
    } catch { if (action !== "state") return res.status(502).json({ error: "Discord ne répond pas, réessaie." }); }
  }
  if (action !== "state" && !user) return res.status(401).json({ error: "Connecte-toi avec Discord pour parier." });
  const isAdmin = !!user && BET_ADMINS.includes(user.id);

  const reply = async () => {
    const all = await loadAll();
    const list = all.filter((e) => isAdmin || !e.hidden)
      .sort((a, b) => ({ open: 0, closed: 1, settled: 2, cancelled: 3 }[a.status] - { open: 0, closed: 1, settled: 2, cancelled: 3 }[b.status]) || b.at - a.at)
      .slice(0, isAdmin ? 40 : 12)
      .map((e) => publicEvent(e, user && user.id, isAdmin));
    return res.json({ events: list, share: SHARE, isAdmin });
  };

  try {
    if (action === "state") return reply();

    // ---------- Joueur : parier ----------
    if (action === "bet") {
      if (BANNED.includes(user.id)) return res.status(403).json({ error: BAN_MSG });
      const e = JSON.parse((await redis(["HGET", "bets", str(body.ev, 20)])) || "null");
      if (!e || e.hidden) return res.status(404).json({ error: "Match introuvable." });
      if (eff(e) !== "open") return res.status(409).json({ error: "Les paris sont fermés pour ce match." });
      const c = e.choices.find((x) => x.id === str(body.choice, 20));
      if (!c) return res.status(400).json({ error: "Choisis sur qui tu paries." });
      const amount = Math.floor(Number(body.amount));
      if (!(amount >= 1 && amount <= 1e9)) return res.status(400).json({ error: "Mise invalide." });
      const mc = str(body.mc, 16);
      if (!/^[A-Za-z0-9_]{3,16}$/.test(mc)) return res.status(400).json({ error: "Pseudo Tropimon invalide (3 à 16 caractères : lettres, chiffres, _)." });
      if (e.bets.filter((b) => b.uid === user.id && b.status === "pending").length >= 5) return res.status(429).json({ error: "Tu as déjà 5 paris en attente de paiement sur ce match. Paie-les à Nexro d'abord." });
      e.bets.push({ id: rid(), uid: user.id, name: user.global_name || user.username, mc, choice: c.id, amount, status: "pending", at: Date.now() });
      await save(e);
      const pend = e.bets.filter((b) => b.status === "pending").length;
      await announce(`<@${BET_ADMINS[0]}> 🎲 **Nouveau pari** sur *${e.title}* : **${mc}** (@${user.username}) mise **${fmt(amount)}** sur **${c.name}**. À valider quand il t'a payé (${pend} pari${pend > 1 ? "s" : ""} en attente) : https://tropitaffs.vercel.app/paris`, [BET_ADMINS[0]]);
      return reply();
    }

    // ---------- Équipe ----------
    if (!isAdmin) return res.status(403).json({ error: "Réservé à l'équipe TropiTaffs." });

    if (action === "create") {
      const title = str(body.title, 80);
      // Une ligne par joueur : "Pseudo" ou "Nom affiché | pseudo Minecraft" (pour afficher son skin)
      const seen = new Set(), parsed = [];
      for (const line of Array.isArray(body.choices) ? body.choices : []) {
        const [a, b] = str(line, 60).split("|").map((x) => x.trim());
        const name = str(a || "", 40), mc = str(b || a || "", 16);
        if (!name || seen.has(name.toLowerCase())) continue;
        seen.add(name.toLowerCase());
        parsed.push({ name, skin: /^[A-Za-z0-9_]{3,16}$/.test(mc) ? mc : null });
      }
      const uniq = parsed.map((x) => x.name);
      if (!title) return res.status(400).json({ error: "Donne un titre au match." });
      if (uniq.length < 2) return res.status(400).json({ error: "Il faut au moins 2 joueurs." });
      if (uniq.length > 32) return res.status(400).json({ error: "32 joueurs maximum." });
      const e = { id: rid(), title, desc: str(body.desc, 300), status: "open", at: Date.now(), closeAt: Math.floor(Number(body.closeAt)) || null, startAt: Math.floor(Number(body.startAt)) || null, by: user.id, choices: parsed.map((c) => ({ id: rid(), name: c.name, skin: c.skin })), bets: [] };
      if (body.seed) addSeed(e, body.seed);
      await save(e);
      if (body.announce !== false) await announce(`🎲 **Nouveau pari sur TropiTaffs : ${title}**\n${uniq.join(" · ")}\nLes cotes bougent selon les mises, à toi de jouer : https://tropitaffs.vercel.app/paris`);
      return reply();
    }

    const e = JSON.parse((await redis(["HGET", "bets", str(body.ev, 20)])) || "null");
    if (!e) return res.status(404).json({ error: "Match introuvable." });
    const b = body.id ? e.bets.find((x) => x.id === str(body.id, 20)) : null;

    if (action === "validate" || action === "refuse") {
      if (!b) return res.status(404).json({ error: "Pari introuvable." });
      if (e.status === "settled" || e.status === "cancelled") return res.status(409).json({ error: "Ce match est terminé." });
      b.status = action === "validate" ? "paid" : "refused";
      b.by = user.id;
    } else if (action === "seed") {
      if (e.status !== "open" && e.status !== "closed") return res.status(409).json({ error: "Ce match est terminé." });
      if (!addSeed(e, body.amount)) return res.status(400).json({ error: "Montant invalide." });
    } else if (action === "manual") {
      // Mise ajoutée à la main par Nexro (pari reçu en MP), même après la fermeture : elle attend son paiement
      if (e.status === "settled" || e.status === "cancelled") return res.status(409).json({ error: "Ce match est terminé." });
      const c = e.choices.find((x) => x.id === str(body.choice, 20));
      const amount = Math.floor(Number(body.amount));
      const mc = str(body.mc, 16);
      if (!c) return res.status(400).json({ error: "Choisis le joueur." });
      if (!(amount >= 1 && amount <= 1e9)) return res.status(400).json({ error: "Mise invalide." });
      if (!/^[A-Za-z0-9_]{3,16}$/.test(mc)) return res.status(400).json({ error: "Pseudo invalide." });
      e.bets.push({ id: rid(), uid: "manual:" + mc.toLowerCase(), name: str(body.discord, 40) || mc, mc, choice: c.id, amount, status: body.paid ? "paid" : "pending", at: Date.now(), manual: true, by: user.id });
    } else if (action === "void") {
      // Annuler une mise déjà payée : elle sort de la cagnotte et Nexro rembourse le joueur
      if (!b || b.status !== "paid" || b.uid === HOUSE) return res.status(404).json({ error: "Mise introuvable." });
      if (e.status !== "open" && e.status !== "closed") return res.status(409).json({ error: "Ce match est terminé." });
      b.status = "void"; b.refunded = false; b.by = user.id;
    } else if (action === "refunded") {
      if (!b || b.status !== "void") return res.status(404).json({ error: "Mise introuvable." });
      b.refunded = !b.refunded;
    } else if (action === "close") {
      if (e.status === "open") e.status = "closed";
    } else if (action === "reopen") {
      if (eff(e) === "closed") { e.status = "open"; if (e.closeAt && e.closeAt <= Date.now()) e.closeAt = null; }
    } else if (action === "schedule") {
      const t = (v) => { const n = Math.floor(Number(v)); return n > 0 ? n : null; };
      e.closeAt = t(body.closeAt); e.startAt = t(body.startAt);
    } else if (action === "hide") {
      e.hidden = !e.hidden;
    } else if (action === "paidout") {
      if (!b || !(b.payout > 0)) return res.status(404).json({ error: "Gain introuvable." });
      b.paidOut = !b.paidOut;
    } else if (action === "settle" || action === "cancel") {
      if (e.status === "settled" || e.status === "cancelled") return res.status(409).json({ error: "Ce match est déjà terminé." });
      for (const x of e.bets) if (x.status === "pending") x.status = "refused";
      const paid = e.bets.filter((x) => x.status === "paid");
      const total = paid.reduce((s, x) => s + x.amount, 0);
      let msg;
      if (action === "cancel") {
        e.status = "cancelled";
        for (const x of paid) x.payout = x.amount;
        msg = `❌ **Pari annulé : ${e.title}**. Toutes les mises (${fmt(total)}) sont remboursées par Nexro.`;
      } else {
        const w = e.choices.find((c) => c.id === str(body.choice, 20));
        if (!w) return res.status(400).json({ error: "Choisis le gagnant." });
        e.status = "settled"; e.winner = w.id;
        const W = paid.filter((x) => x.choice === w.id).reduce((s, x) => s + x.amount, 0);
        if (!W) {
          for (const x of paid) x.payout = x.amount; // personne n'avait misé sur le gagnant : tout le monde est remboursé
          msg = `🏆 **${e.title} : ${w.name} gagne !** Personne n'avait parié sur lui, toutes les mises (${fmt(total)}) sont remboursées.`;
        } else {
          const ratio = Math.max(1, (total * (1 - SHARE)) / W); // jamais moins que la mise : si tout le monde a misé sur le gagnant, TropiTaffs ne prend rien
          for (const x of paid) x.payout = x.choice === w.id ? Math.floor(x.amount * ratio) : 0;
          const winners = paid.filter((x) => x.payout > 0 && x.uid !== HOUSE);
          const lines = winners.sort((a, c) => c.payout - a.payout).slice(0, 15).map((x) => `<@${x.uid}> (${x.mc}) : ${fmt(x.amount)} → **${fmt(x.payout)}**`);
          msg = !winners.length ? `🏆 **${e.title} : ${w.name} gagne !** Aucun joueur n'avait parié sur lui, la cagnotte de ${fmt(total)} revient à TropiTaffs.` : `🏆 **${e.title} : ${w.name} gagne !** Cote finale ×${ratio.toFixed(2).replace(".", ",")}, cagnotte ${fmt(total)}.\n${lines.join("\n")}${winners.length > 15 ? `\n… et ${winners.length - 15} autres gagnants.` : ""}\nNexro va vous payer vos gains en jeu.`;
        }
      }
      e.settledAt = Date.now();
      await save(e);
      await announce(msg, [...new Set(paid.filter((x) => x.payout > 0 && x.uid !== HOUSE).map((x) => x.uid))]);
      return reply();
    } else {
      return res.status(400).json({ error: "Action inconnue" });
    }
    await save(e);
    return reply();
  } catch (err) {
    console.error("bets", err);
    return res.status(503).json({ error: "Base de données indisponible, réessaie." });
  }
};
