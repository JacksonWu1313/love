/**
 * 可选加速插件：粘贴进你现有的 love.jharden.ccwu.cc Cloudflare Worker 的 fetch() 最顶部
 *
 * 作用：
 *  1. 把所有 /__gh__/* 请求通过 Cloudflare 边缘节点转发至 https://api.github.com/*
 *     （解决中国大陆 iPhone 直连 GitHub API 慢/丢包的问题）
 *  2. 彻底隐藏 GitHub Token：Token 存在 Cloudflare Worker Secret 中，前端无需硬编码！
 *
 * 需要配置的 Cloudflare Worker 环境变量 (Settings -> Variables and Secrets)：
 *  - GITHUB_TOKEN    (Secret): 你的 GitHub Fine-grained / Classic PAT (仅授予 love 仓库 Contents 读写权限)
 *  - UPLOAD_PASSCODE (Secret): 你俩自定义的上传口令（如 ybyueyue2026），填在 upload.html「高级加速设置」里
 */
export async function handleGithubProxy(request, env) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/__gh__/')) return null;

  const corsHeaders = {
    'Access-Control-Allow-Origin': request.headers.get('Origin') || '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, X-Upload-Key',
    'Access-Control-Max-Age': '86400'
  };

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  // 验证上传口令（若已配置 UPLOAD_PASSCODE）
  if (env.UPLOAD_PASSCODE) {
    const provided = request.headers.get('X-Upload-Key') || '';
    if (provided !== env.UPLOAD_PASSCODE) {
      return new Response(JSON.stringify({ message: 'Invalid upload passcode' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }
  }

  const ghPath = url.pathname.replace(/^\/__gh__/, '');
  // 安全白名单：只允许代理到你自己的 love 仓库
  const allowedPrefixes = [
    '/repos/JacksonWu1313/love/',
    '/repos/JacksonWu1313/love-assets-vol2/',
    '/rate_limit'
  ];
  if (!allowedPrefixes.some(p => ghPath.startsWith(p))) {
    return new Response(JSON.stringify({ message: 'Forbidden path' }), {
      status: 403,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }

  const targetUrl = `https://api.github.com${ghPath}${url.search}`;
  const fwdHeaders = new Headers();
  fwdHeaders.set('Accept', request.headers.get('Accept') || 'application/vnd.github.v3+json');
  fwdHeaders.set('User-Agent', 'YB-Love-CF-Proxy/1.0');
  const ct = request.headers.get('Content-Type');
  if (ct) fwdHeaders.set('Content-Type', ct);
  if (env.GITHUB_TOKEN) {
    fwdHeaders.set('Authorization', `Bearer ${env.GITHUB_TOKEN}`);
  }

  const init = {
    method: request.method,
    headers: fwdHeaders
  };
  if (!['GET', 'HEAD'].includes(request.method)) {
    init.body = await request.arrayBuffer();
  }

  const resp = await fetch(targetUrl, init);
  const outHeaders = new Headers(resp.headers);
  Object.entries(corsHeaders).forEach(([k, v]) => outHeaders.set(k, v));

  return new Response(resp.body, {
    status: resp.status,
    headers: outHeaders
  });
}
