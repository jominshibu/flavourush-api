// FLAVOURUSH QR loyalty server
// Setup:  npm i express cors better-sqlite3
// Run:    STAFF_PIN=482915 SITE_ORIGIN=https://your-site.com node server.js

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const jwt = require('jsonwebtoken');

const GOAL = 10;                    // stamps needed for a reward
const COOLDOWN_MIN = 30;            // one stamp per customer every N minutes (stops double scans)
const STAFF_PIN = process.env.STAFF_PIN;
if (!STAFF_PIN) throw new Error('Set STAFF_PIN');

const db = new Database(process.env.DB_PATH || 'loyalty.db');
db.exec(`
  CREATE TABLE IF NOT EXISTS members (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, phone TEXT UNIQUE NOT NULL, email TEXT,
    stamps INTEGER DEFAULT 0, rewards INTEGER DEFAULT 0, last_stamp INTEGER DEFAULT 0, created INTEGER
  );
  CREATE TABLE IF NOT EXISTS log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, member TEXT, action TEXT, at INTEGER
  );
`);

const app = express();
app.use(express.json());
app.use(cors({ origin: process.env.SITE_ORIGIN || '*' }));

function staffOnly(req, res, next) {
  const given = Buffer.from(String(req.get('x-staff-pin') || ''));
  const real = Buffer.from(STAFF_PIN);
  if (given.length !== real.length || !crypto.timingSafeEqual(given, real)) {
    return res.status(401).json({ error: 'bad_pin' });
  }
  next();
}

const publicCard = m => ({ id: m.id, name: m.name, stamps: m.stamps, goal: GOAL, rewards: m.rewards });


// ---------- Google Wallet (optional: only active when the 3 GOOGLE_ variables are set) ----------
const G = {
  issuer: process.env.GOOGLE_ISSUER_ID,
  email: process.env.GOOGLE_SA_EMAIL,
  key: (process.env.GOOGLE_SA_PRIVATE_KEY || '').replace(/\\n/g, '\n')
};
const googleOn = !!(G.issuer && G.email && G.key);
const CLASS_ID = `${G.issuer}.flavourush_rewards`;
const LOGO = 'https://raw.githubusercontent.com/jominshibu/flavourush/main/logo.png';
const WALLET_API = 'https://walletobjects.googleapis.com/walletobjects/v1';

async function googleToken() {
  const now = Math.floor(Date.now() / 1000);
  const assertion = jwt.sign(
    { iss: G.email, scope: 'https://www.googleapis.com/auth/wallet_object.issuer',
      aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 },
    G.key, { algorithm: 'RS256' }
  );
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion })
  });
  const j = await r.json();
  if (!j.access_token) throw new Error('Google token failed');
  return j.access_token;
}

