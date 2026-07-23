// options.js
// 役割: 自動保存/結果タブ表示のON/OFFをchrome.storage.syncに保存する。
// 変更は即時保存(保存ボタンなし)。

const DEFAULTS = { autoSave: true, openTab: true };

const autoSave = document.getElementById("autoSave");
const openTab = document.getElementById("openTab");
const note = document.getElementById("note");

chrome.storage.sync.get(DEFAULTS, (s) => {
  autoSave.checked = s.autoSave;
  openTab.checked = s.openTab;
  updateNote();
});

for (const el of [autoSave, openTab]) {
  el.addEventListener("change", () => {
    chrome.storage.sync.set(
      { autoSave: autoSave.checked, openTab: openTab.checked },
      updateNote
    );
  });
}

function updateNote() {
  note.textContent =
    !autoSave.checked && !openTab.checked
      ? "⚠ 両方オフの場合、撮影しても画像はどこにも出力されません"
      : "";
}
