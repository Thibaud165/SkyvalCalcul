// Test de bout en bout des sessions Skyval sur un PC (clients.mjs) contre le vrai distant.mjs d'Atlas, avec un faux
// Atlas (serveur local) et un faux Claude (node qui écrit du stream-json). Rien n'est monté, rien n'est lancé pour de vrai.
// node app/test-clients.mjs [chemin de Skyval/outils/distant.mjs]   (environ 20 s)
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import * as clients from "./clients.mjs";

const distant = await import(process.argv[2] || path.join(os.homedir(), "Skyval/outils/distant.mjs"));
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
const attendre = async (f, ms = 15000, quoi = "") => { const fin = Date.now() + ms; while (Date.now() < fin) { if (await f()) return; await dormir(100); } throw new Error(`trop long : ${quoi}`); };
const vivant = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// Faux Claude : une ligne de texte du PDG, une ligne d'outil (filtrée), puis attend N s (ou toujours), puis le résultat
const dossier = await fs.mkdtemp(path.join(os.tmpdir(), "skyval-test-"));
const faux = path.join(dossier, "claude");
await fs.writeFile(faux, `#!/usr/bin/env node
const n = Number(process.argv[process.argv.indexOf("--attendre") + 1] || 0);
console.log(JSON.stringify({ type: "system", subtype: "init" }));
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Bonjour depuis le PC" }, { type: "tool_use", name: "Bash", input: { command: "x".repeat(50000) } }] } }));
console.log(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "y".repeat(50000) }] } }));
process.on("SIGINT", () => { console.log(JSON.stringify({ type: "result", is_error: false, result: "arrêté" })); process.exit(130); });
setTimeout(() => { console.log(JSON.stringify({ type: "result", is_error: false, result: "fini" })); process.exit(0); }, n < 0 ? 1e9 : n * 1000);
`, { mode: 0o755 });

// Faux Atlas : /sessions/battement → distant.battement (comme calcul.mjs), coupure courte pour le test
let enLigne = true, hooks = [], coupure = 3;
const confiance = { clients: true, places: 3, nom: "PC test" };
const adoptees = [];
distant.init({ confiance: () => confiance, adopter: (p) => { adoptees.push(p.id); return true; } });
const atlas = http.createServer((req, res) => {
  let s = ""; req.on("data", (b) => { s += b; });
  req.on("end", () => {
    if (!enLigne) { req.socket.destroy(); return; }
    const c = JSON.parse(s || "{}");
    if (req.url === "/sessions/hook") { hooks.push(c); res.end("{}"); return; }
    const r = distant.battement("pc", c);
    res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ...r, coupure_s: coupure }));
  });
});
await new Promise((ok) => atlas.listen(0, "127.0.0.1", ok));
const URL_ATLAS = `http://127.0.0.1:${atlas.address().port}`;
const config = { nom: "PC test", cle: "sky-test", claude_jeton: "sk-ant-test", atlas: URL_ATLAS };
clients.demarrer({ config, data: dossier, version: "test", claude: faux, dossier, port_hooks: 0,
  preparer: async () => "", vivant: async () => true,
  atlasPost: (chemin, corps, ms) => fetch(`${URL_ATLAS}${chemin}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(corps), signal: AbortSignal.timeout(ms) }) });

// 1. Le PC se présente, Atlas l'autorise, il se prépare et devient une place
await attendre(() => distant.placeLibre() === "pc", 15000, "PC prêt");
assert.equal(distant.placesLibres(), 3);

// 2. Une session qui finit seule : texte du PDG reçu (sans les lignes d'outils), puis la fin
const sortie = (proc) => { const r = { lignes: [], code: undefined }; proc.stdout.on("data", (b) => r.lignes.push(...b.toString().split("\n").filter(Boolean))); proc.on("exit", (c) => { r.code = c; }); return r; };
const p1 = distant.lancer("pc", "session-0001", ["--attendre", "1"]), s1 = sortie(p1);
await attendre(() => s1.code !== undefined, 15000, "fin de la session 1");
assert.equal(s1.code, 0);
assert.equal(s1.lignes.length, 2, "texte du PDG + résultat, rien d'autre");
assert.match(s1.lignes[0], /Bonjour depuis le PC/); assert.ok(!s1.lignes[0].includes("tool_use"));
assert.match(s1.lignes[1], /"result":"fini"/);
await attendre(() => clients._test.sessions.size === 0, 8000, "fin oubliée par le PC après accusé de réception");

// 3. Arrêt demandé par Atlas (pause, budget) : Ctrl+C sur le PC
const p2 = distant.lancer("pc", "session-0002", ["--attendre", "-1"]), s2 = sortie(p2);
await attendre(() => clients._test.sessions.get("session-0002")?.proc, 10000, "session 2 lancée");
p2.kill("SIGINT");
await attendre(() => s2.code !== undefined, 15000, "arrêt de la session 2");
assert.equal(s2.code, 130); assert.equal(p2.perdu, false);

// 4. Atlas injoignable (réseau coupé) : le PC tue sa session après la coupure, Atlas la déclare perdue plus tard
const p3 = distant.lancer("pc", "session-0003", ["--attendre", "-1"]), s3 = sortie(p3);
await attendre(() => clients._test.sessions.get("session-0003")?.proc && p3.vu, 10000, "session 3 en cours");
const pid3 = clients._test.sessions.get("session-0003").proc.pid;
enLigne = false;
await attendre(() => !vivant(pid3), (coupure + 5) * 1000, "le PC tue sa session sans Atlas");
assert.equal(s3.code, undefined, "Atlas ne l'a pas encore déclarée perdue");
distant.surveiller(Date.now() + distant.PERDU + 1);
assert.equal(p3.perdu, true); assert.equal(s3.code, null);
// Atlas revient : la fin « coupée » arrive, sans relancer ni adopter quoi que ce soit
enLigne = true;
await attendre(() => clients._test.sessions.size === 0, 15000, "PC remis à zéro");
assert.equal(adoptees.length, 0);

// 5. Panel redémarré pendant qu'une session tourne : le PC la montre, Atlas l'adopte et reçoit la suite
const p4 = distant.lancer("pc", "session-0004", ["--attendre", "8"]);
await attendre(() => p4.vu, 10000, "session 4 en cours");
distant._postes.get("pc").procs.delete("session-0004");                 // le panel l'a oubliée (redémarrage)
await attendre(() => adoptees.includes("session-0004"), 10000, "session 4 adoptée");
const p4b = distant._postes.get("pc").procs.get("session-0004"), s4 = sortie(p4b);
await attendre(() => s4.code !== undefined, 15000, "fin de la session 4 adoptée");
assert.equal(s4.code, 0); assert.ok(s4.lignes.some((l) => /"result":"fini"/.test(l)));

await fs.rm(dossier, { recursive: true, force: true });
console.log("clients : tous les cas passent");
process.exit(0);
