// content.js
// 役割: ページをスクロールしながらbackgroundに撮影を依頼し、Canvasで縦結合してPNG化する。
// 改良点:
//   1) 本番前に一度下までスクロール(ウォームアップ)して遅延読み込みを発火＆全高さを確定 → 下切れ防止
//   2) 隠す貼り付き要素を「横に広く背が低いバー(ヘッダー/フッター等)」に限定 → サイドカラムの欠落防止
//   3) 結合キャンバス高さを実際の到達点で補正 → 末尾の取りこぼし防止
// 多重注入対策にグローバルフラグでガード。

(() => {
  if (window.__fullpageCaptureInjected) return;
  window.__fullpageCaptureInjected = true;

  const MAX_CANVAS_PX = 32000; // Chromeの実用的なCanvas上限(片辺)を超えない安全値

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === "RUN_FULLPAGE_CAPTURE") {
      run()
        .then(() => sendResponse({ ok: true }))
        .catch((e) => {
          console.error("[fullpage-capture]", e);
          sendResponse({ ok: false, error: String(e) });
        });
      return true;
    }
  });

  async function run() {
    const viewportH = window.innerHeight;
    const viewportW = document.documentElement.clientWidth;

    const originalScrollY = window.scrollY;
    const originalScrollX = window.scrollX;

    // スクロールバーと滑らかスクロールを一時無効化
    const styleEl = document.createElement("style");
    styleEl.textContent = `
      html { scroll-behavior: auto !important; }
      html::-webkit-scrollbar { display: none !important; }
      body::-webkit-scrollbar { display: none !important; }
    `;
    document.documentElement.appendChild(styleEl);

    let bars = [];
    try {
      // 1) ウォームアップ: 下まで段階スクロールして遅延読み込みを発火させ、全高さを確定
      await warmup(viewportH);

      const totalH = getTotalHeight();
      const stepYs = buildSteps(totalH, viewportH);

      // トップに戻して安定を待つ
      window.scrollTo(0, 0);
      await waitForRender(200);

      // 隠す貼り付き要素を収集(横に広く背が低いバーのみ。サイドカラムは残す)
      bars = collectStickyBars(viewportH, viewportW);

      // 2) 本番キャプチャ
      const shots = []; // { img, pageY }
      for (let i = 0; i < stepYs.length; i++) {
        window.scrollTo(0, stepYs[i]);

        // 1枚目は貼り付きバーごと撮影し、2枚目以降は隠して二重写りを防ぐ
        if (i === 1) hideEls(bars);

        await waitForRender(i === 0 ? 250 : 150);

        const actualY = window.scrollY; // クランプされる可能性に対応
        const dataUrl = await requestCapture();
        const img = await loadImage(dataUrl);
        shots.push({ img, pageY: actualY });
      }
      showEls(bars);

      // ---- Canvasで結合 ----
      const scale = shots[0].img.height / viewportH; // 実効DPR(ズーム含む)
      let canvasH = Math.round(totalH * scale);

      // 実際に到達した最下端でキャンバス高さを補正(下切れ防止)
      const lastShot = shots[shots.length - 1];
      const reach = Math.round(lastShot.pageY * scale) + lastShot.img.height;
      canvasH = Math.max(canvasH, reach);

      let clipped = false;
      if (canvasH > MAX_CANVAS_PX) {
        canvasH = MAX_CANVAS_PX;
        clipped = true;
      }

      const canvas = document.createElement("canvas");
      canvas.width = Math.round(viewportW * scale);
      canvas.height = canvasH;
      const ctx = canvas.getContext("2d");

      for (const { img, pageY } of shots) {
        const destY = Math.round(pageY * scale);
        if (destY >= canvasH) break;
        ctx.drawImage(img, 0, destY);
      }

      const resultUrl = canvas.toDataURL("image/png");

      // 結果を保存して、新しいタブで開く
      try {
        await chrome.storage.local.set({
          captureResult: resultUrl,
          captureMeta: {
            title: document.title || "",
            url: location.href,
            ts: Date.now(),
          },
        });
      } catch (e) {
        throw new Error("画像が大きすぎて保存できませんでした(" + String(e) + ")");
      }

      const res = await chrome.runtime.sendMessage({ type: "OPEN_RESULT" });
      if (!res || !res.ok) throw new Error("結果タブの表示に失敗しました");

      toast(
        clipped
          ? "新しいタブに表示しました(ページが長すぎたため約32000pxで切り詰め)"
          : "新しいタブに表示しました"
      );
    } finally {
      showEls(bars);
      styleEl.remove();
      window.scrollTo(originalScrollX, originalScrollY);
    }
  }

  // 下まで段階スクロールして遅延読み込みを発火させ、ページ高さの増加に追従して確定させる
  async function warmup(viewportH) {
    let y = 0;
    let guard = 0;
    while (guard++ < 300) {
      window.scrollTo(0, y);
      await waitForRender(120);
      const h = getTotalHeight();
      if (y + viewportH >= h) break;
      y += viewportH;
    }
    // 最下部で広告/画像の読み込みを少し待つ
    window.scrollTo(0, getTotalHeight());
    await waitForRender(250);
  }

  function getTotalHeight() {
    return Math.max(
      document.documentElement.scrollHeight,
      document.body ? document.body.scrollHeight : 0
    );
  }

  function buildSteps(totalH, viewportH) {
    const ys = [];
    const lastY = Math.max(0, totalH - viewportH);
    for (let y = 0; y < totalH; y += viewportH) {
      ys.push(Math.min(y, lastY));
    }
    if (ys.length === 0 || ys[ys.length - 1] !== lastY) ys.push(lastY);
    return [...new Set(ys.map((v) => Math.max(0, v)))];
  }

  // 隠す対象は「横に広く背が低い貼り付きバー」のみ。
  // 背の高いサイドカラム(Yahooの右トピックス等)は隠さず取り込む。
  function collectStickyBars(viewportH, viewportW) {
    const bars = [];
    const all = document.querySelectorAll("body *");
    for (const el of all) {
      const cs = getComputedStyle(el);
      if (cs.position !== "fixed" && cs.position !== "sticky") continue;
      const rect = el.getBoundingClientRect();
      const wide = rect.width >= viewportW * 0.6;
      const short = rect.height > 0 && rect.height <= viewportH * 0.5;
      if (wide && short) bars.push(el);
    }
    return bars;
  }

  function requestCapture() {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type: "CAPTURE_VISIBLE" }, (res) => {
        if (chrome.runtime.lastError)
          return reject(chrome.runtime.lastError.message);
        if (!res || !res.ok) return reject(res ? res.error : "capture failed");
        resolve(res.dataUrl);
      });
    });
  }

  function hideEls(els) {
    for (const el of els) {
      el.dataset.__fpcPrevVisibility = el.style.visibility || "";
      el.style.setProperty("visibility", "hidden", "important");
    }
  }

  function showEls(els) {
    for (const el of els) {
      el.style.visibility = el.dataset.__fpcPrevVisibility || "";
      delete el.dataset.__fpcPrevVisibility;
    }
  }

  function waitForRender(ms) {
    return new Promise((resolve) => {
      requestAnimationFrame(() => setTimeout(resolve, ms));
    });
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = src;
    });
  }

  function toast(text) {
    const el = document.createElement("div");
    el.textContent = text;
    el.style.cssText = `
      position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%);
      background: #1a1a1a; color: #fff; padding: 10px 18px; border-radius: 8px;
      font: 13px/1.4 sans-serif; z-index: 2147483647; opacity: 0;
      transition: opacity .25s;
    `;
    document.documentElement.appendChild(el);
    requestAnimationFrame(() => (el.style.opacity = "1"));
    setTimeout(() => {
      el.style.opacity = "0";
      setTimeout(() => el.remove(), 300);
    }, 3000);
  }
})();