async function gfetch(path, opts = {}) {
  const t = await googleToken();
  return fetch(WALLET_API + path, { ...opts, headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' } });
}

function walletObject(m) {
  return {
    id: `${G.issuer}.${m.id}`,
    classId: CLASS_ID,
    state: 'ACTIVE',
    accountId: m.id.slice(0, 8),
    accountName: m.name,
    loyaltyPoints: { label: 'Stamps', balance: { string: `${m.stamps} / ${GOAL}` } },
    textModulesData: [{
      id: 'progress', header: 'Reward',
      body: m.stamps >= GOAL ? 'Reward ready! Show this card at the truck.' : `${GOAL - m.stamps} more to your reward`
    }],
    barcode: { type: 'QR_CODE', value: 'FR:' + m.id, alternateText: m.id.slice(0, 8) }
  };
}

async function ensureWalletClass() {
  if (!googleOn) return;
  try {
    const r = await gfetch(`/loyaltyClass/${CLASS_ID}`);
    if (r.status === 200) return;
    const c = await gfetch('/loyaltyClass', {
      method: 'POST',
      body: JSON.stringify({
        id: CLASS_ID, issuerName: 'FLAVOURUSH', programName: 'FLAVOURUSH Rewards',
        programLogo: { sourceUri: { uri: LOGO }, contentDescription: { defaultValue: { language: 'en-GB', value: 'FLAVOURUSH logo' } } },
        hexBackgroundColor: '#111111', reviewStatus: 'UNDER_REVIEW'
      })
    });
    console.log('Wallet class create status:', c.status);
  } catch (e) { console.error('Wallet class setup failed:', e.message); }
}

// Push the new stamp count to the card already in the customer's wallet
async function syncWallet(id) {
  if (!googleOn) return;
  try {
    const m = db.prepare('SELECT * FROM members WHERE id = ?').get(id);
    if (!m) return;
    await gfetch(`/loyaltyObject/${G.issuer}.${id}`, { method: 'PATCH', body: JSON.stringify(walletObject(m)) });
  } catch (e) { /* card may not be saved to a wallet yet */ }
}

// Customer: get the "Add to Google Wallet" link
app.get('/api/wallet/google/:id', (req, res) => {
  if (!googleOn) return res.status(501).json({ error: 'not_configured' });
  const m = db.prepare('SELECT * FROM members WHERE id = ?').get(req.params.id);
  if (!m) return res.sendStatus(404);
  const token = jwt.sign(
    { iss: G.email, aud: 'google', typ: 'savetowallet', origins: [process.env.SITE_ORIGIN || 'https://flavourush.co.uk'],
      payload: { loyaltyObjects: [walletObject(m)] } },
    G.key, { algorithm: 'RS256' }
  );
  res.json({ url: `https://pay.google.com/gp/v/save/${token}` });
});

// Customer: create card
app.post('/api/join', (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 60);
  const phone = String(req.body.phone || '').replace(/[^\d+]/g, '').slice(0, 20);
  const email = String(req.body.email || '').trim().slice(0, 100);
  if (!name || phone.length < 6) return res.status(400).json({ error: 'invalid' });

  if (db.prepare('SELECT 1 FROM members WHERE phone = ?').get(phone)) {
    return res.status(409).json({ error: 'exists' });
  }
  const id = crypto.randomUUID();
  db.prepare('INSERT INTO members (id,name,phone,email,created) VALUES (?,?,?,?,?)')
    .run(id, name, phone, email, Date.now());
  res.json(publicCard(db.prepare('SELECT * FROM members WHERE id = ?').get(id)));
});

// Customer: read own card (the unguessable id is the key)
app.get('/api/card/:id', (req, res) => {
  const m = db.prepare('SELECT * FROM members WHERE id = ?').get(req.params.id);
  if (!m) return res.sendStatus(404);
  res.json(publicCard(m));
});

// Staff: scan -> add one stamp automatically
app.post('/api/stamp', staffOnly, (req, res) => {
  const m = db.prepare('SELECT * FROM members WHERE id = ?').get(String(req.body.id || ''));
  if (!m) return res.status(404).json({ error: 'not_found' });

  if (m.stamps >= GOAL) return res.json({ ...publicCard(m), added: false, reason: 'reward_ready' });

  const waitMs = m.last_stamp + COOLDOWN_MIN * 60000 - Date.now();
  if (waitMs > 0) {
    return res.status(429).json({ ...publicCard(m), added: false, reason: 'cooldown', minutes: Math.ceil(waitMs / 60000) });
  }
  db.prepare('UPDATE members SET stamps = stamps + 1, last_stamp = ? WHERE id = ?').run(Date.now(), m.id);
  db.prepare('INSERT INTO log (member, action, at) VALUES (?,?,?)').run(m.id, 'stamp', Date.now());
  syncWallet(m.id);
  res.json({ ...publicCard(db.prepare('SELECT * FROM members WHERE id = ?').get(m.id)), added: true });
});

// Staff: give the reward and reset the card
app.post('/api/redeem', staffOnly, (req, res) => {
  const m = db.prepare('SELECT * FROM members WHERE id = ?').get(String(req.body.id || ''));
  if (!m) return res.status(404).json({ error: 'not_found' });
  if (m.stamps < GOAL) return res.status(400).json({ error: 'not_ready' });
  db.prepare('UPDATE members SET stamps = 0, rewards = rewards + 1 WHERE id = ?').run(m.id);
  db.prepare('INSERT INTO log (member, action, at) VALUES (?,?,?)').run(m.id, 'redeem', Date.now());
  syncWallet(m.id);
  res.json(publicCard(db.prepare('SELECT * FROM members WHERE id = ?').get(m.id)));
});

app.listen(process.env.PORT || 3000, () => { console.log('Loyalty API running'); ensureWalletClass(); });
