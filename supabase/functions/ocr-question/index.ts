// Supabase Edge Function: ocr-question
// 把 wrongbook-images 桶里的一张题目照片交给切题接口，返回带 LaTeX 的题干/选项/图坐标。
//
// 主通道：腾讯云 QuestionSplitOCR（混元版 UseNewModel=true, EnableImageCrop=false）
// 备通道：百度智能云「切题与识别（多模态）」paper_cut_edu_vlm（腾讯失败时自动兜底，若配了百度密钥）
//
// 部署：在 Supabase 控制台 Functions → ocr-question → Code 里全选替换本文件，点 Deploy
// 密钥：Project Settings → Edge Functions → Secrets
//   TENCENT_SECRET_ID / TENCENT_SECRET_KEY     （腾讯云 API 密钥，推荐）
//   BAIDU_API_KEY / BAIDU_SECRET_KEY           （可选，腾讯失败时兜底）
//   OCR_PROVIDER=tencent|baidu                 （可选，强制指定；默认有腾讯密钥就用腾讯）
//   OCR_DEBUG=1                                （可选，返回厂商原文便于排查）
//
// 依赖数据库对象：
//   public.whoami(p_token uuid)、public.ocr_bump(p_key text, p_day date, p_limit int)
//
// 腾讯真实返回结构（2026-12-14 实测）：
//   Response.QuestionInfo[0].Width/Height       坐标所在图（≠ OrgWidth/OrgHeight）
//   Response.QuestionInfo[0].ResultList[]       每个题块
//      .Question[].Text                        题干（选项常混在里面）
//      .Option[].Text                          独立选项段（混元版通常为空）
//      .Figure[].Coord                         图框（四角）
//      .Coord                                  整块四角框
//      .RightAnswer / .AnswerAnalysis / .KnowledgePoints / .Subject / .Grade
//
// 清洗规则（2026-12-14 用 8 个真实样本沉淀，两家共用）：
//   1. <question> 之后是整段重复，截掉
//   2. 「反斜杠 + 选项字母」是粘连，只在 $…$ 之外改成换行
//   3. 【解析】/【答案】开头的块挂到上一题的分析，不当新题
//   4. 只有选项没有题干的块，按「同栏（x 重叠≥50%）+ 竖直相邻（gap≤300px）」并回上一题；
//      跨栏一律不并（宁可标复核，不缝错）

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const TENCENT_SECRET_ID = Deno.env.get("TENCENT_SECRET_ID") ?? "";
const TENCENT_SECRET_KEY = Deno.env.get("TENCENT_SECRET_KEY") ?? "";
const BAIDU_API_KEY = Deno.env.get("BAIDU_API_KEY") ?? "";
const BAIDU_SECRET_KEY = Deno.env.get("BAIDU_SECRET_KEY") ?? "";
const FORCE_PROVIDER = (Deno.env.get("OCR_PROVIDER") ?? "").toLowerCase();
const DEBUG = Deno.env.get("OCR_DEBUG") === "1";

const BUCKET = "wrongbook-images";
const DAILY_PER_USER = Number(Deno.env.get("OCR_DAILY_USER") ?? "20") || 20;
const DAILY_GLOBAL = Number(Deno.env.get("OCR_DAILY_GLOBAL") ?? "200") || 200;
const MAX_BYTES = 10 * 1024 * 1024;
const POLL_INTERVAL_MS = 5000;
const POLL_MAX = 12;

const TC_HOST = "ocr.tencentcloudapi.com";
const TC_SERVICE = "ocr";
const TC_ACTION = "QuestionSplitOCR";
const TC_VERSION = "2018-11-19";
const TC_REGION = "ap-guangzhou";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const enc = new TextEncoder();

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });
}

function today() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

async function rpc(name: string, args: Record<string, unknown>) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
    },
    body: JSON.stringify(args),
  });
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) throw new Error(`RPC_${name}: ${typeof data === "string" ? data : JSON.stringify(data)}`);
  return data;
}

function toBase64(bytes: Uint8Array) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

// ---------- 腾讯云 TC3-HMAC-SHA256 签名（WebCrypto；与已验证的 Python 实现逐位一致）----------
async function sha256hex(s: string) {
  const buf = await crypto.subtle.digest("SHA-256", enc.encode(s));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacBytes(key: Uint8Array, msg: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(msg)));
}

