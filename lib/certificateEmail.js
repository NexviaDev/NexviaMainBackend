import { readFileSync } from "node:fs";
import nodemailer from "nodemailer";
import puppeteer from "puppeteer-core";
import chromium from "@sparticuz/chromium";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

const require = createRequire(import.meta.url);
const fontDir = dirname(require.resolve("@fontsource/noto-sans-kr/package.json"));
let fontCss;
function certificateFonts() {
  if (!fontCss) {
    fontCss = readFileSync(resolve(fontDir, "400.css"), "utf8")
      .replace(/url\((\.\/files\/[^)]+\.woff2)\)/g, (_, file) => `url(data:font/woff2;base64,${readFileSync(resolve(fontDir, file)).toString("base64")})`)
      .replace(/,\s*url\(\.\/files\/[^)]+\.woff\) format\('woff'\)/g, "");
  }
  return fontCss;
}

export async function renderCertificatePdf(html) {
  const executablePath = process.env.PDF_CHROME_PATH || (process.platform === "linux" ? await chromium.executablePath() : "C:/Program Files/Google/Chrome/Application/chrome.exe");
  const browser = await puppeteer.launch({ headless: true, executablePath, args: process.platform === "linux" ? chromium.args : [] });
  try {
    const page = await browser.newPage();
    await page.setContent(html.replace("</head>", `<style>${certificateFonts()} html,body { font-family: 'Noto Sans KR', sans-serif !important; }</style></head>`), { waitUntil: "load" });
    await page.evaluate(async () => { await document.fonts.ready; });
    return Buffer.from(await page.pdf({ format: "A4", landscape: true, printBackground: true, preferCSSPageSize: true }));
  } finally { await browser.close(); }
}

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"})[c]);
const clean = (v) => String(v ?? "").replace(/[\r\n]+/g, " ");

export function buildCertificate(order) {
  const type = order.licenseKind === "term" ? "기간제" : "영구";
  const module = ({viewer:"LITE",cad:"STD",re:"PRO"})[order.licenseTier] || order.tierLabel || "STD";
  const data = { company: order.buyer.company, address: order.buyer.address, product:"NEXGEOM", version: String(order.productYear), module, type, period: order.licenseExpires ? `~ ${order.licenseExpires}` : "제한 없음", renewal:"", copies:String(order.licenseCodes.length), codes:order.licenseCodes };
  const fields = [["업체명",data.company],["제품명",data.product],["버전",data.version],["모듈",module],["타입",type],["카피",`${data.copies} Copy`],["사용 기간",data.period]];
  const cell = 'border:1px solid #d9e1ea;padding:9px 12px;font-size:14px;line-height:1.5';
  const table = `<table width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;border-collapse:collapse;table-layout:fixed">${fields.map(([k,v]) => `<tr><th width="130" style="${cell};width:130px;text-align:left;background:#f5f7fa">${esc(k)}</th><td style="${cell};word-break:break-word">${esc(v)}</td></tr>`).join("")}</table>`;
  const codes = `<table width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;border-collapse:collapse;table-layout:fixed"><tr><th width="52" style="${cell};width:52px;background:#f5f7fa;text-align:center">번호</th><th style="${cell};background:#f5f7fa;text-align:left">라이선스 코드</th></tr>${data.codes.map((code,i) => `<tr><td style="${cell};text-align:center">${i+1}</td><td style="${cell};font-family:Consolas,monospace;word-break:break-all">${esc(code)}</td></tr>`).join("")}</table>`;
  let file = readFileSync(new URL("../certificate/certificate.html", import.meta.url), "utf8");
  for (const name of ["nexvia-logo.png","nexgeom-logo.png","nexvia-seal.png"]) file = file.replaceAll(name, `data:image/png;base64,${readFileSync(new URL(`../certificate/${name}`, import.meta.url)).toString("base64")}`);
  const encoded = Buffer.from(JSON.stringify(data), "utf8").toString("base64");
  file = file.replace("let initial = window.CERT_DATA;", `let initial = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob('${encoded}'), c => c.charCodeAt(0))));`);
  return { subject: `[NEXGEOM 인증서] ${clean(data.company)} | NEXGEOM | ${clean(data.version)} | ${clean(module)} | ${type} | ${data.copies} Copy`, html: `<div style="font-family:Arial,'Malgun Gothic',sans-serif;color:#263445;font-size:14px;line-height:1.7"><p>${esc(data.company)} 담당자님, 안녕하세요.</p><p>NEXGEOM을 구매해 주셔서 진심으로 감사합니다.<br>귀사의 발전과 업무에 도움이 되도록 지속적으로 노력하겠습니다.</p><p>구매하신 라이선스 정보를 확인하시고 첨부된 인증서를 보관해 주세요.</p><h3 style="margin:24px 0 8px;font-size:16px">라이선스 정보</h3>${table}<h3 style="margin:24px 0 8px;font-size:16px">라이선스 코드 (${data.codes.length}개)</h3>${codes}<p>제품이나 라이선스에 관해 궁금한 점이 있으시면 이 메일에 회신해 주세요.<br>친절히 안내해 드리겠습니다.</p><p>감사합니다.<br>Nexvia 드림</p></div>`, attachments:[{filename:"NEXGEOM-certificate.html",content:file,contentType:"text/html; charset=utf-8"}] };
}

export async function prepareCertificate(order) {
  const message = buildCertificate(order);
  const pdf = await renderCertificatePdf(message.attachments[0].content);
  message.attachments = [{ filename: "NEXGEOM-certificate.pdf", content: pdf, contentType: "application/pdf" }];
  return message;
}

export async function sendCertificate(order, message) {
  if (!process.env.EMAIL_USER?.trim() || !process.env.EMAIL_PASS?.trim()) throw new Error("EMAIL_USER / EMAIL_PASS not configured");
  const transport = nodemailer.createTransport({service:"gmail",auth:{user:process.env.EMAIL_USER.trim(),pass:process.env.EMAIL_PASS.trim()}});
  const result = await transport.sendMail({from:process.env.EMAIL_USER.trim(),to:order.buyer.email,...message});
  if (!result.accepted?.length) throw new Error("recipient not accepted");
}
