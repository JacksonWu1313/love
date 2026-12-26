/**
 * YB & 悦悦大王 数字纪念馆 · 极速上传与断点续传引擎 (v39)
 * 特性:
 *  - 智能压缩 (fast: 1600px q=0.82 约 120~260KB；uhd: 2560px q=0.90) + 400px 缩略图双产
 *  - 4 路可控并发池 (避免 iPhone 弱网下 Promise.all 无上限拥塞超时)
 *  - 双路由传输: 优先可选 Cloudflare Worker 边缘代理 (/__gh__/*)，回退直连 api.github.com
 *  - Git Data / Trees API 单次原子批量 Commit (传 10 张图仅 1 次提交、1 次部署)
 *  - IndexedDB 本地续传/失败重试队列 (防止 iPhone Safari 切后台丢任务)
 */
(function (window) {
  'use strict';

  const DEFAULT_REPO = 'JacksonWu1313/love';
  const STORAGE_PROXY_KEY = 'yb_gh_proxy_url';
  const STORAGE_PASSCODE_KEY = 'yb_gh_upload_key';
  const STORAGE_TOKEN_KEY = 'yb_gh_token';
  const SESSION_TOKEN_KEY = '__yb_runtime_gh_token__';
  const IDB_NAME = 'yb_fast_upload_queue_v1';
  const IDB_STORE = 'jobs';

  const PRESETS = {
    fast: { label: '极速高清', maxDim: 1600, quality: 0.82, thumbDim: 420, thumbQuality: 0.72 },
    uhd:  { label: '原画超清', maxDim: 2560, quality: 0.90, thumbDim: 420, thumbQuality: 0.74 }
  };

  function getConfig() {
    let runtime = window.__LOVE_RUNTIME_CFG__ || {};
    let proxyUrl = '';
    let uploadKey = '';
    let token = '';
    try {
      proxyUrl = (localStorage.getItem(STORAGE_PROXY_KEY) || runtime.proxyUrl || '').trim().replace(/\/+$/, '');
      uploadKey = (localStorage.getItem(STORAGE_PASSCODE_KEY) || runtime.uploadKey || '').trim();
      token = (localStorage.getItem(STORAGE_TOKEN_KEY) || sessionStorage.getItem(SESSION_TOKEN_KEY) || runtime.token || '').trim();
    } catch (e) {
      token = (runtime.token || '').trim();
    }
    return {
      repo: runtime.repo || DEFAULT_REPO,
      proxyUrl,
      uploadKey,
      token
    };
  }

  function saveConfig({ proxyUrl, uploadKey, token } = {}) {
    try {
      if (typeof proxyUrl === 'string') {
        const clean = proxyUrl.trim().replace(/\/+$/, '');
        if (clean) localStorage.setItem(STORAGE_PROXY_KEY, clean);
        else localStorage.removeItem(STORAGE_PROXY_KEY);
      }
      if (typeof uploadKey === 'string') {
        const clean = uploadKey.trim();
        if (clean) localStorage.setItem(STORAGE_PASSCODE_KEY, clean);
        else localStorage.removeItem(STORAGE_PASSCODE_KEY);
      }
      if (typeof token === 'string') {
        const clean = token.trim();
        if (clean) localStorage.setItem(STORAGE_TOKEN_KEY, clean);
        else localStorage.removeItem(STORAGE_TOKEN_KEY);
      }
    } catch (e) {}
  }

  function utf8ToBase64(str) {
    try {
      const bytes = new TextEncoder().encode(str);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 8192) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
      }
      return btoa(bin);
    } catch (e) {
      return btoa(unescape(encodeURIComponent(str)));
    }
  }

  function arrayBufferToBase64(buf) {
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 8192) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    }
    return btoa(bin);
  }

  function base64ToByteLength(b64) {
    if (!b64) return 0;
    return Math.floor((b64.length * 3) / 4);
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function buildHeaders(cfg) {
    const h = {
      'Accept': 'application/vnd.github.v3+json',
      'Content-Type': 'application/json'
    };
    if (cfg.proxyUrl && cfg.uploadKey) {
      h['X-Upload-Key'] = cfg.uploadKey;
    }
    if (cfg.token) {
      h['Authorization'] = 'Bearer ' + cfg.token;
    }
    return h;
  }

  async function ghFetch(rel, options = {}, overrideCfg = null) {
    const cfg = overrideCfg || getConfig();
    const cleanRel = String(rel).replace(/^\/+/, '');
    const apiBase = cfg.proxyUrl
      ? `${cfg.proxyUrl}/repos/${cfg.repo}`
      : `https://api.github.com/repos/${cfg.repo}`;

    const candidates = cfg.proxyUrl
      ? [`${apiBase}/${cleanRel}`, `https://api.github.com/repos/${cfg.repo}/${cleanRel}`]
      : [`https://api.github.com/repos/${cfg.repo}/${cleanRel}`];

    let lastErr = null;
    for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
      const url = candidates[cIdx];
      const useProxy = url.startsWith(cfg.proxyUrl || '__none__');
      const headers = Object.assign({}, buildHeaders(cfg), options.headers || {});
      if (useProxy && !cfg.token) {
        delete headers['Authorization'];
      }
      if (!useProxy && !cfg.token) {
        lastErr = new Error('未配置上传凭证（GitHub Token 或边缘代理地址）');
        continue;
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timeoutMs = options.timeoutMs || 45000;
        const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
        try {
          const resp = await fetch(url, {
            method: options.method || 'GET',
            headers,
            body: options.body,
            cache: 'no-store',
            signal: controller ? controller.signal : undefined
          });
          if (timer) clearTimeout(timer);
          if (resp.ok || resp.status === 404 || resp.status === 409 || resp.status === 422 || resp.status === 401 || resp.status === 403) {
            return resp;
          }
          lastErr = new Error(`HTTP ${resp.status}`);
        } catch (e) {
          if (timer) clearTimeout(timer);
          lastErr = e;
        }
        if (attempt === 0) await new Promise(r => setTimeout(r, 450));
      }
    }
    throw lastErr || new Error('网络请求失败');
  }

  // IndexedDB queue for iPhone background suspension recovery
  function openQueueDb() {
    return new Promise((resolve) => {
      if (!('indexedDB' in window)) return resolve(null);
      try {
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE, { keyPath: 'jobId' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch (e) {
        resolve(null);
      }
    });
  }

  async function saveJobToDb(job) {
    const db = await openQueueDb();
    if (!db) return;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(job);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch (e) { resolve(); }
    });
  }

  async function removeJobFromDb(jobId) {
    const db = await openQueueDb();
    if (!db) return;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).delete(jobId);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch (e) { resolve(); }
    });
  }

  async function listPendingJobs() {
    const db = await openQueueDb();
    if (!db) return [];
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).getAll();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => resolve([]);
      } catch (e) { resolve([]); }
    });
  }

  async function clearPendingJobs() {
    const db = await openQueueDb();
    if (!db) return;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch (e) { resolve(); }
    });
  }

  // Decode image file to canvas and export resized JPEG base64
  function loadImageElement(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = (err) => {
        URL.revokeObjectURL(url);
        reject(err || new Error('图片解码失败'));
      };
      img.src = url;
    });
  }

  function canvasDrawResized(img, maxDim, quality) {
    let w = img.naturalWidth || img.width || 1;
    let h = img.naturalHeight || img.height || 1;
    if (w > maxDim || h > maxDim) {
      if (w >= h) {
        h = Math.max(1, Math.round((h * maxDim) / w));
        w = maxDim;
      } else {
        w = Math.max(1, Math.round((w * maxDim) / h));
        h = maxDim;
      }
    }
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, w, h);
    const dataUrl = canvas.toDataURL('image/jpeg', quality);
    const b64 = dataUrl.split(',')[1] || '';
    return { b64, dataUrl, width: w, height: h };
  }

  function extractVideoMeta(file) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const v = document.createElement('video');
      v.muted = true;
      v.playsInline = true;
      v.preload = 'metadata';
      let settled = false;
      const done = (res) => {
        if (settled) return;
        settled = true;
        try { URL.revokeObjectURL(url); } catch (e) {}
        resolve(res);
      };
      const timer = setTimeout(() => done({ coverB64: null, thumbB64: null, durationStr: '' }), 4500);
      v.onloadedmetadata = () => {
        const dur = Number.isFinite(v.duration) ? v.duration : 0;
        const durationStr = dur > 0 ? (dur < 10 ? dur.toFixed(1) + 's' : Math.round(dur) + 's') : '';
        try {
          v.currentTime = Math.min(0.15, dur > 0 ? dur * 0.1 : 0);
        } catch (e) {
          clearTimeout(timer);
          done({ coverB64: null, thumbB64: null, durationStr });
        }
      };
      v.onseeked = () => {
        clearTimeout(timer);
        try {
          const vw = v.videoWidth || 720;
          const vh = v.videoHeight || 960;
          const scale = Math.min(1, 960 / Math.max(vw, vh));
          const c = document.createElement('canvas');
          c.width = Math.max(1, Math.round(vw * scale));
          c.height = Math.max(1, Math.round(vh * scale));
          c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
          const coverUrl = c.toDataURL('image/jpeg', 0.80);

          const ts = Math.min(1, 420 / Math.max(vw, vh));
          const tc = document.createElement('canvas');
          tc.width = Math.max(1, Math.round(vw * ts));
          tc.height = Math.max(1, Math.round(vh * ts));
          tc.getContext('2d').drawImage(v, 0, 0, tc.width, tc.height);
          const thumbUrl = tc.toDataURL('image/jpeg', 0.72);
          done({
            coverB64: coverUrl.split(',')[1] || null,
            thumbB64: thumbUrl.split(',')[1] || null,
            durationStr: Number.isFinite(v.duration) && v.duration > 0 ? (v.duration < 10 ? v.duration.toFixed(1) + 's' : Math.round(v.duration) + 's') : ''
          });
        } catch (e) {
          done({ coverB64: null, thumbB64: null, durationStr: '' });
        }
      };
      v.onerror = () => {
        clearTimeout(timer);
        done({ coverB64: null, thumbB64: null, durationStr: '' });
      };
      v.src = url;
    });
  }

  async function processMediaFile(file, presetName = 'fast') {
    const preset = PRESETS[presetName] || PRESETS.fast;
    const rawName = (file && file.name) || 'photo.jpg';
    const rawExt = (rawName.split('.').pop() || 'jpg').toLowerCase();
    const mime = (file && file.type) || '';
    const isVideo = mime.startsWith('video/') || ['mp4', 'mov', 'webm', 'm4v'].includes(rawExt);
    const isGif = rawExt === 'gif' || mime === 'image/gif';

    if (isVideo) {
      const [meta, buf] = await Promise.all([extractVideoMeta(file), file.arrayBuffer()]);
      const b64 = arrayBufferToBase64(buf);
      return {
        isVideo: true,
        isGif: false,
        ext: rawExt === 'webm' ? 'webm' : (rawExt === 'mov' ? 'mov' : 'mp4'),
        base64: b64,
        coverBase64: meta.coverB64,
        thumbBase64: meta.thumbB64 || meta.coverB64,
        durationStr: meta.durationStr || '',
        origBytes: file.size || 0,
        finalBytes: buf.byteLength,
        title: rawName.replace(/\.[^/.]+$/, '') || '实况视频',
        date: file.lastModified ? new Date(file.lastModified).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10)
      };
    }

    if (isGif) {
      const buf = await file.arrayBuffer();
      const b64 = arrayBufferToBase64(buf);
      return {
        isVideo: false,
        isGif: true,
        ext: 'gif',
        base64: b64,
        thumbBase64: null,
        origBytes: file.size || 0,
        finalBytes: buf.byteLength,
        title: rawName.replace(/\.[^/.]+$/, '') || '动图瞬间',
        date: file.lastModified ? new Date(file.lastModified).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10)
      };
    }

    // Standard photo: smart resize + 420px thumb
    try {
      const img = await loadImageElement(file);
      const main = canvasDrawResized(img, preset.maxDim, preset.quality);
      const thumb = canvasDrawResized(img, preset.thumbDim, preset.thumbQuality);
      return {
        isVideo: false,
        isGif: false,
        ext: 'jpg',
        base64: main.b64,
        dataUrl: main.dataUrl,
        thumbBase64: thumb.b64,
        thumbDataUrl: thumb.dataUrl,
        origBytes: file.size || 0,
        finalBytes: base64ToByteLength(main.b64),
        title: rawName.replace(/\.[^/.]+$/, '') || '甜蜜瞬间',
        date: file.lastModified ? new Date(file.lastModified).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10)
      };
    } catch (err) {
      // Fallback: raw upload if browser cannot decode (e.g., rare HEIC on old WebView)
      const buf = await file.arrayBuffer();
      const b64 = arrayBufferToBase64(buf);
      return {
        isVideo: false,
        isGif: false,
        ext: ['jpg', 'jpeg', 'png', 'webp', 'heic'].includes(rawExt) ? rawExt : 'jpg',
        base64: b64,
        thumbBase64: null,
        origBytes: file.size || 0,
        finalBytes: buf.byteLength,
        title: rawName.replace(/\.[^/.]+$/, '') || '甜蜜瞬间',
        date: file.lastModified ? new Date(file.lastModified).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10)
      };
    }
  }

  // Controlled concurrency pool
  async function runPool(items, concurrency, worker) {
    const results = new Array(items.length);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= items.length) break;
        results[idx] = await worker(items[idx], idx);
      }
    });
    await Promise.all(workers);
    return results;
  }

  async function uploadBlobWithRetry(b64Content, cfg, timeoutMs = 45000) {
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const resp = await ghFetch('git/blobs', {
          method: 'POST',
          body: JSON.stringify({ content: b64Content, encoding: 'base64' }),
          timeoutMs
        }, cfg);
        const data = await resp.json().catch(() => ({}));
        if (resp.ok && data && data.sha) return data.sha;
        if (resp.status === 401 || resp.status === 403) {
          throw new Error(`鉴权失败 HTTP ${resp.status}：请检查代理口令或 Token`);
        }
        lastErr = new Error(`git/blobs HTTP ${resp.status}: ${data.message || ''}`);
      } catch (e) {
        lastErr = e;
        if (String(e.message || '').includes('鉴权失败')) throw e;
      }
      await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
    }
    throw lastErr || new Error('Blob 上传失败');
  }

  async function atomicCommitTree(treeEntries, commitMessage, cfg, mergePhotoPoolItems = null) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const headResp = await ghFetch(`commits/main?t=${Date.now()}`, { method: 'GET', timeoutMs: 25000 }, cfg);
      const headData = await headResp.json().catch(() => ({}));
      if (!headResp.ok || !headData.sha || !headData.commit || !headData.commit.tree) {
        throw new Error(`获取分支 HEAD 失败 HTTP ${headResp.status}`);
      }
      const headSha = headData.sha;
      const baseTreeSha = headData.commit.tree.sha;

      const entries = treeEntries.slice();
      if (Array.isArray(mergePhotoPoolItems) && mergePhotoPoolItems.length > 0) {
        const poolResp = await ghFetch(`contents/data/photo_pool.json?ref=${headSha}`, { method: 'GET', timeoutMs: 25000 }, cfg);
        let existingPool = [];
        if (poolResp.ok) {
          const pData = await poolResp.json().catch(() => ({}));
          if (pData && typeof pData.content === 'string') {
            try {
              const rawJson = decodeURIComponent(escape(atob(pData.content.replace(/\s+/g, ''))));
              const parsed = JSON.parse(rawJson);
              if (Array.isArray(parsed)) existingPool = parsed;
            } catch (e) {}
          }
        }
        const existingSet = new Set(existingPool.map(p => p && p.image).filter(Boolean));
        const toPrepend = mergePhotoPoolItems.filter(it => it && it.image && !existingSet.has(it.image));
        const merged = [...toPrepend, ...existingPool];
        const jsonB64 = utf8ToBase64(JSON.stringify(merged, null, 2));
        const poolBlobSha = await uploadBlobWithRetry(jsonB64, cfg, 25000);
        entries.push(
          { path: 'data/photo_pool.json', mode: '100644', type: 'blob', sha: poolBlobSha },
          { path: 'dist/data/photo_pool.json', mode: '100644', type: 'blob', sha: poolBlobSha }
        );
      }

      const treeResp = await ghFetch('git/trees', {
        method: 'POST',
        body: JSON.stringify({ base_tree: baseTreeSha, tree: entries }),
        timeoutMs: 30000
      }, cfg);
      const treeData = await treeResp.json().catch(() => ({}));
      if (!treeResp.ok || !treeData.sha) {
        throw new Error(`创建 Git Tree 失败 HTTP ${treeResp.status}`);
      }

      const commitResp = await ghFetch('git/commits', {
        method: 'POST',
        body: JSON.stringify({ message: commitMessage, tree: treeData.sha, parents: [headSha] }),
        timeoutMs: 25000
      }, cfg);
      const commitData = await commitResp.json().catch(() => ({}));
      if (!commitResp.ok || !commitData.sha) {
        throw new Error(`创建 Git Commit 失败 HTTP ${commitResp.status}`);
      }

      const patchResp = await ghFetch('git/refs/heads/main', {
        method: 'PATCH',
        body: JSON.stringify({ sha: commitData.sha, force: false }),
        timeoutMs: 25000
      }, cfg);
      if (patchResp.ok) {
        return { ok: true, sha: commitData.sha };
      }
      if ((patchResp.status === 409 || patchResp.status === 422) && attempt < 2) {
        await new Promise(r => setTimeout(r, 400 * (attempt + 1)));
        continue;
      }
      const pErr = await patchResp.json().catch(() => ({}));
      throw new Error(`更新分支引用失败 HTTP ${patchResp.status}: ${pErr.message || ''}`);
    }
    throw new Error('原子提交重试次数耗尽');
  }

  /**
   * 批量上传照片/视频至照片池 (单次原子 Git Trees Commit)
   * options: { preset: 'fast'|'uhd', uploader: '伍彦博', dateOverride: '', titlePrefix: '', concurrency: 4, onProgress: fn, queueToIdb: true }
   */
  async function uploadPoolBatch(fileList, options = {}) {
    const cfg = getConfig();
    if (!cfg.proxyUrl && !cfg.token) {
      throw new Error('未检测到上传凭证，请在「高级加速设置」中填写 Cloudflare 代理或 GitHub Token');
    }
    const files = Array.from(fileList || []);
    if (files.length === 0) return { uploaded: [], failed: [], commitSha: null };

    const preset = options.preset || 'fast';
    const uploader = options.uploader || '伍彦博';
    const dateOverride = (options.dateOverride || '').trim();
    const titlePrefix = (options.titlePrefix || '').trim();
    const concurrency = Math.max(1, Math.min(4, options.concurrency || 4));
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    const queueToIdb = options.queueToIdb !== false;

    const batchTs = Date.now();
    const jobs = files.map((file, i) => ({
      jobId: `job_${batchTs}_${i}`,
      index: i,
      fileName: file.name || `photo_${i}.jpg`,
      origBytes: file.size || 0,
      status: 'pending',
      file
    }));

    // Step 1: Process / compress sequentially (fast on main thread, prevents iPhone OOM)
    const processedJobs = [];
    for (let i = 0; i < jobs.length; i++) {
      const job = jobs[i];
      onProgress({ phase: 'compressing', index: i, total: jobs.length, jobId: job.jobId, fileName: job.fileName, status: 'compressing' });
      await new Promise(r => setTimeout(r, 15));
      try {
        const proc = await processMediaFile(job.file, preset);
        const safeName = `pool_${batchTs}_${i}.${proc.ext}`;
        const thumbName = proc.thumbBase64 ? `pool_${batchTs}_${i}_thumb.jpg` : null;
        const coverName = (proc.isVideo && proc.coverBase64) ? `pool_${batchTs}_${i}_cover.jpg` : null;
        const record = {
          jobId: job.jobId,
          index: i,
          fileName: job.fileName,
          safeName,
          thumbName,
          coverName,
          proc,
          origBytes: proc.origBytes,
          finalBytes: proc.finalBytes,
          uploader,
          title: titlePrefix ? `${titlePrefix} · ${proc.title}` : proc.title,
          date: dateOverride || proc.date
        };
        if (queueToIdb) {
          // Persist processed payload without raw File object so retry works after Safari reload
          await saveJobToDb({
            jobId: record.jobId,
            fileName: record.fileName,
            safeName: record.safeName,
            thumbName: record.thumbName,
            coverName: record.coverName,
            proc: {
              isVideo: proc.isVideo,
              isGif: proc.isGif,
              ext: proc.ext,
              base64: proc.base64,
              thumbBase64: proc.thumbBase64,
              coverBase64: proc.coverBase64,
              durationStr: proc.durationStr,
              origBytes: proc.origBytes,
              finalBytes: proc.finalBytes,
              title: proc.title,
              date: proc.date
            },
            uploader: record.uploader,
            title: record.title,
            date: record.date,
            savedAt: Date.now()
          });
        }
        processedJobs.push(record);
        onProgress({
          phase: 'compressed', index: i, total: jobs.length, jobId: job.jobId,
          fileName: job.fileName, origBytes: proc.origBytes, finalBytes: proc.finalBytes, status: 'queued'
        });
      } catch (err) {
        onProgress({ phase: 'error', index: i, total: jobs.length, jobId: job.jobId, fileName: job.fileName, status: 'failed', error: err.message });
      }
    }

    if (processedJobs.length === 0) {
      return { uploaded: [], failed: jobs.map(j => ({ jobId: j.jobId, fileName: j.fileName, error: '无法读取' })), commitSha: null };
    }

    return commitProcessedJobs(processedJobs, { concurrency, onProgress, cfg, queueToIdb });
  }

  async function commitProcessedJobs(processedJobs, { concurrency = 4, onProgress = () => {}, cfg = null, queueToIdb = true } = {}) {
    const activeCfg = cfg || getConfig();
    const treeEntries = [];
    const uploadedItems = [];
    const failed = [];
    let completed = 0;

    await runPool(processedJobs, concurrency, async (rec) => {
      onProgress({ phase: 'uploading', index: rec.index, total: processedJobs.length, jobId: rec.jobId, fileName: rec.fileName, status: 'uploading' });
      try {
        const mainSha = await uploadBlobWithRetry(rec.proc.base64, activeCfg, rec.proc.isVideo ? 60000 : 35000);
        treeEntries.push(
          { path: `images/pool/${rec.safeName}`, mode: '100644', type: 'blob', sha: mainSha },
          { path: `dist/images/pool/${rec.safeName}`, mode: '100644', type: 'blob', sha: mainSha }
        );

        let thumbUrl = null;
        if (rec.thumbName && rec.proc.thumbBase64) {
          const thumbSha = await uploadBlobWithRetry(rec.proc.thumbBase64, activeCfg, 20000);
          treeEntries.push(
            { path: `images/pool/thumbs/${rec.thumbName}`, mode: '100644', type: 'blob', sha: thumbSha },
            { path: `dist/images/pool/thumbs/${rec.thumbName}`, mode: '100644', type: 'blob', sha: thumbSha }
          );
          thumbUrl = `./images/pool/thumbs/${rec.thumbName}`;
        }

        let coverUrl = null;
        if (rec.coverName && rec.proc.coverBase64) {
          const coverSha = await uploadBlobWithRetry(rec.proc.coverBase64, activeCfg, 20000);
          treeEntries.push(
            { path: `images/pool/${rec.coverName}`, mode: '100644', type: 'blob', sha: coverSha },
            { path: `dist/images/pool/${rec.coverName}`, mode: '100644', type: 'blob', sha: coverSha }
          );
          coverUrl = `./images/pool/${rec.coverName}`;
        }

        const item = {
          id: Date.now() + Math.random(),
          image: `./images/pool/${rec.safeName}`,
          thumb: thumbUrl || coverUrl || null,
          cover: coverUrl || null,
          duration: rec.proc.durationStr || '',
          isVideo: !!rec.proc.isVideo,
          title: rec.title,
          date: rec.date,
          uploader: rec.uploader || '伍彦博'
        };
        uploadedItems.push({ item, rec });
        completed++;
        onProgress({ phase: 'uploaded', index: rec.index, total: processedJobs.length, completed, jobId: rec.jobId, fileName: rec.fileName, status: 'uploaded' });
      } catch (err) {
        failed.push({ jobId: rec.jobId, fileName: rec.fileName, error: err.message || '上传失败' });
        onProgress({ phase: 'error', index: rec.index, total: processedJobs.length, jobId: rec.jobId, fileName: rec.fileName, status: 'failed', error: err.message || '上传失败' });
      }
    });

    if (uploadedItems.length === 0) {
      return { uploaded: [], failed, commitSha: null };
    }

    onProgress({ phase: 'committing', completed: uploadedItems.length, total: processedJobs.length });
    const newPoolItems = uploadedItems.map(x => x.item);
    const msg = `feat(pool): fast-upload ${newPoolItems.length} photo(s) with thumbs (atomic v39)`;
    const commitRes = await atomicCommitTree(treeEntries, msg, activeCfg, newPoolItems);

    if (queueToIdb) {
      for (const x of uploadedItems) {
        await removeJobFromDb(x.rec.jobId);
      }
    }

    onProgress({ phase: 'done', completed: newPoolItems.length, total: processedJobs.length, commitSha: commitRes.sha });
    return { uploaded: newPoolItems, failed, commitSha: commitRes.sha, recs: uploadedItems.map(x => x.rec) };
  }

  async function retryPendingQueue(options = {}) {
    const saved = await listPendingJobs();
    if (!saved.length) return { uploaded: [], failed: [], commitSha: null };
    const normalized = saved.map((s, idx) => Object.assign({ index: idx }, s));
    return commitProcessedJobs(normalized, {
      concurrency: options.concurrency || 4,
      onProgress: options.onProgress || (() => {}),
      cfg: getConfig(),
      queueToIdb: true
    });
  }

  window.LoveFastUploader = {
    PRESETS,
    getConfig,
    saveConfig,
    formatBytes,
    processMediaFile,
    uploadPoolBatch,
    retryPendingQueue,
    listPendingJobs,
    clearPendingJobs,
    atomicCommitTree,
    uploadBlobWithRetry
  };
})(window);
