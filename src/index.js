// 留言板 Worker (Cloudflare Workers + Durable Object)
// 旧样式原样保留:浅色朋友圈、白底、蓝绿渐变封面、红「管」头像、灰色评论气泡
// ============================================================
// 机密(Cloudflare Worker 设置里添加,不要写进代码):
//   VIEW_PASSWORD   看留言的密码(普通用户只输这个,不用用户名)
//   ADMIN_USER      管理员用户名
//   ADMIN_PASSWORD  管理员密码
// 存储:Durable Object 绑定 STORE(留言、会话、附件、头像、封面、昵称;附件分块存)
// 域名:chat.isme.dpdns.org(wrangler.jsonc 里 custom_domain 绑定)
// ============================================================

const SESSION_TTL = 365 * 24 * 3600; // 登录保持 1 年(秒),下次打开直接进,不用输密码
const MAX_MESSAGES = 200;          // 最多保留 200 条,超出删最旧的
const MAX_LEN = 500;               // 每条留言最多 500 字
const MAX_FILE_SIZE = 25 * 1024 * 1024; // 单个附件最多 25MB
const MAX_ATTS = 3;                    // 每条留言最多 3 个附件
const MAX_AVATAR_SIZE = 5 * 1024 * 1024;  // 头像最多 5MB
const MAX_COVER_SIZE = 10 * 1024 * 1024;  // 封面最多 10MB
const IMAGE_TYPES = ["image/jpeg", "image/jpg", "image/png", "image/gif", "image/webp", "image/avif", "image/heic", "image/heif"];
const EXT_TO_TYPE = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif", ".heic": "image/heic", ".heif": "image/heif" };


// ---------- 存储:Durable Object 分块存(替代旧版 KV,Git 导入即可部署) ----------
const CHUNK = 64 * 1024;
export class Store {
  constructor(state) { this.state = state; }
  async fetch(req) {
    const u = new URL(req.url);
    const key = u.searchParams.get("key") || "";
    if (!key) return new Response("bad key", { status: 400 });
    const mk = "m:" + key;
    if (u.pathname === "/kv/put" && req.method === "POST") {
      const buf = new Uint8Array(await req.arrayBuffer());
      const ttl = Number(req.headers.get("x-ttl") || 0);
      const old = await this.state.storage.get(mk);
      const n = Math.max(1, Math.ceil(buf.length / CHUNK));
      const puts = {};
      for (let i = 0; i < n; i++) puts["c:" + key + ":" + i] = buf.slice(i * CHUNK, (i + 1) * CHUNK);
      puts[mk] = { n, size: buf.length, exp: ttl ? Date.now() + ttl * 1000 : 0 };
      await this.state.storage.put(puts);
      if (old && old.n > n) {
        const dels = [];
        for (let i = n; i < old.n; i++) dels.push("c:" + key + ":" + i);
        await this.state.storage.delete(dels);
      }
      return Response.json({ ok: true });
    }
    if (u.pathname === "/kv/get") {
      const meta = await this.state.storage.get(mk);
      if (!meta) return new Response(null, { status: 404 });
      if (meta.exp && meta.exp < Date.now()) {
        await this.del(key, meta);
        return new Response(null, { status: 404 });
      }
      const out = new Uint8Array(meta.size);
      for (let i = 0; i < meta.n; i++) {
        const c = await this.state.storage.get("c:" + key + ":" + i);
        if (c) out.set(new Uint8Array(c), i * CHUNK);
      }
      return new Response(out);
    }
    if (u.pathname === "/kv/delete" && req.method === "POST") {
      const meta = await this.state.storage.get(mk);
      await this.del(key, meta);
      return Response.json({ ok: true });
    }
    return new Response("nf", { status: 404 });
  }
  async del(key, meta) {
    const dels = ["m:" + key];
    if (meta) for (let i = 0; i < meta.n; i++) dels.push("c:" + key + ":" + i);
    await this.state.storage.delete(dels);
  }
}

