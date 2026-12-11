// FLAVOURUSH QR loyalty server
// Setup:  npm i express cors better-sqlite3
// Run:    STAFF_PIN=482915 SITE_ORIGIN=https://your-site.com node server.js

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const Database = require('better-sqlite3');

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
  res.json({ ...publicCard(db.prepare('SELECT * FROM members WHERE id = ?').get(m.id)), added: true });
});

// Staff: give the reward and reset the card
app.post('/api/redeem', staffOnly, (req, res) => {
  const m = db.prepare('SELECT * FROM members WHERE id = ?').get(String(req.body.id || ''));
  if (!m) return res.status(404).json({ error: 'not_found' });
  if (m.stamps < GOAL) return res.status(400).json({ error: 'not_ready' });
  db.prepare('UPDATE members SET stamps = 0, rewards = rewards + 1 WHERE id = ?').run(m.id);
  db.prepare('INSERT INTO log (member, action, at) VALUES (?,?,?)').run(m.id, 'redeem', Date.now());
  res.json(publicCard(db.prepare('SELECT * FROM members WHERE id = ?').get(m.id)));
});

app.listen(process.env.PORT || 3000, () => console.log('Loyalty API running'));