async function hmacHex(key: Uint8Array, msg: string) {
  return Array.from(await hmacBytes(key, msg)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function tc3Auth(secretId: string, secretKey: string, ts: number, payload: string) {
  const date = new Date(ts * 1000).toISOString().slice(0, 10);
  const contentType = "application/json; charset=utf-8";
  const canonicalHeaders = `content-type:${contentType}\nhost:${TC_HOST}\n`;
  const signedHeaders = "content-type;host";
  const canonicalRequest = ["POST", "/", "", canonicalHeaders, signedHeaders, await sha256hex(payload)].join("\n");
  const scope = `${date}/${TC_SERVICE}/tc3_request`;
  const stringToSign = ["TC3-HMAC-SHA256", String(ts), scope, await sha256hex(canonicalRequest)].join("\n");
  // 关键：派生密钥的 HMAC key 是 "TC3"+SecretKey；裸用 SecretKey 会永远 SignatureFailure
  const kDate = await hmacBytes(enc.encode("TC3" + secretKey), date);
  const kService = await hmacBytes(kDate, TC_SERVICE);
  const kSigning = await hmacBytes(kService, "tc3_request");
  const signature = await hmacHex(kSigning, stringToSign);
  return `TC3-HMAC-SHA256 Credential=${secretId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

async function tencentSplit(imageB64: string) {
  const payload = JSON.stringify({
    ImageBase64: imageB64,
    UseNewModel: true,        // 混元：LaTeX 更全，多给答案/知识点
    EnableImageCrop: false,   // 必须关：开着会裁掉整页 27%，连带丢题
  });
  const ts = Math.floor(Date.now() / 1000);
  const authorization = await tc3Auth(TENCENT_SECRET_ID, TENCENT_SECRET_KEY, ts, payload);
  const res = await fetch(`https://${TC_HOST}/`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      Authorization: authorization,
      "X-TC-Action": TC_ACTION,
      "X-TC-Timestamp": String(ts),
      "X-TC-Version": TC_VERSION,
      "X-TC-Region": TC_REGION,
    },
    body: payload,
  });
  const data: any = await res.json();
  const err = data?.Response?.Error;
  if (err) throw new Error(`TENCENT_${err.Code || "Error"}: ${err.Message || ""}`);
  return data;
}

// ---------- 百度（备通道）----------
let baiduCache = { value: "", expiresAt: 0 };

async function baiduToken() {
  const now = Date.now();
  if (baiduCache.value && now < baiduCache.expiresAt) return baiduCache.value;
  const url = new URL("https://aip.baidubce.com/oauth/2.0/token");
  url.searchParams.set("grant_type", "client_credentials");
  url.searchParams.set("client_id", BAIDU_API_KEY);
  url.searchParams.set("client_secret", BAIDU_SECRET_KEY);
  const res = await fetch(url.toString(), { method: "POST" });
  const data: any = await res.json();
  if (!data.access_token) throw new Error("BAIDU_TOKEN_FAILED: " + JSON.stringify(data).slice(0, 200));
  const ttl = Math.min(Number(data.expires_in) || 2592000, 2592000);
  baiduCache = { value: data.access_token, expiresAt: now + (ttl - 3600) * 1000 };
  return baiduCache.value;
}

async function baiduSplit(imageB64: string) {
  const token = await baiduToken();
  const submit: any = await fetch(
    `https://aip.baidubce.com/rest/2.0/ocr/v1/paper_cut_edu_vlm/create_task?access_token=${encodeURIComponent(token)}`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ image: imageB64, only_split: false }) },
  ).then((r) => r.json());
  const taskId = submit?.result?.task_id ?? submit?.task_id;
  if (!taskId) throw new Error("BAIDU_CREATE_FAILED: " + JSON.stringify(submit).slice(0, 300));
  for (let i = 0; i < POLL_MAX; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    const data: any = await fetch(
      `https://aip.baidubce.com/rest/2.0/ocr/v1/paper_cut_edu_vlm/get_result?access_token=${encodeURIComponent(token)}`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ task_id: taskId }) },
    ).then((r) => r.json());
    const status = data?.result?.status;
    if (status === "Success") return { data, taskId };
    if (status === "Failed") throw new Error("OCR_FAILED: " + JSON.stringify(data).slice(0, 300));
  }
  throw new Error("OCR_TIMEOUT");
}

// ---------- 清洗（两家共用同一套输出契约）----------
const LABELS = "ABCD";
const MATH_SPLIT = /(\$[^$]*\$)/g;

