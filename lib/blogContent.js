import sanitizeHtml from "sanitize-html";
import { imageSize } from "image-size";

const formats = { png: "png", jpeg: "jpg", webp: "webp", gif: "gif" };
const imageLimit = 1_500_000;
const documentLimit = 3_000_000;

function validImage(src) {
  try {
    const url = new URL(src);
    const cloud = process.env.CLOUDINARY_CLOUD_NAME || (process.env.CLOUDINARY_URL ? new URL(process.env.CLOUDINARY_URL).hostname : "");
    if (cloud && url.protocol === "https:" && url.hostname === "res.cloudinary.com" && !url.username && !url.password && !url.port && url.pathname.startsWith(`/${cloud}/image/upload/`)) return true;
  } catch { /* data URLs are validated below */ }
  const data = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/.exec(src || "");
  if (!data || data[2].length > Math.ceil(imageLimit / 3) * 4) return false;
  const bytes = Buffer.from(data[2], "base64");
  if (bytes.length > imageLimit || bytes.toString("base64") !== data[2]) return false;
  try {
    const { width, height, type } = imageSize(bytes);
    return type === formats[data[1]] && width > 0 && height > 0 && width * height <= 32_000_000;
  } catch {
    return false;
  }
}

export function prepareBlogPost(input) {
  const title = typeof input?.title === "string" ? input.title.trim() : "";
  const summary = typeof input?.summary === "string" ? input.summary.trim() : "";
  const contentHtml = input?.contentHtml;
  const status = input?.status;
  if (!title || title.length > 120 || summary.length > 240) {
    throw new Error("제목은 1~120자, 요약은 240자 이내로 입력해 주세요.");
  }
  if (!["draft", "published", "scheduled"].includes(status) || typeof contentHtml !== "string") {
    throw new Error("게시글 형식이 올바르지 않습니다.");
  }
  if (Buffer.byteLength(contentHtml) > documentLimit) {
    throw new Error("이미지를 포함한 본문은 3MB 이내로 작성해 주세요.");
  }

  const paragraphStyle = { "text-align": [/^(left|center|right|justify)$/], "line-height": [/^(1|1\.5|2)$/] };
  const textStyle = {
    color: [/^#[0-9a-f]{6}$/i, /^rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\)$/i],
    "background-color": [/^#[0-9a-f]{6}$/i, /^rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\)$/i],
    "font-family": [/^(Arial|Georgia|["']?Malgun Gothic["']?|serif|monospace)$/i],
    "font-size": [/^(12|14|16|18|20|24|28|32|36)px$/],
  };
  let hasImage = false;
  let rejectedImage = false;
  const html = sanitizeHtml(contentHtml, {
    allowedTags: ["p", "h2", "h3", "strong", "em", "u", "s", "code", "pre", "blockquote",
      "ol", "ul", "li", "a", "br", "hr", "img", "span", "table", "thead", "tbody", "tr", "th", "td"],
    allowedAttributes: {
      p: ["style"], h2: ["style"], h3: ["style"], span: ["style"], ol: ["start"], a: ["href"], img: ["src", "alt", "data-align"], table: ["data-align", "data-width"], th: ["colspan", "rowspan"], td: ["colspan", "rowspan"],
    },
    allowedStyles: { p: paragraphStyle, h2: paragraphStyle, h3: paragraphStyle, span: textStyle },
    transformTags: { img: (tagName, attribs) => {
      if (!["left", "center", "right"].includes(attribs["data-align"])) delete attribs["data-align"];
      return { tagName, attribs };
    }, table: (tagName, attribs) => {
      if (!["left", "center", "right"].includes(attribs["data-align"])) delete attribs["data-align"];
      if (!["50", "75", "100"].includes(attribs["data-width"])) delete attribs["data-width"];
      return { tagName, attribs };
    } },
    allowedSchemes: ["https", "http", "mailto"],
    allowedSchemesByTag: { img: ["data", "https"] },
    allowProtocolRelative: false,
    nestingLimit: 32,
    exclusiveFilter(frame) {
      if (frame.tag !== "img") return false;
      if (!validImage(frame.attribs.src)) {
        rejectedImage = true;
        return true;
      }
      hasImage = true;
      return false;
    },
  });
  if (rejectedImage) {
    throw new Error("지원하지 않는 이미지가 있습니다. 편집기의 ‘이미지 삽입’으로 파일을 추가해 주세요.");
  }
  if (status !== "draft" && !hasImage && !sanitizeHtml(html, { allowedTags: [], allowedAttributes: {} })
    .replace(/&nbsp;|&#160;/g, "").trim()) {
    throw new Error("게시할 본문을 입력해 주세요.");
  }
  const displayDate = input?.displayDate || null;
  if (displayDate !== null && (typeof displayDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(displayDate) ||
      !Number.isFinite(Date.parse(`${displayDate}T00:00:00Z`)) || new Date(`${displayDate}T00:00:00Z`).toISOString().slice(0, 10) !== displayDate)) {
    throw new Error("표시 날짜가 올바르지 않습니다.");
  }
  let scheduledAt = null;
  if (status === "scheduled") {
    if (typeof input?.scheduledAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(input.scheduledAt) ||
        !Number.isFinite(Date.parse(input.scheduledAt)) || new Date(input.scheduledAt).toISOString() !== input.scheduledAt) {
      throw new Error("예약 날짜와 시간을 입력해 주세요.");
    }
    scheduledAt = input.scheduledAt;
  }
  return { title, summary, contentHtml: html, status, displayDate, scheduledAt };
}

