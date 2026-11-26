
import express from "express";
import multer from "multer";
import cors from "cors";
import dotenv from "dotenv";
import fs from "fs";
import { randomUUID } from "crypto";

dotenv.config();

const app = express();
app.use(cors());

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

const API_URL = process.env.DEEPL_API_KEY?.endsWith(":fx")
  ? "https://api-free.deepl.com"
  : "https://api.deepl.com";

// 翻訳開始
app.post("/api/translate", upload.single("file"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "PDFを選択してください" });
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
      status: "processing"
    });

    res.json({ jobId, status: "processing" });

  } catch (error) {
    res.status(500).json({ error: error.message });
  } finally {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  }
});

// 翻訳状況確認
app.get("/api/status/:jobId", async (req, res) => {
  const job = jobs.get(req.params.jobId);

  if (!job) {
    return res.status(404).json({ error: "ジョブがありません" });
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
    res.status(500).json({ error: error.message });
  }
});

// 翻訳済みPDFダウンロード
app.get("/api/download/:jobId", async (req, res) => {
  const job = jobs.get(req.params.jobId);

  if (!job || job.status !== "done") {
    return res.status(400).json({
      error: "翻訳が完了していません"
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
    res.status(500).json({ error: error.message });
  }
});

const PORT = process.env.PORT || 3001;

app.listen(PORT, "0.0.0.0", () => {
  console.log("Paper Translator running on port " + PORT);
});
