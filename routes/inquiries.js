import { Router } from "express";
import rateLimit from "express-rate-limit";
import { getDb, isMongoConfigured } from "../lib/mongo.js";
import { isEmailConfigured, sendInquiryEmail } from "../lib/mail.js";

const router = Router();

const inquiryLimiter = rateLimit({
  windowMs: 60_000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "rate_limited", message: "문의 요청이 너무 많습니다. 잠시 후 다시 시도해 주세요." },
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SOLUTIONS = new Set(["workflow", "rag", "training", "cad"]);

function clip(value, max) {
  return String(value ?? "")
    .replace(/[<>]/g, "")
    .trim()
    .slice(0, max);
}

function normalizeInquiry(body) {
  const solutions = Array.isArray(body?.solutions)
    ? body.solutions.map((item) => clip(item, 40)).filter((item) => SOLUTIONS.has(item))
    : [];
  const details = Array.isArray(body?.details)
    ? body.details.map((item) => clip(item, 200)).filter(Boolean).slice(0, 8)
    : [];

  return {
    source: clip(body?.source, 80) || "home",
    name: clip(body?.name, 80),
    company: clip(body?.company, 120),
    email: clip(body?.email, 160).toLowerCase(),
    phone: clip(body?.phone, 40),
    message: clip(body?.message, 4000),
    solutions,
    details,
  };
}

router.post("/", inquiryLimiter, async (req, res) => {
  const inquiry = normalizeInquiry(req.body);
  if (!inquiry.name && !inquiry.company && !inquiry.email && !inquiry.phone) {
    return res.status(400).json({
      error: "invalid_inquiry",
      message: "성함, 회사, 이메일, 연락처 중 하나 이상을 입력해 주세요.",
    });
  }
  if (inquiry.email && !EMAIL_RE.test(inquiry.email)) {
    return res.status(400).json({
      error: "invalid_email",
      message: "이메일 형식을 확인해 주세요.",
    });
  }

  const doc = {
    ...inquiry,
    createdAt: new Date(),
  };

  let saved = false;
  let mailed = false;

  if (isMongoConfigured()) {
    try {
      const db = await getDb();
      await db.collection("homepageInquiries").insertOne(doc);
      saved = true;
    } catch (error) {
      console.error("[inquiry] mongo", error?.message || error);
    }
  }

  if (isEmailConfigured()) {
    const to = process.env.INQUIRY_NOTIFY_EMAIL?.trim() || "hschoi@nexvia.co.kr";
    try {
      await sendInquiryEmail({ to, inquiry });
      mailed = true;
    } catch (error) {
      console.error("[inquiry] mail", error?.message || error);
    }
  }

  if (!saved && !mailed) {
    if (process.env.NODE_ENV === "production") {
      return res.status(503).json({
        error: "unavailable",
        message: "문의 접수 창구가 잠시 열려 있지 않습니다. 전화 또는 이메일로 연락해 주세요.",
      });
    }
    console.error("[inquiry] dev accept", { source: inquiry.source, email: inquiry.email });
    return res.json({ ok: true, stored: false });
  }

  return res.json({ ok: true, stored: saved, mailed });
});

export default router;
