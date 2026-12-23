
"use strict";

const SERVER_URL = "ws://127.0.0.1:3000/ws";

const connectButton = document.getElementById("connectButton");
const joinButton = document.getElementById("joinButton");
const disconnectButton = document.getElementById("disconnectButton");
const clearLogButton = document.getElementById("clearLogButton");

const sessionCodeInput = document.getElementById("sessionCode");
const connectionStatus = document.getElementById("connectionStatus");
const statusDot = document.getElementById("statusDot");
const messageInput = document.getElementById("message");
const activityLog = document.getElementById("activityLog");

const remoteScreen = document.getElementById("remote-screen");
const screenStatus = document.getElementById("screen-status");
const screenViewer = document.getElementById("screen-viewer");
const screenshotButton = document.getElementById("screenshotButton");
const minimizeScreenButton = document.getElementById("minimizeScreenButton");
const maximizeScreenButton = document.getElementById("maximizeScreenButton");

if (remoteScreen) {
  remoteScreen.controls = false;
  remoteScreen.removeAttribute("controls");
  remoteScreen.tabIndex = 0;
}

if (minimizeScreenButton && screenViewer) {
  minimizeScreenButton.addEventListener("click", () => {
    const minimized = screenViewer.classList.toggle(
      "screen-viewer--minimized"
    );
    minimizeScreenButton.textContent = minimized ? "Restore screen" : "Minimize";
    minimizeScreenButton.setAttribute("aria-expanded", String(!minimized));
  });
}

if (maximizeScreenButton && screenViewer) {
  maximizeScreenButton.addEventListener("click", () => {
    const maximized = screenViewer.classList.toggle(
      "screen-viewer--maximized"
    );
    maximizeScreenButton.textContent = maximized ? "Restore size" : "Maximize";
    maximizeScreenButton.setAttribute("aria-expanded", String(maximized));

    if (maximized && screenViewer.classList.contains("screen-viewer--minimized")) {
      screenViewer.classList.remove("screen-viewer--minimized");
      minimizeScreenButton.textContent = "Minimize";
      minimizeScreenButton.setAttribute("aria-expanded", "true");
    }
  });
}

let socket = null;
let peer = null;
let dataChannel = null;

let approved = false;
let joined = false;
let remoteClickingEnabled = false;

let pendingCandidates = [];
let queuedOffer = null;

function log(message) {
  const time = new Date().toLocaleTimeString();

  if (activityLog) {
    const entry = document.createElement("div");
    entry.textContent = `[${time}] ${message}`;
    activityLog.appendChild(entry);
    activityLog.scrollTop = activityLog.scrollHeight;
  }

  console.log(`[${time}] ${message}`);
}

function setStatus(message, connected = false) {
  if (connectionStatus) {
    connectionStatus.textContent = message;
  }

  if (statusDot) {
    statusDot.classList.toggle("connected", connected);
  }
}

function updateButtons() {
  const connected = socket?.readyState === WebSocket.OPEN;

  if (connectButton) connectButton.disabled = connected;
  if (joinButton) joinButton.disabled = !connected || joined;
  if (disconnectButton) disconnectButton.disabled = !connected;
}

function sendMessage(message) {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    log("Cannot send: WebSocket is not connected.");
    return false;
  }

  socket.send(JSON.stringify(message));
  return true;
}

function sendSignal(message) {
  if (!approved) {
    log("Signaling blocked: receiver approval is required.");
    return false;
  }

  return sendMessage(message);
}

function updateScreenStatus() {
  if (!screenStatus) return;

  const hasLiveVideoTrack =
    remoteScreen?.srcObject instanceof MediaStream &&
    remoteScreen.srcObject.getVideoTracks().some(
      (track) => track.readyState === "live"
    );

  if (hasLiveVideoTrack && peer?.connectionState === "connected") {
    screenStatus.textContent = remoteClickingEnabled
      ? "Receiving screen — remote clicking enabled by receiver."
      : "Receiving screen — remote clicking disabled.";
  } else if (hasLiveVideoTrack && peer) {
    screenStatus.textContent =
      `Shared video paused — WebRTC ${peer.connectionState}.`;
  } else {
    screenStatus.textContent =
      "Waiting for receiver screen sharing...";
  }

  if (screenshotButton) {
    screenshotButton.disabled =
      !remoteScreen ||
      remoteScreen.readyState < HTMLMediaElement.HAVE_CURRENT_DATA ||
      remoteScreen.videoWidth <= 0 ||
      remoteScreen.videoHeight <= 0;
  }
}