function stripTags(text: string) {
  let t = text;
  for (const marker of ["<question>", "<text>", "</text>"]) {
    if (t.includes(marker)) t = t.split(marker)[0];
  }
  return t.replace(/\s+$/, "");
}

function fixLabelsOutsideMath(text: string) {
  const parts = text.split(MATH_SPLIT);
  return parts
    .map((p, i) => (i % 2 === 1 ? p : p.replace(new RegExp(`\\\\+([${LABELS}][.．、])`, "g"), "\n$1")))
    .join("");
}

function splitOptions(text: string): { stem: string; options: { label: string; text: string; box: number[] | null }[] } {
  const prepared = "\n" + text.replace(new RegExp(`(?<![A-Za-z])([${LABELS}])[.．]`, "g"), "\n$1.");
  const lines = prepared.split("\n").map((s) => s.trim()).filter(Boolean);
  const stem: string[] = [];
  const opts: { label: string; text: string; box: number[] | null }[] = [];
  let cur: { label: string; text: string; box: number[] | null } | null = null;
  for (const ln of lines) {
    const m = ln.match(new RegExp(`^([${LABELS}])[.．、]\\s*(.*)$`));
    if (m) {
      if (cur) opts.push(cur);
      cur = { label: m[1], text: m[2].trim(), box: null };
    } else if (cur) {
      cur.text += " " + ln;
    } else {
      stem.push(ln);
    }
  }
  if (cur) opts.push(cur);
  if (new Set(opts.map((o) => o.label)).size < 3) {
    const flat = [stem.join("\n"), ...opts.map((o) => `${o.label}. ${o.text}`)].filter(Boolean).join("\n");
    return { stem: flat, options: [] };
  }
  return { stem: stem.join("\n"), options: opts };
}

function cornersBox(coord: unknown): number[] | null {
  const c: any = Array.isArray(coord) ? coord[0] : coord;
  if (!c || typeof c !== "object") return null;
  const xs = Object.values(c).map((v: any) => Number(v?.X)).filter((n) => Number.isFinite(n));
  const ys = Object.values(c).map((v: any) => Number(v?.Y)).filter((n) => Number.isFinite(n));
  if (!xs.length || !ys.length) return null;
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

// 前端裁图用的是 [x, y, w, h]（按原图像素归一化），腾讯给的是四角坐标且在「处理后图」空间，
// 所以这里同时做两件事：换算回原图尺寸 + 转成 [x,y,w,h]。
function toBBoxXYWH(box: number[] | null, sx: number, sy: number): number[] | null {
  if (!box) return null;
  const [l, t, r, b] = box;
  return [Math.round(l * sx), Math.round(t * sy), Math.round((r - l) * sx), Math.round((b - t) * sy)];
}

// 只读文件头拿原始像素尺寸（不依赖任何图像库）：JPEG(SOFn) / PNG(IHDR) / WebP(VP8X|VP8|VP8L)
function imageSize(b: Uint8Array): { w: number; h: number } | null {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  // PNG
  if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return { w: dv.getUint32(16), h: dv.getUint32(20) };
  }
  // WEBP
  if (b.length > 30 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
    const fourcc = String.fromCharCode(b[12], b[13], b[14], b[15]);
    if (fourcc === "VP8X" && b.length > 29) {
      const w = 1 + dv.getUint32(24, true) % 16777216;
      const h = 1 + (dv.getUint32(27, true) & 0xffffff) % 16777216;
      return { w, h };
    }
    if (fourcc === "VP8 " && b.length > 29) {
      return { w: dv.getUint16(26, true) & 0x3fff, h: dv.getUint16(28, true) & 0x3fff };
    }
    if (fourcc === "VP8L" && b.length > 24) {
      const bits = dv.getUint32(21, true);
      return { w: 1 + (bits & 0x3fff), h: 1 + ((bits >> 14) & 0x3fff) };
    }
  }
  // JPEG：扫 SOF0/1/2/3/5/6/7/9/10/11/13/14/15
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const marker = b[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { h: dv.getUint16(i + 5), w: dv.getUint16(i + 7) };
      }
      const len = dv.getUint16(i + 2);
      if (len < 2) break;
      i += len + 2;
    }
  }
  return null;
}

function subqText(s: any): string {
  const q = Array.isArray(s?.Question) ? s.Question : [];
  const t = q.map((x: any) => String(x?.Text ?? "")).join("").trim();
  return t || String(s?.subTitle ?? "").trim();
}