// KV 形状的垫片:旧逻辑不用改,底层走 Durable Object
function kv(env) {
  const stub = env.STORE.get(env.STORE.idFromName("main"));
  return {
    async get(key, type) {
      const r = await stub.fetch("https://do/kv/get?key=" + encodeURIComponent(key));
      if (r.status === 404) return null;
      if (!r.ok) throw new Error("存储读取失败");
      return type === "arrayBuffer" ? await r.arrayBuffer() : await r.text();
    },
    async put(key, value, opts) {
      const headers = {};
      if (opts && opts.expirationTtl) headers["x-ttl"] = String(opts.expirationTtl);
      const r = await stub.fetch("https://do/kv/put?key=" + encodeURIComponent(key), { method: "POST", headers, body: value });
      if (!r.ok) throw new Error("存储写入失败");
    },
    async delete(key) {
      await stub.fetch("https://do/kv/delete?key=" + encodeURIComponent(key), { method: "POST" });
    },
  };
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

function getCookie(req, name) {
  const c = req.headers.get("Cookie") || "";
  for (const part of c.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

function newToken() {
  const b = new Uint8Array(24);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function createSession(env, role) {
  const token = newToken();
  const exp = Date.now() + SESSION_TTL * 1000;
  await kv(env).put("sess:" + token, JSON.stringify({ role, exp }), { expirationTtl: SESSION_TTL });
  return token;
}

async function getSession(env, req) {
  const token = getCookie(req, "board_session");
  if (!token) return null;
  try {
    const raw = await kv(env).get("sess:" + token);
    if (!raw) return null;
    const s = JSON.parse(raw);
    if (s.exp < Date.now()) return null;
    return s;
  } catch {
    return null;
  }
}

function sessionCookie(token) {
  return "board_session=" + token + "; HttpOnly; SameSite=Lax; Path=/; Max-Age=" + SESSION_TTL;
}

function clearCookie() {
  return "board_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0";
}

async function loadMessages(env) {
  const raw = await kv(env).get("messages");
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

async function saveMessages(env, arr) {
  await kv(env).put("messages", JSON.stringify(arr));
}

// 管理员昵称:存在服务端,默认 "admin";改的是显示的名字,登录用户名不变
const DEFAULT_NICK = "admin";
async function loadNick(env) {
  const v = await kv(env).get("admin_nick");
  return v || DEFAULT_NICK;
}

async function storeAttachment(env, file) {
  if (file.size > MAX_FILE_SIZE) throw new Error("文件太大,单个附件最多 25MB");
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const name = (file.name || "附件").replace(/[\/\\]/g, "_").slice(0, 100);
  const type = file.type || "application/octet-stream";
  await kv(env).put("att:" + id, await file.arrayBuffer());
  await kv(env).put("attmeta:" + id, JSON.stringify({ name, type, size: file.size }));
  return { id, name, type, size: file.size };
}

async function deleteAttachments(env, atts) {
  if (!atts) return;
  for (const a of atts) {
    await kv(env).delete("att:" + a.id);
    await kv(env).delete("attmeta:" + a.id);
  }
}

// 头像 / 封面:只存图片,存在服务端
async function saveImage(env, req, key, maxSize) {
  const fd = await req.formData().catch(() => null);
  const file = fd && fd.get("file");
  if (!file || typeof file.arrayBuffer !== "function") return json({ ok: false, error: "没收到图片" }, 400);
  let type = file.type || "";
  if (!IMAGE_TYPES.includes(type)) {
    // 有些手机/浏览器不报类型或报了不认识的类型,按文件扩展名判断
    const name = (file.name || "").toLowerCase();
    const ext = name.slice(name.lastIndexOf("."));
    if (EXT_TO_TYPE[ext]) type = EXT_TO_TYPE[ext];
    else return json({ ok: false, error: "只能传图片(jpg/png/gif/webp)" }, 400);
  }
  if (type === "image/jpg") type = "image/jpeg";
  if (file.size > maxSize) return json({ ok: false, error: "图片太大,最多 " + (maxSize / 1024 / 1024) + "MB" }, 400);
  await kv(env).put(key, await file.arrayBuffer());
  await kv(env).put(key + "meta", JSON.stringify({ type: type }));
  return json({ ok: true });
}

async function serveImage(env, key) {
  const metaRaw = await kv(env).get(key + "meta");
  const buf = await kv(env).get(key, "arrayBuffer");
  if (!metaRaw || !buf) return json({ ok: false, error: "not found" }, 404);
  const meta = JSON.parse(metaRaw);
  return new Response(buf, {
    headers: {
      "Content-Type": meta.type,
      "Cache-Control": "public, max-age=86400",
      "Content-Security-Policy": "sandbox",
    },
  });
}

function clientIp(req) {
  return req.headers.get("CF-Connecting-IP") || req.headers.get("X-Forwarded-For") || "unknown";
}

// 登录限流: 同一 IP 5 分钟内错 5 次就拦 5 分钟
async function rateLimited(env, ip) {
  const key = "rl:" + ip;
  const raw = await kv(env).get(key);
  const now = Date.now();
  let rec = raw ? JSON.parse(raw) : { count: 0, start: now };
  if (now - rec.start > 5 * 60 * 1000) rec = { count: 0, start: now };
  return rec.count >= 5;
}

async function noteFail(env, ip) {
  const key = "rl:" + ip;
  const raw = await kv(env).get(key);
  const now = Date.now();
  let rec = raw ? JSON.parse(raw) : { count: 0, start: now };
  if (now - rec.start > 5 * 60 * 1000) rec = { count: 0, start: now };
  rec.count++;
  await kv(env).put(key, JSON.stringify(rec), { expirationTtl: 300 });
}

const HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>bestmiao</title>
<style>
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;font-family:system-ui,-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;background:radial-gradient(900px 500px at 85% -10%,#14507e 0,transparent 60%),linear-gradient(160deg,#081426,#0a1c30);color:#e8f2f8;min-height:100vh;overflow-x:hidden}
a{color:#5fd4f2;text-decoration:none}
.wrap{max-width:600px;margin:0 auto}
.head{display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin-bottom:16px}
.logo{width:52px;height:52px;border-radius:14px;background:rgba(16,60,92,.8);border:1px solid #1f6f9e;color:#5fd4f2;font-size:22px;font-weight:700;display:flex;align-items:center;justify-content:center;flex:none}
h1{font-size:24px;margin:0}
.sub{color:#8fb3c7;font-size:13px;margin-top:2px}
.card{background:rgba(16,38,60,.85);border:1px solid #1f425f;border-radius:16px;padding:16px}
.coverwrap{position:relative;height:200px}
.cover{position:relative;height:100%;background:linear-gradient(135deg,#0b3556 0%,#0e5a7d 55%,#0e7490 100%);overflow:hidden}
.cover .sun,.cover .hill{display:none}
.coverwrap .cav{position:absolute;right:16px;bottom:-30px;width:60px;height:60px;border-radius:10px;background:#e63946;color:#fff;display:flex;align-items:center;justify-content:center;font-size:28px;font-weight:700;border:2px solid #0a1c30;z-index:2}
.coverwrap .cname{position:absolute;right:90px;bottom:12px;color:#fff;font-size:17px;font-weight:700;text-shadow:0 1px 4px rgba(0,0,0,.45);z-index:2}
.feed{padding:44px 16px 40px}
.post{margin-bottom:12px;background:rgba(16,38,60,.85);border:1px solid #1f425f;border-radius:16px;padding:16px}
.post textarea{width:100%;border:0;outline:none;resize:vertical;font-size:16px;font-family:inherit;line-height:1.6;min-height:64px;background:transparent;color:#e8f2f8}
.post textarea::placeholder{color:#8fb3c7}
.attach{display:block;border:1.5px dashed #27506e;border-radius:10px;text-align:center;padding:12px;color:#8fb3c7;font-size:14px;cursor:pointer;margin:8px 0;background:#0a1a2b}
.tools{display:flex;gap:8px;margin:8px 0}
.tools .attach{flex:1;margin:0}
.emobtn{flex:none;width:44px;border:1.5px dashed #27506e;border-radius:10px;background:#0a1a2b;font-size:20px;cursor:pointer;color:#e8f2f8}
#commentBar .emobtn{width:38px;border:0;background:transparent;font-size:22px;padding:0}
#emojiPanel{position:fixed;z-index:60;background:#0d2238;border:1px solid #27506e;border-radius:12px;box-shadow:0 4px 24px rgba(0,0,0,.45);padding:10px;width:288px;max-width:calc(100vw - 16px);display:grid;grid-template-columns:repeat(8,1fr);gap:2px}
#emojiPanel .emo{font-size:24px;text-align:center;padding:6px 0;cursor:pointer;border-radius:8px}
#emojiPanel .emo:hover{background:#16324a}
.filelist{font-size:13px;color:#8fb3c7;margin:0 0 8px}
.filelist div{padding:2px 0}
.btn{width:100%;padding:13px;border:0;border-radius:10px;background:linear-gradient(90deg,#0e7490,#1d6fb8);color:#fff;font-size:16px;font-weight:700;cursor:pointer;min-height:48px}
.btn:disabled{opacity:.6}
.msg{display:flex;gap:10px;padding:16px;margin-bottom:12px;background:rgba(16,38,60,.85);border:1px solid #1f425f;border-radius:16px}
.msg .av{width:40px;height:40px;border-radius:8px;flex:none;background:#e63946;color:#fff;display:flex;align-items:center;justify-content:center;font-size:19px;font-weight:700}
.msg .bd{flex:1;min-width:0}
.msg .nick{color:#5fd4f2;font-size:15px;font-weight:700}
.msg .text{font-size:15px;line-height:1.6;white-space:pre-wrap;word-break:break-word;margin-top:2px;color:#e8f2f8}
.msg .pics{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.msg .pics img{border-radius:8px;cursor:pointer;object-fit:cover;display:block}
.msg .pics.one img{width:200px;max-width:100%;height:133px}
.msg .pics.two img{width:calc(50% - 3px);aspect-ratio:1}
.msg .pics.three img{width:calc(33.333% - 4px);aspect-ratio:1}
.msg .file{display:inline-block;margin-top:8px;background:#0a1a2b;border:1px solid #27506e;border-radius:8px;padding:8px 12px;color:#5fd4f2;font-size:14px}
.msg .meta{display:flex;justify-content:space-between;align-items:center;margin-top:8px;color:#8fb3c7;font-size:12px}
.msg .meta button{background:none;border:0;color:#5fd4f2;font-size:12px;cursor:pointer;padding:0}
.msg .meta .mact button{margin-left:12px}
.msg .editbox{width:100%;border:1px solid #27506e;outline:none;resize:vertical;font-size:16px;font-family:inherit;line-height:1.6;min-height:64px;background:#0a1a2b;color:#e8f2f8;border-radius:10px;padding:10px;margin-top:2px}
.msg .editbtns{display:flex;gap:8px;margin-top:8px}
.msg .editbtns button{border:0;border-radius:8px;padding:8px 18px;font-size:14px;font-weight:700;cursor:pointer;min-height:40px}
.msg .editbtns .esave{background:linear-gradient(90deg,#0e7490,#1d6fb8);color:#fff}
.msg .editbtns .ecancel{background:#16324a;color:#e8f2f8}
.morewrap{position:relative;display:inline-block}
.msg .meta .mact .morebtn{background:#16324a;border-radius:6px;padding:3px 10px;font-size:13px;color:#cfe6f2;letter-spacing:2px;line-height:1.2}
.msg .meta .morepop{position:absolute;right:0;bottom:calc(100% + 8px);background:#0d2238;border:1px solid #27506e;border-radius:8px;padding:4px 0;white-space:nowrap;z-index:10;box-shadow:0 2px 12px rgba(0,0,0,.4)}
.msg .meta .morepop button{background:none;border:0;color:#e8f2f8;font-size:14px;padding:8px 18px;cursor:pointer}
.replies{position:relative;background:#0a1a2b;border-radius:8px;padding:6px 10px;margin-top:14px}
.replies:before{content:"";position:absolute;top:-6px;left:14px;border-left:6px solid transparent;border-right:6px solid transparent;border-bottom:6px solid #0a1a2b}
.reply{font-size:14px;line-height:1.6;padding:3px 0;word-break:break-word;color:#e8f2f8}
.reply .rnick{color:#5aa9e6;font-weight:700}
.reply .rdel{background:none;border:0;color:#5fd4f2;font-size:12px;cursor:pointer;padding:0;margin-left:4px}
#commentBar{position:fixed;left:0;right:0;bottom:0;z-index:40;background:rgba(8,20,38,.96);border-top:1px solid #1f425f;padding:8px 10px calc(8px + env(safe-area-inset-bottom))}
#commentBar .cinner{max-width:600px;margin:0 auto;display:flex;gap:8px;align-items:center}
#commentBar input{border:1px solid #27506e;background:#0a1a2b;color:#e8f2f8;border-radius:10px;padding:10px;font-size:16px;outline:none;font-family:inherit;min-height:44px}
#commentBar input::placeholder{color:#8fb3c7}
#commentBar .cnick-in{width:76px;flex:none}
#commentBar .ctext-in{flex:1;min-width:0}
#commentBar .csend{flex:none;width:64px;border:0;border-radius:10px;background:#16324a;color:#8fb3c7;font-size:15px;font-weight:700;padding:10px 0;cursor:pointer;min-height:44px}
#commentBar .csend.on{background:linear-gradient(90deg,#0e7490,#1d6fb8);color:#fff}
body.comment-open .feed{padding-bottom:96px}
.login{max-width:460px;margin:0 auto;padding:28px 16px calc(24px + env(safe-area-inset-bottom))}
.login .card{margin-top:8px}
.login h3{margin:0 0 14px;font-size:18px}
.login input{width:100%;padding:10px 12px;border:1px solid #27506e;border-radius:10px;background:#0a1a2b;color:#e8f2f8;font-size:16px;outline:none;margin-bottom:12px;min-height:48px;font-family:inherit}
.login input::placeholder{color:#8fb3c7}
.login input:focus{border-color:#1f6f9e}
.login .err{color:#ff8a8a;min-height:20px;font-size:14px;margin-top:8px}
.foot{text-align:center;color:#8fb3c7;font-size:14px;padding:24px 0 40px}
.foot span{cursor:pointer;margin:0 8px}
.login .foot span{color:#5fd4f2}
.boardfoot{display:flex;justify-content:space-between;align-items:center;text-align:left}
.boardfoot span{margin:0}
.boardfoot #toAdmin2,.boardfoot #toSettings{color:#5fd4f2}
#settingsBox{background:rgba(16,38,60,.85);border:1px solid #1f425f;border-radius:16px;padding:6px 16px;margin-bottom:12px}
.setrow{display:flex;align-items:center;gap:8px;padding:10px 0;border-bottom:1px solid #1f425f;font-size:14px;flex-wrap:wrap}
.setrow:last-child{border-bottom:0}
.setrow input{flex:1;min-width:120px;background:#0a1a2b;border:1px solid #27506e;color:#e8f2f8;border-radius:8px;padding:8px;font-size:16px;font-family:inherit}
.setrow button{border:0;background:#16324a;color:#e8f2f8;border-radius:8px;padding:8px 12px;font-size:13px;cursor:pointer;min-height:40px}
.viewer{position:fixed;inset:0;background:rgba(0,0,0,.9);display:flex;align-items:center;justify-content:center;z-index:50}
.viewer img{max-width:92vw;max-height:92vh}
.empty{text-align:center;color:#8fb3c7;padding:40px 0;font-size:14px}
@media (max-width:600px){.coverwrap{height:52vw}.feed{padding:40px 12px 40px}.login{padding-top:20px}}
</style>
</head>
<body>
<div class="wrap">
<div id="loginBox" class="login" style="display:none">
<header class="head"><div class="logo">MX</div><div><h1>留言板</h1><div class="sub">朋友圈 · 深蓝黑统一风格</div></div></header>
<section class="card">
<h3>输入密码</h3>
<input type="password" id="viewPw" placeholder="访问密码" autocomplete="current-password">
<button class="btn" id="viewLoginBtn">进入</button>
<div class="err" id="viewErr"></div>
</section>
<div class="foot"><span id="toAdmin1">管理员登录</span></div>
</div>
<div id="adminLoginBox" class="login" style="display:none">
<header class="head"><div class="logo">MX</div><div><h1>留言板</h1><div class="sub">朋友圈 · 深蓝黑统一风格</div></div></header>
<section class="card">
<h3>管理员登录</h3>
<input id="adminUser" placeholder="用户名" autocomplete="username">
<input type="password" id="adminPw" placeholder="访问密码" autocomplete="current-password">
<button class="btn" id="adminLoginBtn">进入</button>
<div class="err" id="adminErr"></div>
</section>
<div class="foot"><span id="backLink">返回</span></div>
</div>
<div id="board" style="display:none">
<div class="coverwrap">
<div class="cover">
<div class="sun"></div><div class="hill h1"></div><div class="hill h2"></div>
</div>
<div class="cav"><span>管</span></div>
<div class="cname" id="cname">admin</div>
</div>
<div class="feed">
<div id="postBox" class="post" style="display:none">
<textarea id="msgText" rows="3" maxlength="500" placeholder="写点什么…"></textarea>
<div class="tools"><label class="attach" for="msgFiles">+ 添加图片 / 附件</label><button class="emobtn" id="msgEmoBtn" type="button">😀</button></div>
<input type="file" id="msgFiles" multiple style="display:none">
<div class="filelist" id="fileList"></div>
<button class="btn" id="postBtn">发布留言</button>
</div>
<div id="settingsBox" style="display:none">
<div class="setrow">头像 <input type="file" id="avatarFile" accept="image/*"><button id="saveAvatar">保存</button><button id="delAvatar">恢复默认</button></div>
<div class="setrow">封面 <input type="file" id="coverFile" accept="image/*"><button id="saveCover">保存</button><button id="delCover">恢复默认</button></div>
<div class="setrow">昵称 <input type="text" id="nickInput" maxlength="20" placeholder="admin"><button id="saveNick">保存</button><button id="delNick">恢复默认</button></div>
</div>
<div id="list"></div>
<div class="foot boardfoot"><span id="toAdmin2" style="display:none">管理员登录</span><span id="toSettings" style="display:none">头像设置</span><span id="logoutBtn">退出</span></div>
</div>
</div>
</div>
<div id="commentBar" style="display:none"><div class="cinner"><input class="cnick-in" id="commentNick" placeholder="昵称" maxlength="20"><input class="ctext-in" id="commentText" placeholder="发表评论：" maxlength="200"><button class="emobtn" id="commentEmoBtn" type="button">😀</button><button class="csend" id="commentSend">发送</button></div></div>
<div id="viewer" class="viewer" style="display:none"><img id="viewerImg"></div>
<script>
var ROLE = null;
var ADMIN_NICK = "admin";
function paintNick(){ var c=el("cname"); if(c) c.textContent=ADMIN_NICK; }
var HAS_AV = false, HAS_COVER = false;
function el(id){ return document.getElementById(id); }
function esc(s){ return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;"); }
function fmtTime(t){ var d=new Date(t); function p(n){ return (n<10?"0":"")+n; } return p(d.getMonth()+1)+"-"+p(d.getDate())+" "+p(d.getHours())+":"+p(d.getMinutes()); }
function fmtSize(n){ if(n>=1048576) return (n/1048576).toFixed(1)+"MB"; if(n>=1024) return Math.round(n/1024)+"KB"; return n+"B"; }
var EMOJIS=["😀","😁","😂","🤣","😊","😍","🥰","😘","😎","😭","😡","😱","🤔","😴","😷","🤯","🥳","😅","😉","😋","😜","🤪","😇","🤗","🙃","😌","😔","😢","😤","🤤","😈","👍","👎","👏","🙏","👌","✌️","🤞","👋","💪","❤️","💔","💯","🔥","🎉","🎂","⚽","🌹","🍕","☕","🍺","🌙","⭐","💡","🎵"];
var emoTarget=null, emoPanel=null;
function buildEmojiPanel(){
  emoPanel=document.createElement("div");
  emoPanel.id="emojiPanel";
  emoPanel.style.display="none";
  var h="";
  for(var i=0;i<EMOJIS.length;i++) h+='<span class="emo">'+EMOJIS[i]+'</span>';
  emoPanel.innerHTML=h;
  document.body.appendChild(emoPanel);
  emoPanel.addEventListener("click",function(e){
    var t=e.target;
    if(t.classList && t.classList.contains("emo") && emoTarget){
      var inp=emoTarget, s=inp.selectionStart, e2=inp.selectionEnd, v=inp.value;
      inp.value=v.slice(0,s)+t.textContent+v.slice(e2);
      inp.dispatchEvent(new Event("input",{bubbles:true}));
      var pos=s+t.textContent.length;
      inp.focus();
      try{ inp.setSelectionRange(pos,pos); }catch(err){}
    }
  });
}
function toggleEmojiPanel(targetInput, anchorBtn){
  if(!emoPanel) buildEmojiPanel();
  if(emoPanel.style.display!=="none" && emoTarget===targetInput){
    emoPanel.style.display="none"; emoTarget=null; return;
  }
  emoTarget=targetInput;
  var r=anchorBtn.getBoundingClientRect();
  emoPanel.style.display="block";
  var pw=emoPanel.offsetWidth, ph=emoPanel.offsetHeight;
  var left=Math.max(8, Math.min(window.innerWidth-pw-8, r.left));
  var top=r.bottom+6;
  if(r.bottom+6+ph>window.innerHeight) top=r.top-ph-6;
  if(top<8) top=8;
  emoPanel.style.left=left+"px";
  emoPanel.style.top=top+"px";
}
document.addEventListener("click", function(e){
  var b=e.target && e.target.closest ? e.target.closest(".emobtn") : null;
  if(b){
    var target=b.id==="commentEmoBtn" ? el("commentText") : el("msgText");
    if(target) toggleEmojiPanel(target, b);
    return;
  }
  if(emoPanel && emoPanel.style.display!=="none" && !emoPanel.contains(e.target)){
    emoPanel.style.display="none"; emoTarget=null;
  }
});
function paintAvatars(){ if(!HAS_AV) return; var els=document.querySelectorAll(".av,.cav"); for(var i=0;i<els.length;i++){ var e=els[i]; e.style.backgroundImage="url(/api/avatar)"; e.style.backgroundSize="cover"; e.style.backgroundPosition="center"; var s=e.querySelector("span"); if(s) s.remove(); } }
function paintCover(){ if(!HAS_COVER) return; var c=document.querySelector(".cover"); c.style.backgroundImage="url(/api/cover)"; c.style.backgroundSize="cover"; c.style.backgroundPosition="center"; var ds=c.querySelectorAll(".sun,.hill"); for(var i=0;i<ds.length;i++) ds[i].style.display="none"; }
function preload(url, cb){ var im=new Image(); im.onload=function(){ cb(true); }; im.onerror=function(){ cb(false); }; im.src=url; }
preload("/api/avatar", function(ok){ HAS_AV=ok; paintAvatars(); });
preload("/api/cover", function(ok){ HAS_COVER=ok; paintCover(); });
function show(id){ var ids=["loginBox","adminLoginBox","board"]; for(var i=0;i<ids.length;i++) el(ids[i]).style.display = ids[i]===id ? "block" : "none"; if(id!=="board" && typeof closeComment==="function") closeComment(); if(id==="loginBox") el("viewPw").focus(); if(id==="adminLoginBox") el("adminUser").focus(); }
async function api(path, opts){ var r=await fetch(path, opts||{}); var d={}; try{ d=await r.json(); }catch(e){} return {status:r.status, data:d}; }
async function checkLogin(){ var r=await api("/api/me"); if(r.data && r.data.role){ showBoard(r.data.role); } else { show("loginBox"); } }
async function showBoard(role){ ROLE=role; show("board"); el("postBox").style.display = role==="admin" ? "block" : "none"; el("toSettings").style.display = role==="admin" ? "inline" : "none"; el("toAdmin2").style.display = role==="admin" ? "none" : "inline"; var nr=await api("/api/settings/nick"); if(nr.data && nr.data.nick) ADMIN_NICK=nr.data.nick; paintNick(); loadMsgs(); }
async function loadMsgs(){ var r=await api("/api/messages"); if(r.status===401){ show("loginBox"); return; } renderList(r.data.messages||[]); }
function renderList(msgs){
  var h="";
  if(!msgs.length) h='<div class="empty">还没有留言</div>';
  for(var i=0;i<msgs.length;i++){
    var m=msgs[i];
    var imgs=[], files=[];
    (m.atts||[]).forEach(function(a){ if(a.type && a.type.indexOf("image/")===0) imgs.push(a); else files.push(a); });
    var pics="";
    if(imgs.length){
      var cls = imgs.length===1 ? "one" : imgs.length===2 ? "two" : "three";
      pics='<div class="pics '+cls+'">';
      imgs.forEach(function(a){ pics+='<img src="/api/att/'+a.id+'" data-full="/api/att/'+a.id+'" alt="'+esc(a.name)+'">'; });
      pics+='</div>';
    }
    var fl="";
    files.forEach(function(a){ fl+='<a class="file" href="/api/att/'+a.id+'" target="_blank">附件: '+esc(a.name)+' ('+fmtSize(a.size)+')</a>'; });
    var del = ROLE==="admin" ? '<button class="del" data-id="'+m.id+'">删除</button>' : "";
    var edit = ROLE==="admin" ? '<button class="edit" data-id="'+m.id+'">编辑</button>' : "";
    var reps="";
    (m.replies||[]).forEach(function(rp){
      var rdel = ROLE==="admin" ? ' <button class="rdel" data-mid="'+m.id+'" data-rid="'+rp.id+'">删除</button>' : "";
      reps+='<div class="reply"><span class="rnick">'+esc(rp.nick)+'</span>：'+esc(rp.text)+rdel+'</div>';
    });
    var repbox = reps ? '<div class="replies">'+reps+'</div>' : "";
    h+='<div class="msg"><div class="av"><span>管</span></div><div class="bd"><div class="nick">'+esc(ADMIN_NICK)+'</div><div class="text">'+esc(m.text)+'</div>'+pics+fl+'<div class="meta"><span>'+fmtTime(m.time)+'</span><span class="mact"><span class="morewrap"><button class="morebtn" data-id="'+m.id+'">••</button><span class="morepop" data-mid="'+m.id+'" style="display:none"><button class="commentbtn" data-id="'+m.id+'">评论</button></span></span>'+edit+del+'</span></div>'+repbox+'</div></div>';
  }
  el("list").innerHTML=h;
  paintAvatars();
}
var commentMid=null;
function updateCommentSend(){ el("commentSend").classList.toggle("on", !!el("commentText").value.trim()); }
function openComment(mid){
  commentMid=mid;
  el("commentNick").value=localStorage.getItem("board_nick") || (ROLE==="admin" ? ADMIN_NICK : "");
  el("commentBar").style.display="block";
  document.body.classList.add("comment-open");
  updateCommentSend();
  el("commentText").focus();
}
function closeComment(){
  commentMid=null;
  el("commentBar").style.display="none";
  document.body.classList.remove("comment-open");
  if(emoPanel){ emoPanel.style.display="none"; emoTarget=null; }
}
el("commentText").addEventListener("input", updateCommentSend);
el("commentText").addEventListener("keydown", function(e){ if(e.key==="Enter") el("commentSend").click(); });
el("commentSend").onclick=async function(){
  if(!commentMid) return;
  var nick=el("commentNick").value.trim();
  var text=el("commentText").value.trim();
  if(!text) return;
  var r=await api("/api/messages/"+commentMid+"/replies",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({nick:nick,text:text})});
  if(r.status===200){ if(nick) localStorage.setItem("board_nick", nick); el("commentText").value=""; closeComment(); loadMsgs(); }
  else alert((r.data&&r.data.error)||"回复失败");
};
el("viewLoginBtn").onclick=async function(){
  var r=await api("/api/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({password:el("viewPw").value})});
  if(r.status===200){ el("viewErr").textContent=""; el("viewPw").value=""; showBoard("view"); }
  else { el("viewErr").textContent=(r.data&&r.data.error)||"密码不对"; }
};
el("viewPw").addEventListener("keydown", function(e){ if(e.key==="Enter") el("viewLoginBtn").click(); });
el("adminPw").addEventListener("keydown", function(e){ if(e.key==="Enter") el("adminLoginBtn").click(); });
el("toAdmin1").onclick=function(){ show("adminLoginBox"); };
el("toAdmin2").onclick=function(){ show("adminLoginBox"); };
el("backLink").onclick=function(){ if(ROLE) showBoard(ROLE); else show("loginBox"); };
el("adminLoginBtn").onclick=async function(){
  var r=await api("/api/admin/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({username:el("adminUser").value,password:el("adminPw").value})});
  if(r.status===200){ el("adminErr").textContent=""; el("adminPw").value=""; showBoard("admin"); }
  else { el("adminErr").textContent=(r.data&&r.data.error)||"登录失败"; }
};
el("logoutBtn").onclick=async function(){ await api("/api/logout",{method:"POST"}); location.reload(); };
el("msgFiles").addEventListener("change", function(){
  var fs=el("msgFiles").files; var h="";
  for(var i=0;i<fs.length;i++) h+="<div>"+esc(fs[i].name)+" ("+fmtSize(fs[i].size)+")</div>";
  el("fileList").innerHTML=h;
});
el("postBtn").onclick=async function(){
  var text=el("msgText").value.trim();
  var fs=el("msgFiles").files;
  if(!text && !fs.length){ alert("写点什么或加个附件"); return; }
  if(fs.length>3){ alert("一次最多 3 个附件"); return; }
  var fd=new FormData();
  fd.append("text", text);
  for(var i=0;i<fs.length;i++){ if(fs[i].size>25*1024*1024){ alert("单个附件最多 25MB"); return; } fd.append("files", fs[i]); }
  var b=el("postBtn"); b.disabled=true;
  var r=await fetch("/api/messages",{method:"POST",body:fd});
  b.disabled=false;
  if(r.status===200){ el("msgText").value=""; el("msgFiles").value=""; el("fileList").innerHTML=""; loadMsgs(); }
  else { var d={}; try{ d=await r.json(); }catch(e){} alert((d&&d.error)||"发送失败"); }
};
el("list").addEventListener("click", async function(e){
  var t=e.target;
  if(t.classList && t.classList.contains("edit")){
    var mid=t.getAttribute("data-id");
    var msgEl=t.closest(".msg");
    var textEl=msgEl.querySelector(".text");
    if(!textEl || msgEl.querySelector(".editbox")) return;
    var ta=document.createElement("textarea");
    ta.className="editbox"; ta.value=textEl.textContent; ta.maxLength=500;
    textEl.style.display="none";
    textEl.parentNode.insertBefore(ta, textEl.nextSibling);
    var btns=document.createElement("div"); btns.className="editbtns";
    btns.innerHTML='<button class="esave">保存</button><button class="ecancel">取消</button>';
    ta.parentNode.insertBefore(btns, ta.nextSibling);
    ta.focus();
    btns.querySelector(".ecancel").onclick=function(){ loadMsgs(); };
    btns.querySelector(".esave").onclick=async function(){
      var nt=ta.value.trim();
      if(!nt){ alert("留言不能为空"); return; }
      var r=await api("/api/messages/"+mid,{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify({text:nt})});
      if(r.status===200) loadMsgs(); else alert((r.data&&r.data.error)||"保存失败");
    };
    return;
  }
  if(t.classList && t.classList.contains("del")){
    if(!confirm("删掉这条留言?")) return;
    var r=await api("/api/messages/"+t.getAttribute("data-id"),{method:"DELETE"});
    if(r.status===200) loadMsgs(); else alert("删除失败");
    return;
  }
  if(t.classList && t.classList.contains("morebtn")){
    var mid=t.getAttribute("data-id");
    var pops=document.querySelectorAll(".morepop");
    for(var i=0;i<pops.length;i++){
      var pp=pops[i];
      if(pp.getAttribute("data-mid")===mid){ pp.style.display = pp.style.display==="none" ? "block" : "none"; }
      else pp.style.display="none";
    }
    return;
  }
  if(t.classList && t.classList.contains("commentbtn")){
    var pops2=document.querySelectorAll(".morepop");
    for(var j=0;j<pops2.length;j++) pops2[j].style.display="none";
    openComment(t.getAttribute("data-id"));
    return;
  }
  if(t.classList && t.classList.contains("rdel")){
    if(!confirm("删掉这条回复?")) return;
    var r2=await api("/api/messages/"+t.getAttribute("data-mid")+"/replies/"+t.getAttribute("data-rid"),{method:"DELETE"});
    if(r2.status===200) loadMsgs(); else alert("删除失败");
    return;
  }
  if(t.tagName==="IMG" && t.getAttribute("data-full")){
    el("viewerImg").src=t.getAttribute("data-full");
    el("viewer").style.display="flex";
  }
});
document.addEventListener("click", function(e){
  var t=e.target;
  if(t.classList && (t.classList.contains("morebtn") || t.classList.contains("commentbtn"))) return;
  var pops=document.querySelectorAll(".morepop");
  for(var i=0;i<pops.length;i++) pops[i].style.display="none";
  if(commentMid && !el("commentBar").contains(t) && !(emoPanel && emoPanel.contains(t))) closeComment();
});
el("viewer").onclick=function(){ el("viewer").style.display="none"; el("viewerImg").src=""; };
el("toSettings").onclick=function(){ var b=el("settingsBox"); if(b.style.display==="none") el("nickInput").value=ADMIN_NICK; b.style.display = b.style.display==="none" ? "block" : "none"; };
async function saveImage(kind){
  var inp = kind==="avatar" ? el("avatarFile") : el("coverFile");
  if(!inp.files.length){ alert("先选一张图"); return; }
  var fd=new FormData(); fd.append("file", inp.files[0]);
  var r=await fetch("/api/settings/"+kind,{method:"POST",body:fd});
  if(r.status===200){ location.reload(); }
  else { var d={}; try{ d=await r.json(); }catch(e){} alert((d&&d.error)||"保存失败"); }
}
el("saveAvatar").onclick=function(){ saveImage("avatar"); };
el("saveCover").onclick=function(){ saveImage("cover"); };
el("delAvatar").onclick=async function(){ var r=await api("/api/settings/avatar",{method:"DELETE"}); if(r.status===200) location.reload(); else alert("恢复失败"); };
el("delCover").onclick=async function(){ var r=await api("/api/settings/cover",{method:"DELETE"}); if(r.status===200) location.reload(); else alert("恢复失败"); };
el("saveNick").onclick=async function(){
  var v=el("nickInput").value.trim();
  if(!v){ alert("昵称不能为空"); return; }
  var r=await api("/api/settings/nick",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({nick:v})});
  if(r.status===200){ ADMIN_NICK=v; paintNick(); loadMsgs(); alert("已保存"); }
  else alert((r.data&&r.data.error)||"保存失败");
};
el("delNick").onclick=async function(){
  var r=await api("/api/settings/nick",{method:"DELETE"});
  if(r.status===200){ ADMIN_NICK="admin"; el("nickInput").value="admin"; paintNick(); loadMsgs(); }
  else alert("恢复失败");
};
checkLogin();
</script>
</body>
</html>`;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/" || path === "/index.html") {
      return new Response(HTML, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store, no-cache, must-revalidate" } });
    }

    if (!env.STORE) {
      return json({ ok: false, error: "存储未绑定(STORE)" }, 500);
    }

    if (path === "/api/me") {
      const s = await getSession(env, req);
      return json({ role: s ? s.role : null });
    }

    if (path === "/api/login" && req.method === "POST") {
      const ip = clientIp(req);
      if (await rateLimited(env, ip)) return json({ ok: false, error: "试得太多了,5 分钟后再试" }, 429);
      const body = await req.json().catch(() => ({}));
      if (typeof body.password === "string" && body.password && env.VIEW_PASSWORD && body.password === env.VIEW_PASSWORD) {
        const token = await createSession(env, "view");
        return json({ ok: true, role: "view" }, 200, { "Set-Cookie": sessionCookie(token) });
      }
      await noteFail(env, ip);
      return json({ ok: false, error: "密码不对" }, 401);
    }

    if (path === "/api/admin/login" && req.method === "POST") {
      const ip = clientIp(req);
      if (await rateLimited(env, ip)) return json({ ok: false, error: "试得太多了,5 分钟后再试" }, 429);
      const body = await req.json().catch(() => ({}));
      if (
        env.ADMIN_USER && env.ADMIN_PASSWORD &&
        body.username === env.ADMIN_USER &&
        typeof body.password === "string" && body.password && body.password === env.ADMIN_PASSWORD
      ) {
        const token = await createSession(env, "admin");
        return json({ ok: true, role: "admin" }, 200, { "Set-Cookie": sessionCookie(token) });
      }
      await noteFail(env, ip);
      return json({ ok: false, error: "账号或密码不对" }, 401);
    }

    if (path === "/api/logout" && req.method === "POST") {
      const token = getCookie(req, "board_session");
      if (token) await kv(env).delete("sess:" + token);
      return json({ ok: true }, 200, { "Set-Cookie": clearCookie() });
    }

    // ---------- 头像 / 封面:公开取,只有管理员能改 ----------
    if (path === "/api/avatar" && req.method === "GET") return serveImage(env, "avatar");
    if (path === "/api/cover" && req.method === "GET") return serveImage(env, "cover");
    if (path === "/api/settings/avatar" && req.method === "POST") {
      const s = await getSession(env, req);
      if (!s || s.role !== "admin") return json({ ok: false, error: "只有管理员能换头像" }, 403);
      return saveImage(env, req, "avatar", MAX_AVATAR_SIZE);
    }
    if (path === "/api/settings/cover" && req.method === "POST") {
      const s = await getSession(env, req);
      if (!s || s.role !== "admin") return json({ ok: false, error: "只有管理员能换封面" }, 403);
      return saveImage(env, req, "cover", MAX_COVER_SIZE);
    }
    if (path === "/api/settings/avatar" && req.method === "DELETE") {
      const s = await getSession(env, req);
      if (!s || s.role !== "admin") return json({ ok: false, error: "只有管理员能换头像" }, 403);
      await kv(env).delete("avatar");
      await kv(env).delete("avatarmeta");
      return json({ ok: true });
    }
    if (path === "/api/settings/cover" && req.method === "DELETE") {
      const s = await getSession(env, req);
      if (!s || s.role !== "admin") return json({ ok: false, error: "只有管理员能换封面" }, 403);
      await kv(env).delete("cover");
      await kv(env).delete("covermeta");
      return json({ ok: true });
    }

    // ---------- 管理员昵称:公开取,只有管理员能改 ----------
    if (path === "/api/settings/nick" && req.method === "GET") {
      return json({ ok: true, nick: await loadNick(env) });
    }
    if (path === "/api/settings/nick" && req.method === "POST") {
      const s = await getSession(env, req);
      if (!s || s.role !== "admin") return json({ ok: false, error: "只有管理员能改昵称" }, 403);
      const body = await req.json().catch(() => ({}));
      const nick = typeof body.nick === "string" ? body.nick.trim() : "";
      if (!nick || nick.length > 20) return json({ ok: false, error: "昵称 1-20 字" }, 400);
      await kv(env).put("admin_nick", nick);
      return json({ ok: true, nick });
    }
    if (path === "/api/settings/nick" && req.method === "DELETE") {
      const s = await getSession(env, req);
      if (!s || s.role !== "admin") return json({ ok: false, error: "只有管理员能改昵称" }, 403);
      await kv(env).delete("admin_nick");
      return json({ ok: true, nick: DEFAULT_NICK });
    }

    if (path === "/api/messages" && req.method === "GET") {
      const s = await getSession(env, req);
      if (!s) return json({ ok: false, error: "先登录" }, 401);
      const msgs = await loadMessages(env);
      return json({ ok: true, messages: msgs.slice().reverse() });
    }

    if (path.startsWith("/api/att/") && req.method === "GET") {
      const s = await getSession(env, req);
      if (!s) return json({ ok: false, error: "先登录" }, 401);
      const id = decodeURIComponent(path.slice("/api/att/".length));
      if (!/^[0-9a-z]+$/.test(id)) return json({ ok: false, error: "not found" }, 404);
      const metaRaw = await kv(env).get("attmeta:" + id);
      const buf = await kv(env).get("att:" + id, "arrayBuffer");
      if (!metaRaw || !buf) return json({ ok: false, error: "not found" }, 404);
      const meta = JSON.parse(metaRaw);
      const inline = /^(image\/(jpeg|png|gif|webp|avif)|application\/pdf)$/.test(meta.type);
      const disp = inline
        ? "inline"
        : "attachment; filename*=UTF-8''" + encodeURIComponent(meta.name);
      return new Response(buf, {
        headers: {
          "Content-Type": inline ? meta.type : "application/octet-stream",
          "Content-Disposition": disp,
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "sandbox",
          "Cache-Control": "private, max-age=3600",
        },
      });
    }

    if (path === "/api/messages" && req.method === "POST") {
      const s = await getSession(env, req);
      if (!s || s.role !== "admin") return json({ ok: false, error: "只有管理员能发留言" }, 403);
      let text = "";
      let files = [];
      const ct = req.headers.get("Content-Type") || "";
      if (ct.includes("multipart/form-data")) {
        const fd = await req.formData();
        text = (fd.get("text") || "").toString();
        files = fd.getAll("files").filter((f) => f && typeof f.arrayBuffer === "function");
      } else {
        const body = await req.json().catch(() => ({}));
        text = typeof body.text === "string" ? body.text : "";
      }
      if (!text.trim() && files.length === 0) return json({ ok: false, error: "留言不能为空" }, 400);
      if (files.length > MAX_ATTS) return json({ ok: false, error: "一次最多 " + MAX_ATTS + " 个附件" }, 400);
      let atts = [];
      try {
        for (const f of files) atts.push(await storeAttachment(env, f));
      } catch (e) {
        await deleteAttachments(env, atts);
        return json({ ok: false, error: e.message || "附件保存失败" }, 400);
      }
      const msgs = await loadMessages(env);
      const msg = {
        id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
        text: text.trim().slice(0, MAX_LEN),
        time: Date.now(),
        atts,
      };
      msgs.push(msg);
      while (msgs.length > MAX_MESSAGES) {
        const old = msgs.shift();
        await deleteAttachments(env, old.atts);
      }
      await saveMessages(env, msgs);
      return json({ ok: true, message: msg });
    }

    // ---------- 回复:看留言的人和管理员都能回,昵称存在自己浏览器里 ----------
    if (path.startsWith("/api/messages/") && path.endsWith("/replies") && req.method === "POST") {
      const s = await getSession(env, req);
      if (!s) return json({ ok: false, error: "先登录" }, 401);
      const mid = decodeURIComponent(path.slice("/api/messages/".length, -"/replies".length));
      const body = await req.json().catch(() => ({}));
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text) return json({ ok: false, error: "回复不能为空" }, 400);
      let nick = typeof body.nick === "string" ? body.nick.trim() : "";
      if (!nick) nick = s.role === "admin" ? await loadNick(env) : "访客";
      const msgs = await loadMessages(env);
      const msg = msgs.find((m) => m.id === mid);
      if (!msg) return json({ ok: false, error: "没找到这条留言" }, 404);
      if (!msg.replies) msg.replies = [];
      const reply = {
        id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
        nick: nick.slice(0, 20),
        text: text.slice(0, 200),
        time: Date.now(),
      };
      msg.replies.push(reply);
      await saveMessages(env, msgs);
      return json({ ok: true, reply });
    }

    if (path.includes("/replies/") && req.method === "DELETE") {
      const s = await getSession(env, req);
      if (!s || s.role !== "admin") return json({ ok: false, error: "只有管理员能删回复" }, 403);
      const parts = path.split("/");
      const mid = decodeURIComponent(parts[3] || "");
      const rid = decodeURIComponent(parts[5] || "");
      const msgs = await loadMessages(env);
      const msg = msgs.find((m) => m.id === mid);
      if (!msg || !msg.replies) return json({ ok: false, error: "没找到这条回复" }, 404);
      const next = msg.replies.filter((r) => r.id !== rid);
      if (next.length === msg.replies.length) return json({ ok: false, error: "没找到这条回复" }, 404);
      msg.replies = next;
      await saveMessages(env, msgs);
      return json({ ok: true });
    }

    // ---------- 编辑留言:只有管理员能改自己的留言(只改文字,附件不动) ----------
    if (path.startsWith("/api/messages/") && req.method === "PUT") {
      const s = await getSession(env, req);
      if (!s || s.role !== "admin") return json({ ok: false, error: "只有管理员能编辑留言" }, 403);
      const id = decodeURIComponent(path.slice("/api/messages/".length));
      const body = await req.json().catch(() => ({}));
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text || text.length > MAX_LEN) return json({ ok: false, error: "留言 1-" + MAX_LEN + " 字" }, 400);
      const msgs = await loadMessages(env);
      const msg = msgs.find((m) => m.id === id);
      if (!msg) return json({ ok: false, error: "没找到这条留言" }, 404);
      msg.text = text;
      await saveMessages(env, msgs);
      return json({ ok: true, message: msg });
    }

    if (path.startsWith("/api/messages/") && req.method === "DELETE") {
      const s = await getSession(env, req);
      if (!s || s.role !== "admin") return json({ ok: false, error: "只有管理员能删留言" }, 403);
      const id = decodeURIComponent(path.slice("/api/messages/".length));
      const msgs = await loadMessages(env);
      const removed = msgs.find((m) => m.id === id);
      const next = msgs.filter((m) => m.id !== id);
      if (next.length === msgs.length) return json({ ok: false, error: "没找到这条留言" }, 404);
      if (removed) await deleteAttachments(env, removed.atts);
      await saveMessages(env, next);
      return json({ ok: true });
    }

    return json({ ok: false, error: "not found" }, 404);
  },
};
