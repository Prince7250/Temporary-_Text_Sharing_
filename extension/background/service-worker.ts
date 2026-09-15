chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: "share-with-pastedrop",
    title: "Share with PasteDrop",
    contexts: ["selection"]
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "share-with-pastedrop" && tab?.id) {
    chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => window.getSelection()?.toString() || ""
    }).then((results) => {
      const text = results[0]?.result || info.selectionText || "";
      chrome.storage.session.set({ pendingPasteText: text }).then(() => {
        chrome.windows.create({
          url: "extension/popup/index.html",
          type: "popup",
          width: 400,
          height: 600
        });
      });
    });
  }
});