function keepRemoteVideoPlaying() {
  if (
    !remoteScreen ||
    !remoteScreen.paused ||
    peer?.connectionState !== "connected" ||
    !(remoteScreen.srcObject instanceof MediaStream) ||
    !remoteScreen.srcObject.getVideoTracks().some(
      (track) => track.readyState === "live"
    )
  ) {
    return;
  }

  remoteScreen.play().catch((error) => {
    log(`Could not resume incoming video: ${error.message}`);
  });
}

async function downloadSharedScreenScreenshot() {
  if (
    !remoteScreen ||
    remoteScreen.readyState < HTMLMediaElement.HAVE_CURRENT_DATA ||
    remoteScreen.videoWidth <= 0 ||
    remoteScreen.videoHeight <= 0
  ) {
    log("Screenshot not saved: shared video is not ready.");
    updateScreenStatus();
    return;
  }

  const canvas = document.createElement("canvas");
  canvas.width = remoteScreen.videoWidth;
  canvas.height = remoteScreen.videoHeight;

  try {
    const context = canvas.getContext("2d");
    if (!context) {
      throw new Error("Could not create a screenshot canvas.");
    }
    context.drawImage(remoteScreen, 0, 0, canvas.width, canvas.height);

    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob((result) => {
        if (result) {
          resolve(result);
        } else {
          reject(new Error("The browser could not encode the screenshot."));
        }
      }, "image/png");
    });

    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = `chrome-remote-collab-${new Date()
      .toISOString()
      .replace(/[:.]/g, "-")}.png`;
    link.hidden = true;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);

    log(
      `Screenshot download started (${canvas.width}x${canvas.height}) from ` +
      "the sender's currently displayed shared-video frame."
    );
  } catch (error) {
    log(`Screenshot not saved: ${error.message}`);
  }
}

function resetRemoteControl() {
  remoteClickingEnabled = false;
  updateScreenStatus();
}

function closePeer() {
  resetRemoteControl();

  if (dataChannel) {
    dataChannel.onopen = null;
    dataChannel.onclose = null;
    dataChannel.onmessage = null;
    dataChannel.close();
    dataChannel = null;
  }

  if (peer) {
    peer.onicecandidate = null;
    peer.ontrack = null;
    peer.ondatachannel = null;
    peer.onconnectionstatechange = null;
    peer.onnegotiationneeded = null;

    peer.close();
    peer = null;
  }

  if (remoteScreen) {
    remoteScreen.pause();
    remoteScreen.srcObject = null;
  }

  updateScreenStatus();

  pendingCandidates = [];
  queuedOffer = null;
}

