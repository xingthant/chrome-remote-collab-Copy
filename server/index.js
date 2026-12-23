"use strict";

const express = require("express");
const http = require("node:http");
const path = require("node:path");
const crypto = require("node:crypto");
const { WebSocketServer, WebSocket } = require("ws");

const app = express();
const server = http.createServer(app);

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";
const SENDER_DIR = path.resolve(__dirname, "../sender");

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 6;
const MAX_MESSAGE_BYTES = 64 * 1024;
const SESSION_TTL_MS = 5 * 60 * 1000;
const HEARTBEAT_MS = 30_000;

app.disable("x-powered-by");

app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    service: "chrome-remote-collab",
    activeSessions: sessions.size
  });
});

app.use(express.static(SENDER_DIR, {
  index: "index.html",
  dotfiles: "deny",
  fallthrough: false
}));

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: MAX_MESSAGE_BYTES,
  perMessageDeflate: false
});

/*
 * In-memory session structure:
 *
 * {
 *   code: string,
 *   receiver: WebSocket,
 *   sender: WebSocket | null,
 *   createdAt: number,
 *   approved: boolean,
 *   pending: boolean
 * }
 *
 * This server stores no browser content or session tokens.
 */

const sessions = new Map();
const socketSessions = new WeakMap();

function send(ws, message) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message));
  }
}

function generateCode() {
  const bytes = crypto.randomBytes(CODE_LENGTH);
  let code = "";

  for (let i = 0; i < CODE_LENGTH; i++) {
    code += CODE_ALPHABET[
      bytes[i] % CODE_ALPHABET.length
    ];
  }

  return code;
}

function createUniqueCode() {
  for (let attempt = 0; attempt < 100; attempt++) {
    const code = generateCode();

    if (!sessions.has(code)) {
      return code;
    }
  }

  throw new Error("Unable to allocate a unique session code");
}

function getSession(ws) {
  const code = socketSessions.get(ws);
  return code ? sessions.get(code) : undefined;
}

function removeSession(session, reason) {
  if (!session || sessions.get(session.code) !== session) {
    return;
  }

  sessions.delete(session.code);

  for (const peer of [session.receiver, session.sender]) {
    if (!peer) continue;

    socketSessions.delete(peer);

    send(peer, {
      type: "session-ended",
      reason
    });

    if (peer.readyState === WebSocket.OPEN) {
      peer.close(1000, "Session ended");
    }
  }

  console.log(`[session] ${session.code} ended: ${reason}`);
}

function expirePendingSessions() {
  const now = Date.now();

  for (const session of sessions.values()) {
    if (
      !session.approved &&
      now - session.createdAt > SESSION_TTL_MS
    ) {
      removeSession(session, "session-timeout");
    }
  }
}

function validCode(value) {
  return (
    typeof value === "string" &&
    new RegExp(`^[${CODE_ALPHABET}]{${CODE_LENGTH}}$`).test(value)
  );
}

function validSignal(message) {
  if (!message || typeof message !== "object") {
    return false;
  }

  if (message.type === "webrtc-offer") {
    return (
      message.description &&
      message.description.type === "offer" &&
      typeof message.description.sdp === "string" &&
      message.description.sdp.length <= 48_000
    );
  }

  if (message.type === "webrtc-answer") {
    return (
      message.description &&
      message.description.type === "answer" &&
      typeof message.description.sdp === "string" &&
      message.description.sdp.length <= 48_000
    );
  }

  if (message.type === "webrtc-ice") {
    const candidate = message.candidate;

    return (
      candidate === null ||
      (
        candidate &&
        typeof candidate.candidate === "string" &&
        candidate.candidate.length <= 4_096
      )
    );
  }

  return false;
}

function otherPeer(session, ws) {
  if (session.receiver === ws) return session.sender;
  if (session.sender === ws) return session.receiver;
  return null;
}

