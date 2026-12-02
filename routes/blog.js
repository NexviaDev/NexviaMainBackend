import { Router } from "express";
import { normalizeUserId, resolveAuthUser } from "../lib/authSession.js";
import { getDb } from "../lib/mongo.js";
import { prepareBlogPost } from "../lib/blogContent.js";
import multer from "multer";
import { uploadBlogImage } from "../lib/blogImageUpload.js";

const postId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const pageSize = 12;
const listingFields = { _id: 1, title: 1, summary: 1, status: 1, publishedAt: 1, updatedAt: 1, displayDate: 1, scheduledAt: 1 };
const detailFields = { ...listingFields, contentHtml: 1, revision: 1 };
const visiblePosts = (now) => ({ $or: [{ status: "published" }, { status: "scheduled", scheduledAt: { $lte: now().toISOString() } }] });

function handle(action) {
  return async (req, res, next) => {
    try {
      await action(req, res, next);
    } catch (error) {
      console.error("[blog]", error?.name || "Error");
      res.status(503).json({ message: "블로그 저장소에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요." });
    }
  };
}

function listPosts(collection, filter, sort) {
  return handle(async (req, res) => {
    const page = Number(req.query.page ?? 1);
    if (!Number.isSafeInteger(page) || page < 1 || page > 10000) {
      return res.status(400).json({ message: "페이지 번호가 올바르지 않습니다." });
    }
    const posts = await (await collection(req)).find(typeof filter === "function" ? filter() : filter, { projection: listingFields })
      .sort(sort).skip((page - 1) * pageSize).limit(pageSize + 1).toArray();
    res.json({ posts: posts.slice(0, pageSize), hasMore: posts.length > pageSize });
  });
}

function getPost(collection, filter) {
  return handle(async (req, res) => {
    const { id } = req.params;
    const post = postId.test(id) && await (await collection(req)).findOne(
      { ...(typeof filter === "function" ? filter() : filter), _id: id }, { projection: detailFields },
    );
    if (!post) return res.status(404).json({ message: "게시글을 찾을 수 없습니다." });
    res.json({ post });
  });
}

export function createBlogRouter({ database = getDb, authenticate = resolveAuthUser,
  editorEmails = () => process.env.NEXVIA_EDITOR_EMAILS,
  adminEmails = () => process.env.NEXVIA_ADMIN_EMAILS, now = () => new Date(), uploadImage = uploadBlogImage } = {}) {
  const router = Router();
  const publicPosts = async () => (await database()).collection("blog_posts");
  const editorPosts = (req) => req.blogDb.collection("blog_posts");
  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  router.get("/posts", listPosts(publicPosts, () => visiblePosts(now), { publishedAt: -1, _id: -1 }));
  router.get("/posts/:id", getPost(publicPosts, () => visiblePosts(now)));

  router.use("/editor", handle(async (req, res, next) => {
    const auth = await authenticate(req);
    if (auth.error) return res.status(auth.status).json({ message: auth.message });
    const allowed = String(editorEmails() || "").split(",").map(normalizeUserId).filter(Boolean);
    const admins = String(adminEmails() || "").split(",").map(normalizeUserId).filter(Boolean);
    if (!auth.user.emailVerifiedAt ||
        (!allowed.includes(normalizeUserId(auth.user.userId)) && !admins.includes(normalizeUserId(auth.user.email)))) {
      return res.status(403).json({ message: "블로그 편집 권한이 없는 계정입니다." });
    }
    req.blogDb = auth.db;
    next();
  }));
  const imageUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5_000_000, files: 1 } }).single("image");
  router.post("/editor/images", (req, res) => imageUpload(req, res, async (error) => {
    if (error) return res.status(400).json({ message: "이미지는 5MB 이내로 선택해 주세요." });
    if (!req.file) return res.status(400).json({ message: "이미지 파일을 선택해 주세요." });
    try { return res.status(201).json({ url: await uploadImage(req.file) }); }
    catch (failure) { return res.status(failure.status || 502).json({ message: failure.status ? failure.message : "이미지 업로드에 실패했습니다. 잠시 후 다시 시도해 주세요." }); }
  }));
  router.get("/editor/posts", listPosts(editorPosts, {}, { updatedAt: -1, _id: -1 }));
  router.get("/editor/posts/:id", getPost(editorPosts, {}));
  router.put("/editor/posts/:id", handle(async (req, res) => {
    const { id } = req.params;
    const revision = req.body?.revision;
    if (!postId.test(id) || !Number.isSafeInteger(revision) || revision < 0) {
      return res.status(400).json({ message: "게시글 식별 정보가 올바르지 않습니다." });
    }
    let values;
    try {
      values = prepareBlogPost(req.body);
    } catch (error) {
      return res.status(400).json({ message: error.message });
    }
    const posts = editorPosts(req);
    const current = await posts.findOne({ _id: id });
    // A retry after a lost response returns the already-saved revision.
    if (current && Object.keys(values).every((key) => (current[key] ?? null) === values[key])) {
      const { createdAt, ...post } = current;
      return res.json({ post });
    }
    if (revision !== (current?.revision ?? 0)) {
      return res.status(409).json({ message: "다른 화면에서 글이 변경되었습니다. 작성한 내용을 복사한 뒤 글을 다시 열어 주세요." });
    }
    const alreadyVisible = current?.status === "published" || (current?.status === "scheduled" && current.scheduledAt <= now().toISOString());
    if (alreadyVisible && values.status !== "published") {
      return res.status(409).json({ message: "게시된 글은 ‘수정 내용 게시’로 저장해 주세요." });
    }
    const updatedAt = now();
    if (values.status === "scheduled" && values.scheduledAt <= updatedAt.toISOString()) {
      return res.status(400).json({ message: "예약 시간은 현재보다 이후여야 합니다." });
    }
    const post = {
      _id: id,
      ...values,
      revision: revision + 1,
      updatedAt,
      publishedAt: values.status === "scheduled" ? new Date(values.scheduledAt) :
        values.status === "published" ? (alreadyVisible ? current.publishedAt : updatedAt) : null,
    };
    if (!current) {
      try {
        await posts.insertOne({ ...post, createdAt: updatedAt });
      } catch (error) {
        if (error.code !== 11000) throw error;
        return res.status(409).json({ message: "글이 이미 저장되었습니다. 목록에서 다시 열어 주세요." });
      }
    } else {
      const { _id, ...changes } = post;
      const result = await posts.updateOne({ _id, revision }, { $set: changes });
      if (!result.matchedCount) {
        return res.status(409).json({ message: "다른 화면에서 글이 변경되었습니다. 작성한 내용을 복사한 뒤 글을 다시 열어 주세요." });
      }
    }
    res.status(current ? 200 : 201).json({ post });
  }));
  return router;
}

