// Voice Buffer background: toolbar icon, right-click menus, shortcut key.
// v0.3: direct input is the default path — the "start/stop dictation"
// menu item and Alt+Shift+V toggle recording in the page, and final
// results are inserted straight into the last focused field by the
// content script. The panel (insurance buffer) is still available.

async function sendOrInject(tabId, message) {
  if (!tabId) return;
  try {
    await chrome.tabs.sendMessage(tabId, message);
    return;
  } catch (e) {
    // Content script not in this tab yet; inject it, then retry once.
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
    await chrome.tabs.sendMessage(tabId, message);
  } catch (e) {
    // chrome:// and other internal pages cannot be injected.
  }
}

chrome.action.onClicked.addListener((tab) => {
  sendOrInject(tab && tab.id, { type: "voice-buffer-toggle" });
});

// Exactly ONE context-menu item, on purpose: with a single item Chrome
// shows it directly in the right-click menu instead of nesting it under
// an extension submenu. The insurance-buffer panel is NOT here — it is
// opened only from the toolbar icon (chrome.action above).
function createMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: "voice-input-toggle",
      title: "ボイス入力を開始／停止",
      contexts: ["editable", "page", "selection"]
    });
    // The toolbar icon's own right-click menu gets a clearly named
    // settings item. Chrome's built-in entry there is just "Options",
    // which does not say whose options they are; this one does.
    // (Separate "action" context, so the page menu above stays single.)
    chrome.contextMenus.create({
      id: "voice-buffer-options",
      title: "Voice Buffer の設定",
      contexts: ["action"]
    });
  });
}
chrome.runtime.onInstalled.addListener(createMenu);
chrome.runtime.onStartup.addListener(createMenu);

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "voice-input-toggle") {
    sendOrInject(tab && tab.id, { type: "voice-buffer-toggle-recording" });
  } else if (info.menuItemId === "voice-buffer-options") {
    chrome.runtime.openOptionsPage();
  }
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "voice-buffer-open-options") {
    chrome.runtime.openOptionsPage();
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "toggle-dictation") return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab) sendOrInject(tab.id, { type: "voice-buffer-toggle-recording" });
});