function createPeer() {
  closePeer();

  const activePeer = new RTCPeerConnection({
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" }
    ]
  });

  peer = activePeer;

  activePeer.onicecandidate = (event) => {
    if (event.candidate && peer === activePeer) {
      sendSignal({
        type: "webrtc-ice",
        candidate: event.candidate
      });
    }
  };

  activePeer.onconnectionstatechange = () => {
    if (peer !== activePeer) return;

    log(`WebRTC connection: ${activePeer.connectionState}`);

    if (activePeer.connectionState === "connected") {
      setStatus("Peer connected", true);
    } else if (
      activePeer.connectionState === "disconnected" ||
      activePeer.connectionState === "failed" ||
      activePeer.connectionState === "closed"
    ) {
      resetRemoteControl();
      setStatus(`Peer ${activePeer.connectionState}`, false);
    }

    if (
      activePeer.connectionState === "failed" ||
      activePeer.connectionState === "closed"
    ) {
      if (remoteScreen) {
        remoteScreen.pause();
        remoteScreen.srcObject = null;
      }
    } else if (activePeer.connectionState === "connected") {
      keepRemoteVideoPlaying();
    }

    updateScreenStatus();
  };

  // Receive the receiver's shared screen.
  activePeer.ontrack = (event) => {
    if (peer !== activePeer) return;

    if (!remoteScreen) {
      log("Video arrived, but #remote-screen is missing.");
      return;
    }

    let stream = event.streams[0];

    if (!stream) {
      if (!(remoteScreen.srcObject instanceof MediaStream)) {
        remoteScreen.srcObject = new MediaStream();
      }

      stream = remoteScreen.srcObject;

      if (!stream.getTracks().some(
        (track) => track.id === event.track.id
      )) {
        stream.addTrack(event.track);
      }
    } else {
      remoteScreen.srcObject = stream;
    }

    keepRemoteVideoPlaying();

    updateScreenStatus();
    log(`Incoming media track: ${event.track.kind}`);

    event.track.addEventListener("ended", () => {
      if (peer === activePeer) {
        const hasLiveVideoTrack =
          remoteScreen.srcObject instanceof MediaStream &&
          remoteScreen.srcObject.getVideoTracks().some(
            (track) => track.readyState === "live"
          );
        if (event.track.kind === "video" && !hasLiveVideoTrack) {
          remoteScreen.pause();
          remoteScreen.srcObject = null;
        }
        updateScreenStatus();
        log("A remote media track ended.");
      }
    });
  };

  activePeer.ondatachannel = (event) => {
    if (peer === activePeer) {
      setupDataChannel(event.channel);
    }
  };

  return activePeer;
}

function setupDataChannel(channel) {
  if (dataChannel && dataChannel !== channel) {
    dataChannel.onopen = null;
    dataChannel.onclose = null;
    dataChannel.onmessage = null;
    dataChannel.close();
  }

  dataChannel = channel;

  channel.onopen = () => {
    if (dataChannel !== channel) return;

    log("DataChannel connected.");
    updateScreenStatus();
  };

  channel.onclose = () => {
    if (dataChannel !== channel) return;

    resetRemoteControl();
    log("DataChannel closed.");
  };

  channel.onerror = () => {
    if (dataChannel === channel) {
      log("DataChannel error.");
    }
  };

  channel.onmessage = (event) => {
    if (dataChannel !== channel) return;

    let parsed;

    try {
      parsed = JSON.parse(event.data);
    } catch {
      log(`Receiver says: ${String(event.data)}`);
      return;
    }

    switch (parsed.type) {
      case "remote-control-status":
        remoteClickingEnabled = parsed.enabled === true;

        updateScreenStatus();

        log(
          remoteClickingEnabled
            ? "Receiver enabled remote clicking."
            : "Receiver disabled remote clicking."
        );
        break;

      case "test":
        log(`Receiver says: ${parsed.text || "Test message received."}`);
        break;

      default:
        log(`Receiver message: ${JSON.stringify(parsed)}`);
    }
  };
}

async function applyPendingCandidates() {
  if (!peer || !peer.remoteDescription) return;

  const activePeer = peer;
  const candidates = pendingCandidates;
  pendingCandidates = [];

  for (const candidate of candidates) {
    if (peer !== activePeer || !approved) return;

    try {
      await activePeer.addIceCandidate(candidate);
    } catch (error) {
      log(`Queued ICE candidate failed: ${error.message}`);
    }
  }
}

async function handleIceCandidate(candidate) {
  if (!approved || !candidate) return;

  if (!peer || !peer.remoteDescription) {
    pendingCandidates.push(candidate);
    return;
  }

  const activePeer = peer;

  try {
    await activePeer.addIceCandidate(candidate);
  } catch (error) {
    log(`ICE candidate error: ${error.message}`);
  }
}

