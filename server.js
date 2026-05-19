const path = require("path");
const express = require("express");
const session = require("express-session");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const { initDatabase } = require("./database");

const PORT = process.env.PORT || 3847;

let db;

function logActivity(userId, action, detail) {
  db.run(
    "INSERT INTO activity_log (user_id, action, detail) VALUES (?, ?, ?)",
    [userId ?? null, action, detail ?? null]
  );
}

function seedDefaultUsers() {
  const defaults = [
    {
      username: "profesor",
      password: "profesor2026",
      role: "profesor",
      full_name: "Docente Contabilidad Gubernamental",
    },
    {
      username: "estudiante",
      password: "estudiante2026",
      role: "estudiante",
      full_name: "Estudiante Demo",
      student_code: "INCOS-0001",
      career: "Contabilidad",
    },
  ];

  for (const user of defaults) {
    const exists = db.get(
      "SELECT id FROM users WHERE LOWER(username) = LOWER(?)",
      [user.username]
    );
    if (exists) continue;
    db.run(
      `INSERT INTO users (username, password_hash, role, full_name, student_code, career)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        user.username,
        bcrypt.hashSync(user.password, 10),
        user.role,
        user.full_name,
        user.student_code ?? null,
        user.career ?? null,
      ]
    );
    logActivity(null, "seed_user", user.username);
  }
}

function createApp() {
  const app = express();
  app.use(cors({ origin: true, credentials: true }));
  app.use(express.json({ limit: "12mb" }));
  app.use(
    session({
      name: "cg.sid",
      secret: process.env.SESSION_SECRET || "cg-bolivia-dev-secret-change-in-production",
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        sameSite: "lax",
        secure: false,
        maxAge: 7 * 24 * 60 * 60 * 1000,
      },
    })
  );

  function currentUser(req) {
    if (!req.session.userId) return null;
    const row = db.get(
      `SELECT id, username, role, full_name AS fullName, email,
              student_code AS studentCode, career, created_at AS createdAt
       FROM users WHERE id = ?`,
      [req.session.userId]
    );
    return row || null;
  }

  function requireAuth(req, res, next) {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: "Debe iniciar sesion." });
    req.user = user;
    next();
  }

  function requireProfessor(req, res, next) {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: "Debe iniciar sesion." });
    if (user.role !== "profesor") {
      return res.status(403).json({ error: "Solo el profesor puede realizar esta accion." });
    }
    req.user = user;
    next();
  }

  function rowToExercise(row) {
    return {
      id: row.id,
      title: row.title,
      category: row.category,
      type: row.type,
      level: row.level,
      entity: row.entity,
      prompt: row.prompt,
      answer: row.answer,
      justification: row.justification,
      rows: row.rows_json ? JSON.parse(row.rows_json) : [],
    };
  }

  app.post("/api/register", (req, res) => {
    const { username, password, fullName, email, studentCode, career } = req.body || {};
    const cleanUser = String(username || "").trim();
    const cleanPass = String(password || "");
    const name = String(fullName || "").trim();

    if (!cleanUser || cleanUser.length < 3) {
      return res.status(400).json({ error: "Usuario: minimo 3 caracteres." });
    }
    if (!cleanPass || cleanPass.length < 6) {
      return res.status(400).json({ error: "Contrasena: minimo 6 caracteres." });
    }
    if (!name) {
      return res.status(400).json({ error: "Nombre completo es obligatorio." });
    }

    const taken = db.get(
      "SELECT id FROM users WHERE LOWER(username) = LOWER(?)",
      [cleanUser]
    );
    if (taken) {
      return res.status(409).json({ error: "Ese nombre de usuario ya existe." });
    }

    try {
      const result = db.runInsert(
        `INSERT INTO users (username, password_hash, role, full_name, email, student_code, career)
         VALUES (?, ?, 'estudiante', ?, ?, ?, ?)`,
        [
          cleanUser,
          bcrypt.hashSync(cleanPass, 10),
          name,
          email ? String(email).trim() : null,
          studentCode ? String(studentCode).trim() : null,
          career ? String(career).trim() : null,
        ]
      );

      req.session.userId = result.lastInsertRowid;
      const user = currentUser(req);
      logActivity(user.id, "register", cleanUser);
      res.status(201).json({ user });
    } catch {
      res.status(500).json({ error: "No se pudo registrar al estudiante." });
    }
  });

  app.post("/api/login", (req, res) => {
    const { username, password, role } = req.body || {};
    const cleanUser = String(username || "").trim();
    const cleanPass = String(password || "");

    const row = db.get(
      "SELECT * FROM users WHERE LOWER(username) = LOWER(?)",
      [cleanUser]
    );

    if (!row || !bcrypt.compareSync(cleanPass, row.password_hash)) {
      return res.status(401).json({ error: "Usuario o contrasena incorrectos." });
    }

    if (role && row.role !== role) {
      return res.status(403).json({
        error:
          row.role === "profesor"
            ? "Esta cuenta es de profesor. Use la pestana Profesor."
            : "Esta cuenta es de estudiante. Use la pestana Estudiante.",
      });
    }

    req.session.userId = row.id;
    const user = currentUser(req);
    logActivity(user.id, "login", user.role);
    res.json({ user });
  });

  app.post("/api/logout", (req, res) => {
    const user = currentUser(req);
    if (user) logActivity(user.id, "logout", null);
    req.session.destroy(() => res.json({ ok: true }));
  });

  app.get("/api/me", (req, res) => {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: "Sin sesion." });
    res.json({ user });
  });

  app.get("/api/exercises/count", requireAuth, (req, res) => {
    const count = db.get("SELECT COUNT(*) AS total FROM exercises").total;
    res.json({ count });
  });

  app.get("/api/exercises", requireAuth, (req, res) => {
    const rows = db.all("SELECT * FROM exercises ORDER BY title COLLATE NOCASE");
    res.json({ exercises: rows.map(rowToExercise) });
  });

  app.post("/api/exercises/bulk", requireProfessor, (req, res) => {
    const list = req.body?.exercises;
    if (!Array.isArray(list) || !list.length) {
      return res.status(400).json({ error: "Se requiere un arreglo de ejercicios." });
    }

    const sql = `
      INSERT INTO exercises (id, title, category, type, level, entity, prompt, answer, justification, rows_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        category = excluded.category,
        type = excluded.type,
        level = excluded.level,
        entity = excluded.entity,
        prompt = excluded.prompt,
        answer = excluded.answer,
        justification = excluded.justification,
        rows_json = excluded.rows_json,
        updated_at = datetime('now')
    `;

    db.transaction((tx) => {
      for (const ex of list) {
        tx.run(sql, [
          ex.id,
          ex.title,
          ex.category,
          ex.type,
          ex.level,
          ex.entity || "",
          ex.prompt,
          ex.answer,
          ex.justification || "",
          JSON.stringify(ex.rows || []),
        ]);
      }
    });

    logActivity(req.user.id, "exercises_bulk", String(list.length));
    res.json({ saved: list.length });
  });

  app.post("/api/exercises", requireProfessor, (req, res) => {
    const ex = req.body;
    if (!ex?.id || !ex?.title || !ex?.prompt || !ex?.answer) {
      return res.status(400).json({ error: "Faltan campos obligatorios del ejercicio." });
    }

    db.run(
      `
      INSERT INTO exercises (id, title, category, type, level, entity, prompt, answer, justification, rows_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        category = excluded.category,
        type = excluded.type,
        level = excluded.level,
        entity = excluded.entity,
        prompt = excluded.prompt,
        answer = excluded.answer,
        justification = excluded.justification,
        rows_json = excluded.rows_json,
        updated_at = datetime('now')
    `,
      [
        ex.id,
        ex.title,
        ex.category,
        ex.type,
        ex.level,
        ex.entity || "",
        ex.prompt,
        ex.answer,
        ex.justification || "",
        JSON.stringify(ex.rows || []),
      ]
    );

    logActivity(req.user.id, "exercise_save", ex.id);
    res.json({ ok: true });
  });

  app.delete("/api/exercises/:id", requireProfessor, (req, res) => {
    db.run("DELETE FROM exercises WHERE id = ?", [req.params.id]);
    db.run("DELETE FROM progress WHERE exercise_id = ?", [req.params.id]);
    logActivity(req.user.id, "exercise_delete", req.params.id);
    res.json({ ok: true });
  });

  app.get("/api/progress", requireAuth, (req, res) => {
    const userId =
      req.user.role === "profesor" && req.query.studentId
        ? Number(req.query.studentId)
        : req.user.id;

    if (req.user.role === "profesor" && req.query.studentId && !userId) {
      return res.status(400).json({ error: "ID de estudiante invalido." });
    }

    const rows = db.all(
      `SELECT exercise_id AS exerciseId, answer, correct, answered_at AS at
       FROM progress WHERE user_id = ?`,
      [userId]
    );

    const progress = {};
    for (const row of rows) {
      progress[row.exerciseId] = {
        answer: row.answer,
        correct: Boolean(row.correct),
        at: row.at,
      };
    }
    res.json({ progress });
  });

  app.post("/api/progress", requireAuth, (req, res) => {
    if (req.user.role !== "estudiante") {
      return res.status(403).json({ error: "Solo estudiantes registran progreso." });
    }

    const { exerciseId, answer, correct } = req.body || {};
    if (!exerciseId) return res.status(400).json({ error: "Falta exerciseId." });

    db.run(
      `
      INSERT INTO progress (user_id, exercise_id, answer, correct, answered_at)
      VALUES (?, ?, ?, ?, datetime('now'))
      ON CONFLICT(user_id, exercise_id) DO UPDATE SET
        answer = excluded.answer,
        correct = excluded.correct,
        answered_at = datetime('now')
    `,
      [req.user.id, exerciseId, answer ?? "", correct ? 1 : 0]
    );

    res.json({ ok: true });
  });

  app.get("/api/students", requireProfessor, (req, res) => {
    const totalExercises = db.get("SELECT COUNT(*) AS total FROM exercises").total || 0;
    const students = db.all(`
      SELECT u.id, u.username, u.full_name AS fullName, u.email, u.student_code AS studentCode,
             u.career, u.created_at AS createdAt,
             (SELECT COUNT(*) FROM progress p WHERE p.user_id = u.id) AS answered,
             (SELECT COUNT(*) FROM progress p WHERE p.user_id = u.id AND p.correct = 1) AS correctCount
      FROM users u
      WHERE u.role = 'estudiante'
      ORDER BY u.created_at DESC
    `);

    const report = students.map((s) => {
      const answered = s.answered || 0;
      const correctCount = s.correctCount || 0;
      const incorrect = answered - correctCount;
      const pending = Math.max(0, totalExercises - answered);
      const scorePercent = answered ? Math.round((correctCount * 100) / answered) : 0;
      const gradePercent = totalExercises
        ? Math.round((correctCount * 100) / totalExercises)
        : 0;
      return {
        ...s,
        totalExercises,
        incorrect,
        pending,
        scorePercent,
        gradePercent,
        nota: gradePercent,
      };
    });

    res.json({ students: report, totalExercises });
  });

  app.get("/api/students/:id/detail", requireProfessor, (req, res) => {
    const studentId = Number(req.params.id);
    const student = db.get(
      `SELECT id, username, full_name AS fullName, email, student_code AS studentCode,
              career, created_at AS createdAt
       FROM users WHERE id = ? AND role = 'estudiante'`,
      [studentId]
    );
    if (!student) return res.status(404).json({ error: "Estudiante no encontrado." });

    const attempts = db.all(
      `SELECT p.exercise_id AS exerciseId, e.title, e.category, e.type, e.level,
              p.answer, p.correct, p.answered_at AS answeredAt
       FROM progress p
       LEFT JOIN exercises e ON e.id = p.exercise_id
       WHERE p.user_id = ?
       ORDER BY p.answered_at DESC`,
      [studentId]
    );

    const totalExercises = db.get("SELECT COUNT(*) AS total FROM exercises").total || 0;
    const answered = attempts.length;
    const correctCount = attempts.filter((a) => a.correct).length;

    res.json({
      student,
      attempts,
      summary: {
        totalExercises,
        answered,
        correctCount,
        incorrect: answered - correctCount,
        pending: Math.max(0, totalExercises - answered),
        scorePercent: answered ? Math.round((correctCount * 100) / answered) : 0,
        nota: totalExercises ? Math.round((correctCount * 100) / totalExercises) : 0,
      },
    });
  });

  app.use(
    express.static(__dirname, {
      setHeaders(res, filePath) {
        if (filePath.endsWith(".html")) {
          res.setHeader("Cache-Control", "no-cache");
        }
      },
    })
  );

  app.get("*", (req, res) => {
    res.sendFile(path.join(__dirname, "index.html"));
  });

  return app;
}

async function main() {
  db = await initDatabase();
  seedDefaultUsers();
  const app = createApp();
  app.listen(PORT, () => {
    console.log(`Servidor: http://localhost:${PORT}`);
    console.log("Profesor demo: profesor / profesor2026");
    console.log("Estudiante demo: estudiante / estudiante2026");
  });
}

main().catch((error) => {
  console.error("Error al iniciar:", error);
  process.exit(1);
});
