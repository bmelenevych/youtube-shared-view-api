import http from "node:http";
import express from "express";
import { WebSocketServer, WebSocket } from "ws";
import {
    createUser,
    getUser,
    listUsers,
    findOrCreateUser,
    createRoom,
    getRoom,
    listRooms,
    serializeRoom,
    setRoomVideoUrl,
    joinRoom,
    leaveRoom,
    isViewOnly,
    setViewOnly,
    clearIdleRooms,
} from "./store.js";

const app = express();
const allowedOrigin = process.env.VITE_ALLOWED_ORIGIN || "*";
app.use(express.json());
app.use((req, res, next) => {
    res.header("Access-Control-Allow-Origin", allowedOrigin);
    if (allowedOrigin !== "*") res.header("Vary", "Origin");
    res.header("Access-Control-Allow-Headers", "Content-Type");
    res.header("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
});

function log(scope, ...args) {
    console.log(`[${new Date().toISOString()}] [${scope}]`, ...args);
}

app.use((req, res, next) => {
    const started = Date.now();
    res.on("finish", () => {
        log("http", `${req.method} ${req.originalUrl} -> ${res.statusCode} (${Date.now() - started}ms)`);
    });
    next();
});

app.get("/health", (req, res) => {
    res.json({ status: "ok" });
});

app.post("/api/users", (req, res) => {
    try {
        const user = createUser(req.body?.name);
        log("users", `created user #${user.id} "${user.name}"`);
        res.status(201).json(user);
    } catch (err) {
        log("users", `create failed: ${err.message}`);
        res.status(400).json({ error: err.message });
    }
});

app.get("/api/users", (req, res) => {
    const users = listUsers();
    log("users", `list requested (${users.length} total)`);
    res.json(users);
});

app.get("/api/users/:id", (req, res) => {
    const user = getUser(req.params.id);
    if (!user) {
        log("users", `user #${req.params.id} not found`);
        return res.status(404).json({ error: "User not found" });
    }
    log("users", `fetched user #${user.id} "${user.name}"`);
    res.json(user);
});

app.post("/api/rooms", (req, res) => {
    try {
        const { title, hostId, hostName, password } = req.body ?? {};
        const room = createRoom({ title, hostId, hostName, password });
        log(
            "rooms",
            `created room #${room.id} "${room.title}" host=${room.host.name}#${room.host.id} locked=${room.password.length > 0}`
        );
        res.status(201).json(serializeRoom(room));
    } catch (err) {
        log("rooms", `create failed: ${err.message}`);
        res.status(400).json({ error: err.message });
    }
});

app.get("/api/rooms", (req, res) => {
    const rooms = listRooms();
    log(
        "rooms",
        `list requested (${rooms.length} total: ${rooms.map((r) => `#${r.id}(${r.members.length} members)`).join(", ") || "none"})`
    );
    res.json(rooms.map(serializeRoom));
});

app.get("/api/rooms/:id", (req, res) => {
    const room = getRoom(req.params.id);
    if (!room) {
        log("rooms", `room #${req.params.id} not found`);
        return res.status(404).json({ error: "Room not found" });
    }
    log("rooms", `fetched room #${room.id} "${room.title}" (${room.members.length} members)`);
    res.json(serializeRoom(room));
});

app.use((req, res) => {
    log("http", `404 ${req.method} ${req.originalUrl}`);
    res.status(404).json({ error: "Not found" });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

function send(socket, message) {
    if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(message));
    }
}

function sendError(socket, message) {
    log("ws", `error to client#${socket.context?.clientId}: ${message}`);
    send(socket, { type: "error", message });
}

function broadcast(roomId, message) {
    const data = JSON.stringify(message);
    let recipients = 0;
    for (const client of wss.clients) {
        if (client.readyState === WebSocket.OPEN && client.context.roomId === roomId) {
            client.send(data);
            recipients++;
        }
    }

    const label = message.type === "message" ? `message(${message.data?.type})` : message.type;
    if (message.type !== "message") {
        log("ws", `broadcast ${label} to room#${roomId} (${recipients} client(s))`);
    } else {
        log(
            "ws",
            `broadcast ${label} from ${message.from.name}#${message.from.id} to room#${roomId} (${recipients} client(s))`
        );
    }
}

function leaveCurrentRoom(socket, reason = "leave") {
    const { user, roomId } = socket.context;
    if (user === null || roomId === null) return;

    socket.context = { ...socket.context, user: null, roomId: null };
    const room = leaveRoom(roomId, user.id);
    log(
        "ws",
        `client#${socket.context.clientId} ${user.name}#${user.id} left room#${roomId} (${reason}), members now: ${room ? room.members.length : "room gone"
        }`
    );
    if (room) {
        broadcast(roomId, { type: "room-updated", room: serializeRoom(room) });
    }
}

function handleJoin(socket, payload) {
    const requestedName = payload.name ?? payload.user?.name;
    log(
        "ws",
        `client#${socket.context.clientId} join request room#${payload.roomId} user="${requestedName}" userId=${payload.userId ?? payload.user?.id ?? "new"
        } viewOnly=${Boolean(payload.viewOnly)}`
    );

    const room = getRoom(payload.roomId);
    if (!room) return sendError(socket, "Room not found");

    if (room.password.length > 0) {
        const provided = typeof payload.password === "string" ? payload.password : "";
        if (!provided) {
            log("ws", `client#${socket.context.clientId} join room#${room.id} rejected: password required`);
            return sendError(socket, "Room password required");
        }
        if (provided !== room.password) {
            log("ws", `client#${socket.context.clientId} join room#${room.id} rejected: incorrect password`);
            return sendError(socket, "Incorrect room password");
        }
    }

    let user;
    try {
        user = findOrCreateUser({
            id: payload.userId ?? payload.user?.id,
            name: requestedName,
        });
    } catch (err) {
        return sendError(socket, err.message);
    }

    leaveCurrentRoom(socket, "switching rooms");
    joinRoom(room.id, user, { viewOnly: Boolean(payload.viewOnly) });
    socket.context = { ...socket.context, user, roomId: room.id };
    log(
        "ws",
        `client#${socket.context.clientId} ${user.name}#${user.id} joined room#${room.id} "${room.title
        }", members: ${room.members.map((m) => `${m.name}#${m.id}`).join(", ")}, viewOnly: [${room.viewOnlyMembers
        }]`
    );

    send(socket, { type: "joined", user, room: serializeRoom(room) });
    broadcast(room.id, { type: "room-updated", room: serializeRoom(room) });
}

function handleLeave(socket) {
    if (socket.context.roomId === null) {
        return sendError(socket, "You are not in a room");
    }
    leaveCurrentRoom(socket, "client leave");
    send(socket, { type: "left" });
}

function handleSetViewOnly(socket, payload) {
    const { user, roomId } = socket.context;
    if (user === null || roomId === null) {
        return sendError(socket, "Join a room first");
    }

    const room = getRoom(roomId);
    if (!room) return sendError(socket, "Room not found");

    if (room.host.id !== user.id) {
        return sendError(socket, "Only the host can change member modes");
    }

    let updated;
    try {
        updated = setViewOnly(roomId, payload.userId, Boolean(payload.viewOnly));
    } catch (err) {
        return sendError(socket, err.message);
    }

    const member = updated.members.find((m) => m.id === Number(payload.userId));
    log(
        "ws",
        `client#${socket.context.clientId} host ${user.name}#${user.id} set ${member ? `${member.name}#${member.id}` : `user#${payload.userId}`
        } viewOnly=${Boolean(payload.viewOnly)} in room#${roomId}`
    );
    broadcast(roomId, { type: "room-updated", room: serializeRoom(updated) });
}

