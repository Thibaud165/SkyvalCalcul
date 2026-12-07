// Skyval Calcul : sessions du PDG de Skyval (Claude Code) sur ce PC. Seulement si l'administrateur de Skyval a mis ce PC
// en « Clients » dans le data center (ses propres PC) : sinon rien ici ne se lance, rien n'est monté.
// Le dossier Skyval d'Atlas est monté par sshfs au même chemin qu'Atlas (/home/thiba/Skyval), et les transcriptions de
// Claude Code aussi : le PC ne garde rien. S'il s'éteint, Atlas reprend les sessions ailleurs, dans leur conversation.
// Toutes les 3 s : battement à Atlas (sessions en cours, lignes de leur flux, fins) ; Atlas répond quoi lancer et arrêter.
// Sans nouvelles d'Atlas depuis 30 s : le PC tue ses sessions (Atlas les déclare perdues à 75 s, jamais deux Claude
// sur la même conversation). Les hooks de Claude Code (curl 127.0.0.1:4600/api/hook) sont relayés à Atlas.
import http from "node:http";
import fs from "node:fs/promises";
import { spawn, execFile } from "node:child_process";
import os from "node:os";

const HOME = process.env.SKYVAL_HOME || "/home/thiba";
const SKYVAL = `${HOME}/Skyval`, PROJETS = `${HOME}/.claude/projects/-home-thiba-Skyval`;
const OUTILS = process.env.SKYVAL_OUTILS || "/opt/skyval-outils/node_modules";   // modules de outils/ pour ce PC (x86) : sharp, playwright…
const CLAUDE = process.env.CLAUDE_BIN || "claude";
const BATTEMENT = 3e3, BATTEMENT_LENT = 30e3;   // lent : PC pas (encore) autorisé
let COUPURE = 30e3;                             // Atlas le redonne à chaque battement (coupure_s)

const sessions = new Map();     // id → { proc, seq, lignes, fini, erreurs, arret }
let ctx = null;                 // { config, data, atlasPost, version }
let autorise = false, pret = false, raison = "", dernierOk = 0, preparation = null, clePublique = "", verifier = () => {};
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
const exec = (cmd, args, ms = 20000) => new Promise((ok) => execFile(cmd, args, { timeout: ms, env: { ...process.env, HOME } }, (e, out, err) => ok({ ok: !e, out: String(out || ""), err: String(err || e?.message || "") })));

export const reverifier = () => verifier();                                  // jeton Claude collé : on réessaie tout de suite
export const etat = () => ({ autorise, pret, raison, sessions: [...sessions.values()].filter((x) => !x.fini).length, cle_ssh: clePublique });

