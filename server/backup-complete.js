'use strict';
/**
 * Sauvegarde COMPLÈTE en un seul fichier .zip, et import d'une sauvegarde.
 *  - data/crm.db        : la base (copie cohérente déjà vérifiée)
 *  - data/uploads/...   : documents et photos
 *  - code/...           : le code du CRM (front end React + back end Node), sans node_modules ni secrets
 *  - manifest.json, LISEZMOI.txt
 * L'import accepte ce .zip (ou un fichier .db seul) : il est vérifié puis ajouté à la liste des sauvegardes
 * sous le nom « importe-… ». Rien n'est remplacé tant qu'on ne clique pas « Restaurer ».
 * Le code contenu dans le zip n'est jamais exécuté ni appliqué : il sert à réinstaller le CRM ailleurs.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const JSZip = require('jszip');
const multer = require('multer');
const { localParts } = require('./lib');
const { audit } = require('./security');

const MAX_IMPORT = 500 * 1024 * 1024;
const CODE_ROOT = path.resolve(__dirname, '..');
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'backups', 'uploads', 'coverage', '.claude']);
const SKIP_FILE = /(\.db(-wal|-shm|-journal)?|\.sqlite3?)$|^\.env|crm-secret|\.log$|^HANDOFF/i;
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'binary');

// Liste des fichiers du code (front end + back end), sans dépendances, données ni secrets
function codeFiles(root = CODE_ROOT, rel = '', out = []) {
  let entries = [];
  try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) codeFiles(root, r, out); continue; }
    if (!e.isFile() || SKIP_FILE.test(e.name)) continue;
    const full = path.join(root, r);
    try { if (fs.statSync(full).size <= 10 * 1024 * 1024) out.push(r); } catch { /* fichier disparu */ }
  }
  return out;
}

function addTree(zip, src, prefix) {
  let n = 0;
  if (!fs.existsSync(src)) return n;
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const full = path.join(src, e.name);
    if (e.isDirectory()) { n += addTree(zip, full, `${prefix}/${e.name}`); continue; }
    if (e.isFile()) { zip.file(`${prefix}/${e.name}`, fs.createReadStream(full)); n++; }
  }
  return n;
}

const README = (meta) => `SAUVEGARDE COMPLÈTE DU CRM — ${meta.name}
Créée le ${meta.at}

CONTENU
- data/crm.db       la base de données (clients, soumissions, prospects, chantiers…)
- data/uploads/     les documents et photos
- code/             le code du CRM : client/ (front end React) et server/ (back end Node)
- manifest.json     le résumé (nombre de clients, date, version du code)

RESTAURER LES DONNÉES DANS LE CRM
CRM → Sécurité et sauvegardes → « Importer une sauvegarde » → choisir ce fichier .zip.
La sauvegarde apparaît dans la liste (« Importée ») ; cliquer « Restaurer ».
L'état actuel est d'abord sauvegardé automatiquement.

RÉINSTALLER LE CRM AILLEURS (avec le code)
1. Mettre le dossier code/ dans un nouveau dépôt GitHub PRIVÉ, puis le brancher à Railway
   (ajouter un volume et la variable DB_PATH, ex. /data/crm.db).
2. Variables obligatoires : CRM_PASSWORD (8 caractères ou plus). Facultatives : SECRETS_KEY,
   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET, TWILIO_*, ANTHROPIC_API_KEY, CRM_PUBLIC_URL.
3. Une fois en ligne, importer ce .zip comme ci-dessus.

IMPORTANT
- Ce fichier contient les données de vos clients : gardez-le en lieu sûr.
- Aucun mot de passe ni clé n'est inclus. Les connexions Google et Meta devront être refaites
  sur un nouveau serveur (les jetons sont chiffrés avec une clé qui n'est pas dans la sauvegarde).
`;

