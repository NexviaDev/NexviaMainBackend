import sanitizeHtml from "sanitize-html";
import { imageSize } from "image-size";

const formats = { png: "png", jpeg: "jpg", webp: "webp", gif: "gif" };
const imageLimit = 1_500_000;
const documentLimit = 3_000_000;

function validImage(src) {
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
  if (!["draft", "published"].includes(status) || typeof contentHtml !== "string") {
    throw new Error("게시글 형식이 올바르지 않습니다.");
  }
  if (Buffer.byteLength(contentHtml) > documentLimit) {
    throw new Error("이미지를 포함한 본문은 3MB 이내로 작성해 주세요.");
  }

  const alignment = { "text-align": [/^(left|center|right|justify)$/] };
  let hasImage = false;
  let rejectedImage = false;
  const html = sanitizeHtml(contentHtml, {
    allowedTags: ["p", "h2", "h3", "strong", "em", "u", "s", "code", "pre", "blockquote",
      "ol", "ul", "li", "a", "br", "hr", "img"],
    allowedAttributes: {
      p: ["style"], h2: ["style"], h3: ["style"], ol: ["start"], a: ["href"], img: ["src", "alt"],
    },
    allowedStyles: { p: alignment, h2: alignment, h3: alignment },
    allowedSchemes: ["https", "http", "mailto"],
    allowedSchemesByTag: { img: ["data"] },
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
  if (status === "published" && !hasImage && !sanitizeHtml(html, { allowedTags: [], allowedAttributes: {} })
    .replace(/&nbsp;|&#160;/g, "").trim()) {
    throw new Error("게시할 본문을 입력해 주세요.");
  }
  return { title, summary, contentHtml: html, status };
}