// ---------- Préparation : clé SSH, accès à Atlas, montages ----------
async function preparer() {
  const { config, data } = ctx;
  if (!config.claude_jeton) return "jeton Claude à coller ici (claude setup-token)";
  const ssh = `${data}/ssh`;
  await fs.mkdir(ssh, { recursive: true, mode: 0o700 });
  if (!(await fs.access(`${ssh}/id_ed25519`).then(() => true, () => false))) await exec("ssh-keygen", ["-t", "ed25519", "-N", "", "-q", "-C", `skyval-calcul ${config.nom}`, "-f", `${ssh}/id_ed25519`]);
  clePublique = (await fs.readFile(`${ssh}/id_ed25519.pub`, "utf8").catch(() => "")).trim();
  const hote = new URL(config.atlas).hostname;
  // « ssh thiba@rpi-atlas » (CLAUDE.md) marche aussi dans le conteneur
  const hosts = await fs.readFile("/etc/hosts", "utf8").catch(() => "");
  if (!/\srpi-atlas(\s|$)/m.test(hosts)) await fs.appendFile("/etc/hosts", `\n${hote} rpi-atlas\n`).catch(() => {});
  // ssh lit la config du compte (/root), pas celle de $HOME : on l'écrit pour tout le système (ssh, sshfs, les agents)
  const conf = `Host rpi-atlas ${hote}\n  HostName ${hote}\n  User thiba\n  IdentityFile ${ssh}/id_ed25519\n  UserKnownHostsFile ${ssh}/known_hosts\n  StrictHostKeyChecking accept-new\n  BatchMode yes\n  ConnectTimeout 10\n  ServerAliveInterval 5\n  ServerAliveCountMax 3\n`;
  await fs.mkdir("/etc/ssh/ssh_config.d", { recursive: true }).catch(() => {});
  await fs.writeFile("/etc/ssh/ssh_config.d/skyval.conf", conf, { mode: 0o644 }).catch(() => {});
  const compte = os.userInfo().homedir;
  await fs.mkdir(`${compte}/.ssh`, { recursive: true, mode: 0o700 });
  await fs.writeFile(`${compte}/.ssh/config`, conf, { mode: 0o600 });
  if (!(await exec("ssh", ["rpi-atlas", "true"])).ok) return "clé SSH de ce PC à autoriser sur Atlas";
  for (const [distant, local] of [["/home/thiba/Skyval", SKYVAL], ["/home/thiba/.claude/projects/-home-thiba-Skyval", PROJETS]]) {
    if ((await exec("mountpoint", ["-q", local])).ok) continue;
    await fs.mkdir(local, { recursive: true });
    const r = await exec("sshfs", [`rpi-atlas:${distant}`, local, "-o", "reconnect,ServerAliveInterval=5,ServerAliveCountMax=3,dir_cache=yes,dcache_timeout=5"]);
    if (!r.ok) return `montage d'Atlas impossible (${r.err.trim().split("\n").pop()})`;
  }
  const nm = `${SKYVAL}/outils/node_modules`;                                 // ceux d'Atlas sont pour son processeur (arm64)
  if (!(await exec("mountpoint", ["-q", nm])).ok) {
    const r = await exec("mount", ["--bind", OUTILS, nm]);
    if (!r.ok) return `modules des outils impossibles à monter (${r.err.trim().split("\n").pop()})`;
  }
  if (!(await exec(CLAUDE, ["--version"])).ok) return "Claude Code introuvable dans le conteneur";
  return "";
}
// Le montage répond encore ? (réseau coupé : sshfs se reconnecte tout seul quand il revient)
const vivant = async () => (await exec("stat", ["-c", "%s", `${SKYVAL}/CLAUDE.md`], 5000)).ok && (await exec("stat", ["-c", "%s", PROJETS], 5000)).ok;

