// 本地测试:mock Durable Object 存储,跑完整接口
import worker, { Store } from "../src/index.js";

let failures = 0;
function ok(cond, name) {
  console.log((cond ? "PASS " : "FAIL ") + name);
  if (!cond) failures++;
}

// mock DO storage(Map 版,支持 put 对象 / delete 数组)
function mockState() {
  const map = new Map();
  return {
    storage: {
      async get(k) { return map.get(k); },
      async put(k, v) {
        if (typeof k === "object") for (const [kk, vv] of Object.entries(k)) map.set(kk, vv);
        else map.set(k, v);
      },
      async delete(k) {
        if (Array.isArray(k)) for (const kk of k) map.delete(kk);
        else map.delete(k);
      },
    },
  };
}
const store = new Store(mockState());
const env = {
  VIEW_PASSWORD: "view-test-pw",
  ADMIN_USER: "admin",
  ADMIN_PASSWORD: "admin-test-pw",
  STORE: { idFromName: () => "main", get: () => ({ fetch: (u, o) => store.fetch(new Request(u, o)) }) },
};
const call = (path, opts = {}) => worker.fetch(new Request("https://chat.isme.dpdns.org" + path, opts), env);
const post = (path, body, cookie) => call(path, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
  body: JSON.stringify(body),
});
const cookieOf = (r) => (r.headers.get("set-cookie") || "").split(";")[0];

// 首页统一深蓝黑样式
let r = await call("/");
let html = await r.text();
ok(r.status === 200 && html.includes("<title>bestmiao</title>"), "首页标题 bestmiao");
ok(html.includes("管") && html.includes("发表评论：") && html.includes("••"), "朋友圈版式:管头像/发表评论/••");
ok(html.includes("留言板") && !html.includes("朋友圈 · 深蓝黑统一风格") && html.includes('<div class="logo">MX</div>'), "统一风格:MX图标框+留言板标题,无副标题");
ok(html.includes("<h3>输入密码</h3>") && html.includes('placeholder="访问密码"') && html.includes('id="viewLoginBtn">进入</button>'), "统一登录:输入密码/访问密码/进入(同SSH)");
ok(html.includes("radial-gradient(900px 500px at 85% -10%,#14507e") && html.includes("linear-gradient(160deg,#081426,#0a1c30)"), "统一风格:深蓝黑渐变背景+右上光晕");
ok(html.includes("linear-gradient(90deg,#0e7490,#1d6fb8)"), "统一风格:蓝渐变按钮");
ok(!html.includes("#8ec5fc") && !html.includes("#07c160") && !html.includes("background:#fff"), "统一风格:无旧浅色/微信绿残留");
ok(html.includes(".replies:before") && html.includes("border-bottom:6px solid #0a1a2b"), "评论气泡小三角改深蓝黑");
ok(html.includes('id="toAdmin1"') && html.includes('id="toAdmin2"') && html.includes('el("toAdmin2").onclick'), "管理员登录入口:密码页+留言板内都有");
ok((r.headers.get("cache-control") || "").includes("no-store"), "首页不缓存,刷新拿新版");
// 页面内嵌脚本可解析
const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
try { new Function(script); ok(true, "页面脚本可解析"); } catch (e) { ok(false, "页面脚本可解析: " + e.message); }

// 未登录不能看
r = await call("/api/messages");
ok(r.status === 401, "未登录看留言被拒");

// 游客登录:错密码拒,对密码进
r = await post("/api/login", { password: "wrong" });
ok(r.status === 401, "游客错密码被拒");
r = await post("/api/login", { password: "view-test-pw" });
ok(r.status === 200, "游客登录成功");
const viewCookie = cookieOf(r);
r = await call("/api/messages", { headers: { Cookie: viewCookie } });
ok(r.status === 200 && (await r.json()).messages.length === 0, "游客能看留言(空)");
// 游客不能发留言
r = await post("/api/messages", { text: "游客发" }, viewCookie);
ok(r.status === 403, "游客发留言被拒");

// 管理员登录
r = await post("/api/admin/login", { username: "admin", password: "wrong" });
ok(r.status === 401, "管理员错密码被拒");
r = await post("/api/admin/login", { username: "admin", password: "admin-test-pw" });
ok(r.status === 200, "管理员登录成功");
const adminCookie = cookieOf(r);

// 管理员发留言(带大附件,验证分块存取逐字节一致)
const big = new Uint8Array(200 * 1024);
for (let i = 0; i < big.length; i++) big[i] = i % 251;
const fd = new FormData();
fd.append("text", "第一条留言");
fd.append("files", new File([big], "big.bin", { type: "application/octet-stream" }));
r = await call("/api/messages", { method: "POST", headers: { Cookie: adminCookie }, body: fd });
ok(r.status === 200, "管理员发留言+附件");
const msg = (await r.json()).message;
r = await call("/api/att/" + msg.atts[0].id, { headers: { Cookie: viewCookie } });
const got = new Uint8Array(await r.arrayBuffer());
ok(got.length === big.length && got.every((v, i) => v === big[i]), "附件分块下载逐字节一致");

// 游客回复 + 管理员编辑/改昵称
r = await post("/api/messages/" + msg.id + "/replies", { nick: "小明", text: "回复一下" }, viewCookie);
ok(r.status === 200, "游客回复成功");
r = await call("/api/messages/" + msg.id, {
  method: "PUT", headers: { "Content-Type": "application/json", Cookie: adminCookie },
  body: JSON.stringify({ text: "改过的留言" }),
});
ok(r.status === 200, "管理员编辑留言");
r = await post("/api/settings/nick", { nick: "哥哥" }, adminCookie);
ok(r.status === 200, "管理员改昵称");
r = await call("/api/messages", { headers: { Cookie: viewCookie } });
const list = (await r.json()).messages;
ok(list[0].text === "改过的留言" && list[0].replies[0].nick === "小明", "留言/回复内容正确");

// 头像上传/读取/恢复默认
const ifd = new FormData();
ifd.append("file", new File([new Uint8Array([137, 80, 78, 71])], "a.png", { type: "image/png" }));
r = await call("/api/settings/avatar", { method: "POST", headers: { Cookie: adminCookie }, body: ifd });
ok(r.status === 200, "管理员换头像");
r = await call("/api/avatar");
ok(r.status === 200, "头像可公开读取");
r = await call("/api/settings/avatar", { method: "DELETE", headers: { Cookie: adminCookie } });
ok(r.status === 200 && (await call("/api/avatar")).status === 404, "头像恢复默认");

// 删留言(附件一起删)
r = await call("/api/messages/" + msg.id, { method: "DELETE", headers: { Cookie: adminCookie } });
ok(r.status === 200, "管理员删留言");
r = await call("/api/att/" + msg.atts[0].id, { headers: { Cookie: adminCookie } });
ok(r.status === 404, "删留言后附件没了");

console.log(failures ? `\n${failures} FAIL` : "\nALL PASS");
process.exit(failures ? 1 : 0);
