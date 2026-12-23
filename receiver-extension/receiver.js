
"use strict";

/*
 * Chrome Remote Collaboration Receiver
 * - WebSocket signaling
 * - WebRTC screen sharing
 * - Consent-based remote clicking
 * - Allowlisted-origin and selected-tab validation
 */

const SERVER_URL = "ws://127.0.0.1:3000/ws";
const ALLOWED_ORIGINS = new Set([
  "https://adm.johcvy.cc",
  "https://admin888.mx536.com"
]);

const $ = (id) => document.getElementById(id);

const statusEl = $("status");
const codeEl = $("sessionCode");
const requestEl = $("requestStatus");
const sharingStatusEl = $("sharing-status");
const remoteStatusEl = $("remote-control-status");
const tabSelect = $("targetTab");
const preview = $("local-preview");
const logEl = $("activityLog");

let socket = null;
let sessionCode = null;
let requestPending = false;
let sessionApproved = false;

let peer = null;
let dataChannel = null;
let screenStream = null;

let remoteControlEnabled = false;
let selectedTabId = null;
let makingOffer = false;
let pendingIce = [];

console.log("=== Receiver Extension Diagnostics ===");
console.log("Dashboard URL:", location.href);
console.log("Extension ID:", chrome?.runtime?.id);
console.log("Tabs API:", typeof chrome?.tabs);
console.log("Scripting API:", typeof chrome?.scripting);
console.log("Manifest permissions:", chrome?.runtime?.getManifest()?.permissions);
console.log("Manifest host permissions:", chrome?.runtime?.getManifest()?.host_permissions);

function log(message) {
  const line = `[${new Date().toLocaleTimeString()}] ${message}`;
  console.log(line);

  if (logEl) {
    logEl.textContent += line + "\n";
    logEl.scrollTop = logEl.scrollHeight;
  }
}

function setStatus(message) {
  if (statusEl) statusEl.textContent = message;
}

function sendSocket(message) {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    log("Cannot send: server is disconnected.");
    return false;
  }

  socket.send(JSON.stringify(message));
  return true;
}

function sendSignal(type, fields = {}) {
  if (!sessionApproved) {
    log("Signaling blocked: session has not been approved.");
    return false;
  }

  return sendSocket({ type, ...fields });
}

function sendControlStatus() {
  if (dataChannel?.readyState === "open") {
    dataChannel.send(JSON.stringify({
      type: "remote-control-status",
      enabled: remoteControlEnabled
    }));
  }
}

async function hasTargetHostPermission(origin) {
  if (!ALLOWED_ORIGINS.has(origin)) return false;

  return chrome.permissions.contains({
    origins: [`${origin}/*`]
  });
}

function isAllowedOrigin(origin) {
  return ALLOWED_ORIGINS.has(origin);
}

function isAllowedTargetTab(tab) {
  if (!tab?.url) return false;

  try {
    return isAllowedOrigin(new URL(tab.url).origin);
  } catch {
    return false;
  }
}

const REMOTE_KEY_NAMES = new Set([
  "Backspace", "Delete", "Enter", "Tab", "ArrowLeft", "ArrowRight",
  "ArrowUp", "ArrowDown", "Home", "End", "Escape"
]);

function isNormalizedPoint(x, y) {
  return (
    typeof x === "number" &&
    typeof y === "number" &&
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    x >= 0 && x <= 1 &&
    y >= 0 && y <= 1
  );
}