// 把「(1)(2)(3)」小问接到题干末尾：腾讯只把引言放进 stem，小问单独放在 subqs，
// 前端只读 stem，不接就直接看不到问题（2026-12-14 真实案例：教材变式三小问）
function withSubQuestions(stem: string, subqs: any[]): string {
  const lines = (subqs || []).map(subqText).filter((t) => t.length > 0);
  if (!lines.length) return stem;
  const already = lines.every((t) => stem.includes(t));
  if (already) return stem;
  const body = lines.map((t, i) => `（${i + 1}）${t.replace(/^（\d+）|\(\d+\)/g, "").trim()}`).join("\n");
  return (stem ? stem.replace(/\s+$/, "") + "\n" : "") + body;
}

function reviewFlags(stem: string, options: { label: string; text: string }[]) {
  const why: string[] = [];
  const full = stem + " " + options.map((o) => o.text).join(" ");
  if (/\\mu\s*_/.test(full)) why.push("下标疑似把 m 认成 μ");
  if (/(?<![A-Za-z])\(0-/.test(full) || /\\theta\s*\([^)]*0-/.test(full)) why.push("公式可能崩坏（括号里出现 0-）");
  if ((full.match(/\$/g) || []).length % 2) why.push("$ 未闭合");
  if (/（\s*）|\(\s*\)|正确的是|错误的是|下列说法/.test(stem) && options.length < 4) why.push("选择题但选项不足 A-D");
  if (stem.includes("动摩擦因") && !/\\mu|μ/.test(stem)) why.push("题干摩擦因数缺 μ");
  if (full.replace(/\\frac|\\theta|\\mu/g, "").includes("\\\\")) why.push("疑似多余反斜杠");
  return why;
}

function okMerge(a: number[] | null, b: number[] | null) {
  if (!a || !b) return false;          // 没位置信息时不猜，避免缝错
  const xov = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const minW = Math.min(a[2] - a[0], b[2] - b[0]) || 1;
  if (xov / minW < 0.5) return false;  // 跨栏不并
  const gap = b[1] - a[3];
  return gap >= 0 && gap <= 300;
}

function cleanTencent(data: any, scale: { sx: number; sy: number } = { sx: 1, sy: 1 }) {
  const info = data?.Response?.QuestionInfo?.[0] ?? {};
  const blocks: any[] = Array.isArray(info.ResultList) ? info.ResultList : [];
  const { sx, sy } = scale;
  const rows = blocks.map((b) => {
    const raw = (Array.isArray(b.Question) ? b.Question : []).map((s: any) => String(s?.Text ?? "")).join("\n");
    const parsed = splitOptions(fixLabelsOutsideMath(stripTags(raw)));
    const extra = (Array.isArray(b.Option) ? b.Option : []).map((s: any) => String(s?.Text ?? "").trim()).filter(Boolean);
    return {
      stem: parsed.stem,
      options: parsed.options.concat(extra.map((t: string, i: number) => ({ label: String.fromCharCode(65 + i), text: t, box: null }))),
      box: cornersBox(b.Coord),
      figures: (Array.isArray(b.Figure) ? b.Figure : [])
        .map((f: any) => toBBoxXYWH(cornersBox(f?.Coord), sx, sy))
        .filter(Boolean) as number[][],
      analysis: String(b.AnswerAnalysis ?? "").trim(),
      knowledge: String(b.KnowledgePoints ?? ""),
      subqs: (Array.isArray(b.Question) ? b.Question : []).flatMap((s: any) => (Array.isArray(s?.ResultList) ? s.ResultList : [])),
      isAnalysis: /^【(解析|答案|分析)】/.test(stripTags(raw).trim()),
      raw,
    };
  });

  const kept: any[] = [];
  const warnings: string[] = [];
  for (const r of rows) {
    const prev = kept[kept.length - 1];
    if (!r.stem.trim() && !r.options.length || r.isAnalysis) {
      if (prev) {
        if (r.isAnalysis) {
          const body = fixLabelsOutsideMath(stripTags(r.raw)).trim();
          prev.analysis = (prev.analysis ? prev.analysis + "\n" : "") + body;
        }
        prev.figures = prev.figures.concat(r.figures);
      } else if (!r.isAnalysis) {
        warnings.push("丢弃了一个既无文字也无选项的空块");
      }
      continue;
    }
    if (prev && !r.stem.trim() && r.options.length && okMerge(prev.box, r.box)) {
      prev.options = prev.options.concat(r.options);
      prev.figures = prev.figures.concat(r.figures);
      continue;
    }
    if (!r.stem.trim() && r.options.length) warnings.push("有一块只有选项、没有题干，未跨栏合并");
    kept.push(r);
  }

  const stem0 = kept.map((b) => b.stem).filter(Boolean).join("\n");
  const options = kept.flatMap((b) => b.options);
  // 小问里带的图框也要提到顶层，否则前端拿不到图（真实案例：教材变式三小问，图只挂在小问上）
  const subFigures = kept
    .flatMap((b) => (Array.isArray(b.subqs) ? b.subqs : []))
    .flatMap((s: any) => (Array.isArray(s?.Figure) ? s.Figure : []))
    .map((f: any) => toBBoxXYWH(cornersBox(f?.Coord), sx, sy))
    .filter(Boolean) as number[][];
  const allBoxes = kept.flatMap((b) => b.figures).concat(subFigures);
  const figures = allBoxes.map((bbox: number[], i: number) => ({ index: i, bbox }));
  const analysis = kept.map((b) => b.analysis).filter(Boolean).join("\n");
  const knowledge = kept.map((b) => b.knowledge).filter(Boolean).join("；");
  const subqs = kept.flatMap((b) => b.subqs);
  const stem = withSubQuestions(stem0, subqs);

  warnings.push(...reviewFlags(stem, options));
  if (stem.replace(/\s/g, "").length < 8) warnings.push("题干过短，可能拍错了内容");
  return { stem, options, figures, analysis, knowledge, subqs, warnings };
}

function cleanBaidu(data: any) {
  const blocks: any[] = Array.isArray(data?.result?.qus_result) ? data.result.qus_result : [];
  const rows = blocks.map((b) => {
    const el = b?.qus_elements ?? {};
    const words = String(el.qus_words ?? "").trim();
    const choices = (Array.isArray(el.qus_choices) ? el.qus_choices : []).map((c: any, i: number) => ({
      label: String(c?.choices_label ?? String.fromCharCode(65 + i)),
      text: String(c?.choices_text ?? "").trim(),
      box: Array.isArray(c?.choices_box) ? c.choices_box : null,
    }));
    return {
      stem: stripTags(words),
      options: choices,
      box: Array.isArray(b?.location?.qus_location) ? b.location.qus_location.map(Number) : null,
      figures: (Array.isArray(el.qus_media) ? el.qus_media : [])
        .map((m: any) => m?.qus_media_location)
        .filter((l: any) => Array.isArray(l)) as number[][],
      analysis: "",
      knowledge: "",
      subqs: Array.isArray(el.subQs) ? el.subQs : [],
    };
  });

  const kept: any[] = [];
  const warnings: string[] = [];
  for (const r of rows) {
    const prev = kept[kept.length - 1];
    if (!r.stem && r.options.length && prev && okMerge(prev.box, r.box)) {
      prev.options = prev.options.concat(r.options);
      prev.figures = prev.figures.concat(r.figures);
      continue;
    }
    if (!r.stem && r.options.length) { warnings.push("丢弃了一个只有选项、没有题干的块"); continue; }
    if (r.stem || r.figures.length) kept.push(r);
  }

  const stem0 = kept.map((b) => b.stem).filter(Boolean).join("\n");
  const options = kept.flatMap((b) => b.options);
  const figures = kept.flatMap((b) => b.figures).map((loc: number[], i: number) => ({ index: i, bbox: loc }));
  const subqs = kept.flatMap((b) => b.subqs);
  const stem = withSubQuestions(stem0, subqs);
  warnings.push(...reviewFlags(stem, options));
  if (stem.replace(/\s/g, "").length < 8) warnings.push("题干过短，可能拍错了内容");
  return { stem, options, figures, subqs, warnings };
}

function hasTencent() { return Boolean(TENCENT_SECRET_ID && TENCENT_SECRET_KEY); }
function hasBaidu() { return Boolean(BAIDU_API_KEY && BAIDU_SECRET_KEY); }

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405);

  let body: any;
  try { body = await req.json(); } catch { return json({ ok: false, error: "BAD_JSON" }, 400); }

  const imagePath = String(body?.image_path ?? "");
  const token = String(body?.token ?? "");
  if (!imagePath || !token) return json({ ok: false, error: "MISSING_PARAMS" }, 400);
  if (!/^\d+\//.test(imagePath) && !imagePath.startsWith("std/")) {
    return json({ ok: false, error: "BAD_PATH" }, 400);
  }
  if (!hasTencent() && !hasBaidu()) return json({ ok: false, error: "SERVER_NOT_CONFIGURED" }, 500);

  try {
    const who = await rpc("whoami", { p_token: token });
    if (!who || !who.ok) return json({ ok: false, error: "UNAUTHORIZED" }, 401);

    const day = today();
    // 老师和学生分开计数，避免 id 撞号
    const userKey = "u:" + (who.role || "x") + ":" + (who.student_id ?? who.teacher_id ?? "anon");
    const u = await rpc("ocr_bump", { p_key: userKey, p_day: day, p_limit: DAILY_PER_USER });
    if (!u || !u.ok) return json({ ok: false, error: "DAILY_LIMIT", detail: "今天识别次数用完了" });
    const g = await rpc("ocr_bump", { p_key: "global", p_day: day, p_limit: DAILY_GLOBAL });
    if (!g || !g.ok) return json({ ok: false, error: "GLOBAL_LIMIT", detail: "全站今日识别次数已用完" });

    const imgRes = await fetch(`${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${imagePath}`);
    if (!imgRes.ok) return json({ ok: false, error: "IMAGE_NOT_FOUND" }, 404);
    const bytes = new Uint8Array(await imgRes.arrayBuffer());
    if (bytes.byteLength > MAX_BYTES) return json({ ok: false, error: "IMAGE_TOO_LARGE" }, 413);
    const b64 = toBase64(bytes);
    const origSize = imageSize(bytes);

    const order = FORCE_PROVIDER === "baidu" ? ["baidu", "tencent"]
      : FORCE_PROVIDER === "tencent" ? ["tencent", "baidu"]
      : hasTencent() ? ["tencent", "baidu"] : ["baidu"];

    let vendor = "";
    let cleaned: ReturnType<typeof cleanTencent> | null = null;
    let raw: any = null;
    let requestId = "";
    const failures: string[] = [];
    for (const p of order) {
      try {
        if (p === "tencent" && hasTencent()) {
          raw = await tencentSplit(b64);
          // 腾讯坐标在「它处理后那张图」的空间里；前端按原图像素裁图，所以这里按比例换算回原图
          const tc = raw?.Response?.QuestionInfo?.[0] ?? {};
          const apiW = Number(tc.Width) || 0;
          const apiH = Number(tc.Height) || 0;
          const sx = origSize && apiW ? origSize.w / apiW : 1;
          const sy = origSize && apiH ? origSize.h / apiH : 1;
          cleaned = cleanTencent(raw, { sx, sy });
          requestId = String(raw?.Response?.RequestId ?? "");
          vendor = "tencent";
          break;
        }
        if (p === "baidu" && hasBaidu()) {
          const r = await baiduSplit(b64);
          raw = r.data;
          cleaned = cleanBaidu(raw) as any;
          requestId = String(r.taskId);
          vendor = "baidu";
          break;
        }
      } catch (e) {
        failures.push(`${p}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (!cleaned) throw new Error("ALL_PROVIDERS_FAILED: " + failures.join(" | ").slice(0, 400));

    const out: Record<string, unknown> = {
      ok: true,
      vendor,
      stem: cleaned.stem,
      options: cleaned.options,
      figures: cleaned.figures,
      subqs: cleaned.subqs,
      analysis: (cleaned as any).analysis ?? "",
      knowledge: (cleaned as any).knowledge ?? "",
      warnings: cleaned.warnings,
      task_id: requestId,
    };
    if (failures.length) out.fallback_from = failures.join(" | ").slice(0, 300);
    if (DEBUG || !cleaned.stem) out.debug = JSON.stringify(raw).slice(0, 12000);
    return json(out);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = msg.startsWith("BAIDU_TOKEN_FAILED") ? "SERVER_TOKEN_FAILED"
      : msg.startsWith("TENCENT_") ? "OCR_PROVIDER_ERROR"
      : msg.startsWith("BAIDU_CREATE_FAILED") ? "OCR_SUBMIT_FAILED"
      : msg.startsWith("ALL_PROVIDERS_FAILED") ? "ALL_PROVIDERS_FAILED"
      : msg.startsWith("OCR_FAILED") ? "OCR_FAILED"
      : msg === "OCR_TIMEOUT" ? "OCR_TIMEOUT"
      : "INTERNAL_ERROR";
    return json({ ok: false, error: code, detail: msg.slice(0, 500) }, 500);
  }
});
