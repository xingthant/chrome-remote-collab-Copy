
"use strict";

chrome.action.onClicked.addListener(() => {
  const dashboardUrl = chrome.runtime.getURL("receiver.html");

  chrome.tabs.create({
    url: dashboardUrl
  });
});
