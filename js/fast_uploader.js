/**
 * YB & 悦悦大王 数字纪念馆 · 极速原图/动图直传引擎 (v40)
 * 特性:
 *  - 默认 original 档：JPEG/PNG/WebP/GIF/MOV/MP4 保留 100% 原始高画质字节零重压缩！
 *    仅 HEIC/HEIF 自动以 q=0.95 全分辨率转码 JPEG 以兼容安卓/网页端；同步生成 420px 轻量缩略图用于 3D 球面秒开。
 *  - Cloudflare Edge 二进制直传通道 (/__upload_blob__)：手机直接 POST 原始二进制流，
 *    彻底砍掉 +33% Base64 蜂窝/Wi-Fi 流量膨胀，由 Cloudflare 边缘节点千兆骨干网转推 GitHub！
 *  - 白名单 GitHub API 边缘代理 (/__gh__/*)：元数据与 Git Trees 原子 Commit 不再直连大陆高延迟节点。
 *  - 4 路可控并发池 + 单次原子 Git Trees Commit + IndexedDB 二进制 Blob 断点续传队列。
 */
(function (window) {
  'use strict';

  const DEFAULT_REPO = 'JacksonWu1313/love';
  const DEFAULT_EDGE_ORIGIN = 'https://love.jharden.ccwu.cc';
  const STORAGE_PROXY_KEY = 'yb_gh_proxy_url';
  const STORAGE_PASSCODE_KEY = 'yb_gh_upload_key';
  const STORAGE_TOKEN_KEY = 'yb_gh_token';
  const SESSION_TOKEN_KEY = '__yb_runtime_gh_token__';
  const IDB_NAME = 'yb_fast_upload_queue_v2';
  const IDB_STORE = 'jobs';

  const PRESETS = {
    original: { label: '原图 / 原画动图', keepOriginal: true, maxDim: 4096, quality: 0.95, thumbDim: 420, thumbQuality: 0.74 },
    hd:       { label: '超清均衡 (2560px)', keepOriginal: false, maxDim: 2560, quality: 0.92, thumbDim: 420, thumbQuality: 0.74 },
    fast:     { label: '省流极速 (1600px)', keepOriginal: false, maxDim: 1600, quality: 0.82, thumbDim: 420, thumbQuality: 0.72 }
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
    // Auto-enable built-in Cloudflare Edge binary proxy on love.jharden.ccwu.cc (and via CORS from mirror)
    let edgeOrigin = DEFAULT_EDGE_ORIGIN;
    if (proxyUrl) {
      const m = proxyUrl.match(/^(https?:\/\/[^/]+)/i);
      edgeOrigin = m ? m[1] : proxyUrl;
    } else if (window.location && window.location.hostname === 'love.jharden.ccwu.cc') {
      edgeOrigin = window.location.origin;
    }
    const ghProxyBase = proxyUrl || (edgeOrigin + '/__gh__');
    const binaryBlobUrl = edgeOrigin + '/__upload_blob__';
    return {
      repo: runtime.repo || DEFAULT_REPO,
      proxyUrl,
      edgeOrigin,
      ghProxyBase,
      binaryBlobUrl,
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

  function uint8ToBase64(bytes) {
    const chunkSize = 0x8000;
    let bin = '';
    for (let i = 0; i < bytes.length; i += chunkSize) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return btoa(bin);
  }

  function utf8ToUint8(str) {
    return new TextEncoder().encode(str);
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function buildHeaders(cfg, includeJsonContentType = true) {
    const h = {
      'Accept': 'application/vnd.github.v3+json'
    };
    if (includeJsonContentType) h['Content-Type'] = 'application/json';
    if (cfg.uploadKey) h['X-Upload-Key'] = cfg.uploadKey;
    if (cfg.token && cfg.token.trim()) h['Authorization'] = 'Bearer ' + cfg.token.trim();
    return h;
  }

  async function ghFetch(rel, options = {}, overrideCfg = null) {
    const cfg = overrideCfg || getConfig();
    const cleanRel = String(rel).replace(/^\/+/, '');
    const candidates = [
      `${cfg.ghProxyBase}/repos/${cfg.repo}/${cleanRel}`,
      `https://api.github.com/repos/${cfg.repo}/${cleanRel}`
    ];

    let lastErr = null;
    for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
      const url = candidates[cIdx];
      const useProxy = cIdx === 0;
      const headers = Object.assign({}, buildHeaders(cfg, true), options.headers || {});
      if (!useProxy && !cfg.token) {
        lastErr = new Error('未配置上传凭证（GitHub Token 或边缘代理口令）');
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
        if (attempt === 0) await new Promise(r => setTimeout(r, 400));
      }
    }
    throw lastErr || new Error('网络请求失败');
  }

  // Raw binary upload via Cloudflare Edge /__upload_blob__ (eliminates +33% Base64 overhead)
  async function uploadBinaryBlobWithRetry(blobOrBytes, cfg, timeoutMs = 60000) {
    const activeCfg = cfg || getConfig();
    let blob = null;
    if (blobOrBytes instanceof Blob) {
      blob = blobOrBytes;
    } else if (blobOrBytes instanceof Uint8Array) {
      blob = new Blob([blobOrBytes], { type: 'application/octet-stream' });
    } else if (blobOrBytes instanceof ArrayBuffer) {
      blob = new Blob([blobOrBytes], { type: 'application/octet-stream' });
    } else {
      throw new Error('不支持的二进制数据类型');
    }

    // Primary path: Cloudflare Edge raw binary stream -> GitHub git/blobs
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
      try {
        const headers = {
          'Content-Type': 'application/octet-stream',
          'X-Repo': activeCfg.repo
        };
        if (activeCfg.uploadKey) headers['X-Upload-Key'] = activeCfg.uploadKey;
        if (activeCfg.token && activeCfg.token.trim()) headers['Authorization'] = 'Bearer ' + activeCfg.token.trim();

        const resp = await fetch(activeCfg.binaryBlobUrl, {
          method: 'POST',
          headers,
          body: blob,
          cache: 'no-store',
          signal: controller ? controller.signal : undefined
        });
        if (timer) clearTimeout(timer);
        const data = await resp.json().catch(() => ({}));
        if (resp.ok && data && data.sha) {
          return { sha: data.sha, via: 'cf-binary', bytes: blob.size };
        }
        if (resp.status === 401 || resp.status === 403) {
          throw new Error(`鉴权失败 HTTP ${resp.status}：请检查代理口令或 Token`);
        }
        lastErr = new Error(data.message || `CF Binary HTTP ${resp.status}`);
      } catch (e) {
        if (timer) clearTimeout(timer);
        lastErr = e;
        if (String(e.message || '').includes('鉴权失败')) throw e;
      }
      await new Promise(r => setTimeout(r, 450 * (attempt + 1)));
    }

    // Fallback path: direct Base64 git/blobs
    if (activeCfg.token) {
      const buf = await blob.arrayBuffer();
      const b64 = uint8ToBase64(new Uint8Array(buf));
      const resp = await ghFetch('git/blobs', {
        method: 'POST',
        body: JSON.stringify({ content: b64, encoding: 'base64' }),
        timeoutMs
      }, activeCfg);
      const data = await resp.json().catch(() => ({}));
      if (resp.ok && data && data.sha) {
        return { sha: data.sha, via: 'b64-fallback', bytes: blob.size };
      }
      throw new Error(data.message || `Blob fallback HTTP ${resp.status}`);
    }
    throw lastErr || new Error('二进制上传失败');
  }

  // IndexedDB binary queue (stores native Blobs instead of bloated Base64 strings)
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

  function canvasToJpegBlob(img, maxDim, quality) {
    return new Promise((resolve) => {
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
      canvas.toBlob((blob) => {
        resolve(blob);
      }, 'image/jpeg', quality);
    });
  }

  function extractVideoMetaBlobs(file) {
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
      const timer = setTimeout(() => done({ coverBlob: null, thumbBlob: null, durationStr: '' }), 5000);
      v.onloadedmetadata = () => {
        const dur = Number.isFinite(v.duration) ? v.duration : 0;
        const durationStr = dur > 0 ? (dur < 10 ? dur.toFixed(1) + 's' : Math.round(dur) + 's') : '';
        try {
          v.currentTime = Math.min(0.15, dur > 0 ? dur * 0.1 : 0);
        } catch (e) {
          clearTimeout(timer);
          done({ coverBlob: null, thumbBlob: null, durationStr });
        }
      };
      v.onseeked = async () => {
        clearTimeout(timer);
        try {
          const vw = v.videoWidth || 720;
          const vh = v.videoHeight || 960;
          const cs = Math.min(1, 1280 / Math.max(vw, vh));
          const c = document.createElement('canvas');
          c.width = Math.max(1, Math.round(vw * cs));
          c.height = Math.max(1, Math.round(vh * cs));
          c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
          const coverBlob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.88));

          const ts = Math.min(1, 420 / Math.max(vw, vh));
          const tc = document.createElement('canvas');
          tc.width = Math.max(1, Math.round(vw * ts));
          tc.height = Math.max(1, Math.round(vh * ts));
          tc.getContext('2d').drawImage(v, 0, 0, tc.width, tc.height);
          const thumbBlob = await new Promise(r => tc.toBlob(r, 'image/jpeg', 0.74));

          const dur = Number.isFinite(v.duration) ? v.duration : 0;
          done({
            coverBlob,
            thumbBlob: thumbBlob || coverBlob,
            durationStr: dur > 0 ? (dur < 10 ? dur.toFixed(1) + 's' : Math.round(dur) + 's') : ''
          });
        } catch (e) {
          done({ coverBlob: null, thumbBlob: null, durationStr: '' });
        }
      };
      v.onerror = () => {
        clearTimeout(timer);
        done({ coverBlob: null, thumbBlob: null, durationStr: '' });
      };
      v.src = url;
    });
  }

  // Auto-detect Huawei / HarmonyOS / Android Motion Photo (JPEG with embedded MP4 video track)
  async function tryExtractEmbeddedMotionVideo(file) {
    try {
      if (!file || file.size <= 150000) return null;
      const rawName = (file.name || '').toLowerCase();
      const mime = (file.type || '').toLowerCase();
      if (mime.startsWith('video/')) return null;
      const isJpeg = mime === 'image/jpeg' || rawName.endsWith('.jpg') || rawName.endsWith('.jpeg');
      if (!isJpeg) return null;

      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      const validBrands = ['mp41', 'mp42', 'isom', 'qt  ', 'M4V ', 'avc1', 'msnv'];
      let pos = 4;
      const limit = bytes.length - 12;
      while (pos < limit) {
        const idx = bytes.indexOf(0x66, pos); // 'f'
        if (idx === -1 || idx >= limit) break;
        if (bytes[idx + 1] === 0x74 && bytes[idx + 2] === 0x79 && bytes[idx + 3] === 0x70) { // 'typ'
          const brand = String.fromCharCode(bytes[idx + 4], bytes[idx + 5], bytes[idx + 6], bytes[idx + 7]);
          const boxStart = idx - 4;
          if (validBrands.indexOf(brand) !== -1 && boxStart > 1024 && (bytes.length - boxStart) >= 32768) {
            return {
              videoBlob: new Blob([bytes.slice(boxStart)], { type: 'video/mp4' }),
              stillBlob: new Blob([bytes.slice(0, boxStart)], { type: 'image/jpeg' })
            };
          }
        }
        pos = idx + 1;
      }
    } catch (e) {}
    return null;
  }

  async function processMediaFile(file, presetName = 'original') {
    const preset = PRESETS[presetName] || PRESETS.original;
    const rawName = (file && file.name) || 'photo.jpg';
    const rawExt = (rawName.split('.').pop() || 'jpg').toLowerCase();
    const mime = ((file && file.type) || '').toLowerCase();
    const isVideo = mime.startsWith('video/') || ['mp4', 'mov', 'webm', 'm4v'].includes(rawExt);
    const isGif = rawExt === 'gif' || mime === 'image/gif';
    const isWebpAnim = rawExt === 'webp' || mime === 'image/webp';
    const isHeic = ['heic', 'heif'].includes(rawExt) || mime.includes('heic') || mime.includes('heif');
    const title = rawName.replace(/\.[^/.]+$/, '') || (isVideo ? '实况视频' : '甜蜜瞬间');
    const date = file.lastModified ? new Date(file.lastModified).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);

    // 1. Live Photos / Videos: 100% original bytes untouched + HD cover + 420px thumb
    if (isVideo) {
      const meta = await extractVideoMetaBlobs(file);
      return {
        isVideo: true,
        isGif: false,
        ext: rawExt === 'webm' ? 'webm' : (rawExt === 'mov' ? 'mov' : 'mp4'),
        mainBlob: file,
        coverBlob: meta.coverBlob,
        thumbBlob: meta.thumbBlob,
        durationStr: meta.durationStr || '',
        origBytes: file.size || 0,
        finalBytes: file.size || 0,
        title,
        date
      };
    }

    // 1.5. Huawei / HarmonyOS / Android Motion Photo (JPEG with embedded MP4 track)
    if (!isGif && !isHeic) {
      const motion = await tryExtractEmbeddedMotionVideo(file);
      if (motion && motion.videoBlob) {
        let coverBlob = null;
        let thumbBlob = null;
        let durationStr = '';
        try {
          const img = await loadImageElement(motion.stillBlob);
          coverBlob = await canvasToJpegBlob(img, 1280, 0.90);
          thumbBlob = await canvasToJpegBlob(img, preset.thumbDim, preset.thumbQuality);
        } catch (e) {}
        if (!coverBlob || !thumbBlob) {
          const meta = await extractVideoMetaBlobs(motion.videoBlob);
          if (!coverBlob) coverBlob = meta.coverBlob;
          if (!thumbBlob) thumbBlob = meta.thumbBlob;
          durationStr = meta.durationStr || '';
        }
        return {
          isVideo: true,
          isGif: false,
          ext: 'mp4',
          mainBlob: motion.videoBlob,
          coverBlob,
          thumbBlob: thumbBlob || coverBlob,
          durationStr,
          origBytes: file.size || 0,
          finalBytes: motion.videoBlob.size || 0,
          title,
          date
        };
      }
    }

    // 2. GIF / WebP: keep 100% original frames & quality untouched
    if (isGif || (isWebpAnim && preset.keepOriginal)) {
      let thumbBlob = null;
      try {
        const img = await loadImageElement(file);
        thumbBlob = await canvasToJpegBlob(img, preset.thumbDim, preset.thumbQuality);
      } catch (e) {}
      return {
        isVideo: false,
        isGif: isGif,
        ext: isGif ? 'gif' : 'webp',
        mainBlob: file,
        coverBlob: null,
        thumbBlob,
        origBytes: file.size || 0,
        finalBytes: file.size || 0,
        title,
        date
      };
    }

    // 3. Original preset for JPEG / PNG: keep 100% original raw bytes + 420px thumb!
    if (preset.keepOriginal && !isHeic && ['jpg', 'jpeg', 'png'].includes(rawExt)) {
      let thumbBlob = null;
      try {
        const img = await loadImageElement(file);
        thumbBlob = await canvasToJpegBlob(img, preset.thumbDim, preset.thumbQuality);
      } catch (e) {}
      return {
        isVideo: false,
        isGif: false,
        ext: rawExt === 'png' ? 'png' : 'jpg',
        mainBlob: file,
        coverBlob: null,
        thumbBlob,
        origBytes: file.size || 0,
        finalBytes: file.size || 0,
        title,
        date
      };
    }

    // 4. HEIC/HEIF conversion OR hd/fast resize via canvas.toBlob (binary, no Base64 overhead)
    try {
      const img = await loadImageElement(file);
      const mainBlob = await canvasToJpegBlob(img, preset.maxDim, preset.quality);
      const thumbBlob = await canvasToJpegBlob(img, preset.thumbDim, preset.thumbQuality);
      if (mainBlob) {
        return {
          isVideo: false,
          isGif: false,
          ext: 'jpg',
          mainBlob,
          coverBlob: null,
          thumbBlob,
          origBytes: file.size || 0,
          finalBytes: mainBlob.size || 0,
          title,
          date
        };
      }
    } catch (err) {}

    // Safety fallback: upload original file as-is
    return {
      isVideo: false,
      isGif: false,
      ext: ['jpg', 'jpeg', 'png', 'webp', 'heic'].includes(rawExt) ? rawExt : 'jpg',
      mainBlob: file,
      coverBlob: null,
      thumbBlob: null,
      origBytes: file.size || 0,
      finalBytes: file.size || 0,
      title,
      date
    };
  }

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
        const jsonBytes = utf8ToUint8(JSON.stringify(merged, null, 2));
        const poolBlob = await uploadBinaryBlobWithRetry(jsonBytes, cfg, 25000);
        entries.push(
          { path: 'data/photo_pool.json', mode: '100644', type: 'blob', sha: poolBlob.sha },
          { path: 'dist/data/photo_pool.json', mode: '100644', type: 'blob', sha: poolBlob.sha }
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

  async function uploadPoolBatch(fileList, options = {}) {
    const cfg = getConfig();
    const files = Array.from(fileList || []);
    if (files.length === 0) return { uploaded: [], failed: [], commitSha: null };

    const preset = options.preset || 'original';
    const uploader = options.uploader || '伍彦博';
    const dateOverride = (options.dateOverride || '').trim();
    const titlePrefix = (options.titlePrefix || '').trim();
    const concurrency = Math.max(1, Math.min(4, options.concurrency || 4));
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    const queueToIdb = options.queueToIdb !== false;

    const batchTs = Date.now();
    const processedJobs = [];

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const jobId = `job_${batchTs}_${i}`;
      onProgress({ phase: 'compressing', index: i, total: files.length, jobId, fileName: file.name || `photo_${i}`, status: 'compressing' });
      await new Promise(r => setTimeout(r, 12));
      try {
        const proc = await processMediaFile(file, preset);
        const safeName = `pool_${batchTs}_${i}.${proc.ext}`;
        const thumbName = proc.thumbBlob ? `pool_${batchTs}_${i}_thumb.jpg` : null;
        const coverName = (proc.isVideo && proc.coverBlob) ? `pool_${batchTs}_${i}_cover.jpg` : null;
        const record = {
          jobId,
          index: i,
          fileName: file.name || safeName,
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
          await saveJobToDb({
            jobId,
            fileName: record.fileName,
            safeName,
            thumbName,
            coverName,
            proc: {
              isVideo: proc.isVideo,
              isGif: proc.isGif,
              ext: proc.ext,
              mainBlob: proc.mainBlob,
              thumbBlob: proc.thumbBlob,
              coverBlob: proc.coverBlob,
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
          phase: 'compressed', index: i, total: files.length, jobId,
          fileName: record.fileName, origBytes: proc.origBytes, finalBytes: proc.finalBytes, status: 'queued'
        });
      } catch (err) {
        onProgress({ phase: 'error', index: i, total: files.length, jobId, fileName: file.name, status: 'failed', error: err.message });
      }
    }

    if (processedJobs.length === 0) {
      return { uploaded: [], failed: [], commitSha: null };
    }
    return commitProcessedJobs(processedJobs, { concurrency, onProgress, cfg, queueToIdb });
  }

  async function commitProcessedJobs(processedJobs, { concurrency = 4, onProgress = () => {}, cfg = null, queueToIdb = true } = {}) {
    const activeCfg = cfg || getConfig();
    const treeEntries = [];
    const uploadedItems = [];
    const failed = [];
    let completed = 0;
    let uploadedBytesTotal = 0;
    const uploadStartedAt = Date.now();

    await runPool(processedJobs, concurrency, async (rec) => {
      onProgress({ phase: 'uploading', index: rec.index, total: processedJobs.length, jobId: rec.jobId, fileName: rec.fileName, status: 'uploading' });
      try {
        const mainRes = await uploadBinaryBlobWithRetry(rec.proc.mainBlob, activeCfg, rec.proc.isVideo ? 90000 : 45000);
        uploadedBytesTotal += mainRes.bytes || 0;
        treeEntries.push(
          { path: `images/pool/${rec.safeName}`, mode: '100644', type: 'blob', sha: mainRes.sha },
          { path: `dist/images/pool/${rec.safeName}`, mode: '100644', type: 'blob', sha: mainRes.sha }
        );

        let thumbUrl = null;
        if (rec.thumbName && rec.proc.thumbBlob) {
          const thumbRes = await uploadBinaryBlobWithRetry(rec.proc.thumbBlob, activeCfg, 25000);
          uploadedBytesTotal += thumbRes.bytes || 0;
          treeEntries.push(
            { path: `images/pool/thumbs/${rec.thumbName}`, mode: '100644', type: 'blob', sha: thumbRes.sha },
            { path: `dist/images/pool/thumbs/${rec.thumbName}`, mode: '100644', type: 'blob', sha: thumbRes.sha }
          );
          thumbUrl = `./images/pool/thumbs/${rec.thumbName}`;
        }

        let coverUrl = null;
        if (rec.coverName && rec.proc.coverBlob) {
          const coverRes = await uploadBinaryBlobWithRetry(rec.proc.coverBlob, activeCfg, 25000);
          uploadedBytesTotal += coverRes.bytes || 0;
          treeEntries.push(
            { path: `images/pool/${rec.coverName}`, mode: '100644', type: 'blob', sha: coverRes.sha },
            { path: `dist/images/pool/${rec.coverName}`, mode: '100644', type: 'blob', sha: coverRes.sha }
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
        const elapsedSec = Math.max(0.1, (Date.now() - uploadStartedAt) / 1000);
        const speedMBs = (uploadedBytesTotal / (1024 * 1024)) / elapsedSec;
        onProgress({
          phase: 'uploaded', index: rec.index, total: processedJobs.length, completed,
          jobId: rec.jobId, fileName: rec.fileName, status: 'uploaded',
          via: mainRes.via, uploadedBytesTotal, elapsedSec, speedMBs
        });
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
    const msg = `feat(pool): edge-binary upload ${newPoolItems.length} original media (v40)`;
    const commitRes = await atomicCommitTree(treeEntries, msg, activeCfg, newPoolItems);

    if (queueToIdb) {
      for (const x of uploadedItems) {
        await removeJobFromDb(x.rec.jobId);
      }
    }

    const totalSec = Math.max(0.1, (Date.now() - uploadStartedAt) / 1000);
    onProgress({
      phase: 'done', completed: newPoolItems.length, total: processedJobs.length,
      commitSha: commitRes.sha, elapsedSec: totalSec,
      speedMBs: (uploadedBytesTotal / (1024 * 1024)) / totalSec
    });
    return { uploaded: newPoolItems, failed, commitSha: commitRes.sha, elapsedSec: totalSec, uploadedBytesTotal };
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
    uploadBinaryBlobWithRetry
  };
})(window);
