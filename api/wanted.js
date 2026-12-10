// Demandes de Pokémon (normaux ou shiny).
// Cycle de vie : "open" (en attente) → "hunting" (un membre de l'équipe s'en occupe) → "sold" (échange fait)
//                le joueur peut annuler ("cancelled") tant que ce n'est pas vendu.
// Les demandes en cours restent privées (le joueur voit les siennes, l'équipe voit tout).
// Seules les ventes terminées sont publiques (Pokémon, IV, talent caché, shiny, prix) pour suivre les prix.
const FAMILIES = require("../data/pokemon.json");
const HABITATS = require("../data/habitats.json");
const { estimate } = require("../price.js");
const { ADMINS, redis, BANNED, BAN_MSG } = require("./_team.js");
const crypto = require("crypto");

const BY_ID = new Map(), FAM_OF = new Map();
for (const fam of FAMILIES) for (const m of fam) { BY_ID.set(m.id, m); FAM_OF.set(m.id, fam); }
const RAR = { common: "Commun", uncommon: "Peu commun", rare: "Rare", "ultra-rare": "Ultra-rare", none: "Pas d'apparition (évolution, œuf ou fossile)" };
const RPTS = { common: 0, uncommon: 1, rare: 2, "ultra-rare": 3, none: 2 };
const STATS = ["PV", "Attaque", "Défense", "Atq. Spé.", "Déf. Spé.", "Vitesse"];
// Même calcul que le site : selon la vraie chance d'obtenir tous les minimums demandés
const ivPoints = (iv) => { const P = iv.reduce((p, v) => p * (v > 0 ? (32 - v) / 32 : 1), 1); return P >= 1 ? 0 : Math.max(0, Math.round(1.35 * Math.log10(1 / P) - 0.8)); };
const DIFF = [[1, "Facile"], [3, "Moyen"], [5, "Difficile"], [7, "Très difficile"], [99, "Extrême"]];
const SHINY_PTS = 4;
const rKey = (r) => r.replace("*", "");
const rLabel = (r) => (RAR[rKey(r)] || RAR.none) + (r.endsWith("*") ? " (Poké Snack)" : "");
function difficulty(id, iv, tc, shiny) {
  // Rareté la plus facile parmi le Pokémon et ses vraies pré-évolutions (champ p), ex. Perrserker <- Miaouss de Galar
  const fam = FAM_OF.get(id);
  // + contraintes d'apparition (nuit, jour, pluie, terrain) et part dans le meilleur habitat (même calcul que le site)
  const spawnPts = (m) => { let p = RPTS[rKey(m.r)]; const c = m.c || [];
    if (c.includes("night") || c.includes("day")) p++; if (c.includes("rain")) p++; if (c.includes("rare")) p++;
    const h = HABITATS[m.id]; if (h && !c.includes("rare")) { const part = h[1] / 1000; if (part < 0.04) p += 2; else if (part < 0.1) p++; }
    return p; };
  let m = fam.find((x) => x.id === id), easiest = 99;
  for (let k = 0; m && k < 5; k++) { if (k === 0 || rKey(m.r) !== "none") easiest = Math.min(easiest, spawnPts(m)); m = m.p && fam.find((x) => x.id === m.p); }
  const pts = easiest + (shiny ? SHINY_PTS : ivPoints(iv)) + (tc ? 3 : 0);
  return DIFF.find((d) => pts <= d[0])[1];
}

const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const clean = (s) => s.replace(/@(everyone|here)/gi, "@​$1");
const fmt = (n) => n.toLocaleString("fr-FR").replace(/ | /g, " ") + " $";
const ivText = (iv) => iv.every((v) => v === 0) ? "Peu importe"
  : STATS.map((st, i) => (iv[i] === 31 ? `**${st} 31**` : iv[i] > 0 ? `${st} ≥ ${iv[i]}` : `${st} peu importe`)).join(" · ");
const label = (w) => `${w.shiny ? "✨ " : ""}${w.pokemon}${w.shiny ? " shiny" : ""}`;

