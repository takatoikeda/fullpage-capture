// result.js
// 役割: storage.localに保存された結合画像を表示し、
// クリップボードへのコピー(ボタン)、実寸/フィット切替、PNG保存リンクを提供する。

const titleEl = document.getElementById("title");
const imgEl = document.getElementById("shot");
const copyBtn = document.getElementById("copy");
const zoomBtn = document.getElementById("zoom");
const dlLink = document.getElementById("download");
const emptyEl = document.getElementById("empty");
const mainEl = document.getElementById("main");
const hintEl = document.getElementById("hint");

let actualSize = false;

init();

async function init() {
  let data;
  try {
    data = await chrome.storage.local.get(["captureResult", "captureMeta"]);
  } catch (e) {
    showEmpty();
    return;
  }

  const dataUrl = data.captureResult;
  if (!dataUrl) {
    showEmpty();
    return;
  }

  imgEl.src = dataUrl;

  const meta = data.captureMeta || {};
  if (meta.title) {
    titleEl.textContent = meta.title;
    document.title = meta.title + " - キャプチャ結果";
  }

  // 撮影解像度をヒントに表示(高解像度で撮れていることが分かるように)
  imgEl.addEventListener("load", () => {
    hintEl.textContent =
      `実サイズ ${imgEl.naturalWidth}×${imgEl.naturalHeight}px ／ ` +
      `画像を右クリック →「画像をコピー」でもコピーできます`;
  });

  dlLink.href = dataUrl;
  dlLink.download = buildFilename(meta.title);

  copyBtn.addEventListener("click", () => copyToClipboard(dataUrl));
  zoomBtn.addEventListener("click", toggleZoom);
}

function toggleZoom() {
  actualSize = !actualSize;
  imgEl.classList.toggle("actual", actualSize);
  mainEl.classList.toggle("actual", actualSize);
  zoomBtn.textContent = actualSize ? "画面に合わせる" : "実寸表示";
}

async function copyToClipboard(dataUrl) {
  try {
    const blob = await (await fetch(dataUrl)).blob();
    await navigator.clipboard.write([
      new ClipboardItem({ [blob.type]: blob }),
    ]);
    flash("コピーしました ✓");
  } catch (e) {
    console.error("[fullpage-capture] copy failed", e);
    flash("コピー失敗（右クリックでお試しを）", true);
  }
}

function flash(text, isError) {
  copyBtn.textContent = text;
  copyBtn.disabled = true;
  if (!isError) copyBtn.classList.add("copied");
  setTimeout(() => {
    copyBtn.textContent = "クリップボードにコピー";
    copyBtn.classList.remove("copied");
    copyBtn.disabled = false;
  }, 1600);
}

function showEmpty() {
  mainEl.hidden = true;
  if (hintEl) hintEl.hidden = true;
  copyBtn.disabled = true;
  zoomBtn.disabled = true;
  dlLink.style.display = "none";
  emptyEl.hidden = false;
}

function buildFilename(title) {
  const t = (title || "page").replace(/[\\/:*?"<>|]/g, "_").slice(0, 60);
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(
    d.getDate()
  )}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `fullpage_${t}_${stamp}.png`;
}
