// Supabase Edge Function: ocr-question
// 把 wrongbook-images 桶里的一张题目照片交给百度「切题与识别（多模态）」，返回带 LaTeX 的题干。
//
// 部署：在 Supabase 控制台 Functions → ocr-question → Code 里全选替换本文件，点 Deploy
// 密钥：Project Settings → Edge Functions → Secrets
//   BAIDU_API_KEY / BAIDU_SECRET_KEY（刘秀本人填）
//   OCR_DEBUG=1（可选，返回百度原文便于排查）
//
// 依赖数据库对象：
//   public.whoami(p_token uuid)、public.ocr_bump(p_key text, p_day date, p_limit int)
//
// 真实返回结构（2026-12-11 实测）：
//   result.status = "Success"
//   result.qus_result[].qus_elements.qus_words     题干
//   result.qus_result[].qus_elements.qus_choices[] 选项（choices_label / choices_text / choices_box）
//   result.qus_result[].qus_elements.qus_media[]   配图（qus_media_location = [x,y,w,h]）
//   result.qus_result[].qus_elements.subQs[]       小问
//   result.qus_result[].location.qus_location      整块位置
//   result.task_id

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const BAIDU_API_KEY = Deno.env.get("BAIDU_API_KEY") ?? "";
const BAIDU_SECRET_KEY = Deno.env.get("BAIDU_SECRET_KEY") ?? "";
const DEBUG = Deno.env.get("OCR_DEBUG") === "1";

const BUCKET = "wrongbook-images";
// 限额可由 Secrets 覆盖：OCR_DAILY_USER / OCR_DAILY_GLOBAL
const DAILY_PER_USER = Number(Deno.env.get("OCR_DAILY_USER") ?? "20") || 20;
const DAILY_GLOBAL = Number(Deno.env.get("OCR_DAILY_GLOBAL") ?? "200") || 200;
const MAX_BYTES = 10 * 1024 * 1024;
const POLL_INTERVAL_MS = 5000;
const POLL_MAX = 12;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });
}

function today() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

async function rpc(name, args) {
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
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) throw new Error(`RPC_${name}: ${typeof data === "string" ? data : JSON.stringify(data)}`);
  return data;
}

let tokenCache = { value: "", expiresAt: 0 };

async function baiduToken() {
  const now = Date.now();
  if (tokenCache.value && now < tokenCache.expiresAt) return tokenCache.value;
  const url = new URL("https://aip.baidubce.com/oauth/2.0/token");
  url.searchParams.set("grant_type", "client_credentials");
  url.searchParams.set("client_id", BAIDU_API_KEY);
  url.searchParams.set("client_secret", BAIDU_SECRET_KEY);
  const res = await fetch(url.toString(), { method: "POST" });
  const data = await res.json();
  if (!data.access_token) throw new Error("BAIDU_TOKEN_FAILED: " + JSON.stringify(data).slice(0, 200));
  const ttl = Math.min(Number(data.expires_in) || 2592000, 2592000);
  tokenCache = { value: data.access_token, expiresAt: now + (ttl - 3600) * 1000 };
  return tokenCache.value;
}

function toBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function createTask(imageB64) {
  const token = await baiduToken();
  const res = await fetch(
    `https://aip.baidubce.com/rest/2.0/ocr/v1/paper_cut_edu_vlm/create_task?access_token=${encodeURIComponent(token)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image: imageB64, only_split: false }),
    },
  );
  const data = await res.json();
  const taskId = (data && data.result && data.result.task_id) || (data && data.task_id);
  if (!taskId) throw new Error("BAIDU_CREATE_FAILED: " + JSON.stringify(data).slice(0, 300));
  return taskId;
}

async function getResult(taskId) {
  const token = await baiduToken();
  const res = await fetch(
    `https://aip.baidubce.com/rest/2.0/ocr/v1/paper_cut_edu_vlm/get_result?access_token=${encodeURIComponent(token)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ task_id: taskId }),
    },
  );
  return await res.json();
}

async function pollUntilDone(taskId) {
  for (let i = 0; i < POLL_MAX; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    const data = await getResult(taskId);
    const status = data && data.result && data.result.status;
    if (status === "Success") return data;
    if (status === "Failed") throw new Error("OCR_FAILED: " + JSON.stringify(data).slice(0, 300));
  }
  throw new Error("OCR_TIMEOUT");
}

function textOf(v) {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map(textOf).join("");
  return String(v);
}