function updateButtons() {
  const connected = socket?.readyState === WebSocket.OPEN;
  const active = Boolean(sessionCode);

  const peerReady = Boolean(
    sessionApproved &&
    peer &&
    peer.connectionState !== "closed" &&
    peer.connectionState !== "failed"
  );

  if ($("connectButton")) {
    $("connectButton").disabled = connected;
  }

  if ($("createButton")) {
    $("createButton").disabled = !connected || active;
  }

  if ($("endButton")) {
    $("endButton").disabled = !active;
  }

  if ($("approveButton")) {
    $("approveButton").disabled = !connected || !requestPending;
  }

  if ($("rejectButton")) {
    $("rejectButton").disabled = !connected || !requestPending;
  }

  if ($("start-sharing")) {
    $("start-sharing").disabled = !peerReady || Boolean(screenStream);
  }

  if ($("stop-sharing")) {
    $("stop-sharing").disabled = !screenStream;
  }

  if ($("enableRemoteControlButton")) {
    $("enableRemoteControlButton").disabled =
      !peerReady ||
      dataChannel?.readyState !== "open" ||
      !Number.isInteger(selectedTabId) ||
      remoteControlEnabled;
  }

  if ($("stopRemoteControlButton")) {
    $("stopRemoteControlButton").disabled = !remoteControlEnabled;
  }
}

function connectServer() {
  if (
    socket &&
    (
      socket.readyState === WebSocket.OPEN ||
      socket.readyState === WebSocket.CONNECTING
    )
  ) {
    return;
  }

  socket = new WebSocket(SERVER_URL);
  setStatus("Connecting…");

  socket.addEventListener("open", () => {
    setStatus("Connected to collaboration server.");
    log("WebSocket connection established.");
    updateButtons();
  });

  socket.addEventListener("message", async (event) => {
    let message;

    try {
      message = JSON.parse(event.data);
    } catch {
      log("Ignored malformed server message.");
      return;
    }

    await handleServerMessage(message);
  });

  socket.addEventListener("close", () => {
    setStatus("Disconnected from collaboration server.");
    log("WebSocket connection closed.");
    cleanupSession(true);
    updateButtons();
  });

  socket.addEventListener("error", () => {
    setStatus("WebSocket error. Check that the server is running.");
    log("WebSocket error.");
  });
}

async function handleServerMessage(message) {
  log(`Server event: ${message.type || "unknown"}`);

  switch (message.type) {
    case "session-created": {
      sessionCode = String(message.code || "");
      codeEl.textContent = sessionCode || "—";
      log(`Session created: ${sessionCode || "(missing code)"}`);
      break;
    }

    case "control-request":
    case "join-request": {
      requestPending = true;

      requestEl.textContent =
        "A sender wants to join. Approve only if you recognize the sender.";

      break;
    }

    case "approval-recorded": {
      requestPending = false;
      sessionApproved = true;
      requestEl.textContent = "Sender approved.";

      createPeer();
      await startInitialOffer();

      log("Session approval recorded.");
      break;
    }

    case "request-approved":
      // Normally delivered to the sender, not the receiver.
      break;

    case "session-ended":
      cleanupSession(true);
      log("Session ended by server.");
      break;

    case "webrtc-offer":
      await handleOffer(message.description);
      break;

    case "webrtc-answer":
      await handleAnswer(message.description);
      break;

    case "webrtc-ice":
      await handleIce(message.candidate);
      break;

    case "error":
      log(`Server error: ${message.message || "Unknown error"}`);
      break;

    default:
      log(`Unhandled server message: ${message.type}`);
  }

  updateButtons();
}

function createSession() {
  if (sendSocket({ type: "create-session" })) {
    log("Requested a new session.");
  }
}

function approveRequest() {
  if (!requestPending || !sessionCode) {
    log("No pending request or session code.");
    return;
  }

  if (sendSocket({
    type: "approve-request",
    code: sessionCode
  })) {
    log("Approval submitted.");
  }
}

function rejectRequest() {
  if (!requestPending || !sessionCode) return;

  sendSocket({
    type: "reject-request",
    code: sessionCode
  });

  requestPending = false;
  requestEl.textContent = "Request rejected.";

  updateButtons();
}