async function handleOffer(description) {
  if (!approved) {
    queuedOffer = description;
    return;
  }

  if (!description || description.type !== "offer") {
    log("Ignored invalid WebRTC offer.");
    return;
  }

  if (!peer) {
    createPeer();
  }

  const activePeer = peer;

  if (activePeer.signalingState !== "stable") {
    log(`Ignored offer in signaling state ${activePeer.signalingState}.`);
    return;
  }

  try {
    await activePeer.setRemoteDescription(description);

    if (peer !== activePeer || !approved) return;

    await applyPendingCandidates();

    if (peer !== activePeer || !approved) return;

    const answer = await activePeer.createAnswer();

    if (peer !== activePeer || !approved) return;

    await activePeer.setLocalDescription(answer);

    if (peer !== activePeer || !approved) return;

    sendSignal({
      type: "webrtc-answer",
      description: activePeer.localDescription
    });

    log("WebRTC answer sent.");
    queuedOffer = null;
  } catch (error) {
    log(`Offer handling failed: ${error.message}`);
  }
}

async function connect() {
  if (
    socket &&
    (
      socket.readyState === WebSocket.OPEN ||
      socket.readyState === WebSocket.CONNECTING
    )
  ) {
    return;
  }

  setStatus("Connecting to server...");
  log("Connecting to collaboration server.");

  const activeSocket = new WebSocket(SERVER_URL);
  socket = activeSocket;

  activeSocket.addEventListener("open", () => {
    if (socket !== activeSocket) return;

    setStatus("Connected to collaboration server", true);
    log("WebSocket connection established.");
    updateButtons();
  });

  activeSocket.addEventListener("message", async (event) => {
    if (socket !== activeSocket) return;

    let data;

    try {
      data = JSON.parse(event.data);
    } catch {
      log("Received invalid server response.");
      return;
    }

    try {
      switch (data.type) {
        case "joined-session":
          joined = true;
          log("Joined session. Waiting for receiver approval.");
          updateButtons();

          if (queuedOffer && approved) {
            const offer = queuedOffer;
            queuedOffer = null;
            await handleOffer(offer);
          }
          break;

        case "request-approved":
          approved = true;
          log("Receiver approved the session.");
          log("Waiting for the receiver's initial WebRTC offer.");

          if (queuedOffer) {
            const offer = queuedOffer;
            queuedOffer = null;
            await handleOffer(offer);
          }
          break;

        case "webrtc-answer": {
          if (!approved || !peer) break;

          const activePeer = peer;

          if (activePeer.signalingState !== "have-local-offer") {
            log(
              `Ignored answer in state ${activePeer.signalingState}.`
            );
            break;
          }

          await activePeer.setRemoteDescription(data.description);

          if (peer !== activePeer || !approved) break;

          await applyPendingCandidates();
          log("WebRTC answer received.");
          break;
        }

        case "webrtc-offer":
          await handleOffer(data.description);
          break;

        case "webrtc-ice":
          await handleIceCandidate(data.candidate);
          break;

        case "session-ended":
          approved = false;
          joined = false;
          closePeer();

          log("Session ended by the receiver or server.");
          setStatus("Session ended", false);
          updateButtons();
          break;

        case "error":
          log(`Server error: ${data.message || "Unknown error"}`);
          break;

        default:
          log(`Server event: ${data.type}`);
      }
    } catch (error) {
      log(`Signaling error: ${error.message}`);
    }
  });

  activeSocket.addEventListener("error", () => {
    if (socket !== activeSocket) return;

    setStatus("WebSocket connection error", false);
    log("Connection error. Check that the server is running.");
  });

  activeSocket.addEventListener("close", () => {
    if (socket !== activeSocket) return;

    approved = false;
    joined = false;
    closePeer();

    setStatus("Disconnected", false);
    log("WebSocket disconnected.");

    socket = null;
    updateButtons();
  });

  updateButtons();
}

function joinSession() {
  const code = sessionCodeInput?.value.trim().toUpperCase();

  if (!code) {
    log("Enter a session code first.");
    return;
  }

  if (socket?.readyState !== WebSocket.OPEN) {
    log("Connect to the server first.");
    return;
  }

  if (joined) {
    log("Already joined a session.");
    return;
  }

  if (sendMessage({
    type: "join-session",
    code
  })) {
    log("Sent a request to join the session.");
  }
}

