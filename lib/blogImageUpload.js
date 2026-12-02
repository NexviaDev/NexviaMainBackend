import { v2 as cloudinary } from "cloudinary";
import { imageSize } from "image-size";

const allowed = { png: "image/png", jpg: "image/jpeg", webp: "image/webp", gif: "image/gif" };
export async function uploadBlogImage(file) {
  const configured = process.env.CLOUDINARY_URL || (process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET);
  if (!configured) { const error = new Error("Cloudinary 이미지 저장 설정이 필요합니다."); error.status = 503; throw error; }
  let dimensions;
  try { dimensions = imageSize(file.buffer); } catch { /* invalid image */ }
  if (!dimensions || !allowed[dimensions.type] || dimensions.width * dimensions.height > 32_000_000) {
    const error = new Error("PNG, JPG, WebP 또는 GIF 이미지 파일을 선택해 주세요."); error.status = 400; throw error;
  }
  if (!process.env.CLOUDINARY_URL) cloudinary.config({ cloud_name: process.env.CLOUDINARY_CLOUD_NAME, api_key: process.env.CLOUDINARY_API_KEY, api_secret: process.env.CLOUDINARY_API_SECRET });
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream({ folder: "nexvia/blog", resource_type: "image" }, (error, result) => {
      if (error || !result?.secure_url) return reject(new Error("이미지 업로드에 실패했습니다. 잠시 후 다시 시도해 주세요."));
      resolve(result.secure_url);
    });
    stream.end(file.buffer);
  });
}

