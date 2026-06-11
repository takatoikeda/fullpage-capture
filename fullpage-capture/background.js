// background.js (service worker)
// 役割: アイコンクリックでキャプチャを起動し、コンテンツスクリプトを注入、
// captureVisibleTab(レート制限あり)を代行し、完成画像を結果タブで開く。

const CAPTURE_INTERVAL_MS = 600; // captureVisibleTabは約2回/秒の制限があるため余裕を持たせる
let lastCaptureAt = 0;

// ツールバーのアイコンをクリックしたら即キャプチャ開始
chrome.action.onClicked.addListener((tab) => {
  runFromClick(tab);
});

async function runFromClick(tab) {
  const url = (tab && tab.url) || "";
  // chrome:// や拡張ページなどコンテンツスクリプトを注入できないページは対象外
  if (!tab || !tab.id || /^(chrome|edge|about|chrome-extension):/.test(url)) {
    showBadge("×", "#d13438", 2500);
    return;
  }

  showBadge("…", "#2f6fed"); // 実行中表示(完了でクリア)
  try {
    await startCapture(tab.id);
    chrome.action.setBadgeText({ text: "" });
  } catch (e) {
    console.error("[fullpage-capture]", e);
    showBadge("!", "#d13438", 2500);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "CAPTURE_VISIBLE") {
    // コンテンツスクリプトからの「今の表示領域を撮って」要求
    captureWithRateLimit(sender.tab.windowId)
      .then((dataUrl) => sendResponse({ ok: true, dataUrl }))
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }

  if (msg.type === "OPEN_RESULT") {
    // 結合済み画像はcontent.jsがstorage.localへ保存済み。結果ページを新規タブで開く。
    chrome.tabs.create({ url: chrome.runtime.getURL("result.html") }, () => {
      sendResponse({ ok: !chrome.runtime.lastError });
    });
    return true;
  }
});

async function startCapture(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["content.js"],
  });
  await chrome.tabs.sendMessage(tabId, { type: "RUN_FULLPAGE_CAPTURE" });
}

async function captureWithRateLimit(windowId) {
  const now = Date.now();
  const wait = Math.max(0, lastCaptureAt + CAPTURE_INTERVAL_MS - now);
  if (wait > 0) await sleep(wait);

  // レート制限(約2回/秒)に当たるとショットが欠落するため、数回リトライする
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      lastCaptureAt = Date.now();
      return await chrome.tabs.captureVisibleTab(windowId, { format: "png" });
    } catch (e) {
      lastErr = e;
      await sleep(CAPTURE_INTERVAL_MS);
    }
  }
  throw lastErr;
}

function showBadge(text, color, clearAfter) {
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color });
  if (clearAfter) {
    setTimeout(() => chrome.action.setBadgeText({ text: "" }), clearAfter);
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