function createPeer() {
  if (peer) return;

  const activePeer = new RTCPeerConnection({
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" }
    ]
  });
  peer = activePeer;

  activePeer.onicecandidate = (event) => {
    if (event.candidate && peer === activePeer && sessionApproved) {
      sendSignal("webrtc-ice", {
        candidate: event.candidate
      });
    }
  };

  activePeer.onconnectionstatechange = () => {
    if (peer !== activePeer) return;
    log(`WebRTC state: ${activePeer.connectionState}`);

    if (
      activePeer.connectionState === "failed" ||
      activePeer.connectionState === "closed"
    ) {
      disableRemoteControl("Remote clicking stopped: WebRTC disconnected.");
    }

    updateButtons();
  };

  activePeer.addTransceiver("video", { direction: "sendonly" });
  setupDataChannel(activePeer.createDataChannel("collaboration-test"));
}

function setupDataChannel(channel) {
  if (dataChannel && dataChannel !== channel) {
    dataChannel.close();
  }

  dataChannel = channel;

  channel.onopen = () => {
    if (dataChannel !== channel) return;
    log("WebRTC data channel connected.");
    sendControlStatus();
    updateButtons();
  };

  channel.onmessage = async (event) => {
    if (dataChannel === channel) {
      await handleDataChannelMessage(event.data);
    }
  };

  channel.onclose = () => {
    if (dataChannel !== channel) return;
    log("WebRTC data channel closed.");
    disableRemoteControl("Remote clicking stopped: data channel closed.");
    updateButtons();
  };

  channel.onerror = () => {
    if (dataChannel === channel) log("WebRTC data channel error.");
  };

  updateButtons();
}

async function startInitialOffer() {
  const activePeer = peer;
  if (
    !sessionApproved ||
    !activePeer ||
    makingOffer ||
    activePeer.signalingState !== "stable"
  ) {
    return;
  }

  makingOffer = true;

  try {
    const offer = await activePeer.createOffer();
    if (peer !== activePeer || !sessionApproved) return;

    await activePeer.setLocalDescription(offer);
    if (peer !== activePeer || !sessionApproved) return;

    if (activePeer.signalingState !== "have-local-offer") {
      throw new Error(`Unexpected signaling state: ${activePeer.signalingState}`);
    }

    sendSignal("webrtc-offer", {
      description: activePeer.localDescription
    });
    log("Initial WebRTC offer sent.");
  } catch (error) {
    log(`Initial offer failed: ${error.message}`);
  } finally {
    makingOffer = false;
  }
}

async function handleOffer(description) {
  if (description?.type === "offer") {
    log("Ignored unexpected offer: the receiver is the sole offerer.");
  }
}

async function handleAnswer(description) {
  const activePeer = peer;
  if (
    !sessionApproved ||
    !activePeer ||
    description?.type !== "answer" ||
    activePeer.signalingState !== "have-local-offer"
  ) {
    log("Ignored answer without a matching local offer.");
    return;
  }

  try {
    await activePeer.setRemoteDescription(description);
    if (peer !== activePeer || !sessionApproved) return;
    await flushPendingIce();
  } catch (error) {
    log(`Answer handling failed: ${error.message}`);
  }
}

async function handleIce(candidate) {
  if (!sessionApproved || !peer || candidate === undefined) return;

  if (!peer.remoteDescription) {
    pendingIce.push(candidate);
    return;
  }

  try {
    await peer.addIceCandidate(candidate);
  } catch (error) {
    log(`ICE candidate failed: ${error.message}`);
  }
}

async function flushPendingIce() {
  const activePeer = peer;
  if (!activePeer?.remoteDescription) return;

  const queued = pendingIce;
  pendingIce = [];

  for (const candidate of queued) {
    if (peer !== activePeer || !sessionApproved) return;

    try {
      await activePeer.addIceCandidate(candidate);
    } catch (error) {
      log(`Queued ICE candidate failed: ${error.message}`);
    }
  }
}