function disconnect() {
  approved = false;
  joined = false;

  closePeer();

  if (socket) {
    const activeSocket = socket;
    socket = null;
    activeSocket.close();
  }

  setStatus("Disconnected", false);
  updateButtons();
}

function sendTestMessage() {
  if (!approved || dataChannel?.readyState !== "open") {
    log("DataChannel is not connected.");
    return;
  }

  const text = messageInput?.value.trim();

  if (!text) {
    log("Enter a message first.");
    return;
  }

  dataChannel.send(text);
  log(`Sent: ${text}`);

  messageInput.value = "";
}

function getDisplayedVideoGeometry(video) {
  const rect = video.getBoundingClientRect();
  const style = getComputedStyle(video);
  const pixels = (value) => Number.parseFloat(value) || 0;
  const contentLeft =
    rect.left + pixels(style.borderLeftWidth) + pixels(style.paddingLeft);
  const contentTop =
    rect.top + pixels(style.borderTopWidth) + pixels(style.paddingTop);
  const contentWidth =
    rect.width -
    pixels(style.borderLeftWidth) -
    pixels(style.borderRightWidth) -
    pixels(style.paddingLeft) -
    pixels(style.paddingRight);
  const contentHeight =
    rect.height -
    pixels(style.borderTopWidth) -
    pixels(style.borderBottomWidth) -
    pixels(style.paddingTop) -
    pixels(style.paddingBottom);
  const sourceWidth = video.videoWidth;
  const sourceHeight = video.videoHeight;

  if (
    contentWidth <= 0 ||
    contentHeight <= 0 ||
    sourceWidth <= 0 ||
    sourceHeight <= 0
  ) {
    return null;
  }

  const fit = style.objectFit || "fill";
  const containScale = Math.min(
    contentWidth / sourceWidth,
    contentHeight / sourceHeight
  );
  let scaleX = contentWidth / sourceWidth;
  let scaleY = contentHeight / sourceHeight;

  if (fit === "contain" || fit === "cover" || fit === "scale-down") {
    let scale = fit === "cover"
      ? Math.max(contentWidth / sourceWidth, contentHeight / sourceHeight)
      : containScale;
    if (fit === "scale-down") scale = Math.min(1, scale);
    scaleX = scale;
    scaleY = scale;
  } else if (fit === "none") {
    scaleX = 1;
    scaleY = 1;
  }

  const imageWidth = sourceWidth * scaleX;
  const imageHeight = sourceHeight * scaleY;
  const positionParts = (style.objectPosition || "50% 50%").split(/\s+/);

  function positionOffset(value, freeSpace, axis) {
    if (value === "center") return freeSpace / 2;
    if (value === "right" || value === "bottom") return freeSpace;
    if (value === "left" || value === "top") return 0;
    if (value.endsWith("%")) {
      return freeSpace * (Number.parseFloat(value) / 100);
    }
    if (value.endsWith("px")) return Number.parseFloat(value) || 0;
    console.warn(`[Remote Click] Unrecognized ${axis} object-position; using center.`);
    return freeSpace / 2;
  }

  const imageLeft = contentLeft + positionOffset(
    positionParts[0] || "50%",
    contentWidth - imageWidth,
    "horizontal"
  );
  const imageTop = contentTop + positionOffset(
    positionParts[1] || "50%",
    contentHeight - imageHeight,
    "vertical"
  );
  const visibleLeft = Math.max(contentLeft, imageLeft);
  const visibleTop = Math.max(contentTop, imageTop);
  const visibleRight = Math.min(contentLeft + contentWidth, imageLeft + imageWidth);
  const visibleBottom = Math.min(contentTop + contentHeight, imageTop + imageHeight);

  return {
    sourceWidth,
    sourceHeight,
    fit,
    objectPosition: style.objectPosition,
    contentLeft,
    contentTop,
    contentWidth,
    contentHeight,
    imageLeft,
    imageTop,
    imageWidth,
    imageHeight,
    visibleLeft,
    visibleTop,
    visibleRight,
    visibleBottom
  };
}

