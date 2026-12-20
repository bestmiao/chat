# 留言板

Cloudflare Worker + Durable Object，旧样式：浅色朋友圈、蓝绿渐变封面、红「管」头像、灰色评论气泡、蓝色昵称、右下角「••」评论、底部「发表评论：」+ 表情 + 绿色发送。

- 游客：只输一个共用密码就能看留言和回复，不用用户名，不能发留言。
- 管理员：用户名 + 密码登录，能发留言、编辑、删除留言和回复，能加附件（一次最多 3 个、单个最多 25MB），能换头像、封面和昵称。
- 登录保持 1 年；最多保留 200 条留言，每条最多 500 字；密码连错 5 次锁定 5 分钟。
- 域名：`chat.isme.dpdns.org`（wrangler.jsonc 里 custom_domain 绑定，部署时自动绑）。

## 部署

1. Cloudflare 后台（gmiaox 账户）→ Workers → 从 Git 导入本仓库，Worker 名 `mxchat`，构建命令 `npm run build`，部署命令 `npx wrangler deploy`。
2. 设置三个机密（Settings → Variables and Secrets，选 Secret）：

| 机密名 | 填什么 |
|---|---|
| `VIEW_PASSWORD` | 游客看留言的密码 |
| `ADMIN_USER` | 管理员用户名 |
| `ADMIN_PASSWORD` | 管理员密码 |

3. 设完重新部署一次，打开 https://chat.isme.dpdns.org/ 看到密码登录页就是装好了。

密码只放在 Cloudflare 机密里，不在代码里。留言、附件、头像、封面存在 Durable Object 里，不用建 KV。
