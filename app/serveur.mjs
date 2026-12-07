// Skyval Calcul : prête la carte graphique (ou le processeur) de ce PC au tri des mails de Skyval.
// Ollama tourne dans le même conteneur. Le PC s'annonce tout seul à Atlas (le serveur Skyval) par Tailscale et vient
// chercher les calculs : aucun port à ouvrir sur le PC. Interface : http://localhost:8642
import http from "node:http";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import { spawn, execFile } from "node:child_process";
import * as clients from "./clients.mjs";

const VERSION = "1.6.0";
const DATA = process.env.DATA || "/data";
const CONFIG = `${DATA}/config.json`;
const OLLAMA = process.env.OLLAMA_URL || "http://127.0.0.1:11434";      // OLLAMA_URL : un Ollama déjà lancé ailleurs (tests)
const PORT = Number(process.env.PORT || 8642);
const NUM_CTX = 2048;                                                    // un mail + la question tiennent dedans, et ça garde de la mémoire
// Du plus léger au plus lourd. taille = Go à télécharger (quantification par défaut d'Ollama, Q4_K_M),
// memoire = Go de carte graphique nécessaires, contexte de 2048 compris. pense : modèle qui sait réfléchir avant de
// répondre : on lui coupe la réflexion, sinon avec 8 jetons au plus il n'écrirait jamais OUI ou NON.
// Plus de 1b ni de 4b : ils se trompaient trop (0 sur 3 au test du réseau), Atlas les refuse
// Validés avec « Tester le réseau » : gemma3:12b 3/3 à l'unanimité. Les ministral-3 (8b, 14b) hésitaient sur des cas
// évidents (1/3 et 2/3) : retirés, comme gemma3:1b et 4b
const MODELES = [
  { nom: "gemma3:12b", taille: 8.1, memoire: 9.5, label: "12b · validé par Skyval", vision: true },   // vision : sait décrire les photos des clients (Atlas, photos.mjs)
  { nom: "gemma4:26b", taille: 18.7, memoire: 20.5, label: "26b · pour les cartes de 24 Go", pense: true },
];
const PAGE = readFileSync(new URL("./page.html", import.meta.url), "utf8");

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
const DEFAUT = { nom: process.env.NOM_MACHINE || "", cle: process.env.SKYVAL_CLE || "", atlas: process.env.ATLAS_URL || "http://100.95.29.38:4601", demarrage: true, usage: 100, modele: "" };   // 100 % : sinon une carte de 12 Go n'a pas la place du 12b
let config = { ...DEFAUT };
try { config = { ...DEFAUT, ...JSON.parse(readFileSync(CONFIG, "utf8")) }; } catch {}
const sauver = () => fs.mkdir(DATA, { recursive: true }).then(() => fs.writeFile(CONFIG, JSON.stringify(config, null, 2)));

let actif = config.demarrage;                                            // « disponible » maintenant (au démarrage : le réglage)
let atlas = { etat: "attente", erreur: null, vu: 0 };                    // connecte · injoignable · cle_refusee · a_configurer
let reserve = null;                                                      // Atlas nous a réservé pour un mail : réglages bloqués
let enCalcul = false;
const stats = { calculs: 0, dernier: null, secondes: null };
// Vitesse : la médiane des 20 derniers vrais votes faits avec le modèle utilisé (le 1er après un chargement est long :
// la médiane l'ignore). Pas de vote encore : null, « pas encore mesurée »
let mesures = { modele: null, durees: [] };
function vitesse() {
  if (mesures.modele !== config.modele || !mesures.durees.length) return null;
  const d = [...mesures.durees].sort((a, b) => a - b);
  return Math.round(d[Math.floor(d.length / 2)] / 100) / 10;
}
const telechargements = {};                                              // modèle → { fait, total, statut, erreur }
let installes = [];                                                      // modèles présents dans Ollama
let materiel = null;

