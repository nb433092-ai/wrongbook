// Supabase Edge Function: ocr-question
// 作用：把已经上传到 wrongbook-images 桶的一张题目照片，交给百度「切题与识别（多模态）」
//      识别成带 LaTeX 的题干，返回给前端填进输入框。
//
// 部署：
//   supabase functions deploy ocr-question
// 密钥（刘秀本人在控制台填，不进代码）：
//   supabase secrets set BAIDU_API_KEY=xxx BAIDU_SECRET_KEY=yyy
//
// 依赖的数据库对象（见同批 SQL）：
//   public.whoami(p_token uuid)                          —— 校验前端 token
//   public.ocr_bump(p_key text, p_day date, p_limit int) —— 每日计数与限流
//
// 注意：Supabase 会自动注入 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY。

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const BAIDU_API_KEY = Deno.env.get("BAIDU_API_KEY") ?? "";
const BAIDU_SECRET_KEY = Deno.env.get("BAIDU_SECRET_KEY") ?? "";
const DEBUG = Deno.env.get("OCR_DEBUG") === "1";

const BUCKET = "wrongbook-images";
const DAILY_PER_USER = 20;   // 每个学生每天最多 20 次
const DAILY_GLOBAL = 200;    // 全局每天最多 200 次
const MAX_BYTES = 10 * 1024 * 1024; // 百度单次 image base64 上限 10MB
const POLL_INTERVAL_MS = 5000;
const POLL_MAX = 12;         // 5s × 12 ≈ 60s，留出余量给 Edge Function 超时

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });
}

function today(): string {
  // 以北京时间切日
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  return now.toISOString().slice(0, 10);
}

