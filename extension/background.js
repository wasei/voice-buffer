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
//
// The item's label toggles with the recording state of the tab the menu
// is used in: 開始 while stopped, 終了 while recording. The symbol in
// the title (● / ■, matching the panel button) is a workaround: Chrome
// always draws the extension's fixed manifest icon next to the item
// and offers no API to change that icon per state. The menu itself
// is global (one item for the whole browser), so the background tracks
// the state per tab and rewrites the title when the active tab changes,
// when a tab reports a state change, and when the menu is shown.
const tabRecording = new Map();
let menuTabId = null; // tab whose state the label currently reflects

function refreshMenuTitle() {
  if (menuTabId == null) return;
  const recording = tabRecording.get(menuTabId) === true;
  chrome.contextMenus.update(
    "voice-input-toggle",
    { title: recording ? "■ ボイス入力を終了" : "● ボイス入力を開始" },
    () => { void chrome.runtime.lastError; }
  );
  if (chrome.contextMenus.refresh) {
    try { chrome.contextMenus.refresh(); } catch (e) {}
  }
}

async function syncToActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab) { menuTabId = tab.id; refreshMenuTitle(); }
  } catch (e) {}
}

// The toolbar icon mirrors the state per tab: blue mic while stopped,
// red mic while recording, so the state is visible without any menu.
const ICON_BLUE = { 16: "icons/icon16.png", 32: "icons/icon32.png", 48: "icons/icon48.png", 128: "icons/icon128.png" };
const ICON_RED = { 16: "icons/icon-red16.png", 32: "icons/icon-red32.png", 48: "icons/icon-red48.png", 128: "icons/icon-red128.png" };
function refreshTabIcon(tabId) {
  const recording = tabRecording.get(tabId) === true;
  try {
    chrome.action.setIcon({ tabId, path: recording ? ICON_RED : ICON_BLUE },
      () => { void chrome.runtime.lastError; });
  } catch (e) {}
}

function createMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: "voice-input-toggle",
      title: "● ボイス入力を開始",
      contexts: ["editable", "page", "selection"]
    });
    // Note: no custom settings item here. Chrome adds its own "Options"
    // entry to the toolbar icon's menu and it cannot be renamed; a
    // second, clearer-named item that opens the same page just looks
    // duplicated, so the built-in one alone is kept. (The panel still
    // has its own 設定 button.)
  });
}
chrome.runtime.onInstalled.addListener(createMenu);
chrome.runtime.onStartup.addListener(createMenu);

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "voice-input-toggle") {
    sendOrInject(tab && tab.id, { type: "voice-buffer-toggle-recording" });
  }
});

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg && msg.type === "voice-buffer-open-options") {
    chrome.runtime.openOptionsPage();
  } else if (msg && msg.type === "voice-buffer-state" && sender && sender.tab) {
    tabRecording.set(sender.tab.id, msg.recording === true);
    refreshTabIcon(sender.tab.id);
    // Only the tab in front decides the label; other tabs' changes are
    // picked up when they become active or when the menu is shown.
    if (sender.tab.id === menuTabId) refreshMenuTitle();
    else syncToActiveTab();
  }
});

chrome.tabs.onActivated.addListener((info) => {
  menuTabId = info.tabId;
  refreshMenuTitle();
});
chrome.tabs.onRemoved.addListener((tabId) => { tabRecording.delete(tabId); });
if (chrome.contextMenus.onShown) {
  chrome.contextMenus.onShown.addListener((info, tab) => {
    if (tab && tab.id != null) { menuTabId = tab.id; refreshMenuTitle(); }
  });
}

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "toggle-dictation") return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab) sendOrInject(tab.id, { type: "voice-buffer-toggle-recording" });
});