// ---------- Sessions ----------
// On ne renvoie à Atlas que ce qu'il lit : les textes du PDG (pas ceux des agents) et le résultat final
function filtrer(ligne) {
  let e;
  try { e = JSON.parse(ligne); } catch { return null; }
  if (e.type === "assistant" && !e.parent_tool_use_id) {
    const texte = (e.message?.content || []).filter((b) => b.type === "text" && b.text?.trim()).map((b) => ({ type: "text", text: b.text.slice(0, 4000) }));
    return texte.length ? JSON.stringify({ type: "assistant", message: { content: texte } }) : null;
  }
  if (e.type === "result") return JSON.stringify({ type: "result", is_error: Boolean(e.is_error), result: String(e.result ?? "").slice(0, 2000) });
  return null;
}
function lancer({ id, args }) {
  if (sessions.has(id) || !pret || !Array.isArray(args)) return;
  const env = { HOME, PATH: process.env.PATH, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH || "/opt/ms-playwright", LANG: "C.UTF-8", TZ: "Europe/Paris", TERM: "dumb", CLAUDE_CODE_OAUTH_TOKEN: ctx.config.claude_jeton, SKYVAL_SESSION: "panel", SKYVAL_POSTE: ctx.config.nom || "pc", DISABLE_AUTOUPDATER: "1" };
  const x = { proc: null, seq: 0, lignes: [], fini: null, erreurs: "", arret: null };
  sessions.set(id, x);
  const proc = spawn(ctx.claude || CLAUDE, args.map(String), { cwd: ctx.dossier || SKYVAL, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  x.proc = proc;
  let reste = "";
  proc.stdout.on("data", (b) => {
    reste += b.toString();
    const lignes = reste.split("\n"); reste = lignes.pop();
    for (const l of lignes) { const f = filtrer(l); if (f) x.lignes.push(f); }
  });
  proc.stderr.on("data", (b) => { x.erreurs = (x.erreurs + b.toString()).slice(-2000); });
  proc.on("error", (e) => { x.fini ||= { code: 127, erreurs: `Claude Code ne se lance pas : ${e.message}` }; });
  proc.on("exit", (code, signal) => { clearTimeout(x.arret); x.fini ||= { code: code ?? (signal ? 130 : null), erreurs: x.erreurs }; });
  console.log(`Skyval : session ${id.slice(0, 8)} lancée`);
}
const groupe = (x, sig) => { try { process.kill(-x.proc.pid, sig); } catch { try { x.proc.kill(sig); } catch {} } };
function arreter(id) {                                                       // comme Ctrl+C, puis plus fort si elle traîne
  const x = sessions.get(id);
  if (!x || x.fini || x.arret || !x.proc) return;
  groupe(x, "SIGINT");
  x.arret = setTimeout(() => { groupe(x, "SIGTERM"); x.arret = setTimeout(() => groupe(x, "SIGKILL"), 7000); }, 8000);
}
// Atlas injoignable : on tue tout, tout de suite. Atlas reprendra ces sessions ailleurs (jamais deux Claude à la fois)
function couper(pourquoi) {
  for (const [id, x] of sessions) {
    if (x.fini || !x.proc) continue;
    groupe(x, "SIGKILL");
    x.fini = { code: null, erreurs: pourquoi };
    console.log(`Skyval : session ${id.slice(0, 8)} coupée (${pourquoi})`);
  }
}

// ---------- Battement ----------
async function battre() {
  if (!ctx.config.cle || !ctx.config.nom) return false;
  const corps = { pret, raison, cle_ssh: clePublique, version: ctx.version, sessions: [...sessions].map(([id, x]) => ({ id, seq: x.seq, lignes: x.lignes.slice(0, 500), fini: x.fini && x.lignes.length <= 500 ? x.fini : null })) };
  const r = await ctx.atlasPost("/sessions/battement", corps, 10000).catch(() => null);
  if (!r) return false;
  if (r.status === 401) { autorise = false; return true; }
  if (!r.ok) return false;
  const d = await r.json().catch(() => null);
  if (!d) return false;
  dernierOk = Date.now();
  if (autorise !== (d.autorise === true)) { autorise = d.autorise === true; setTimeout(verifier, 0); }
  if (d.coupure_s > 0) COUPURE = d.coupure_s * 1000;
  for (const [id, n] of Object.entries(d.recu || {})) {                     // lignes reçues par Atlas : on les oublie
    const x = sessions.get(id);
    if (!x) continue;
    const k = Math.max(0, Math.min(x.lignes.length, n - x.seq));
    x.lignes.splice(0, k); x.seq += k;
    if (x.fini && !x.lignes.length && corps.sessions.find((s) => s.id === id)?.fini) sessions.delete(id);   // sa fin est arrivée
  }
  for (const id of d.arreter || []) arreter(String(id));
  for (const t of d.lancer || []) lancer(t);
  return true;
}

export function demarrer(c) {
  ctx = c;
  // Relais des hooks de Claude Code : 127.0.0.1:4600 comme sur Atlas, réponse tout de suite
  http.createServer((req, res) => {
    let s = "";
    req.on("data", (b) => { s += b; if (s.length > 2e6) req.destroy(); });
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"ok":true}');
      if (req.method === "POST" && req.url === "/api/hook" && autorise) { try { ctx.atlasPost("/sessions/hook", JSON.parse(s), 10000).catch(() => {}); } catch {} }
    });
  }).on("error", (e) => console.log(`Skyval : relais des hooks impossible (${e.message})`)).listen(c.port_hooks ?? 4600, "127.0.0.1");
  // Garde-fou : plus de nouvelles d'Atlas → sessions tuées
  setInterval(() => { if (dernierOk && Date.now() - dernierOk > COUPURE) couper(`Atlas injoignable depuis ${Math.round(COUPURE / 1000)} s`); }, 1000).unref?.();
  // Préparation (et santé du montage) toutes les 30 s, et tout de suite quand Atlas autorise ce PC ou qu'un réglage change
  verifier = () => {
    if (preparation) return;
    preparation = (async () => {
      if (!autorise) { pret = false; raison = ""; return; }
      const r = await (ctx.preparer || preparer)().catch((e) => e.message);   // ctx.preparer / ctx.vivant : tests
      const ok = !r && await (ctx.vivant || vivant)();
      if (pret && !ok) couper("montage d'Atlas coupé");
      pret = ok; raison = r || (ok ? "" : "montage d'Atlas coupé");
    })().finally(() => { preparation = null; });
  };
  setInterval(verifier, 30e3);
  (async () => {
    for (;;) {
      const ok = await battre().catch(() => false);
      await dormir(autorise || sessions.size ? BATTEMENT : ok ? BATTEMENT_LENT : 10e3);
    }
  })();
}
export const _test = { sessions, filtrer, couper, battre, lancer, regler: (o) => { if ("pret" in o) pret = o.pret; if ("autorise" in o) autorise = o.autorise; } };
