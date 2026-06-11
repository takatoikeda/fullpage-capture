const btn = document.getElementById("capture");
const status = document.getElementById("status");

btn.addEventListener("click", async () => {
  btn.disabled = true;
  status.textContent = "キャプチャ中… ページが自動スクロールします";

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  if (!tab || /^(chrome|edge|about|chrome-extension):/.test(tab.url || "")) {
    status.textContent = "このページではキャプチャできません";
    btn.disabled = false;
    return;
  }

  chrome.runtime.sendMessage({ type: "START_CAPTURE", tabId: tab.id }, (res) => {
    if (chrome.runtime.lastError || !res || !res.ok) {
      status.textContent =
        "失敗: " +
        (chrome.runtime.lastError
          ? chrome.runtime.lastError.message
          : res && res.error);
    } else {
      status.textContent = "完了。新しいタブに画像を表示しました";
    }
    btn.disabled = false;
  });
});