async function rpc(name: string, args: unknown): Promise<any> {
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

// ---------- 百度 access_token（模块级缓存，冷启动后复用） ----------
let tokenCache: { value: string; expiresAt: number } = { value: "", expiresAt: 0 };

async function baiduToken(): Promise<string> {
  const now = Date.now();
  if (tokenCache.value && now < tokenCache.expiresAt) return tokenCache.value;

  const url = new URL("https://aip.baidubce.com/oauth/2.0/token");
  url.searchParams.set("grant_type", "client_credentials");
  url.searchParams.set("client_id", BAIDU_API_KEY);
  url.searchParams.set("client_secret", BAIDU_SECRET_KEY);

  const res = await fetch(url.toString(), { method: "POST" });
  const data = await res.json();
  if (!data.access_token) {
    throw new Error("BAIDU_TOKEN_FAILED: " + JSON.stringify(data).slice(0, 300));
  }
  const ttl = Math.min(Number(data.expires_in) || 2592000, 2592000);
  tokenCache = { value: data.access_token, expiresAt: now + (ttl - 3600) * 1000 };
  return tokenCache.value;
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

// ---------- 百度接口 ----------
async function createTask(imageB64: string): Promise<string> {
  const token = await baiduToken();
  const res = await fetch(
    `https://aip.baidubce.com/rest/2.0/ocr/v1/paper_cut_edu_vlm/create_task?access_token=${encodeURIComponent(token)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // 注意：image 已是 base64 字符串，不要再 urlencode 一次（实测会报 216201 image format error）
      body: JSON.stringify({ image: imageB64, only_split: false }),
    },
  );
  const data = await res.json();
  const taskId = data?.result?.task_id ?? data?.task_id;
  if (!taskId) {
    throw new Error("BAIDU_CREATE_FAILED: " + JSON.stringify(data).slice(0, 400));
  }
  return taskId;
}

async function getResult(taskId: string): Promise<any> {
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

async function pollUntilDone(taskId: string): Promise<any> {
  for (let i = 0; i < POLL_MAX; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    const data = await getResult(taskId);
    const status = data?.result?.status ?? data?.status;
    if (status === "Success") return data;
    if (status === "Failed") throw new Error("OCR_FAILED: " + JSON.stringify(data).slice(0, 400));
    // Pending / Running → 继续轮询
  }
  throw new Error("OCR_TIMEOUT");
}

// ---------- 清洗：把百度返回整理成 {stem, options, figures} ----------
// 说明：这一段是唯一依赖百度真实返回结构的地方。字段名按交接文档与实测样例写，
//      并做了多重兜底；若实际返回不同，只需改这一个函数。
function textOf(v: any): string {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map(textOf).join("");
  if (typeof v === "object") return textOf(v.text ?? v.content ?? v.word ?? "");
  return String(v);
}

function mediaOf(el: any): Array<{ loc: number[] }> {
  const out: Array<{ loc: number[] }> = [];
  const push = (m: any) => {
    const loc = m?.qus_media_location ?? m?.location ?? m?.bbox;
    if (Array.isArray(loc) && loc.length === 4) out.push({ loc: loc.map(Number) });
  };
  if (Array.isArray(el?.qus_media)) el.qus_media.forEach(push);
  if (Array.isArray(el?.qus_elements)) {
    el.qus_elements.forEach((e: any) => {
      if (Array.isArray(e?.qus_media)) e.qus_media.forEach(push);
    });
  }
  return out;
}

function bboxOf(v: any): number[] | null {
  const b = v?.qus_location ?? v?.location ?? v?.bbox;
  return Array.isArray(b) && b.length === 4 ? b.map(Number) : null;
}

function cleanResult(data: any) {
  const list: any[] = data?.result?.qus_result ?? data?.qus_result ?? [];
  const blocks = list.map((raw: any) => ({
    stem: textOf(raw?.qus_stem ?? raw?.stem ?? raw?.content ?? raw?.text),
    options: (raw?.qus_options ?? raw?.options ?? []).map((o: any, i: number) => ({
      label: String(o?.label ?? String.fromCharCode(65 + i)),
      text: textOf(o?.text ?? o?.content ?? ""),
      media: mediaOf(o),
    })),
    media: mediaOf(raw),
    bbox: bboxOf(raw),
  }));

  // 合并块：上一块有题干无选项、当前块只有选项、横向重叠≥50%、竖直间距 ≤ 图高 3/4
  const merged: typeof blocks = [];
  for (const b of blocks) {
    const prev = merged[merged.length - 1];
    if (
      prev && prev.stem && prev.options.length === 0 && prev.media.length === 0 &&
      b.stem === "" && b.options.length > 0 &&
      prev.bbox && b.bbox && overlapsX(prev.bbox, b.bbox) && gapOk(prev.bbox, b.bbox)
    ) {
      prev.options = b.options;
      prev.media = prev.media.concat(b.media);
      continue;
    }
    merged.push(b);
  }

  // 只有选项没有题干 → 打 warning，不硬塞
  const warnings: string[] = [];
  const kept = merged.filter((b) => {
    if (!b.stem && b.options.length) { warnings.push("孤儿选项块已丢弃"); return false; }
    return b.stem || b.media.length;
  });

  const stemParts = kept.filter((b) => b.stem).map((b) => b.stem);
  const stem = stemParts.join("\n");
  const options = kept.flatMap((b) => b.options);
  const figures = kept.flatMap((b) => b.media).map((m, i) => ({ index: i, bbox: m.loc }));

  if (stem.replace(/\s/g, "").length < 8) warnings.push("题干过短，可能是拍错了东西");

  return { stem, options, figures, warnings };
}

function overlapsX(a: number[], b: number[]): boolean {
  const [ax, , aw] = a;
  const [bx, , bw] = b;
  const left = Math.max(ax, bx);
  const right = Math.min(ax + aw, bx + bw);
  const inter = Math.max(0, right - left);
  const minW = Math.min(aw, bw) || 1;
  return inter / minW >= 0.5;
}

function gapOk(a: number[], b: number[]): boolean {
  const ay = a[1], ah = a[3];
  const by = b[1];
  const gap = by - (ay + ah);
  if (gap < 0) return true; // 重叠视为同一区域
  return gap <= ah * 0.75;
}

// ---------- 主入口 ----------
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405);

  let body: any;
  try { body = await req.json(); } catch { return json({ ok: false, error: "BAD_JSON" }, 400); }

  const imagePath = String(body?.image_path ?? "");
  const token = String(body?.token ?? "");
  if (!imagePath || !token) return json({ ok: false, error: "MISSING_PARAMS" }, 400);
  if (!imagePath.startsWith("std/") && !/^\d+\//.test(imagePath)) {
    // 只接受桶内相对路径，禁止外部 URL
    return json({ ok: false, error: "BAD_PATH" }, 400);
  }
  if (!BAIDU_API_KEY || !BAIDU_SECRET_KEY) {
    return json({ ok: false, error: "SERVER_NOT_CONFIGURED" }, 500);
  }

  try {
    // 1. 校验 token（防滥用闸门，不能省）
    const who = await rpc("whoami", { p_token: token });
    if (!who?.ok) return json({ ok: false, error: "UNAUTHORIZED" }, 401);

    // 4. 限流：先占额度，再干活
    const day = today();
    const userKey = "u:" + (who.student_id ?? who.teacher_id ?? "anon");
    const u = await rpc("ocr_bump", { p_key: userKey, p_day: day, p_limit: DAILY_PER_USER });
    if (!u?.ok) return json({ ok: false, error: "DAILY_LIMIT", detail: "今天识别次数用完了" });
    const g = await rpc("ocr_bump", { p_key: "global", p_day: day, p_limit: DAILY_GLOBAL });
    if (!g?.ok) return json({ ok: false, error: "GLOBAL_LIMIT", detail: "今日全站识别次数已用完" });

    // 2. 下载图片（公开桶）
    const imgRes = await fetch(`${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${imagePath}`);
    if (!imgRes.ok) return json({ ok: false, error: "IMAGE_NOT_FOUND" }, 404);
    const bytes = new Uint8Array(await imgRes.arrayBuffer());
    if (bytes.byteLength > MAX_BYTES) return json({ ok: false, error: "IMAGE_TOO_LARGE" }, 413);

    // 3/4/5. 提交 → 轮询
    const taskId = await createTask(toBase64(bytes));
    const data = await pollUntilDone(taskId);

    // 6. 清洗
    const cleaned = cleanResult(data);

    const out: Record<string, unknown> = {
      ok: true,
      stem: cleaned.stem,
      options: cleaned.options,
      figures: cleaned.figures,
      warnings: cleaned.warnings,
      task_id: taskId,
    };
    // 解析不出题干时，把百度原文带回去，方便一次性定位字段名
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
