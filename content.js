// content.js
// 役割: ページ全体キャプチャのオーケストレーション。
// 方式:
//   1) まずCDP(デバッガ)による一発レンダリング撮影をbackgroundに依頼
//      → 貼り付き要素(ヘッダー/フッター/サイドバー)の二重写りが原理的に起きない
//   2) CDPが使えない場合(DevToolsが開いている等)は、
//      スクロールしながら撮影してCanvasで縦結合する従来方式にフォールバック
// 事前にウォームアップスクロールで遅延読み込みを発火させる。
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

    try {
      // ウォームアップ: 下まで段階スクロールして遅延読み込みを発火させ、全高さを確定
      await warmup(viewportH);
      window.scrollTo(0, 0);
      await waitForRender(200);

      // 1) CDPによる一発レンダリング撮影(推奨経路)
      let resultUrl = null;
      let clipped = false;
      try {
        const res = await chrome.runtime.sendMessage({ type: "CAPTURE_FULL" });
        if (res && res.ok) {
          resultUrl = res.dataUrl;
          clipped = !!res.clipped;
        } else {
          console.warn(
            "[fullpage-capture] CDP撮影に失敗。スクロール合成にフォールバック:",
            res && res.error
          );
        }
      } catch (e) {
        console.warn(
          "[fullpage-capture] CDP撮影に失敗。スクロール合成にフォールバック:",
          e
        );
      }

      // 2) フォールバック: スクロール合成
      if (!resultUrl) {
        const st = await stitchCapture(viewportH, viewportW);
        resultUrl = st.resultUrl;
        clipped = st.clipped;
      }

      // 結果をstorageへ保存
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

      // オプション設定に従って自動保存・結果タブ表示を行う
      const settings = await getSettings();

      let saved = false;
      if (settings.autoSave) {
        try {
          const sres = await chrome.runtime.sendMessage({ type: "SAVE_RESULT" });
          saved = !!(sres && sres.ok);
        } catch (_) {}
      }

      if (settings.openTab) {
        const res = await chrome.runtime.sendMessage({ type: "OPEN_RESULT" });
        if (!res || !res.ok) throw new Error("結果タブの表示に失敗しました");
      }

      const parts = [];
      if (settings.autoSave) {
        parts.push(
          saved ? "ダウンロード\\Screenshots に保存しました" : "自動保存に失敗しました"
        );
      }
      if (settings.openTab) parts.push("新しいタブに表示しました");
      let message = parts.length
        ? parts.join("。")
        : "キャプチャ完了(保存・タブ表示はオプションでオフ)";
      if (clipped) message += "(ページが長すぎたため途中で切り詰め)";
      toast(message);
    } finally {
      styleEl.remove();
      window.scrollTo(originalScrollX, originalScrollY);
    }
  }

  // ---- フォールバック: スクロールしながら撮影してCanvasで縦結合 ----
  async function stitchCapture(viewportH, viewportW) {
    let topGroup = null;
    let bottomGroup = null;
    try {
      const totalH = getTotalHeight();
      const stepYs = buildSteps(totalH, viewportH);

      // スクロールしても画面上の位置が変わらない貼り付き要素を実測で検出し、
      // 上バー(ヘッダー/サイドバー)と下バー(フッター)に分類。
      // SPAは再描画で要素を作り直すことがあるため、要素参照に加えて
      // CSSセレクタでも隠せるようグループ化する。
      const { topBars, bottomBars } = await collectStuckEls(viewportH, stepYs);
      topGroup = makeGroup(topBars);
      bottomGroup = makeGroup(bottomBars);

      // 上バーは1枚目のみ写し、下バーは最後の1枚のみ写す。
      // (下バーは常にビューポート下端に写るため、1枚目に含めると
      //  結合画像の中間に焼き込まれ、裏のコンテンツも欠落する)
      const shots = []; // { img, pageY }
      const lastIndex = stepYs.length - 1;
      for (let i = 0; i < stepYs.length; i++) {
        window.scrollTo(0, stepYs[i]);

        if (lastIndex > 0) {
          if (i === 0) hideGroup(bottomGroup); // 1枚目: フッターを隠す
          if (i >= 1) hideGroup(topGroup); // 2枚目以降: ヘッダー等も隠す(再描画対策で毎回適用)
          if (i === lastIndex) showGroup(bottomGroup); // 最後: フッターを写す
        }

        await waitForRender(i === 0 ? 250 : 150);

        const actualY = window.scrollY; // クランプされる可能性に対応
        const dataUrl = await requestCapture();
        const img = await loadImage(dataUrl);
        shots.push({ img, pageY: actualY });
      }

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

      return { resultUrl: canvas.toDataURL("image/png"), clipped };
    } finally {
      showGroup(topGroup);
      showGroup(bottomGroup);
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

  // fixed/sticky候補を集め、実際に1画面分スクロールして
  // 「ページと一緒に動かなかった要素」だけを貼り付き要素として検出する。
  // ビューポート下端に接しているバーは下バー(フッター)、それ以外は上バーとして分類。
  async function collectStuckEls(viewportH, stepYs) {
    const topBars = [];
    const bottomBars = [];
    const probeY = stepYs.length > 1 ? stepYs[1] : 0;
    if (probeY <= 0) return { topBars, bottomBars }; // 1画面に収まるページは対象外

    // 現在(スクロール位置0)の候補と位置を記録
    const candidates = [];
    for (const el of deepQueryAll()) {
      const cs = getComputedStyle(el);
      if (cs.position !== "fixed" && cs.position !== "sticky") continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      candidates.push({ el, top: rect.top });
    }

    // 1画面分スクロールして、各候補がページと一緒に動いたか実測
    window.scrollTo(0, probeY);
    await waitForRender(150);
    const scrolled = window.scrollY;

    for (const c of candidates) {
      const r = c.el.getBoundingClientRect();
      // ページと一緒にスクロール量ぶん動いた要素は通常コンテンツなので対象外
      const movedWithPage = Math.abs(c.top - r.top - scrolled) < 4;
      if (scrolled <= 4 || movedWithPage) continue;
      if (r.bottom >= viewportH - 2 && r.top >= viewportH * 0.3) {
        bottomBars.push(c.el);
      } else {
        topBars.push(c.el);
      }
    }

    window.scrollTo(0, 0);
    await waitForRender(150);
    return { topBars, bottomBars };
  }

  // シャドウDOM内も含めて全要素を列挙する
  function deepQueryAll() {
    const out = [];
    const stack = [document.body];
    while (stack.length) {
      const node = stack.pop();
      if (!node) continue;
      if (node.shadowRoot) stack.push(...node.shadowRoot.children);
      for (const child of node.children) {
        out.push(child);
        stack.push(child);
      }
    }
    return out;
  }

  // 貼り付き要素群を「要素参照 + CSSセレクタ + 専用styleタグ」のグループにまとめる。
  // SPAが要素を作り直しても、同じ位置に生成された要素はセレクタで隠せる。
  function makeGroup(els) {
    const selectors = [];
    for (const el of els) {
      const sel = cssPath(el);
      if (sel) selectors.push(sel);
    }
    return { els, selectors, styleEl: null };
  }

  function hideGroup(g) {
    if (!g) return;
    hideEls(g.els);
    if (g.selectors.length && !g.styleEl) {
      g.styleEl = document.createElement("style");
      g.styleEl.textContent =
        g.selectors.join(",\n") + " { visibility: hidden !important; }";
    }
    if (g.styleEl && !g.styleEl.isConnected) {
      document.documentElement.appendChild(g.styleEl);
    }
  }

  function showGroup(g) {
    if (!g) return;
    showEls(g.els);
    if (g.styleEl) g.styleEl.remove();
  }

  // bodyから要素までのCSSセレクタを生成する(id優先、なければnth-childで辿る)。
  // シャドウDOM内などdocumentから辿れない場合はnullを返す。
  function cssPath(el) {
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== document.body) {
      if (node.id) {
        parts.unshift("#" + CSS.escape(node.id));
        return parts.join(" > ");
      }
      const parent = node.parentElement;
      if (!parent) return null;
      const idx = Array.prototype.indexOf.call(parent.children, node) + 1;
      parts.unshift(node.tagName.toLowerCase() + ":nth-child(" + idx + ")");
      node = parent;
    }
    if (node !== document.body) return null;
    return "body > " + parts.join(" > ");
  }

  function getSettings() {
    return new Promise((resolve) => {
      chrome.storage.sync.get({ autoSave: true, openTab: true }, resolve);
    });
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
      // 繰り返し適用しても元のvisibilityを上書き保存しないようにガード
      if (el.dataset.__fpcPrevVisibility === undefined) {
        el.dataset.__fpcPrevVisibility = el.style.visibility || "";
      }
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