function register(app, { auth, backup }) {
  const { backupsDir, NAME_RE, inspect } = backup;

  // --- télécharger une sauvegarde complète (.zip)
  app.get('/api/backups/:name/complet', auth, async (req, res) => {
    const name = req.params.name;
    if (!NAME_RE.test(name)) return res.status(400).json({ message: 'Nom invalide' });
    const dir = path.join(backupsDir, name), dbFile = path.join(dir, 'crm.db');
    if (!fs.existsSync(dbFile)) return res.status(404).json({ message: 'Sauvegarde introuvable' });
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); } catch { meta = { name }; }
    const zip = new JSZip();
    zip.file('data/crm.db', fs.createReadStream(dbFile));
    const documents = addTree(zip, path.join(dir, 'uploads'), 'data/uploads');
    const files = codeFiles();
    for (const f of files) zip.file(`code/${f}`, fs.createReadStream(path.join(CODE_ROOT, f)));
    const manifest = { format: 'crm-sauvegarde-complete', version: 1, name, at: meta.at || null, counts: meta.counts || null, documents, code_files: files.length,
      commit: process.env.RAILWAY_GIT_COMMIT_SHA || null, generated_at: new Date().toISOString() };
    zip.file('manifest.json', JSON.stringify(manifest, null, 1));
    zip.file('LISEZMOI.txt', README({ ...meta, name }));
    await audit({ actor: req.session?.user || req.session?.id, action: 'sauvegarde-complete-telechargee', details: name });
    res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="crm-sauvegarde-complete-${name}.zip"` });
    zip.generateNodeStream({ type: 'nodebuffer', streamFiles: true, compression: 'DEFLATE', compressionOptions: { level: 6 } })
      .on('error', e => { console.error('[sauvegarde-complete]', e.message); res.destroy(e); })
      .pipe(res);
  });

  // --- importer une sauvegarde (.zip complet ou .db)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-import-'));
  const upload = multer({ dest: tmp, limits: { fileSize: MAX_IMPORT, files: 1 } });
  app.post('/api/backups/import', auth, (req, res, next) => upload.single('fichier')(req, res, err => {
    if (err) return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ message: err.code === 'LIMIT_FILE_SIZE' ? 'Fichier trop gros (500 Mo maximum).' : 'Envoi du fichier impossible.' });
    next();
  }), async (req, res) => {
    const f = req.file;
    if (!f) return res.status(400).json({ message: 'Choisis un fichier de sauvegarde (.zip ou .db).' });
    const { date, time } = localParts();
    const name = `importe-${date}_${time.replace(':', '')}`;
    const final = path.join(backupsDir, name);
    // on prépare dans un dossier temporaire : un import raté ne touche jamais une sauvegarde existante
    const dir = path.join(backupsDir, `.import-${process.pid}-${Date.now()}`);
    try {
      const head = Buffer.alloc(16);
      const fd = fs.openSync(f.path, 'r'); fs.readSync(fd, head, 0, 16, 0); fs.closeSync(fd);
      fs.mkdirSync(dir, { recursive: true });
      let documents = 0;
      if (head.equals(SQLITE_MAGIC)) {
        fs.copyFileSync(f.path, path.join(dir, 'crm.db'));
      } else if (head[0] === 0x50 && head[1] === 0x4b) { // « PK » : archive zip
        const zip = await JSZip.loadAsync(fs.readFileSync(f.path));
        const dbEntry = zip.file('data/crm.db') || zip.file('crm.db') || zip.file(/(^|\/)crm\.db$/)[0];
        if (!dbEntry) throw Object.assign(new Error('Ce zip ne contient pas de base de données (data/crm.db).'), { status: 400 });
        fs.writeFileSync(path.join(dir, 'crm.db'), await dbEntry.async('nodebuffer'));
        const uploadsDir = path.join(dir, 'uploads');
        for (const entry of Object.values(zip.files)) {
          const m = /^(?:data\/)?uploads\/(.+)$/.exec(entry.name);
          if (!m || entry.dir) continue;
          const rel = path.normalize(m[1]);
          if (rel.startsWith('..') || path.isAbsolute(rel) || rel.includes('\0')) continue; // jamais hors du dossier
          const out = path.join(uploadsDir, rel);
          if (!out.startsWith(uploadsDir + path.sep)) continue;
          fs.mkdirSync(path.dirname(out), { recursive: true });
          fs.writeFileSync(out, await entry.async('nodebuffer'));
          documents++;
        }
      } else {
        throw Object.assign(new Error('Format non reconnu : envoie un .zip de sauvegarde complète ou un fichier .db du CRM.'), { status: 400 });
      }
      const check = await inspect(path.join(dir, 'crm.db')).catch(() => null);
      if (!check || check.integrity !== 'ok') throw Object.assign(new Error('Cette base de données est endommagée ou illisible.'), { status: 409 });
      if (check.counts.clients == null) throw Object.assign(new Error('Ce fichier n’est pas une base du CRM (table des clients absente).'), { status: 400 });
      const meta = { name, kind: 'importe', at: new Date().toISOString(), size: fs.statSync(path.join(dir, 'crm.db')).size, counts: check.counts, uploads: documents, source: String(f.originalname || '').slice(0, 120) };
      fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 1));
      fs.rmSync(final, { recursive: true, force: true });
      fs.renameSync(dir, final);
      await audit({ actor: req.session?.user || req.session?.id, action: 'sauvegarde-importee', details: `${name} (${meta.source})` });
      res.status(201).json(meta);
    } catch (e) {
      fs.rmSync(dir, { recursive: true, force: true });
      res.status(e.status || 500).json({ message: e.status ? e.message : 'Import impossible : fichier illisible.' });
    } finally {
      fs.rmSync(f.path, { force: true });
    }
  });
}

module.exports = { register, codeFiles };
