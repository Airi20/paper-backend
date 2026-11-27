```javascript
import express from "express";
import multer from "multer";
import cors from "cors";
import dotenv from "dotenv";
import fs from "fs";
import { randomUUID, randomBytes, createHash, timingSafeEqual } from "crypto";

dotenv.config();

const app = express();

app.use(cors());
app.use(express.json());

const upload = multer({
  dest: "uploads/",
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype === "application/pdf") {
      cb(null, true);
    } else {
      cb(new Error("PDFファイルのみ対応しています"));
    }
  }
});

const jobs = new Map();
const sessions = new Map();
const loginAttempts = new Map();

const SESSION_DURATION = 12 * 60 * 60 * 1000;

const API_URL = process.env.DEEPL_API_KEY?.endsWith(":fx")
  ? "https://api-free.deepl.com"
  : "https://api.deepl.com";

// パスワード認証
app.post("/api/login", (req, res) => {
  const password = req.body?.password;
  const correctPassword = process.env.APP_PASSWORD;

  if (!correctPassword) {
    return res.status(503).json({
      error: "認証設定がされていません"
    });
  }

  const ip = req.ip;
  const now = Date.now();

  const attempt = loginAttempts.get(ip) || {
    count: 0,
    resetAt: now + 15 * 60 * 1000
  };

  if (now > attempt.resetAt) {
    attempt.count = 0;
    attempt.resetAt = now + 15 * 60 * 1000;
  }

  if (attempt.count >= 5) {
    return res.status(429).json({
      error: "ログイン試行回数が上限に達しました。15分後に再試行してください"
    });
  }

  const inputHash = createHash("sha256")
    .update(String(password ?? ""))
    .digest();

  const correctHash = createHash("sha256")
    .update(correctPassword)
    .digest();

  if (!timingSafeEqual(inputHash, correctHash)) {
    attempt.count++;
    loginAttempts.set(ip, attempt);

    return res.status(401).json({
      error: "パスワードが違います"
    });
  }

  loginAttempts.delete(ip);

  const token = randomBytes(32).toString("hex");

  sessions.set(token, {
    expiresAt: now + SESSION_DURATION
  });

  res.json({
    token,
    expiresIn: SESSION_DURATION
  });
});

// 認証チェック
function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization;

  if (!authHeader?.startsWith("Bearer ")) {
    return res.status(401).json({
      error: "ログインしてください"
    });
  }

  const token = authHeader.slice(7);
  const session = sessions.get(token);

  if (!session || Date.now() > session.expiresAt) {
    sessions.delete(token);

    return res.status(401).json({
      error: "ログインの有効期限が切れました"
    });
  }

  req.authToken = token;

  next();
}

// 翻訳開始
app.post(
  "/api/translate",
  requireAuth,
  upload.single("file"),
  async (req, res) => {
    if (!req.file) {
      return res.status(400).json({
        error: "PDFを選択してください"
      });
    }

    const filePath = req.file.path;

    try {
      const form = new FormData();
      const pdfBuffer = fs.readFileSync(filePath);

      form.append(
        "file",
        new Blob([pdfBuffer], { type: "application/pdf" }),
        req.file.originalname
      );

      form.append("target_lang", "JA");

      const response = await fetch(`${API_URL}/v2/document`, {
        method: "POST",
        headers: {
          Authorization: `DeepL-Auth-Key ${process.env.DEEPL_API_KEY}`
        },
        body: form
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.message || "翻訳開始に失敗しました");
      }

      const jobId = randomUUID();

      jobs.set(jobId, {
        documentId: data.document_id,
        documentKey: data.document_key,
        status: "processing",
        owner: req.authToken
      });

      res.json({
        jobId,
        status: "processing"
      });

    } catch (error) {
      res.status(500).json({
        error: error.message
      });

    } finally {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    }
  }
);

// 翻訳状況確認
app.get("/api/status/:jobId", requireAuth, async (req, res) => {
  const job = jobs.get(req.params.jobId);

  if (!job || job.owner !== req.authToken) {
    return res.status(404).json({
      error: "ジョブがありません"
    });
  }

  try {
    const response = await fetch(
      `${API_URL}/v2/document/${job.documentId}`,
      {
        method: "POST",
        headers: {
          Authorization: `DeepL-Auth-Key ${process.env.DEEPL_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          document_key: job.documentKey
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.message || "状態確認に失敗しました");
    }

    job.status = data.status;

    res.json({
      status: data.status,
      secondsRemaining: data.seconds_remaining
    });

  } catch (error) {
    res.status(500).json({
      error: error.message
    });
  }
});

// 翻訳済みPDFダウンロード
app.get("/api/download/:jobId", requireAuth, async (req, res) => {
  const job = jobs.get(req.params.jobId);

  if (!job || job.owner !== req.authToken || job.status !== "done") {
    return res.status(400).json({
      error: "翻訳が完了していないか、ジョブがありません"
    });
  }

  try {
    const form = new FormData();
    form.append("document_key", job.documentKey);

    const response = await fetch(
      `${API_URL}/v2/document/${job.documentId}/result`,
      {
        method: "POST",
        headers: {
          Authorization: `DeepL-Auth-Key ${process.env.DEEPL_API_KEY}`
        },
        body: form
      }
    );

    if (!response.ok) {
      throw new Error("PDF取得に失敗しました");
    }

    const buffer = Buffer.from(await response.arrayBuffer());

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="translated_paper.pdf"'
    );

    res.send(buffer);

    jobs.delete(req.params.jobId);

  } catch (error) {
    res.status(500).json({
      error: error.message
    });
  }
});

const PORT = process.env.PORT || 3001;

app.listen(PORT, "0.0.0.0", () => {
  console.log("Paper Translator running on port " + PORT);
});
```