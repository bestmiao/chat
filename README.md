# chat 留言板

Cloudflare Worker + KV 的单文件留言板，无需构建。朋友圈样式：封面、头像、蓝昵称、照片墙。

- 游客：只输一个共用密码就能看留言和回复，不用用户名，不能发留言。
- 管理员：用户名 + 密码登录，能发留言、编辑、删除留言和回复，能加附件，能换头像、封面和昵称。

全部代码在 `worker.js` 一个文件里（前端页面 + 接口）。

## 安装部署（一步步）

准备：一个 Cloudflare 账号。

### 第 1 步：建 KV

1. 登录 Cloudflare 后台，左侧点 **Workers & Pages**。
2. 点 **KV** → **Create namespace**。
3. 名字填 `BOARD_KV`，点 **Add**。

### 第 2 步：建 Worker

1. 左侧 **Workers & Pages** → **Create** → **Create Worker**。
2. 名字填 `chat`，点 **Deploy**。
3. 部署完点 **Edit code** 进入代码编辑器。
4. 把本仓库 `worker.js` 的全部内容复制，粘贴替换编辑器里的默认代码。
5. 点右上角 **Deploy**。

### 第 3 步：绑 KV

1. 回到 Worker `chat` 页面，点 **Settings** → **Bindings**。
2. 点 **Add binding**，选 **KV namespace**。
3. **Variable name** 填 `BOARD_KV`，KV namespace 选第 1 步建的 `BOARD_KV`。
4. 点 **Deploy** 保存。

### 第 4 步：设密码变量

1. Worker `chat` → **Settings** → **Variables and Secrets**。
2. 点 **Add**，逐个添加下面三个变量：

| 变量名 | 填什么 |
|---|---|
| `VIEW_PASSWORD` | 游客看留言的密码（自己定） |
| `ADMIN_USER` | 管理员用户名（自己定） |
| `ADMIN_PASSWORD` | 管理员密码（自己定） |

3. 两个密码建议选 **Secret** 类型。
4. 点 **Deploy** 保存。

密码只放在 Cloudflare 变量里，不在代码里。改密码在后台改变量就行，不用改代码。

### 第 5 步：打开使用

打开 Worker 的地址 `https://chat.<你的子域名>.workers.dev`，看到密码登录页就是装好了。

想用自己的域名：Worker `chat` → **Settings** → **Domains & Routes** → **Add** → **Custom domain**，填你的域名保存即可。

### 更新代码

把新版 `worker.js` 全文复制到编辑器替换旧代码，点 **Deploy**。KV 绑定和变量不用动，留言数据不会丢。

## 用法

- **游客**：打开页面输游客密码进入，能看留言；点留言右下角「••」→「评论」，底部输入栏发表评论（微信朋友圈样式，不能回复图片）。昵称存在本机浏览器，下次自动填；不填显示「访客」。
- **管理员**：页面下方点「管理员登录」，输用户名和密码。能发留言（可加图片/附件，一次最多 3 个、单个最多 25MB）、编辑和删除自己的留言、删除回复；在「头像设置」里换头像、封面和显示昵称。
- 登录保持 1 年；最多保留 200 条留言，每条最多 500 字；密码连错 5 次锁定 5 分钟。