// Send a remote click only when the receiver has explicitly enabled it.
function sendRemoteClick(event) {
  event.preventDefault();
  remoteScreen?.focus({ preventScroll: true });

  if (!approved) {
    log("Remote click not sent: receiver approval is not active.");
    return;
  }

  if (!remoteClickingEnabled) {
    log("Remote click not sent: receiver has remote clicking disabled.");
    return;
  }

  if (!peer || peer.connectionState !== "connected") {
    log("Remote click not sent: WebRTC is not connected.");
    return;
  }

  if (!dataChannel || dataChannel.readyState !== "open") {
    log("Remote click not sent: the existing data channel is not open.");
    return;
  }

  if (!remoteScreen || remoteScreen.readyState < 2) {
    log("Remote click not sent: shared video is not ready.");
    return;
  }

  const geometry = getDisplayedVideoGeometry(remoteScreen);
  if (!geometry) {
    log("Remote click not sent: video geometry is unavailable.");
    return;
  }

  if (
    event.clientX < geometry.visibleLeft ||
    event.clientX >= geometry.visibleRight ||
    event.clientY < geometry.visibleTop ||
    event.clientY >= geometry.visibleBottom
  ) {
    log("Remote click not sent: click is outside the visible video image.");
    return;
  }

  log(
    `Video geometry: source=${geometry.sourceWidth}x${geometry.sourceHeight}, ` +
    `fit=${geometry.fit}, object-position=${geometry.objectPosition}, ` +
    `visible=${Math.round(geometry.visibleRight - geometry.visibleLeft)}x` +
    `${Math.round(geometry.visibleBottom - geometry.visibleTop)}.`
  );

  // Convert the visible image position back to normalized source coordinates.
  const x = (event.clientX - geometry.imageLeft) / geometry.imageWidth;
  const y = (event.clientY - geometry.imageTop) / geometry.imageHeight;

  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    x < 0 || x > 1 ||
    y < 0 || y > 1
  ) {
    log("Remote click not sent: calculated coordinates are invalid.");
    return;
  }

  try {
    dataChannel.send(JSON.stringify({
      type: "remote-click",
      x,
      y
    }));

    log(
      `Remote-click command queued on the open data channel: ` +
      `x=${x.toFixed(3)}, y=${y.toFixed(3)}. Receiver receipt and application ` +
      `response are not confirmed by send().`
    );
  } catch (error) {
    log(`Remote click not sent: data-channel send failed: ${error.message}`);
  }
}

function getRemoteVideoCoordinates(event, geometry) {
  if (
    event.clientX < geometry.visibleLeft ||
    event.clientX >= geometry.visibleRight ||
    event.clientY < geometry.visibleTop ||
    event.clientY >= geometry.visibleBottom
  ) {
    return null;
  }

  const x = (event.clientX - geometry.imageLeft) / geometry.imageWidth;
  const y = (event.clientY - geometry.imageTop) / geometry.imageHeight;

  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    x < 0 || x > 1 ||
    y < 0 || y > 1
  ) {
    return null;
  }

  return { x, y };
}

function getRemoteCommandBlockReason() {
  if (!approved) return "receiver approval is not active";
  if (!remoteClickingEnabled) return "receiver has remote clicking disabled";
  if (!peer || peer.connectionState !== "connected") {
    return "WebRTC is not connected";
  }
  if (!dataChannel || dataChannel.readyState !== "open") {
    return "the existing data channel is not open";
  }
  if (!remoteScreen || remoteScreen.readyState < 2) {
    return "shared video is not ready";
  }
  return null;
}