async function startScreenSharing() {
  if (!sessionApproved || !peer) {
    log("Approve a session before sharing.");
    return;
  }

  try {
    screenStream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: false
    });

    const videoTrack = screenStream.getVideoTracks()[0];
    const trackSettings = videoTrack?.getSettings() || {};
    log(`Capture video track settings: ${JSON.stringify({
      displaySurface: trackSettings.displaySurface,
      width: trackSettings.width,
      height: trackSettings.height,
      aspectRatio: trackSettings.aspectRatio
    })}`);

    preview.srcObject = screenStream;

    const videoTransceiver = peer.getTransceivers().find(
      (transceiver) => transceiver.receiver.track.kind === "video"
    );
    const videoSender = videoTransceiver?.sender;

    if (!videoSender || !videoTrack) {
      throw new Error("The negotiated video sender is unavailable.");
    }

    await videoSender.replaceTrack(videoTrack);

    if (videoTrack) {
      videoTrack.addEventListener("ended", stopScreenSharing, {
        once: true
      });
    }

    sharingStatusEl.textContent = "Screen sharing is active.";
    log("Screen sharing started.");
  } catch (error) {
    if (screenStream) {
      for (const track of screenStream.getTracks()) {
        track.stop();
      }
    }

    screenStream = null;
    if (preview) preview.srcObject = null;

    sharingStatusEl.textContent = "Screen sharing is off.";
    log(`Screen sharing failed: ${error.message}`);
  }

  updateButtons();
}

function stopScreenSharing() {
  const oldStream = screenStream;
  screenStream = null;

  if (oldStream) {
    for (const track of oldStream.getTracks()) {
      track.stop();
    }
  }

  if (peer) {
    const videoTransceiver = peer.getTransceivers().find(
      (transceiver) => transceiver.receiver.track.kind === "video"
    );
    if (videoTransceiver) {
      videoTransceiver.sender.replaceTrack(null).catch((error) => {
        log(`Could not stop sending screen video: ${error.message}`);
      });
    }
  }

  if (preview) preview.srcObject = null;

  if (sharingStatusEl) {
    sharingStatusEl.textContent = "Screen sharing is off.";
  }

  log("Screen sharing stopped.");
  updateButtons();
}

