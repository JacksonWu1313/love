/**
 * YB & 悦悦大王 数字纪念馆 · 统一原生桥接层 (Android / HarmonyOS / Web PWA)
 * Zero-dependency, ES2020. Loaded before Vue mount.
 */
(function (window, document) {
  'use strict';

  function detectPlatform() {
    if (window.AndroidBridge) return 'android';
    if (window.HarmonyBridge) return 'harmony';
    const ua = navigator.userAgent || '';
    if (/iPhone|iPad|iPod/i.test(ua)) return 'ios';
    if (/HarmonyOS|ArkWeb|OpenHarmony/i.test(ua)) return 'harmony-web';
    return 'web';
  }

  const platform = detectPlatform();
  let lastBgmWasPlaying = false;

  // Inject minimal safe-area, mobile touch, and offline banner CSS
  function injectPolishStyles() {
    if (document.getElementById('love-native-polish-css')) return;
    const style = document.createElement('style');
    style.id = 'love-native-polish-css';
    style.textContent = [
      ':root {',
      '  --native-safe-top: env(safe-area-inset-top, 0px);',
      '  --native-safe-bottom: env(safe-area-inset-bottom, 0px);',
      '}',
      'html, body {',
      '  -webkit-tap-highlight-color: transparent;',
      '  touch-action: manipulation;',
      '  -webkit-overflow-scrolling: touch;',
      '  overscroll-behavior-y: contain;',
      '}',
      'body {',
      '  padding-bottom: max(0px, var(--native-safe-bottom));',
      '}',
      'header.fixed, nav.fixed.top-0, .sticky.top-0 {',
      '  padding-top: max(0px, calc(var(--native-safe-top) * 0.65));',
      '}',
      '#love-offline-banner {',
      '  position: fixed; left: 50%; transform: translateX(-50%);',
      '  bottom: calc(18px + var(--native-safe-bottom));',
      '  z-index: 99990; display: none; align-items: center; gap: 8px;',
      '  padding: 8px 16px; border-radius: 9999px;',
      '  background: rgba(45, 42, 38, 0.90); color: #fffaf5;',
      '  font-size: 12px; font-weight: 500; letter-spacing: 0.02em;',
      '  box-shadow: 0 10px 26px rgba(0, 0, 0, 0.22);',
      '  backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px);',
      '  pointer-events: none; white-space: nowrap;',
      '}',
      '#love-offline-banner.is-visible { display: flex; }',
      '#love-toast {',
      '  position: fixed; left: 50%; top: calc(20px + var(--native-safe-top));',
      '  transform: translateX(-50%) translateY(-12px);',
      '  z-index: 99995; opacity: 0; pointer-events: none;',
      '  padding: 9px 18px; border-radius: 9999px;',
      '  background: rgba(45, 42, 38, 0.92); color: #fffaf5;',
      '  font-size: 12px; font-weight: 500;',
      '  box-shadow: 0 8px 24px rgba(0,0,0,0.2);',
      '  transition: opacity .22s ease, transform .22s ease;',
      '}',
      '#love-toast.is-visible { opacity: 1; transform: translateX(-50%) translateY(0); }',
      '@media (max-width: 640px) {',
      '  .polaroid-frame { -webkit-touch-callout: none; }',
      '}'
    ].join('\n');
    (document.head || document.documentElement).appendChild(style);
  }

  function showToast(msg, ms = 2200) {
    injectPolishStyles();
    let el = document.getElementById('love-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'love-toast';
      (document.body || document.documentElement).appendChild(el);
    }
    el.textContent = msg;
    el.classList.add('is-visible');
    clearTimeout(el._timer);
    el._timer = setTimeout(() => el.classList.remove('is-visible'), ms);
  }

  function updateOfflineBanner() {
    if (!document.body) return;
    let banner = document.getElementById('love-offline-banner');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'love-offline-banner';
      banner.textContent = '📡 当前处于离线模式 · 正在浏览本地缓存';
      document.body.appendChild(banner);
    }
    if (navigator.onLine === false) {
      banner.classList.add('is-visible');
    } else {
      banner.classList.remove('is-visible');
    }
  }

  // Native safe-area inset callback (called by Android MainActivity / Harmony EntryAbility)
  window.__applyNativeSafeArea = function (topPx, bottomPx) {
    const root = document.documentElement;
    if (typeof topPx === 'number' && topPx >= 0) {
      root.style.setProperty('--native-safe-top', 'max(env(safe-area-inset-top, 0px), ' + Math.round(topPx) + 'px)');
    }
    if (typeof bottomPx === 'number' && bottomPx >= 0) {
      root.style.setProperty('--native-safe-bottom', 'max(env(safe-area-inset-bottom, 0px), ' + Math.round(bottomPx) + 'px)');
    }
  };

  // Visibility sleep signal for 3D sphere & live videos
  window.__isPageHidden = !!document.hidden;
  document.addEventListener('visibilitychange', function () {
    window.__isPageHidden = !!document.hidden;
  });

  // Audio focus management (called when phone call / external player takes audio focus)
  window.__onNativeAudioFocusLoss = function () {
    try {
      const audios = document.querySelectorAll('audio');
      audios.forEach(a => {
        if (!a.paused) {
          lastBgmWasPlaying = true;
          a.pause();
        }
      });
      const videos = document.querySelectorAll('video');
      videos.forEach(v => {
        if (!v.paused && !v.muted) v.pause();
      });
    } catch (e) {}
  };

  window.__onNativeAudioFocusGain = function () {
    if (!lastBgmWasPlaying) return;
    lastBgmWasPlaying = false;
    try {
      const a = document.querySelector('audio');
      if (a && a.paused) a.play().catch(() => {});
    } catch (e) {}
  };

  // Cascading back handler: returns true if an overlay/modal/fullscreen was closed
  window.__onNativeBack = function () {
    try {
      // 1. Exit native HTML fullscreen
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
        return true;
      }
      // 2. Close Lightbox modal
      const lb = document.getElementById('lightbox-modal');
      if (lb && lb.offsetParent !== null) {
        lb.click();
        return true;
      }
      // 3. Close any visible top-level fixed modal overlay by clicking its close button or backdrop
      const fixedOverlays = Array.from(document.querySelectorAll('div.fixed.inset-0'))
        .filter(el => {
          if (el.id === 'anti-white-toast') return false;
          const st = window.getComputedStyle(el);
          return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.zIndex || 0) >= 40;
        })
        .sort((a, b) => Number(window.getComputedStyle(b).zIndex || 0) - Number(window.getComputedStyle(a).zIndex || 0));

      if (fixedOverlays.length > 0) {
        const top = fixedOverlays[0];
        const closeBtn = top.querySelector('button[aria-label*="关闭"], button[title*="关闭"], button svg.lucide-x, button i[data-lucide="x"]');
        if (closeBtn) {
          const clickable = closeBtn.closest('button') || closeBtn;
          clickable.click();
          return true;
        }
        // Fallback: trigger backdrop click (Vue @click.self handlers)
        top.dispatchEvent(new MouseEvent('click', { bubbles: false, cancelable: true }));
        return true;
      }
    } catch (e) {}
    return false;
  };

  const LoveNative = {
    platform,
    isNativeApp: platform === 'android' || platform === 'harmony',

    vibrate(ms = 18) {
      try {
        if (window.AndroidBridge && typeof window.AndroidBridge.vibrate === 'function') {
          window.AndroidBridge.vibrate(ms);
          return;
        }
        if (window.HarmonyBridge && typeof window.HarmonyBridge.vibrate === 'function') {
          window.HarmonyBridge.vibrate(ms);
          return;
        }
        if (navigator.vibrate) navigator.vibrate(ms);
      } catch (e) {}
    },

    setStatusBar(darkIcons, colorHex) {
      try {
        if (window.AndroidBridge && typeof window.AndroidBridge.setStatusBar === 'function') {
          window.AndroidBridge.setStatusBar(!!darkIcons, colorHex || '#FAF8F5');
        }
      } catch (e) {}
    },

    saveMedia(rawUrl, filename) {
      if (!rawUrl) {
        showToast('未找到可保存的媒体地址');
        return false;
      }
      let absUrl = rawUrl;
      try {
        absUrl = new URL(rawUrl, window.location.href).href;
      } catch (e) {}
      const cleanName = (filename || absUrl.split('/').pop().split('?')[0] || ('yb_love_' + Date.now() + '.jpg'))
        .replace(/[\\/:*?"<>|]/g, '_');

      this.vibrate(16);
      try {
        if (window.AndroidBridge && typeof window.AndroidBridge.saveMediaToGallery === 'function') {
          window.AndroidBridge.saveMediaToGallery(absUrl, cleanName);
          showToast('正在保存到系统相册...');
          return true;
        }
        if (window.HarmonyBridge && typeof window.HarmonyBridge.saveMediaToGallery === 'function') {
          window.HarmonyBridge.saveMediaToGallery(absUrl, cleanName);
          showToast('正在保存到系统相册...');
          return true;
        }
      } catch (e) {}

      // Web / iOS Safari fallback
      try {
        const a = document.createElement('a');
        a.href = absUrl;
        a.download = cleanName;
        a.target = '_blank';
        a.rel = 'noopener';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        showToast('已触发下载（iPhone 可长按图片存入相册）');
        return true;
      } catch (e) {
        showToast('请长按图片保存到相册');
        return false;
      }
    },

    openFastUpload() {
      this.vibrate(14);
      window.location.href = './upload.html';
    },

    clearCache() {
      let cleared = 0;
      try {
        if (window.AndroidBridge && typeof window.AndroidBridge.clearMediaCache === 'function') {
          cleared = Number(window.AndroidBridge.clearMediaCache() || 0);
        } else if (window.HarmonyBridge && typeof window.HarmonyBridge.clearMediaCache === 'function') {
          cleared = Number(window.HarmonyBridge.clearMediaCache() || 0);
        }
      } catch (e) {}
      if ('caches' in window) {
        caches.keys().then(keys => Promise.all(keys.map(k => caches.delete(k)))).catch(() => {});
      }
      showToast(cleared > 0 ? '已清理缓存 ' + cleared.toFixed(1) + ' MB' : '已清理网页缓存');
      return cleared;
    },

    getAppInfo() {
      try {
        if (window.AndroidBridge && typeof window.AndroidBridge.getPlatformInfo === 'function') {
          return JSON.parse(window.AndroidBridge.getPlatformInfo());
        }
        if (window.HarmonyBridge && typeof window.HarmonyBridge.getPlatformInfo === 'function') {
          return JSON.parse(window.HarmonyBridge.getPlatformInfo());
        }
      } catch (e) {}
      return { platform, version: 'web-v39', isStandalone: !!(window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || !!navigator.standalone };
    },

    share(title, text) {
      try {
        if (window.AndroidBridge && typeof window.AndroidBridge.shareText === 'function') {
          window.AndroidBridge.shareText(title || 'YB & 悦悦', text || window.location.href);
          return true;
        }
        if (navigator.share) {
          navigator.share({ title: title || 'YB & 悦悦', text: text || '', url: window.location.href }).catch(() => {});
          return true;
        }
      } catch (e) {}
      return false;
    },

    toast: showToast
  };

  window.LoveNative = LoveNative;

  injectPolishStyles();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      updateOfflineBanner();
      if (LoveNative.isNativeApp) LoveNative.setStatusBar(true, '#FAF8F5');
    });
  } else {
    updateOfflineBanner();
    if (LoveNative.isNativeApp) LoveNative.setStatusBar(true, '#FAF8F5');
  }
  window.addEventListener('online', () => {
    updateOfflineBanner();
    showToast('网络已恢复 ✨');
  });
  window.addEventListener('offline', updateOfflineBanner);
})(window, document);