// 把百度返回整理成 {stem, options, figures, subqs, warnings}
function cleanResult(data) {
  const result = (data && data.result) || {};
  const blocks = Array.isArray(result.qus_result) ? result.qus_result : [];

  const parsed = blocks.map((b) => {
    const el = b.qus_elements || {};
    const words = textOf(el.qus_words).trim();
    const choices = Array.isArray(el.qus_choices) ? el.qus_choices : [];
    const media = Array.isArray(el.qus_media) ? el.qus_media : [];
    const subQs = Array.isArray(el.subQs) ? el.subQs : [];
    const loc = (b.location && b.location.qus_location) || null;
    return {
      words,
      choices: choices.map((c, i) => ({
        label: textOf(c.choices_label) || String.fromCharCode(65 + i),
        text: textOf(c.choices_text).trim(),
        box: Array.isArray(c.choices_box) ? c.choices_box : null,
      })),
      media: media
        .map((m) => m.qus_media_location)
        .filter((l) => Array.isArray(l) && l.length === 4),
      subQs,
      loc,
    };
  });

  // 合并：上一块有题干无选项，当前块只有选项 → 并入上一块
  const merged = [];
  for (const b of parsed) {
    const prev = merged[merged.length - 1];
    const onlyChoices = !b.words && b.choices.length > 0;
    if (prev && prev.words && prev.choices.length === 0 && onlyChoices && okMerge(prev.loc, b.loc)) {
      prev.choices = b.choices;
      prev.media = prev.media.concat(b.media);
      prev.subQs = prev.subQs.concat(b.subQs);
      continue;
    }
    merged.push(b);
  }

  const warnings = [];
  const kept = merged.filter((b) => {
    if (!b.words && b.choices.length) { warnings.push("丢弃了一个只有选项、没有题干的块"); return false; }
    return b.words.length > 0 || b.media.length > 0;
  });

  const stem = kept.filter((b) => b.words).map((b) => b.words).join("\n");
  const options = kept.flatMap((b) => b.choices);
  const figures = kept.flatMap((b) => b.media).map((loc, i) => ({ index: i, bbox: loc }));
  const subqs = kept.flatMap((b) => b.subQs);

  if (stem.replace(/\s/g, "").length < 8) warnings.push("题干过短，可能拍错了内容");

  return { stem, options, figures, subqs, warnings };
}

function okMerge(a, b) {
  if (!a || !b) return true; // 没有位置信息时宁可合并
  const [ax, , aw] = a;
  const [bx, , bw] = b;
  const inter = Math.max(0, Math.min(ax + aw, bx + bw) - Math.max(ax, bx));
  const minW = Math.min(aw, bw) || 1;
  if (inter / minW < 0.5) return false;
  const gap = b[1] - (a[1] + a[3]);
  if (gap < 0) return true;
  return gap <= a[3] * 0.75;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405);

  let body;
  try { body = await req.json(); } catch { return json({ ok: false, error: "BAD_JSON" }, 400); }

  const imagePath = String((body && body.image_path) || "");
  const token = String((body && body.token) || "");
  if (!imagePath || !token) return json({ ok: false, error: "MISSING_PARAMS" }, 400);
  if (!/^\d+\//.test(imagePath) && !imagePath.startsWith("std/")) {
    return json({ ok: false, error: "BAD_PATH" }, 400);
  }
  if (!BAIDU_API_KEY || !BAIDU_SECRET_KEY) {
    return json({ ok: false, error: "SERVER_NOT_CONFIGURED" }, 500);
  }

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

    const taskId = await createTask(toBase64(bytes));
    const data = await pollUntilDone(taskId);
    const cleaned = cleanResult(data);

    const out = {
      ok: true,
      stem: cleaned.stem,
      options: cleaned.options,
      figures: cleaned.figures,
      subqs: cleaned.subqs,
      warnings: cleaned.warnings,
      task_id: taskId,
    };
    if (DEBUG || !cleaned.stem) out.debug = JSON.stringify(data).slice(0, 12000);
    return json(out);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = msg.startsWith("BAIDU_TOKEN_FAILED") ? "SERVER_TOKEN_FAILED"
      : msg.startsWith("BAIDU_CREATE_FAILED") ? "OCR_SUBMIT_FAILED"
      : msg.startsWith("OCR_FAILED") ? "OCR_FAILED"
      : msg === "OCR_TIMEOUT" ? "OCR_TIMEOUT"
      : "INTERNAL_ERROR";
    return json({ ok: false, error: code, detail: msg.slice(0, 500) }, 500);
  }
});