async function handleDataChannelMessage(raw) {
  let message;

  try {
    message = JSON.parse(raw);
  } catch {
    log("Ignored non-JSON data-channel message.");
    return;
  }

  if (!message || typeof message !== "object" || Array.isArray(message)) {
    log("Ignored malformed data-channel message.");
    return;
  }

  if (!["remote-click", "remote-scroll", "remote-key"].includes(message.type)) return;

  if (
    !sessionApproved ||
    !remoteControlEnabled ||
    !Number.isInteger(selectedTabId) ||
    dataChannel?.readyState !== "open"
  ) {
    const reason = !sessionApproved
      ? "receiver approval is not active"
      : !remoteControlEnabled
        ? "remote clicking is disabled"
        : !Number.isInteger(selectedTabId)
          ? "no authorized target tab is selected"
          : "the data channel is not open";
    log(`Remote ${message.type.replace("remote-", "")} blocked: ${reason}.`);
    return;
  }

  if (message.type === "remote-click") {
    if (!isNormalizedPoint(message.x, message.y)) {
      log("Remote click blocked: invalid coordinates.");
      return;
    }
    log("Remote click command received.");
  } else if (message.type === "remote-scroll") {
    if (
      !isNormalizedPoint(message.x, message.y) ||
      !Number.isFinite(message.deltaX) ||
      !Number.isFinite(message.deltaY) ||
      Math.abs(message.deltaX) > 1.5 ||
      Math.abs(message.deltaY) > 1.5 ||
      (message.deltaX === 0 && message.deltaY === 0)
    ) {
      log("Remote scroll blocked: invalid coordinates or excessive deltas.");
      return;
    }
    log("Remote scroll command received.");
  } else {
    const validKey =
      typeof message.key === "string" &&
      message.key.length > 0 &&
      message.key.length <= 8 &&
      (
        Array.from(message.key).length === 1 ||
        REMOTE_KEY_NAMES.has(message.key)
      );
    if (
      !validKey ||
      !["keydown", "keyup"].includes(message.phase) ||
      typeof message.code !== "string" ||
      message.code.length > 32 ||
      (message.code && !/^[A-Za-z0-9]+$/.test(message.code)) ||
      !["ctrlKey", "altKey", "shiftKey", "metaKey", "repeat"].every(
        (key) => typeof message[key] === "boolean"
      )
    ) {
      log("Remote keyboard event blocked: invalid key data.");
      return;
    }
    log("Remote keyboard event received.");
  }

  const tabId = selectedTabId;
  let result = null;

  try {
    const tab = await chrome.tabs.get(tabId);
    if (!isAllowedTargetTab(tab)) {
      throw new Error("Selected tab is not an authorized website.");
    }

    if (!await hasTargetHostPermission(new URL(tab.url).origin)) {
      throw new Error("The extension does not have host permission for the target origin.");
    }

    if (
      !remoteControlEnabled ||
      !sessionApproved ||
      selectedTabId !== tabId ||
      !isAllowedTargetTab(tab) ||
      tab.status !== "complete"
    ) {
      disableRemoteControl(
        `Remote ${message.type.replace("remote-", "")} blocked: ` +
        "selected tab or origin changed."
      );
      return;
    }

    const contentMessage = message.type === "remote-click"
      ? {
          type: "collab-page-click",
          x: message.x,
          y: message.y
        }
      : message.type === "remote-scroll"
        ? {
            type: "collab-page-scroll",
            x: message.x,
            y: message.y,
            deltaX: message.deltaX,
            deltaY: message.deltaY
          }
        : {
            type: "collab-page-key",
            phase: message.phase,
            key: message.key,
            code: message.code,
            ctrlKey: message.ctrlKey,
            altKey: message.altKey,
            shiftKey: message.shiftKey,
            metaKey: message.metaKey,
            repeat: message.repeat
          };
    result = await chrome.tabs.sendMessage(tabId, contentMessage);

    const expectedStatus = message.type === "remote-click"
      ? "events-dispatched"
      : message.type === "remote-scroll"
        ? "scroll-applied"
        : "keyboard-event-dispatched";
    if (result?.status !== expectedStatus) {
      log(
        `Remote ${message.type.replace("remote-", "")} not executed: ` +
        `${result?.error || "No valid response"}`
      );
      return;
    }

    if (message.type === "remote-click") {
      log(
        `Click target: ${result.element?.tagName || "unknown"}, ` +
        `role=${result.element?.role || "none"}, ` +
        `interactive=${result.element?.appearsInteractive === true}, ` +
        `clickCanceled=${result.clickDefaultPrevented === true}.`
      );
      if (result.interactiveAncestor) {
        log(
          `Interactive click ancestor: ${result.interactiveAncestor.tagName}, ` +
          `role=${result.interactiveAncestor.role || "none"}.`
        );
      }
      if (result.field) {
        log(
          `Form field hit=${result.field.hit}, type=${result.field.type}, ` +
          `disabled=${result.field.disabled}, readOnly=${result.field.readOnly}, ` +
          `hidden=${result.field.hidden}, covered=${result.field.covered}.`
        );
      }
      log(
        `Synthetic click events dispatched (isTrusted=${result.isTrusted}); ` +
        "application response is not confirmed."
      );
    } else if (message.type === "remote-scroll") {
      log(
        `Scroll applied to ${result.target}; movement=` +
        `${result.movedX},${result.movedY}.`
      );
    } else if (message.phase === "keydown") {
      log(
        `Untrusted keyboard event dispatched to ${result.fieldType} field; ` +
        "field input or application action is not confirmed."
      );
    }

    const tabAfterDispatch = await chrome.tabs.get(tabId);
    if (
      !remoteControlEnabled ||
      !sessionApproved ||
      selectedTabId !== tabId ||
      !isAllowedTargetTab(tabAfterDispatch) ||
      tabAfterDispatch.status !== "complete"
    ) {
      disableRemoteControl(
        "The target changed after event dispatch; no application action is confirmed."
      );
    }
  } catch (error) {
    if (
      result?.status === "events-dispatched" ||
      result?.status === "scroll-applied" ||
      result?.status === "keyboard-event-dispatched"
    ) {
      log(
        `Remote command executed, but follow-up tab validation failed: ` +
        `${error.message}. No application action is confirmed.`
      );
    } else {
      log(
        `Remote ${message.type.replace("remote-", "")} not executed: ` +
        `${error.message}`
      );
    }
  }
}

