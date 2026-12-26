# iPhone 极速上传：Cloudflare 边缘代理与安全加固说明（30 秒配置）

本次升级后，iPhone 上传已经自带：
- **智能压缩**：1600px `q=0.82`（4MB 原图压至约 200KB，省流 90%）+ 自动生成 400px 记忆球缩略图；
- **4 路可控并发 + 单次原子 Git Trees Commit**：传 10 张照片仅触发 1 次提交与部署；
- **IndexedDB 断点续传队列**：切后台中断后重开页面可一键续传；
- **极简独立上传页**：`https://love.jharden.ccwu.cc/upload.html`（打开 < 0.3 秒）。

如果想**彻底消除大陆 iPhone 直连 `api.github.com` 的延迟，并且把 GitHub Token 从前端彻底移除**，只需 30 秒把本仓库的 `cloudflare_worker_proxy.js` 挂到你现有的 `love.jharden.ccwu.cc` Cloudflare Worker 上：

1. 打开 Cloudflare 控制台 → `Workers & Pages` → 进入负责 `love.jharden.ccwu.cc` 的 Worker。
2. 在 **Settings → Variables and Secrets** 添加两个加密变量（Secret）：
   - `GITHUB_TOKEN`：建议新生成一个只勾选 `JacksonWu1313/love` 的 Fine-grained PAT（权限 `Contents: Read and write`），同时把旧的 Classic Token 吊销轮换。
   - `UPLOAD_PASSCODE`：自定义你们两人的上传口令（例如 `ybyueyue2026`）。
3. 把 `cloudflare_worker_proxy.js` 粘贴进 Worker，在 `fetch(request, env, ctx)` 函数最开头加入：
   ```js
   const proxyResp = await handleGithubProxy(request, env);
   if (proxyResp) return proxyResp;
   ```
   然后点 **Deploy**。
4. 手机打开 `https://love.jharden.ccwu.cc/upload.html` → 展开「⚙️ 高级加速设置」：
   - 边缘代理地址填：`https://love.jharden.ccwu.cc/__gh__`
   - 上传口令填：你刚才设置的 `UPLOAD_PASSCODE`
   - 点保存，以后 iPhone 上传全程走 Cloudflare 边缘节点直转 GitHub！

## 进阶建议（对象存储完全解耦）
当未来照片超过 500 张、仓库逼近 500 MB 时，可在 Cloudflare 控制台免费开通 **R2 对象存储**（每月 10 GB 免费、零出口流量费），把新媒体直传 R2，GitHub 只保留几十 KB 的 `data/*.json` 元数据。历史 `./images/...` 旧照片无需迁移，可永久并存。