async function loadAll() {
  const raw = (await redis(["HGETALL", "wanted"])) || [];
  const all = [];
  for (let i = 0; i < raw.length; i += 2) all.push(JSON.parse(raw[i + 1]));
  return all;
}
const save = (w) => redis(["HSET", "wanted", w.id, JSON.stringify(w)]);
const forPlayer = (w) => ({ id: w.id, at: w.at, pid: w.pid, pokemon: w.pokemon, shiny: !!w.shiny, iv: w.iv, talent: w.talent, tc: w.tc, price: w.price,
  status: w.status, hunter: w.hunter || null, soldPrice: w.soldPrice || null, updated: w.updated || w.at });

async function notify(hook, payload) {
  try {
    const r = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "TropiTaffs Pokémon", ...payload }) });
    return r.ok;
  } catch { return false; }
}

// Lien rapide de l'équipe : /api/wanted?k=<clé> affiche les Pokémon à farmer sans connexion Discord
const QUICK_KEY = crypto.createHash("sha256").update("tt-poke-list:" + (process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "")).digest("hex").slice(0, 20);
const escH = (t) => String(t ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const STAT = ["PV", "Atq", "Déf", "AtqS", "DéfS", "Vit"];
const spec = (w) => w.shiny ? "Shiny" : (w.iv || []).map((v, i) => (v === 31 ? `${STAT[i]} 31` : v > 0 ? `${STAT[i]} ≥ ${v}` : "")).filter(Boolean).join(" · ") || "IV peu importe";
function quickPage(all) {
  const act = all.filter((w) => w.status === "open" || w.status === "hunting").sort((a, b) => b.price - a.price);
  const day = (t) => new Date(t).toLocaleDateString("fr-FR", { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit" });
  const row = (w) => `<div class="r"><div class="t"><b>${escH(label(w))}</b>${w.tc ? ' <span class="tc">TC</span>' : ""}<span class="p">${fmt(w.price)}</span></div>
<div class="s">${escH(spec(w))}${w.talent && w.talent !== "Peu importe" ? " · " + escH(w.talent) : ""}</div>
<div class="m">${escH(w.mc)} (@${escH(w.name)}) · ${day(w.at)} · ${escH(w.difficulty || "")}${w.status === "hunting" ? ` · <span class="h">en chasse par ${escH(w.hunter || "?")}</span>` : ""}</div>${w.notes ? `<div class="n">« ${escH(w.notes)} »</div>` : ""}</div>`;
  const hunting = act.filter((w) => w.status === "hunting"), open = act.filter((w) => w.status === "open");
  return `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Pokémon à farmer</title>
<style>body{font:16px system-ui,sans-serif;margin:0;padding:16px;background:#0e1a2b;color:#f3ecdf}h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:22px 0 8px;color:#f2b134;text-transform:uppercase;letter-spacing:.08em}p{color:#a9b3c4;margin:0 0 8px}
.r{background:#16263d;border:1px solid #26395a;border-radius:12px;padding:10px 12px;margin-bottom:8px}.t{display:flex;gap:8px;align-items:baseline}.t b{font-size:17px}.p{margin-left:auto;font-weight:800;white-space:nowrap}
.s{margin-top:3px}.m,.n{color:#a9b3c4;font-size:14px;margin-top:3px}.tc{background:#7c3aed;color:#fff;border-radius:5px;padding:0 5px;font-size:12px;font-weight:800}.h{color:#4fb3dc;font-weight:700}</style></head><body>
<h1>Pokémon à farmer</h1><p>${act.length} demande${act.length > 1 ? "s" : ""} en cours, de la plus grosse offre à la plus petite. Mis à jour à chaque ouverture.</p>
${hunting.length ? `<h2>En chasse (${hunting.length})</h2>${hunting.map(row).join("")}` : ""}
<h2>À prendre (${open.length})</h2>${open.length ? open.map(row).join("") : "<p>Rien en attente, bien joué !</p>"}
</body></html>`;
}

module.exports = async (req, res) => {
  if (req.method === "GET" && req.query && req.query.k) {
    if (String(req.query.k) !== QUICK_KEY) return res.status(403).send("Lien invalide.");
    try { return res.status(200).setHeader("Content-Type", "text/html; charset=utf-8").send(quickPage(await loadAll())); }
    catch { return res.status(503).send("Liste indisponible, réessaie."); }
  }
  if (req.method !== "POST") return res.status(405).json({ error: "Méthode non autorisée" });
  const hook = (process.env.WEBHOOK_URL || "").trim();

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
  body = body || {};
  const action = str(body.action, 10);

  // ---------- Public : dernières ventes (sans le nom des joueurs) ----------
  if (action === "sales") {
    try {
      const sales = (await loadAll()).filter((w) => w.status === "sold")
        .sort((a, b) => b.soldAt - a.soldAt).slice(0, 40)
        .map((w) => ({ pid: w.pid, pokemon: w.pokemon, shiny: !!w.shiny, iv: w.iv, tc: w.tc, price: w.soldPrice, at: w.soldAt }));
      return res.status(200).json({ sales });
    } catch { return res.status(503).json({ error: "Historique indisponible." }); }
  }

  // ---------- Tout le reste demande un compte Discord ----------
  const token = str(body.token, 200);
  if (!token) return res.status(401).json({ error: "Connecte-toi avec Discord." });
  let user;
  try {
    const r = await fetch("https://discord.com/api/users/@me", { headers: { Authorization: "Bearer " + token } });
    if (!r.ok) return res.status(401).json({ error: "Ta connexion Discord a expiré, reconnecte-toi." });
    user = await r.json();
  } catch {
    return res.status(502).json({ error: "Discord ne répond pas, réessaie." });
  }
  const isAdmin = ADMINS.includes(user.id);
  if (BANNED.includes(user.id)) return res.status(403).json({ error: BAN_MSG, banned: true });

  try {
    // ---------- Joueur : mes demandes, annuler ----------
    if (action === "mine") {
      const mine = (await loadAll()).filter((w) => w.uid === user.id && !w.direct && !w.market).sort((a, b) => b.at - a.at).map(forPlayer);
      return res.status(200).json({ mine });
    }
    if (action === "cancel") {
      const all = await loadAll();
      const w = all.find((x) => x.id === str(body.id, 20));
      if (!w || w.uid !== user.id) return res.status(404).json({ error: "Demande introuvable." });
      if (w.status === "sold" || w.status === "cancelled") return res.status(409).json({ error: "Cette demande ne peut plus être annulée." });
      const wasHunted = w.status === "hunting" ? w.hunterId : null;
      w.status = "cancelled"; w.updated = Date.now();
      await save(w);
      if (hook) await notify(hook, { ...(wasHunted ? { content: `<@${wasHunted}>`, allowed_mentions: { parse: [], users: [wasHunted] } } : { allowed_mentions: { parse: [] } }),
        embeds: [{ title: "❌ Demande annulée par le joueur", color: 0x7a7f8c, description: `${w.mc} a annulé sa demande : **${label(w)}** (${fmt(w.price)}).${wasHunted ? " Tu peux arrêter la chasse." : ""}` }] });
      return res.status(200).json({ mine: all.filter((x) => x.uid === user.id && !x.direct && !x.market).sort((a, b) => b.at - a.at).map(forPlayer) });
    }

    // ---------- Équipe : vente directe (sans demande, sans message Discord) ----------
    if (action === "addsale") {
      if (!isAdmin) return res.status(403).json({ error: "Réservé à l'équipe TropiTaffs." });
      const mon = BY_ID.get(str(body.id, 30));
      if (!mon) return res.status(400).json({ error: "Pokémon inconnu." });
      const iv = Array.isArray(body.iv) && body.iv.length === 6 ? body.iv.map((v) => Math.floor(Number(v))) : null;
      if (!iv || iv.some((v) => !(v >= 0 && v <= 31))) return res.status(400).json({ error: "IV invalides (entre 0 et 31)." });
      const p = Math.floor(Number(body.price));
      if (!(p >= 1 && p <= 100000000)) return res.status(400).json({ error: "Prix de vente invalide." });
      const ab = str(body.ability, 40), isTc = !!(mon.tc && ab === mon.tc);
      const now = Date.now(), seller = user.global_name || user.username;
      const w = { id: crypto.randomBytes(4).toString("hex"), at: now, uid: "direct", name: user.username, mc: str(body.mc, 16) || "Vente directe",
        n: mon.n, pid: mon.id, pokemon: mon.fr, shiny: body.shiny === true, iv, talent: ab ? (isTc ? `${ab} (talent caché)` : ab) : "Peu importe", tc: isTc,
        price: p, difficulty: difficulty(mon.id, iv, isTc, false), rarity: rLabel(mon.r), notes: "Vente directe", status: "sold",
        soldPrice: p, soldAt: now, seller, hunter: seller, hunterId: user.id, direct: true };
      await save(w);
      return res.status(200).json({ ok: true, id: w.id });
    }

    // ---------- Équipe : annuler à la place du joueur (annulé hors du site) et prévenir le salon ----------
    if (action === "cancelfor") {
      if (!isAdmin) return res.status(403).json({ error: "Réservé à l'équipe TropiTaffs." });
      const ids = (Array.isArray(body.ids) ? body.ids : [body.id]).map((x) => str(x, 20)).filter(Boolean).slice(0, 20);
      const all = await loadAll();
      const ws = all.filter((x) => ids.includes(x.id) && x.status !== "sold");
      if (!ws.length) return res.status(404).json({ error: "Demande introuvable." });
      const hunters = [...new Set(ws.map((w) => w.hunterId).filter(Boolean))];
      for (const w of ws) { w.status = "removed"; w.updated = Date.now(); await save(w); }
      const lines = ws.map((w) => `**${label(w)}** (${fmt(w.price)})`);
      if (hook) await notify(hook, { ...(hunters.length ? { content: hunters.map((h) => `<@${h}>`).join(" "), allowed_mentions: { parse: [], users: hunters } } : { allowed_mentions: { parse: [] } }),
        embeds: [{ title: ws.length > 1 ? "❌ Demandes annulées par le joueur" : "❌ Demande annulée par le joueur", color: 0x7a7f8c,
          description: `${ws[0].mc} a annulé ${ws.length > 1 ? "ses demandes" : "sa demande"} : ${lines.join(", ")}.${hunters.length ? " Tu peux arrêter la chasse." : ""}` }] });
      return res.status(200).json({ ok: true, n: ws.length });
    }

    // ---------- Équipe ----------
    if (["list", "take", "release", "sold", "reopen", "remove"].includes(action)) {
      if (!isAdmin) return res.status(403).json({ error: "Réservé à l'équipe TropiTaffs." });
      const all = await loadAll();
      if (action !== "list") {
        const w = all.find((x) => x.id === str(body.id, 20));
        if (!w) return res.status(404).json({ error: "Demande introuvable." });
        if (w.status === "cancelled" && action !== "remove") return res.status(409).json({ error: "Le joueur a annulé cette demande." });
        w.updated = Date.now();
        if (action === "take") {
          w.status = "hunting"; w.hunter = user.global_name || user.username; w.hunterId = user.id;
          if (hook) await notify(hook, { content: `<@${w.uid}> 🎯 **${w.hunter}** est en train de farmer ton **${label(w)}** !`,
            allowed_mentions: { parse: [], users: [w.uid] } });
        } else if (action === "release") {
          w.status = "open"; w.hunter = null; w.hunterId = null;
        } else if (action === "sold") {
          const p = Math.floor(Number(body.price));
          if (!(p >= 1 && p <= 100000000)) return res.status(400).json({ error: "Prix de vente invalide." });
          w.status = "sold"; w.soldPrice = p; w.soldAt = Date.now(); w.seller = user.global_name || user.username;
          if (hook) await notify(hook, { content: `<@${w.uid}> ✅ Ton **${label(w)}** est livré, merci pour ta commande !`,
            allowed_mentions: { parse: [], users: [w.uid] },
            embeds: [{ title: "✅ Vente enregistrée", color: 0x2f9e55, description: `**${label(w)}** vendu à ${w.mc} pour **${fmt(p)}** par ${w.seller}.` }] });
        } else if (action === "reopen") {
          w.status = "open"; w.soldPrice = null; w.soldAt = null; w.hunter = null; w.hunterId = null;
        } else if (action === "remove") {
          w.status = "removed";
        }
        await save(w);
      }
      const list = all.filter((w) => w.status !== "removed")
        .sort((a, b) => (a.status === "sold") - (b.status === "sold") || b.price - a.price || a.at - b.at);
      return res.status(200).json({ requests: list, quickKey: QUICK_KEY });
    }
  } catch (e) {
    console.error("wanted", e);
    return res.status(503).json({ error: "Base de données indisponible, réessaie." });
  }

  // ---------- Nouvelle demande ----------
  if (!hook) return res.status(503).json({ error: "Envoi pas encore configuré." });
  const mc = str(body.mc, 16);
  if (!/^[A-Za-z0-9_]{3,16}$/.test(mc)) return res.status(400).json({ error: "Pseudo Tropimon invalide." });
  const mon = BY_ID.get(str(body.id, 30) || String(Math.floor(Number(body.n))));
  if (!mon) return res.status(400).json({ error: "Pokémon inconnu." });
  const shiny = body.shiny === true;
  let iv = Array.isArray(body.iv) && body.iv.length === 6 ? body.iv.map((v) => Math.floor(Number(v))) : null;
  if (shiny) iv = [0, 0, 0, 0, 0, 0]; // pas d'IV pour un shiny : il est déjà shiny
  if (!iv || iv.some((v) => !(v >= 0 && v <= 31))) return res.status(400).json({ error: "IV invalides (entre 0 et 31)." });

  const ab = str(body.ability, 40);
  let talent, isTc = false;
  if (!ab || ab === "any") talent = "Peu importe";
  else if (mon.ab.includes(ab)) talent = ab;
  else if (mon.tc && ab === mon.tc) { talent = `${ab} (talent caché)`; isTc = true; }
  else return res.status(400).json({ error: "Talent invalide pour ce Pokémon." });

  const price = Math.floor(Number(body.price));
  if (!(price >= 1 && price <= 100000000)) return res.status(400).json({ error: "Indique le prix que tu es prêt à mettre." });
  const notes = clean(str(body.notes, 500));
  const dif = difficulty(mon.id, iv, isTc, shiny);

  const w = { id: crypto.randomBytes(4).toString("hex"), at: Date.now(), uid: user.id, name: user.username, mc, n: mon.n, pid: mon.id, pokemon: mon.fr,
    shiny, iv, talent, tc: isTc, price, difficulty: dif, rarity: rLabel(mon.r), notes, status: "open" };
  try { await save(w); } catch (e) { console.error("wanted store", e); return res.status(503).json({ error: "Base de données indisponible, réessaie." }); }

  const avatar = user.avatar
    ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=128`
    : `https://cdn.discordapp.com/embed/avatars/${Number(BigInt(user.id) >> 22n) % 6}.png`;
  const fields = [
    { name: "Joueur", value: `<@${user.id}> (@${user.username})`, inline: true },
    { name: "Pseudo Tropimon", value: mc, inline: true },
    { name: "Pokémon", value: `${label(w)} (n°${mon.n})`, inline: true },
    { name: "Rareté", value: rLabel(mon.r), inline: true },
    { name: "Difficulté estimée", value: dif, inline: true },
    { name: "IV souhaités", value: shiny ? "Aucune exigence (shiny)" : ivText(iv) },
    { name: "Talent", value: talent, inline: true },
    { name: "Prix proposé", value: fmt(price), inline: true },
  ];
  const COST_ON = false; // coût estimé du farm désactivé en attendant les données de l'équipe
  const est = COST_ON && estimate(FAM_OF.get(mon.id), mon.id, iv, isTc, shiny, HABITATS);
  if (est) fields.push({ name: "Coût estimé du farm", value: `${fmt(est.price)} (≈ ${Math.round(est.snacks).toLocaleString("fr-FR")} snacks${est.boost ? ", boost IV" : ""}${est.tc ? ", boost TC" : ""})${price < est.price ? " · ⚠️ prix proposé en dessous" : ""}`, inline: true });
  if (notes) fields.push({ name: "Précisions", value: notes });
  const ok = await notify(hook, { allowed_mentions: { parse: [] },
    embeds: [{ title: shiny ? "✨ Demande de Pokémon shiny" : "🔎 Demande de Pokémon", color: shiny ? 0xf2b705 : 0x3b6fd8, timestamp: new Date().toISOString(),
      thumbnail: { url: avatar }, fields, footer: { text: "Sur le site : « Je m'en occupe » prévient le joueur, « Vendu » l'ajoute à l'historique public." } }] });
  if (!ok) return res.status(502).json({ error: "L'envoi vers Discord a échoué, réessaie." });
  return res.status(200).json({ ok: true });
};