async function refreshTabs() {
  const previous = selectedTabId;
  tabSelect.replaceChildren();

  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = "Select authorized website tab…";
  tabSelect.append(placeholder);

  try {
    const tabs = await chrome.tabs.query({});

    const allowedTabs = tabs.filter((tab) => {
      if (!Number.isInteger(tab.id) || !tab.url) return false;

      try {
        return isAllowedTargetTab(tab);
      } catch {
        return false;
      }
    });

    for (const tab of allowedTabs) {
      const option = document.createElement("option");

      option.value = String(tab.id);
      option.textContent = `${tab.title || "Untitled tab"} — ${tab.id}`;

      tabSelect.append(option);
    }

    if (allowedTabs.some((tab) => tab.id === previous)) {
      tabSelect.value = String(previous);
      selectedTabId = previous;
    } else {
      selectedTabId = null;
      remoteControlEnabled = false;
    }

    if (allowedTabs.length === 0) {
      placeholder.textContent = "Open the authorized HTTPS website first.";
    }

    log(`Found ${allowedTabs.length} authorized website tab(s).`);
  } catch (error) {
    log(`Tab refresh failed: ${error.message}`);
  }

  updateButtons();
}

async function selectTargetTab() {
  const value = tabSelect.value;

  if (!value) {
    selectedTabId = null;
    disableRemoteControl("No target tab selected.");
    updateButtons();
    return;
  }

  const tabId = Number(value);

  try {
    const tab = await chrome.tabs.get(tabId);

    if (!isAllowedTargetTab(tab)) {
      selectedTabId = null;
      disableRemoteControl("Tab origin is not authorized.");
      await refreshTabs();
      return;
    }

    if (selectedTabId !== tabId) {
      disableRemoteControl(
        "Target tab changed; enable remote clicking explicitly again."
      );
    }

    selectedTabId = tabId;

    log(`Selected authorized tab ${tabId}.`);
  } catch (error) {
    selectedTabId = null;
    disableRemoteControl("Could not access the selected tab.");
    log(error.message);
  }

  updateButtons();
}

async function enableRemoteControl() {
  if (
    !sessionApproved ||
    !peer ||
    peer.connectionState !== "connected" ||
    dataChannel?.readyState !== "open" ||
    !Number.isInteger(selectedTabId)
  ) {
    log("Approve the session, connect WebRTC, and select a tab first.");
    return;
  }

  const tabId = selectedTabId;

  try {
    const tab = await chrome.tabs.get(tabId);

    if (!await hasTargetHostPermission(new URL(tab.url).origin)) {
      throw new Error("The extension does not have host permission for the target origin.");
    }
    log(`Host permission verified for ${new URL(tab.url).origin}.`);

    if (
      selectedTabId !== tabId ||
      !isAllowedTargetTab(tab)
    ) {
      throw new Error("Selected tab is not the authorized website.");
    }

    if (tab.status !== "complete") {
      throw new Error("Wait for the selected website to finish loading.");
    }

    const targetOrigin = new URL(tab.url).origin;
    log(`Remote-control target tab ID: ${tab.id} (not necessarily the captured surface).`);
    log(`Remote-control target origin: ${targetOrigin} (not necessarily the captured surface).`);

    // Inject only into the explicitly selected tab.
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content.js"]
    });

    const readiness = await chrome.tabs.sendMessage(tabId, {
      type: "collab-page-ready"
    });

    if (
      !readiness?.ready ||
      readiness.origin !== new URL(tab.url).origin
    ) {
      throw new Error("The content script did not respond in the selected tab.");
    }

    // Confirm the target did not change while injection was running.
    const currentTab = await chrome.tabs.get(tabId);

    if (
      selectedTabId !== tabId ||
      !isAllowedTargetTab(currentTab) ||
      currentTab.status !== "complete" ||
      !sessionApproved ||
      dataChannel?.readyState !== "open"
    ) {
      throw new Error("Session or target tab changed during enablement.");
    }

    remoteControlEnabled = true;

    remoteStatusEl.textContent =
      "Remote clicking enabled for the selected authorized tab.";

    log(`Content script ready in selected tab ${tabId}.`);
    log(`Remote clicking enabled for tab ${tabId}.`);
    sendControlStatus();
  } catch (error) {
    remoteControlEnabled = false;

    remoteStatusEl.textContent = "Remote clicking is disabled.";

    log(`Could not enable remote clicking: ${error.message}`);
    sendControlStatus();
  }

  updateButtons();
}

