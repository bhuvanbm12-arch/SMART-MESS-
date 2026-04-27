import express from "express";
import cors from "cors";
import path from "path";
import { createServer as createViteServer } from "vite";
import { DatabaseSync } from "node:sqlite";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";

const JWT_SECRET = process.env.JWT_SECRET || "super_secret_key_for_development";
const PORT = 3000;

function setupDatabase() {
  const db = new DatabaseSync('./database.sqlite');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      roll_number TEXT UNIQUE,
      name TEXT,
      password TEXT,
      role TEXT DEFAULT 'student'
    );

    CREATE TABLE IF NOT EXISTS polls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      type TEXT,
      date TEXT,
      FOREIGN KEY(user_id) REFERENCES users(id),
      UNIQUE(user_id, type, date)
    );

    CREATE TABLE IF NOT EXISTS menu_selections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      poll_id INTEGER,
      item_name TEXT,
      FOREIGN KEY(poll_id) REFERENCES polls(id)
    );

    CREATE TABLE IF NOT EXISTS consumptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      type TEXT,
      date TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id)
    );
    
    CREATE TABLE IF NOT EXISTS billing (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      amount INTEGER,
      date TEXT,
      description TEXT,
      FOREIGN KEY(user_id) REFERENCES users(id)
    );
  `);


  // Insert a mock admin
  const adminHash = bcrypt.hashSync('admin123', 10);
  try {
    db.prepare('INSERT INTO users (roll_number, name, password, role) VALUES (?, ?, ?, ?)').run('admin', 'Administrator', adminHash, 'admin');
  } catch(e) {}

  return db;
}

async function startServer() {
  const app = express();
  app.use(express.json());
  app.use(cors());

  const db = setupDatabase();

  // Authentication Middleware
  const authenticateToken = (req: any, res: any, next: any) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    
    if (token == null) return res.sendStatus(401);

    jwt.verify(token, JWT_SECRET, (err: any, user: any) => {
      if (err) return res.sendStatus(403);
      req.user = user;
      next();
    });
  };

  // --- API Routes ---

  // Auth: Register
  app.post('/api/auth/register', async (req, res) => {
    const { roll_number, name, password } = req.body;
    try {
      const hashedPassword = await bcrypt.hash(password, 10);
      db.prepare('INSERT INTO users (roll_number, name, password) VALUES (?, ?, ?)').run(roll_number, name, hashedPassword);
      res.status(201).json({ message: 'User created' });
    } catch (e: any) {
      if (e.message.includes('UNIQUE')) {
        res.status(400).json({ error: 'Roll number already exists' });
      } else {
        res.status(500).json({ error: e.message });
      }
    }
  });

  // Auth: Login
  app.post('/api/auth/login', async (req, res) => {
    const { roll_number, password } = req.body;
    const user = db.prepare('SELECT * FROM users WHERE roll_number = ?').get(roll_number) as any;
    
    if (user && await bcrypt.compare(password, user.password)) {
      const token = jwt.sign({ id: user.id, roll_number: user.roll_number, role: user.role, name: user.name }, JWT_SECRET, { expiresIn: '7d' });
      res.json({ token, user: { id: user.id, roll_number: user.roll_number, name: user.name, role: user.role } });
    } else {
      res.status(401).json({ error: 'Invalid credentials' });
    }
  });

  // User Profile
  app.get('/api/auth/me', authenticateToken, (req: any, res: any) => {
    const user = db.prepare('SELECT id, roll_number, name, role FROM users WHERE id = ?').get(req.user.id);
    res.json(user);
  });

  // Polls: Get current
  app.get('/api/polls/current', authenticateToken, (req: any, res: any) => {
    // Determine active poll based on time
    // For demo purposes, we will return the type and active state based on strict hours, but maybe allow client to override?
    const clientTime = req.query.time ? new Date(req.query.time as string) : new Date();
    const hours = clientTime.getHours();
    const minutes = clientTime.getMinutes();
    const timeFloat = hours + minutes / 60;
    const today = clientTime.toISOString().split('T')[0];

    let activeType = null;
    if (timeFloat >= 8.0 && timeFloat < 8.5) {
      activeType = 'breakfast';
    } else if (timeFloat >= 10.0 && timeFloat < 10.5) {
      activeType = 'lunch';
    } else if (timeFloat >= 15.5 && timeFloat < 16.0) {
      activeType = 'dinner';
    }

    if (!activeType) {
      return res.json({ activeType: null, message: "No active polls right now." });
    }

    // Check if user already submitted
    const existingPoll = db.prepare('SELECT id FROM polls WHERE user_id = ? AND type = ? AND date = ?').get(req.user.id, activeType, today) as any;

    if (existingPoll) {
      return res.json({ activeType, submitted: true, pollId: existingPoll.id });
    }

    res.json({ activeType, submitted: false });
  });

  // Polls: Submit Intent (creates poll entry and applies billing)
  app.post('/api/polls', authenticateToken, (req: any, res: any) => {
    const { type, date } = req.body; // activeType and today's date
    const costs: Record<string, number> = { breakfast: 50, lunch: 60, dinner: 75 };
    
    if (!costs[type]) return res.status(400).json({ error: "Invalid poll type" });

    try {
      const result = db.prepare('INSERT INTO polls (user_id, type, date) VALUES (?, ?, ?)').run(req.user.id, type, date);
      
      // Auto-bill
      db.prepare('INSERT INTO billing (user_id, amount, date, description) VALUES (?, ?, ?, ?)').run(req.user.id, costs[type], date, `Poll participation: ${type}`);
      
      res.json({ success: true, pollId: result.lastInsertRowid });
    } catch (e: any) {
      res.status(400).json({ error: "Poll already submitted or error" });
    }
  });

  // Menu: Submit specific choices
  app.post('/api/menu', authenticateToken, (req: any, res: any) => {
    const { pollId, items } = req.body; 
    try {
      const insert = db.prepare('INSERT INTO menu_selections (poll_id, item_name) VALUES (?, ?)');
      for (const item of items) {
        insert.run(pollId, item);
      }
      res.json({ success: true });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  // Consumption: "Take Food Now"
  app.post('/api/consume', authenticateToken, (req: any, res: any) => {
    const { type, date } = req.body;
    try {
      db.prepare('INSERT INTO consumptions (user_id, type, date) VALUES (?, ?, ?)').run(req.user.id, type, date);
      res.json({ success: true });
    } catch (e: any) {
      res.status(500).json({ error: "Already consumed or error" });
    }
  });

  // Billing: Get User Bills
  app.get('/api/billing/me', authenticateToken, (req: any, res: any) => {
    const bills = db.prepare('SELECT * FROM billing WHERE user_id = ? ORDER BY date DESC').all(req.user.id);
    res.json(bills);
  });

  // Analytics: For Admin
  app.get('/api/analytics', authenticateToken, (req: any, res: any) => {
    if (req.user.role !== 'admin') return res.sendStatus(403);
    const date = req.query.date || new Date().toISOString().split('T')[0];

    const pollCounts = db.prepare('SELECT type, COUNT(*) as count FROM polls WHERE date = ? GROUP BY type').all(date) as any[];
    
    // Convert to a structured object
    const planned = { breakfast: 0, lunch: 0, dinner: 0 };
    pollCounts.forEach(r => { (planned as any)[r.type] = r.count; });

    const consumptionCounts = db.prepare('SELECT type, COUNT(*) as count FROM consumptions WHERE date = ? GROUP BY type').all(date) as any[];
    const actual = { breakfast: 0, lunch: 0, dinner: 0 };
    consumptionCounts.forEach(r => { (actual as any)[r.type] = r.count; });

    const menuCounts = db.prepare(`
      SELECT m.item_name, p.type, COUNT(*) as count 
      FROM menu_selections m 
      JOIN polls p ON m.poll_id = p.id 
      WHERE p.date = ? 
      GROUP BY m.item_name, p.type
    `).all(date);

    res.json({ planned, actual, menuCounts });
  });

  // Admin: Get all students billing
  app.get('/api/admin/billing', authenticateToken, (req: any, res: any) => {
    if (req.user.role !== 'admin') return res.sendStatus(403);
    const bills = db.prepare(`
      SELECT u.name, u.roll_number, b.date, b.amount, b.description 
      FROM billing b 
      JOIN users u ON b.user_id = u.id 
      ORDER BY b.date DESC
    `).all();
    res.json(bills);
  });

  // --- Vite Middleware ---
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer().catch(console.error);