function handleMessage(socket, payload) {
    const { user, roomId } = socket.context;
    if (user === null || roomId === null) {
        return sendError(socket, "Join a room first");
    }

    const room = getRoom(roomId);
    if (!room) return sendError(socket, "Room not found");

    if (isViewOnly(room, user.id) && payload.data?.type !== "CHAT") {
        log("ws", `client#${socket.context.clientId} ${user.name}#${user.id} blocked action from view-only user`);
        return sendError(socket, "View-only users cannot control the player");
    }

    const type = payload.data?.type ?? "unknown";
    log(
        "ws",
        `client#${socket.context.clientId} ${user.name}#${user.id} sent ${type} to room#${roomId}: ${JSON.stringify(
            payload.data
        )}`
    );

    const previousVideoUrl = room.videoUrl ?? "";
    if (payload.data?.type === "SET_VIDEO") {
        setRoomVideoUrl(roomId, payload.data.url);
    }

    broadcast(roomId, {
        type: "message",
        from: user,
        data: payload.data,
        sentAt: new Date().toISOString(),
    });

    if ((room.videoUrl ?? "") !== previousVideoUrl) {
        log("rooms", `room#${roomId} current video set to ${room.videoUrl || "(empty)"}`);
        broadcast(roomId, { type: "room-updated", room: serializeRoom(room) });
    }
}

let nextClientId = 1;

wss.on("connection", (socket) => {
    const clientId = nextClientId++;
    socket.context = { clientId, user: null, roomId: null };
    log("ws", `client#${clientId} connected (total open sockets: ${wss.clients.size})`);

    socket.on("message", (raw) => {
        let payload;
        try {
            payload = JSON.parse(raw.toString());
        } catch {
            log("ws", `client#${clientId} sent invalid JSON`);
            return sendError(socket, "Invalid JSON");
        }

        if (!payload || typeof payload !== "object") {
            log("ws", `client#${clientId} sent invalid message`);
            return sendError(socket, "Invalid message");
        }

        log("ws", `client#${clientId} -> ${payload.type}`);

        switch (payload.type) {
            case "join":
                handleJoin(socket, payload);
                break;
            case "leave":
                handleLeave(socket);
                break;
            case "message":
                handleMessage(socket, payload);
                break;
            case "set-view-only":
                handleSetViewOnly(socket, payload);
                break;
            default:
                sendError(socket, `Unknown message type: ${payload.type}`);
        }
    });

    socket.on("close", (code) => {
        log("ws", `client#${clientId} disconnected (code ${code})`);
        leaveCurrentRoom(socket, "disconnect");
    });

    socket.on("error", (err) => {
        log("ws", `client#${clientId} socket error: ${err.message}`);
        leaveCurrentRoom(socket, "socket error");
    });
});

const CLEANUP_INTERVAL_MS = Number(process.env.CLEANUP_INTERVAL_MS) || 60_000;

setInterval(() => {
    const removed = clearIdleRooms();
    if (removed.length > 0) {
        log("cron", `cleared ${removed.length} idle room(s) with 0 members: ${removed.join(", ")}`);
    } else {
        log("cron", "cleanup tick: no idle rooms to clear");
    }
}, CLEANUP_INTERVAL_MS);

const PORT = Number(process.env.PORT) || 3000;
server.listen(PORT, '0.0.0.0', () => {
    log("server", `HTTP API listening on http://localhost:${PORT}`);
    log("server", `WebSocket listening on ws://localhost:${PORT}/ws`);
    log("server", `idle room cleanup every ${CLEANUP_INTERVAL_MS}ms`);
});