function handleMessage(ws, message) {
  if (!message || typeof message !== "object") {
    send(ws, { type: "error", message: "Invalid message" });
    return;
  }

  const currentSession = getSession(ws);

  /*
   * Receiver creates a session.
   * Only one receiver and one sender are supported per session.
   */
  if (message.type === "create-session") {
    if (currentSession) {
      send(ws, {
        type: "error",
        message: "This connection already belongs to a session"
      });
      return;
    }

    let code;

    try {
      code = createUniqueCode();
    } catch {
      send(ws, {
        type: "error",
        message: "Could not allocate a session code"
      });
      return;
    }

    const session = {
      code,
      receiver: ws,
      sender: null,
      createdAt: Date.now(),
      approved: false,
      pending: false
    };

    sessions.set(code, session);
    socketSessions.set(ws, code);

    send(ws, {
      type: "session-created",
      code
    });

    console.log(`[session] ${code} created`);
    return;
  }

  /*
   * Sender joins using a session code.
   * Joining does NOT authorize browser control.
   */
  if (message.type === "join-session") {
    if (currentSession) {
      send(ws, {
        type: "error",
        message: "This connection already belongs to a session"
      });
      return;
    }

    if (!validCode(message.code)) {
      send(ws, {
        type: "error",
        message: "Invalid session code"
      });
      return;
    }

    const session = sessions.get(message.code);

    if (!session || !session.receiver) {
      send(ws, {
        type: "error",
        message: "Session not found or expired"
      });
      return;
    }

    if (session.sender && session.sender.readyState === WebSocket.OPEN) {
      send(ws, {
        type: "error",
        message: "A sender has already joined this session"
      });
      return;
    }

    if (session.pending || session.approved) {
      send(ws, {
        type: "error",
        message: "Session is already in use"
      });
      return;
    }

    session.sender = ws;
    session.pending = true;
    socketSessions.set(ws, session.code);

    send(ws, {
      type: "joined-session",
      code: session.code,
      status: "awaiting-receiver-approval"
    });

    send(session.receiver, {
      type: "control-request",
      code: session.code,
      sender: {
        label: "Browser collaboration participant",
        requestedAt: new Date().toISOString()
      },
      scope: "Designated collaboration page only"
    });

    console.log(`[session] ${session.code}: sender requested approval`);
    return;
  }

  if (!currentSession) {
    send(ws, {
      type: "error",
      message: "Create or join a session first"
    });
    return;
  }

  /*
   * The receiver must explicitly approve or reject.
   * The server records approval state, but the extension remains
   * responsible for issuing and validating the secret token.
   */
  if (message.type === "approve-request") {
    if (ws !== currentSession.receiver) {
      send(ws, { type: "error", message: "Receiver only" });
      return;
    }

    if (!currentSession.sender || !currentSession.pending) {
      send(ws, {
        type: "error",
        message: "No pending request"
      });
      return;
    }

    currentSession.pending = false;
    currentSession.approved = true;

    send(currentSession.sender, {
      type: "request-approved"
    });

    send(currentSession.receiver, {
      type: "approval-recorded"
    });

    return;
  }

  if (message.type === "reject-request") {
    if (ws !== currentSession.receiver) {
      send(ws, { type: "error", message: "Receiver only" });
      return;
    }

    if (!currentSession.pending) {
      send(ws, {
        type: "error",
        message: "No pending request"
      });
      return;
    }

    removeSession(currentSession, "request-rejected");
    return;
  }

  if (message.type === "end-session") {
    if (
      ws !== currentSession.receiver &&
      ws !== currentSession.sender
    ) {
      send(ws, { type: "error", message: "Not a session participant" });
      return;
    }

    removeSession(currentSession, "participant-ended-session");
    return;
  }

  /*
   * WebRTC signaling is relayed only between the two participants.
   * This server does not inspect DataChannel payloads.
   */
  if (validSignal(message)) {
     if (!currentSession.approved) {
       send(ws, {
         type: "error",
         message: "WebRTC signaling requires receiver approval"
       });
       return;
     }

     if (
       (message.type === "webrtc-offer" &&
         ws !== currentSession.receiver) ||
       (message.type === "webrtc-answer" &&
         ws !== currentSession.sender)
     ) {
       send(ws, {
         type: "error",
         message: "WebRTC offer/answer sent by the wrong participant"
       });
       return;
     }

     const peer = otherPeer(currentSession, ws);

    if (!peer || peer.readyState !== WebSocket.OPEN) {
      send(ws, {
        type: "error",
        message: "Peer is not connected"
      });
      return;
    }

    send(peer, {
      type: message.type,
      description: message.description,
      candidate: message.candidate
    });

    return;
  }

  /*
   * Do not implement arbitrary remote commands on the signaling
   * server. A future collaboration command handler must validate
   * receiver-issued authorization on the receiver side.
   */
  send(ws, {
    type: "error",
    message: "Unsupported or unauthorized message type"
  });
}

wss.on("connection", (ws) => {
  ws.isAlive = true;

  ws.on("pong", () => {
    ws.isAlive = true;
  });

  ws.on("message", (data, isBinary) => {
    if (isBinary) {
      send(ws, {
        type: "error",
        message: "Binary signaling messages are not supported"
      });
      return;
    }

    let message;

    try {
      message = JSON.parse(data.toString());
    } catch {
      send(ws, {
        type: "error",
        message: "Malformed JSON"
      });
      return;
    }

    try {
      handleMessage(ws, message);
    } catch (error) {
      console.error("[message] Handler error:", error.message);

      send(ws, {
        type: "error",
        message: "Unable to process message"
      });
    }
  });

  ws.on("close", () => {
    const session = getSession(ws);

    if (session) {
      removeSession(session, "participant-disconnected");
    }
  });

  ws.on("error", (error) => {
    console.error("[websocket] Error:", error.message);
  });
});

server.on("upgrade", (request, socket, head) => {
  const pathname = new URL(
    request.url,
    `http://${request.headers.host || "localhost"}`
  ).pathname;

  if (pathname !== "/ws") {
    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
    return;
  }

  wss.handleUpgrade(request, socket, head, (ws) => {
    wss.emit("connection", ws, request);
  });
});

const heartbeat = setInterval(() => {
  expirePendingSessions();

  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }

    ws.isAlive = false;
    ws.ping();
  }
}, HEARTBEAT_MS);

heartbeat.unref();

server.listen(PORT, HOST, () => {
  console.log("");
  console.log("Chrome Remote Collaboration — signaling server");
  console.log(`Sender page: http://${HOST}:${PORT}/`);
  console.log(`WebSocket:   ws://${HOST}:${PORT}/ws`);
  console.log(`Health:      http://${HOST}:${PORT}/health`);
  console.log("");
});

function shutdown() {
  clearInterval(heartbeat);

  for (const session of sessions.values()) {
    removeSession(session, "server-shutdown");
  }

  wss.close(() => {
    server.close(() => process.exit(0));
  });

  setTimeout(() => process.exit(1), 5_000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
