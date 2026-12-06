(() => {
  // Double-injection guard, with an escape hatch: after the extension
  // is reloaded/updated, content scripts already living in open tabs
  // are orphaned (their chrome.* APIs die and chrome.runtime.id goes
  // away). If that is the case here, do NOT bail out — the background
  // re-injects this script precisely to replace the dead copy. The
  // dead copy's DOM is removed below before the new UI is built.
  if (window.__voiceBufferInjected && chrome.runtime && chrome.runtime.id) return;
  window.__voiceBufferInjected = true;
  document.querySelectorAll("[data-voice-buffer-ui]").forEach((el) => el.remove());

  const STORE_KEY = "voiceBufferHistoryV1";
  const DRAFT_KEY = "voiceBufferDraftV1";
  let lastEditable = null;
  let recognition = null;
  let running = false;
  let restartTimer = null;
  let sessionHeardSpeech = false; // any result at all in the current session
  let sessionStartedAt = 0;
  let rapidEndCount = 0;
  let recognitionActive = false; // between onstart and onend
  let resumeTimer = null;
  // Settings (options page): 0 means unlimited for both.
  const SETTINGS_KEY = "voiceBufferSettingsV1";
  let settings = { sessionMinutes: 0, silenceSeconds: 60, historySize: 50, clearBufferOnStop: false, pillPosition: "bottom-right", pillTheme: "red", pillOpacity: 0.95, lang: "ja-JP" };
  let recordingStartedAt = 0;
  let lastSpeechAt = 0;
  let watchdog = null;
  try {
    chrome.storage.local.get([SETTINGS_KEY], (d) => {
      if (d[SETTINGS_KEY]) settings = Object.assign(settings, d[SETTINGS_KEY]);
      applyPosition();
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes[SETTINGS_KEY]) {
        settings = Object.assign(settings, changes[SETTINGS_KEY].newValue || {});
        applyPosition();
      }
    });
  } catch (e) {}
  let bufferText = ""; // insurance only: segments that could NOT be inserted

  function isEditable(el) {
    if (!el || el === document.body) return false;
    if (el.isContentEditable) return true;
    if (el.tagName === "TEXTAREA") return true;
    if (el.tagName === "INPUT" && !["button","checkbox","radio","submit","file","hidden"].includes(el.type)) return true;
    return false;
  }
  document.addEventListener("focusin", (ev) => {
    const el = ev.target;
    if (isEditable(el)) {
      // Focus moved to another field: from the next final chunk on,
      // insertion simply continues into the new field. Already-inserted
      // text stays where it landed, so the split is exactly at the
      // last inserted chunk boundary.
      lastEditable = el;
    } else if (el && el !== document.body && el !== document.documentElement &&
        el.closest && el.closest("button, a, select, [role='button'], input[type='button'], input[type='submit'], input[type='checkbox'], input[type='radio']")) {
      // Focus moved to a non-field control (e.g. a Send button): stop
      // targeting the old field. Following chunks have nowhere to go,
      // so they are evacuated to the insurance buffer instead of being
      // lost — and the clipboard is never touched.
      lastEditable = null;
    }
  }, true);
  document.addEventListener("mousedown", (ev) => {
    if (isEditable(ev.target)) lastEditable = ev.target;
  }, true);

  // ---------- Start / stop sounds (Web Audio, no audio files) ----------
  let audioCtx = null;
  function beep(freq, startAt, dur) {
    const t = audioCtx.currentTime + startAt;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = "sine";
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.12, t + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(gain).connect(audioCtx.destination);
    osc.start(t); osc.stop(t + dur + 0.02);
  }
  function playSound(kind) {
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === "suspended") audioCtx.resume();
      if (kind === "start") { beep(1046, 0, 0.07); beep(1568, 0.07, 0.09); } // pi-ko, rising
      else { beep(1318, 0, 0.09); beep(880, 0.1, 0.14); }                    // pii-pon, falling
    } catch (e) { /* sound is best-effort only */ }
  }

  // ---------- Recording status pill (panel not required) ----------
  const pill = document.createElement("div");
  pill.setAttribute("data-voice-buffer-ui", "pill");
  pill.style.cssText = "position:fixed;right:12px;bottom:12px;z-index:2147483647;display:none;" +
    "background:#c0392b;color:#fff;font:12px/1.4 sans-serif;padding:5px 10px;border-radius:999px;" +
    "box-shadow:0 4px 14px rgba(0,0,0,.3);max-width:60vw;cursor:pointer;";
  pill.title = "クリックで停止";
  pill.addEventListener("click", () => toggleRecording());
  document.documentElement.appendChild(pill);

  // ---------- Panel UI (insurance buffer + history) ----------
  const host = document.createElement("div");
  host.setAttribute("data-voice-buffer-ui", "panel");
  host.style.cssText = "position:fixed;right:12px;bottom:44px;z-index:2147483647;display:none;";
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = `
    <style>
      .box{width:340px;background:#1f2430;color:#f2f4f8;border:1px solid #3a4152;border-radius:10px;
        font:13px/1.5 sans-serif;padding:10px;box-shadow:0 6px 24px rgba(0,0,0,.35)}
      .row{display:flex;gap:6px;flex-wrap:wrap;margin:6px 0}
      button{background:#2e6be6;color:#fff;border:0;border-radius:6px;padding:5px 10px;cursor:pointer}
      button.sub{background:#3a4152}
      button.rec{background:#c0392b}
      textarea{width:100%;box-sizing:border-box;height:90px;background:#12151c;color:#f2f4f8;
        border:1px solid #3a4152;border-radius:6px;padding:6px}
      .interim{color:#9fb4d8;min-height:22px;font-size:15px}
      .status{color:#8a93a5;font-size:11px}
      .hist{max-height:110px;overflow:auto;border-top:1px solid #3a4152;margin-top:6px;padding-top:6px}
      .hist div{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer;padding:2px 0}
      .hist div:hover{color:#9fb4d8}
    </style>
    <div class="box">
      <div class="row"><span><strong>Voice Buffer</strong> <span class="status" id="st">stopped</span></span><span style="flex:1"></span><button class="sub" id="opts">設定</button></div>
      <div class="status">通常は直接入力されます。ここに残るのは挿入できなかった分だけです。</div>
      <div class="interim" id="interim"></div>
      <textarea id="buf" placeholder="挿入に失敗した文だけがここに残ります。"></textarea>
      <div class="row">
        <button id="toggle"><span style="color:#c0392b">●</span> 開始</button>
        <button class="sub" id="insert">フォーカス先に挿入</button>
        <button class="sub" id="copy">コピー</button>
        <button class="sub" id="clear">クリア</button>
        <button class="sub" id="clearhist">履歴をクリア</button>
      </div>
      <div class="row">
        <span class="status">録音表示の位置</span>
        <select id="pos" style="background:#12151c;color:#f2f4f8;border:1px solid #3a4152;border-radius:6px;padding:4px">
          <option value="bottom-right">右下</option>
          <option value="top-right">右上</option>
          <option value="top-left">左上</option>
          <option value="top-center">上・中央</option>
        </select>
      </div>
      <div class="hist" id="hist"></div>
    </div>`;
  document.documentElement.appendChild(host);

  function applyPosition() {
    const pos = settings.pillPosition || "bottom-right";
    // Themes: slightly translucent so the page shows through a little,
    // with contrast kept readable. Yellow pairs with dark text (white
    // on yellow would be low contrast).
    const a = (typeof settings.pillOpacity === "number") ? settings.pillOpacity : 0.95;
    const themes = {
      red:    `background:rgba(192,57,43,${a});color:#fff;`,
      gray:   `background:rgba(62,66,74,${a});color:#fff;`,
      yellow: `background:rgba(245,197,66,${a});color:#222;`
    };
    const theme = themes[settings.pillTheme] || themes.red;
    const pillBase = "position:fixed;z-index:2147483647;" + theme +
      "font:15px/1.5 sans-serif;padding:7px 14px;border-radius:999px;" +
      "box-shadow:0 4px 14px rgba(0,0,0,.3);max-width:70vw;cursor:pointer;";
    const panelBase = "position:fixed;z-index:2147483647;";
    const showPill = pill.style.display;
    const showPanel = host.style.display;
    // Only the pill moves. The panel is always fixed at bottom-right;
    // it lifts to bottom:64px only when the pill also sits bottom-right
    // (the pill is ~40px tall, so they never overlap).
    if (pos === "top-right") {
      pill.style.cssText = pillBase + "right:12px;top:12px;";
    } else if (pos === "top-left") {
      pill.style.cssText = pillBase + "left:12px;top:12px;";
    } else if (pos === "top-center") {
      pill.style.cssText = pillBase + "left:50%;top:12px;transform:translateX(-50%);";
    } else {
      pill.style.cssText = pillBase + "right:12px;bottom:12px;";
    }
    host.style.cssText = panelBase + "right:12px;bottom:" + (pos === "bottom-right" ? "64px" : "12px") + ";";
    pill.style.display = showPill || "none";
    host.style.display = showPanel || "none";
  }
  applyPosition();

  const $ = (id) => shadow.getElementById(id);
  const bufEl = $("buf"), interimEl = $("interim"), stEl = $("st"), histEl = $("hist");
  bufEl.addEventListener("input", () => { bufferText = bufEl.value; saveDraft(); });

  // ---------- Storage ----------
  function saveDraft() { try { chrome.storage.local.set({ [DRAFT_KEY]: bufferText }); } catch (e) {} }
  function loadStore() {
    try {
      chrome.storage.local.get([STORE_KEY, DRAFT_KEY], (data) => {
        if (data[DRAFT_KEY]) { bufferText = data[DRAFT_KEY]; bufEl.value = bufferText; }
        renderHistory(data[STORE_KEY] || []);
      });
    } catch (e) {}
  }
  function pushHistory(text) {
    if (!text.trim()) return;
    try {
      chrome.storage.local.get([STORE_KEY], (data) => {
        const hist = data[STORE_KEY] || [];
        hist.unshift({ t: Date.now(), text });
        const trimmed = hist.slice(0, Math.max(0, settings.historySize || 0));
        chrome.storage.local.set({ [STORE_KEY]: trimmed }, () => renderHistory(trimmed));
      });
    } catch (e) {}
  }
  function renderHistory(hist) {
    histEl.innerHTML = "";
    hist.slice(0, 10).forEach((h) => {
      const d = document.createElement("div");
      d.textContent = h.text;
      d.title = "クリックでバッファに戻す";
      d.addEventListener("click", () => { bufferText = h.text; bufEl.value = h.text; saveDraft(); });
      histEl.appendChild(d);
    });
  }
  loadStore();

  // ---------- Direct insertion ----------
  function setNativeValue(el, value) {
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && desc.set) desc.set.call(el, value); else el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
  function targetEditable() {
    if (lastEditable && document.contains(lastEditable) && isEditable(lastEditable)) return lastEditable;
    if (isEditable(document.activeElement)) return document.activeElement;
    return null;
  }
  // Returns true when the text actually landed in a field.
  function insertText(text) {
    const el = targetEditable();
    if (!el || !text) return false;
    try {
      el.focus();
      if (el.isContentEditable) {
        const ok = document.execCommand("insertText", false, text);
        if (!ok) {
          const sel = window.getSelection();
          if (!sel || !sel.rangeCount) return false;
          sel.getRangeAt(0).insertNode(document.createTextNode(text));
          sel.collapseToEnd();
        }
        el.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      }
      if ("value" in el) {
        const start = el.selectionStart ?? el.value.length;
        const end = el.selectionEnd ?? el.value.length;
        setNativeValue(el, el.value.slice(0, start) + text + el.value.slice(end));
        try { el.selectionStart = el.selectionEnd = start + text.length; } catch (e) {}
        return true;
      }
    } catch (e) { return false; }
    return false;
  }

  $("insert").addEventListener("click", () => {
    if (bufferText && insertText(bufferText)) { bufferText = ""; bufEl.value = ""; saveDraft(); }
  });
  $("copy").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(bufferText); stEl.textContent = "copied"; }
    catch (e) { bufEl.select(); document.execCommand("copy"); }
  });
  $("clear").addEventListener("click", () => { bufferText = ""; bufEl.value = ""; saveDraft(); });
  $("clearhist").addEventListener("click", () => {
    try { chrome.storage.local.set({ [STORE_KEY]: [] }); } catch (e) {}
    renderHistory([]);
  });
  const posSel = $("pos");
  posSel.value = settings.pillPosition || "bottom-right";
  try {
    chrome.storage.local.get([SETTINGS_KEY], (d) => {
      if (d[SETTINGS_KEY] && d[SETTINGS_KEY].pillPosition) posSel.value = d[SETTINGS_KEY].pillPosition;
    });
  } catch (e) {}
  posSel.addEventListener("change", () => {
    settings.pillPosition = posSel.value;
    applyPosition();
    try {
      chrome.storage.local.get([SETTINGS_KEY], (d) => {
        const s = Object.assign({}, d[SETTINGS_KEY] || {}, { pillPosition: posSel.value });
        chrome.storage.local.set({ [SETTINGS_KEY]: s });
      });
    } catch (e) {}
  });

  // ---------- Speech recognition ----------
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  function setStatus(s) { stEl.textContent = s; }
  // Keep the background (and its right-click menu label) in sync with
  // the recording state: the menu reads 開始 while stopped and 終了
  // while recording.
  function notifyState() {
    try { chrome.runtime.sendMessage({ type: "voice-buffer-state", recording: running }); } catch (e) {}
  }
  function start() {
    if (!SR) { setStatus("SpeechRecognition not supported"); return; }
    if (recognition) { try { recognition.stop(); } catch (e) {} }
    recognition = new SR();
    sessionStartedAt = Date.now();
    recognition.onstart = () => { recognitionActive = true; };
    recognition.lang = settings.lang || "ja-JP";
    recognition.continuous = true;
    recognition.interimResults = true;
    sessionHeardSpeech = false;
    recognition.onresult = (ev) => {
      sessionHeardSpeech = true;
      lastSpeechAt = Date.now();
      let interim = "";
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const r = ev.results[i];
        if (r.isFinal) {
          const seg = r[0].transcript;
          pushHistory(seg);
          // Direct mode (default): insert straight into the focused field.
          // Only failures stay in the insurance buffer.
          if (!insertText(seg)) {
            bufferText += seg;
            bufEl.value = bufferText;
            saveDraft();
          }
        } else {
          interim += r[0].transcript;
        }
      }
      interimEl.textContent = interim;
      pill.textContent = interim ? interim : "録音中";
    };
    recognition.onerror = (ev) => {
      if (ev.error === "aborted") return; // our own stop()
      const reasons = {
        "not-allowed": "このサイトでマイクが許可されていません。アドレスバー左のアイコン→サイトの設定で、マイクを「許可」にしてください",
        "service-not-allowed": "このサイトでマイクが許可されていません。アドレスバー左のアイコン→サイトの設定で、マイクを「許可」にしてください",
        "audio-capture": "マイクが見つかりませんでした",
        "network": "音声認識サービスに接続できませんでした",
        "language-not-supported": "この言語は音声認識に対応していません"
      };
      const reason = reasons[ev.error];
      if (reason) { stop(reason); return; }
      setStatus("error: " + ev.error);
    };
    recognition.onend = () => {
      recognitionActive = false;
      if (!running) return; // manual stop or fatal error: never restart
      // While the tab is in the background (e.g. Muse is operating
      // another window), Chrome may kill recognition sessions
      // instantly. That is not a fault: do not count it toward the
      // rapid-end guard, just retry slowly. The visibility/focus
      // resume below brings it back properly when the user returns.
      if (document.hidden) {
        setStatus("待機中（タブが裏側です）");
        clearTimeout(restartTimer);
        restartTimer = setTimeout(() => { if (running) start(); }, 1500);
        return;
      }
      // Guard against an instant-end loop (recognition dying within
      // 1.5s with no speech, repeatedly) while the tab is visible:
      // stop and say so instead of reconnecting forever. Fatal causes
      // (mic blocked etc.) arrive via onerror and stop there already.
      const lived = Date.now() - sessionStartedAt;
      if (!sessionHeardSpeech && lived < 1500) {
        rapidEndCount++;
        if (rapidEndCount >= 6) {
          stop("開始してもすぐに終了してしまいます。マイクの許可や、他の音声入力との競合を確認してください");
          return;
        }
      } else {
        rapidEndCount = 0;
      }
      // Auto-reconnect: hide session timeouts / silence cut-offs.
      // The watchdog (below) enforces the configured session limit and
      // silence timeout, so here we simply reconnect.
      setStatus("restarting…");
      clearTimeout(restartTimer);
      restartTimer = setTimeout(() => { if (running) start(); }, 300);
    };
    try { recognition.start(); setStatus("listening"); }
    catch (e) { setStatus("start failed"); }
  }
  function checkLimits() {
    if (!running) return;
    const now = Date.now();
    if (settings.sessionMinutes > 0 && recordingStartedAt &&
        now - recordingStartedAt >= settings.sessionMinutes * 60000) {
      stop();
      setStatus("auto-stopped (session limit)");
    } else if (settings.silenceSeconds > 0 && lastSpeechAt &&
        now - lastSpeechAt >= settings.silenceSeconds * 1000) {
      stop();
      setStatus("auto-stopped (silence)");
    }
  }
  function stop(reason) {
    const wasRunning = running;
    running = false;
    rapidEndCount = 0;
    if (watchdog) { clearInterval(watchdog); watchdog = null; }
    $("toggle").innerHTML = '<span style="color:#c0392b">●</span> 開始';
    $("toggle").className = "";
    if (recognition) { try { recognition.stop(); } catch (e) {} }
    if (typeof reason === "string" && reason) {
      // Keep the reason visible: in the panel status, and on the pill
      // for a few seconds so it is seen even with the panel closed.
      setStatus(reason);
      pill.textContent = reason;
      pill.style.display = "block";
      setTimeout(() => { if (!running) pill.style.display = "none"; }, 6000);
    } else {
      pill.style.display = "none";
      setStatus("stopped");
    }
    if (settings.clearBufferOnStop && bufferText) {
      bufferText = ""; bufEl.value = ""; saveDraft();
    }
    if (wasRunning) playSound("stop");
    notifyState();
  }
  function toggleRecording() {
    if (running) { stop(); return; }
    running = true;
    recordingStartedAt = Date.now();
    lastSpeechAt = Date.now();
    if (watchdog) clearInterval(watchdog);
    watchdog = setInterval(checkLimits, 2000);
    pill.style.display = "block";
    pill.textContent = "録音中";
    $("toggle").innerHTML = "■ 停止";
    $("toggle").className = "rec";
    playSound("start");
    start();
    notifyState();
  }
  $("toggle").addEventListener("click", toggleRecording);
  $("opts").addEventListener("click", () => {
    try { chrome.runtime.sendMessage({ type: "voice-buffer-open-options" }); } catch (e) {}
  });

  // Resume when the user comes back to this tab/window. If Chrome
  // dropped the recognition session while we were in the background,
  // restart it so dictation simply continues (the user never pressed
  // stop, so from their side it must not look "dead").
  function tryResume() {
    if (!running || recognitionActive) return;
    clearTimeout(resumeTimer);
    resumeTimer = setTimeout(() => {
      if (running && !recognitionActive) { setStatus("listening"); start(); }
    }, 400);
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden) tryResume(); });
  window.addEventListener("focus", tryResume);

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === "voice-buffer-toggle") {
      host.style.display = host.style.display === "none" ? "block" : "none";
    } else if (msg.type === "voice-buffer-toggle-recording") {
      toggleRecording();
    }
  });
  notifyState(); // announce the fresh (stopped) state for this tab
})();