function sendRemoteScroll(event) {
  const reason = getRemoteCommandBlockReason();
  if (reason) {
    log(`Remote scroll not sent: ${reason}.`);
    return;
  }

  const geometry = getDisplayedVideoGeometry(remoteScreen);
  if (!geometry) {
    log("Remote scroll not sent: video geometry is unavailable.");
    return;
  }

  const coordinates = getRemoteVideoCoordinates(event, geometry);
  if (!coordinates) {
    log("Remote scroll not sent: pointer is outside the visible video image.");
    return;
  }

  let deltaX = event.deltaX;
  let deltaY = event.deltaY;
  if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) {
    deltaX *= 16;
    deltaY *= 16;
  } else if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) {
    deltaX *= geometry.imageWidth;
    deltaY *= geometry.imageHeight;
  }

  const normalizedDeltaX = deltaX / geometry.imageWidth;
  const normalizedDeltaY = deltaY / geometry.imageHeight;
  if (
    !Number.isFinite(normalizedDeltaX) ||
    !Number.isFinite(normalizedDeltaY) ||
    (normalizedDeltaX === 0 && normalizedDeltaY === 0)
  ) {
    log("Remote scroll not sent: wheel deltas are invalid or empty.");
    return;
  }

  try {
    dataChannel.send(JSON.stringify({
      type: "remote-scroll",
      x: coordinates.x,
      y: coordinates.y,
      deltaX: normalizedDeltaX,
      deltaY: normalizedDeltaY
    }));
    event.preventDefault();
    log("Remote scroll command queued; page scroll is not confirmed.");
  } catch (error) {
    log(`Remote scroll not sent: data-channel send failed: ${error.message}`);
  }
}

const remoteKeyboardKeys = new Set([
  "Backspace", "Delete", "Enter", "Tab", "ArrowLeft", "ArrowRight",
  "ArrowUp", "ArrowDown", "Home", "End", "Escape"
]);

function sendRemoteKey(event) {
  const reason = getRemoteCommandBlockReason();
  if (reason) {
    log(`Remote keyboard event not sent: ${reason}.`);
    return;
  }

  const isPrintableKey =
    typeof event.key === "string" &&
    event.key.length <= 8 &&
    Array.from(event.key).length === 1;
  if (!isPrintableKey && !remoteKeyboardKeys.has(event.key)) {
    return;
  }

  try {
    dataChannel.send(JSON.stringify({
      type: "remote-key",
      phase: event.type === "keyup" ? "keyup" : "keydown",
      key: event.key,
      code: /^[A-Za-z0-9]+$/.test(event.code) ? event.code : "",
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      shiftKey: event.shiftKey,
      metaKey: event.metaKey,
      repeat: event.repeat
    }));
    event.preventDefault();
    if (event.type === "keydown") {
      log("Remote keyboard event queued; field input is not confirmed.");
    }
  } catch (error) {
    log(`Remote keyboard event not sent: data-channel send failed: ${error.message}`);
  }
}

if (remoteScreen) {
  remoteScreen.addEventListener("loadeddata", updateScreenStatus);
  remoteScreen.addEventListener("playing", updateScreenStatus);
  remoteScreen.addEventListener("pause", keepRemoteVideoPlaying);
  remoteScreen.addEventListener("click", sendRemoteClick);
  remoteScreen.addEventListener("wheel", sendRemoteScroll, { passive: false });
  remoteScreen.addEventListener("keydown", sendRemoteKey);
  remoteScreen.addEventListener("keyup", sendRemoteKey);
}

if (screenshotButton) {
  screenshotButton.addEventListener("click", downloadSharedScreenScreenshot);
}

if (connectButton) {
  connectButton.addEventListener("click", connect);
}

if (joinButton) {
  joinButton.addEventListener("click", joinSession);
}

if (disconnectButton) {
  disconnectButton.addEventListener("click", disconnect);
}

if (clearLogButton) {
  clearLogButton.addEventListener("click", () => {
    if (activityLog) activityLog.replaceChildren();
  });
}

if (messageInput) {
  messageInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      sendTestMessage();
    }
  });
}

window.addEventListener("beforeunload", () => {
  approved = false;
  resetRemoteControl();

  if (socket?.readyState === WebSocket.OPEN) {
    socket.close();
  }

  closePeer();
});

updateButtons();
updateScreenStatus();