// ---------- Ollama (dans le même conteneur, jamais exposé dehors) ----------
function lancerOllama() {
  const p = spawn("ollama", ["serve"], { env: { ...process.env, OLLAMA_HOST: "127.0.0.1:11434", OLLAMA_MODELS: `${DATA}/modeles`, OLLAMA_NUM_PARALLEL: "1", OLLAMA_MAX_LOADED_MODELS: "1" }, stdio: ["ignore", "inherit", "inherit"] });   // messages d'Ollama dans les journaux du conteneur (carte graphique vue ou non)
  p.on("exit", (code) => { console.log(`Ollama arrêté (${code}), relance dans 5 s`); setTimeout(lancerOllama, 5000); });
}
async function ollama(chemin, corps, ms = 300000, methode = corps ? "POST" : "GET") {
  const r = await fetch(`${OLLAMA}${chemin}`, { method: methode, body: corps ? JSON.stringify(corps) : undefined, signal: AbortSignal.timeout(ms) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) throw new Error(d.error || `Ollama HTTP ${r.status}`);
  return d;
}
async function lireModeles() {
  try { installes = (await ollama("/api/tags", null, 5000)).models.map((m) => m.name); } catch {}
  return installes;
}
// Un modèle plus gros que la carte graphique tournerait surtout sur le processeur : très lent, PC à fond.
// Sans carte : rien au-dessus de 4 Go à télécharger, donc aucun modèle du catalogue (les petits se trompent trop)
const tient = (m, mat = materiel) => !mat || (mat.gpu ? m.memoire <= mat.gpu.vram : m.taille < 4);
const catalogue = (nom) => MODELES.find((m) => m.nom === nom);
// Ancien modèle : installé dans Ollama mais plus dans le catalogue (gemma3:1b, gemma3:4b…). On peut seulement le supprimer
const anciens = () => installes.filter((n) => !catalogue(n));
// Prêt à calculer : un modèle du catalogue, installé, qui tient dans la carte. Avec un ancien modèle, plus aucun calcul
const pret = () => { const m = catalogue(config.modele); return Boolean(m && installes.includes(m.nom) && tient(m)); };
const threads = () => Math.max(1, os.cpus().length);                    // le curseur ne règle que la mémoire de la carte, plus le processeur

async function generer(prompt, options = {}, ms = 300000, images = null) {   // images : photos en base64 (modèle vision seulement)
  // Modèle qui réfléchit : think: false (au niveau de la requête, pas dans options). Gemma 4 écrit quand même un bloc de
  // réflexion vide (4 jetons) avant sa réponse : on lui laisse 16 jetons de plus pour qu'il ne mange pas le OUI ou NON
  const pense = catalogue(config.modele)?.pense;
  const opts = { ...options, num_ctx: NUM_CTX, num_thread: threads() };
  if (pense && opts.num_predict > 0) opts.num_predict += 16;
  const d = await ollama("/api/generate", { model: config.modele, prompt, ...(images?.length ? { images } : {}), stream: false, ...(pense ? { think: false } : {}), keep_alive: "30s", options: opts }, ms);   // modèle déchargé 30 s après le dernier calcul : la carte graphique se libère vite
  return d.response;
}

// ---------- Matériel et banc d'essai ----------
const exec = (cmd, args) => new Promise((ok) => execFile(cmd, args, { timeout: 10000 }, (e, out) => ok(e ? "" : String(out))));
async function detecter() {
  let gpu = null;
  for (const cmd of ["nvidia-smi", "/usr/lib/wsl/lib/nvidia-smi"]) {     // Linux, puis Windows (Docker Desktop + WSL2)
    const l = (await exec(cmd, ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"])).trim().split("\n")[0];
    if (l) { const [nom, mo] = l.split(",").map((s) => s.trim()); gpu = { nom, vram: Math.round(Number(mo) / 102.4) / 10 }; break; }
  }
  return { gpu, ram: Math.round(os.totalmem() / 1e8) / 10, cpus: os.cpus().length, cpu: os.cpus()[0]?.model?.trim() || "" };
}
// Mémoire autorisée = carte graphique (ou moitié de la RAM sans carte) × curseur d'utilisation
const budget = (m) => Math.round((m.gpu ? m.gpu.vram : m.ram / 2) * config.usage / 10) / 10;
function conseiller(m) {
  const b = budget(m);
  const possibles = MODELES.filter((x) => x.memoire <= b && (m.gpu || x.taille < 4));   // sans carte graphique : rien au-dessus de 4 Go (aucun aujourd'hui)
  return possibles.at(-1)?.nom || null;                                   // null : rien ne tient (curseur trop bas, ou carte trop faible)
}

async function installer(nom) {
  if (telechargements[nom]?.statut === "en_cours") return;
  telechargements[nom] = { fait: 0, total: 0, statut: "en_cours" };
  try {
    const r = await fetch(`${OLLAMA}/api/pull`, { method: "POST", body: JSON.stringify({ model: nom, name: nom, stream: true }) });   // « model » (Ollama récent), « name » (ancien)
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `Ollama HTTP ${r.status}`);
    let reste = "";
    for await (const morceau of r.body) {
      reste += Buffer.from(morceau).toString();
      const lignes = reste.split("\n"); reste = lignes.pop();
      for (const l of lignes.filter(Boolean)) {
        const d = JSON.parse(l);
        if (d.error) throw new Error(d.error);
        if (d.total) Object.assign(telechargements[nom], { fait: d.completed || 0, total: d.total });
      }
    }
    if (reste.trim()) { const d = JSON.parse(reste); if (d.error) throw new Error(d.error); }   // dernière ligne sans retour à la ligne
    telechargements[nom] = { statut: "fini" };
    await lireModeles();
    if (!pret()) { config.modele = nom; await sauver(); }                  // premier modèle installé : on l'utilise
  } catch (e) { telechargements[nom] = { statut: "erreur", erreur: e.message }; }
}

// ---------- Atlas : on s'annonce et on attend un calcul (attente longue, 25 s max côté Atlas) ----------
const annonce = () => ({ nom: config.nom, version: VERSION, actif: actif && pret(), modele: config.modele || null, vision: Boolean(catalogue(config.modele)?.vision), usage: config.usage, gpu: materiel?.gpu?.nom || null, vram: materiel?.gpu?.vram || null, secondes: vitesse(), calculs: stats.calculs, reserve: Boolean(reserve) });
async function atlasPost(chemin, corps, ms, signal) {
  return fetch(`${config.atlas.replace(/\/$/, "")}${chemin}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Calcul-Cle": config.cle }, body: JSON.stringify(corps), signal: signal ? AbortSignal.any([AbortSignal.timeout(ms), signal]) : AbortSignal.timeout(ms) });
}
// Un réglage change (disponible, modèle…) : on coupe l'attente en cours pour qu'Atlas le sache tout de suite
let attenteEnCours = null, reveil = null;
const reannoncer = () => { attenteEnCours?.abort(); reveil?.(); };
const somme = (ms) => new Promise((r) => { const t = setTimeout(r, ms); reveil = () => { clearTimeout(t); r(); }; });
async function boucleAtlas() {
  for (;;) {
    if (!config.cle || !config.nom) { atlas = { etat: "a_configurer", erreur: null, vu: 0 }; reserve = null; await dormir(2000); continue; }
    const debut = Date.now(), coupe = new AbortController();
    attenteEnCours = coupe;
    try {
      const r = await atlasPost("/calcul/attendre", annonce(), 40000, coupe.signal);
      if (r.status === 401) { atlas = { etat: "cle_refusee", erreur: "Clé refusée par Atlas", vu: 0 }; reserve = null; await dormir(30000); continue; }
      if (!r.ok) throw new Error(`Atlas HTTP ${r.status}`);
      const d = await r.json();
      atlas = { etat: "connecte", erreur: null, vu: Date.now() };
      reserve = d.reserve || null;
      if (d.travail) await calculer(d.travail);
      else if (!annonce().actif) await somme(10000);                       // indisponible : on donne juste des nouvelles
      else if (Date.now() - debut < 1000) await dormir(1000);              // jamais de boucle folle si Atlas répond tout de suite
    } catch (e) {
      if (coupe.signal.aborted) continue;
      atlas = { etat: "injoignable", erreur: e.message, vu: atlas.vu }; reserve = null;
      await dormir(10000);
    }
  }
}
async function calculer(t) {
  enCalcul = true;
  const debut = Date.now();
  let resultat;
  try {
    if (!annonce().actif) throw new Error("PC rendu indisponible");        // rendu indisponible juste avant que le calcul arrive
    resultat = { id: t.id, texte: await generer(t.prompt, t.options, 300000, t.images) };
  }
  catch (e) { resultat = { id: t.id, erreur: e.message }; }
  const duree = Date.now() - debut;
  stats.calculs++; stats.dernier = new Date().toISOString(); stats.secondes = Math.round(duree / 100) / 10;
  if (!resultat.erreur) {
    if (mesures.modele !== config.modele) mesures = { modele: config.modele, durees: [] };
    mesures.durees = [...mesures.durees, duree].slice(-20);
  }
  await atlasPost("/calcul/resultat", resultat, 15000).catch(() => {});
  enCalcul = false;
}

// ---------- Interface web (http://localhost:8642) ----------
const json = (res, code, d) => { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(d)); };
const lireCorps = (req) => new Promise((ok) => { let s = ""; req.on("data", (c) => { s += c; }); req.on("end", () => { try { ok(JSON.parse(s || "{}")); } catch { ok({}); } }); });
function etat() {
  const bench = materiel && { ...materiel, usage: config.usage, budget: budget(materiel), conseille: conseiller(materiel), modele: pret() ? config.modele : null, secondes: pret() ? vitesse() : null };
  return { bench, version: VERSION, config: { ...config, cle: config.cle ? `${config.cle.slice(0, 6)}…` : "", claude_jeton: config.claude_jeton ? "enregistré" : "" }, clients: clients.etat(), actif, atlas, reserve: Boolean(reserve), enCalcul, stats, materiel, installes, telechargements,
    pret: pret(), anciens: anciens(),
    modeles: MODELES.map((m) => ({ ...m, installe: installes.includes(m.nom), possible: materiel ? m.memoire <= budget(materiel) : null, tient: tient(m) })) };
}
http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    if (req.method === "GET" && url.pathname === "/") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); return res.end(PAGE); }
    if (req.method === "GET" && /^\/fonts\/[a-z0-9-]+\.woff2$/.test(url.pathname)) {   // polices de l'interface (app/fonts), marche hors ligne
      const f = await fs.readFile(new URL(`.${url.pathname}`, import.meta.url)).catch(() => null);
      if (!f) return json(res, 404, { erreur: "Introuvable" });
      res.writeHead(200, { "Content-Type": "font/woff2", "Cache-Control": "max-age=86400" }); return res.end(f);
    }
    if (req.method === "GET" && url.pathname === "/api/etat") return json(res, 200, etat());
    if (req.method !== "POST") return json(res, 404, { erreur: "Introuvable" });
    const c = await lireCorps(req);
    // Pendant qu'Atlas nous a réservé pour un mail, rien ne bouge (sinon le modèle changerait au milieu d'un vote)
    if (reserve && url.pathname !== "/api/connexion") return json(res, 409, { erreur: "Calcul en cours pour Skyval : réessaie dans un instant." });
    if (url.pathname === "/api/connexion") {
      for (const k of ["nom", "atlas"]) if (typeof c[k] === "string" && c[k].trim()) config[k] = c[k].trim();
      if (typeof c.cle === "string" && c.cle.trim()) config.cle = c.cle.trim();
      if (typeof c.claude_jeton === "string" && /^sk-ant-[\w-]{20,}$/.test(c.claude_jeton.trim())) config.claude_jeton = c.claude_jeton.trim();   // claude setup-token (clients Skyval)
      await sauver(); reannoncer(); clients.reverifier(); return json(res, 200, etat());
    }
    if (url.pathname === "/api/reglages") {
      if (typeof c.actif === "boolean") actif = c.actif;
      if (typeof c.demarrage === "boolean") config.demarrage = c.demarrage;
      if (Number.isFinite(c.usage)) config.usage = Math.min(100, Math.max(10, Math.round(c.usage / 5) * 5));
      await sauver(); reannoncer(); return json(res, 200, etat());
    }
    if (url.pathname === "/api/modele") {
      const m = catalogue(c.nom);
      if (!m) {                                                            // ancien modèle : on peut seulement le supprimer du disque
        if (c.action !== "supprimer" || typeof c.nom !== "string" || !(await lireModeles()).includes(c.nom)) return json(res, 400, { erreur: "Modèle inconnu" });
        await ollama("/api/delete", { model: c.nom, name: c.nom }, 30000, "DELETE");   // Ollama : DELETE, pas POST (sinon 405)
        if (config.modele === c.nom) { config.modele = ""; await sauver(); }
        await lireModeles(); reannoncer(); return json(res, 200, etat());
      }
      if (c.action === "installer") installer(m.nom);
      else if (c.action === "utiliser") {
        if (!installes.includes(m.nom)) return json(res, 400, { erreur: "Installe-le d'abord" });
        if (!tient(m)) return json(res, 400, { erreur: `${m.nom} ne tient pas dans ta carte graphique : il tournerait sur le processeur, très lentement.` });
        config.modele = m.nom; await sauver();
      }
      else if (c.action === "supprimer") { await ollama("/api/delete", { model: m.nom, name: m.nom }, 30000, "DELETE"); if (config.modele === m.nom) config.modele = ""; await sauver(); await lireModeles(); }
      reannoncer(); return json(res, 200, etat());
    }
    json(res, 404, { erreur: "Introuvable" });
  } catch (e) { json(res, 500, { erreur: e.message }); }
}).listen(PORT, "0.0.0.0", () => console.log(`Skyval Calcul ${VERSION} : interface sur http://localhost:${PORT}`));

if (!process.env.OLLAMA_URL) lancerOllama();
(async () => {
  for (let i = 0; i < 30 && !(await lireModeles()).length && !(await fetch(OLLAMA).then((r) => r.ok).catch(() => false)); i++) await dormir(1000);
  materiel = await detecter();
  setInterval(async () => { if (!materiel?.gpu) materiel = await detecter(); }, 300000);   // carte pas vue au démarrage (pilote lent) : on réessaie
  setInterval(lireModeles, 30000);
  boucleAtlas();
})();
clients.demarrer({ config, data: DATA, version: VERSION, atlasPost: (chemin, corps, ms) => atlasPost(chemin, corps, ms) });   // sessions du PDG de Skyval, seulement si Atlas autorise ce PC