function disableRemoteControl(reason = "Remote clicking stopped.") {
  const wasEnabled = remoteControlEnabled;

  remoteControlEnabled = false;

  if (remoteStatusEl) {
    remoteStatusEl.textContent = reason;
  }

  if (wasEnabled) sendControlStatus();

  log(reason);
  updateButtons();
}

function endSession() {
  if (sessionCode) {
    sendSocket({
      type: "end-session",
      code: sessionCode
    });
  }

  cleanupSession(true);
}

function cleanupSession(clearCode) {
  disableRemoteControl("Remote clicking is disabled.");

  stopScreenSharing();

  if (dataChannel) {
    dataChannel.onmessage = null;
    dataChannel.onopen = null;
    dataChannel.close();
    dataChannel = null;
  }

  if (peer) {
    peer.onicecandidate = null;
    peer.onconnectionstatechange = null;
    peer.close();
    peer = null;
  }

  makingOffer = false;
  pendingIce = [];
  sessionApproved = false;
  requestPending = false;

  if (requestEl) requestEl.textContent = "No incoming request.";

  if (clearCode) {
    sessionCode = null;
    if (codeEl) codeEl.textContent = "—";
  }

  updateButtons();
}

// UI event listeners
$("connectButton").addEventListener("click", connectServer);
$("createButton").addEventListener("click", createSession);
$("approveButton").addEventListener("click", approveRequest);
$("rejectButton").addEventListener("click", rejectRequest);
$("endButton").addEventListener("click", endSession);
$("start-sharing").addEventListener("click", startScreenSharing);
$("stop-sharing").addEventListener("click", stopScreenSharing);
$("refreshTabsButton").addEventListener("click", refreshTabs);
$("enableRemoteControlButton").addEventListener(
  "click",
  enableRemoteControl
);
$("stopRemoteControlButton").addEventListener("click", () => {
  disableRemoteControl("Remote clicking stopped by the receiver.");
});

tabSelect.addEventListener("change", selectTargetTab);

$("clearLogButton").addEventListener("click", () => {
  if (logEl) logEl.textContent = "";
});

// Stop control if the selected tab closes or navigates away.
chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === selectedTabId) {
    selectedTabId = null;
    disableRemoteControl("Selected tab was closed.");
    refreshTabs();
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (tabId !== selectedTabId) return;

  if (changeInfo.url) {
    let originAllowed = false;

    try {
      originAllowed = isAllowedOrigin(new URL(changeInfo.url).origin);
    } catch {
      originAllowed = false;
    }

    if (!originAllowed) {
      disableRemoteControl(
        "Selected tab navigated away from the authorized origin."
      );
      selectedTabId = null;
      refreshTabs();
    }
  }
});

window.addEventListener("beforeunload", () => {
  remoteControlEnabled = false;

  if (screenStream) {
    for (const track of screenStream.getTracks()) {
      track.stop();
    }
  }

  if (socket?.readyState === WebSocket.OPEN) {
    socket.close();
  }
});

refreshTabs();
updateButtons();
