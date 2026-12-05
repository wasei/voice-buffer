const KEY = "voiceBufferSettingsV1";
const defaults = { sessionMinutes: 0, silenceSeconds: 60, historySize: 50, clearBufferOnStop: false, pillPosition: "bottom-right", pillTheme: "red", pillOpacity: 0.95, lang: "ja-JP" };

function fill(s) {
  document.getElementById("sessionMinutes").value = s.sessionMinutes;
  document.getElementById("silenceSeconds").value = s.silenceSeconds;
  document.getElementById("historySize").value = s.historySize;
  document.getElementById("clearBufferOnStop").checked = !!s.clearBufferOnStop;
  document.getElementById("pillPosition").value = s.pillPosition;
  document.getElementById("pillTheme").value = s.pillTheme;
  document.getElementById("pillOpacity").value = String(s.pillOpacity);
  document.getElementById("lang").value = s.lang;
}
function showMsg(t) {
  const msg = document.getElementById("msg");
  msg.textContent = t;
  setTimeout(() => { msg.textContent = ""; }, 2000);
}

chrome.storage.local.get([KEY], (d) => {
  fill(Object.assign({}, defaults, d[KEY] || {}));
});

document.getElementById("save").addEventListener("click", () => {
  const num = (id) => Math.max(0, parseInt(document.getElementById(id).value, 10) || 0);
  const s = {
    sessionMinutes: num("sessionMinutes"),
    silenceSeconds: num("silenceSeconds"),
    historySize: num("historySize"),
    clearBufferOnStop: document.getElementById("clearBufferOnStop").checked,
    pillPosition: document.getElementById("pillPosition").value,
    pillTheme: document.getElementById("pillTheme").value,
    pillOpacity: parseFloat(document.getElementById("pillOpacity").value),
    lang: document.getElementById("lang").value
  };
  chrome.storage.local.set({ [KEY]: s }, () => showMsg("保存しました"));
});

document.getElementById("reset").addEventListener("click", () => {
  chrome.storage.local.remove([KEY], () => {
    fill(Object.assign({}, defaults));
    showMsg("デフォルトに戻しました");
  });
});
