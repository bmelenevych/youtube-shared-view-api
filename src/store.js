const users = new Map();
const rooms = new Map();

let nextUserId = 1;
let nextRoomId = 1;

export function createUser(name) {
    if (typeof name !== "string" || !name.trim()) {
        throw new Error("User name is required");
    }

    const user = { id: nextUserId++, name: name.trim() };
    users.set(user.id, user);
    return user;
}

export function getUser(id) {
    return users.get(Number(id)) ?? null;
}

export function listUsers() {
    return [...users.values()];
}

export function findOrCreateUser({ id, name }) {
    if (id !== undefined && id !== null) {
        const existing = getUser(id);
        if (existing) return existing;
    }

    return createUser(name);
}

export function createRoom({ title, hostId, hostName, password = "" }) {
    if (typeof title !== "string" || !title.trim()) {
        throw new Error("Room title is required");
    }
    if (typeof password !== "string") {
        throw new Error("Password must be a string");
    }

    let host;
    if (hostId !== undefined && hostId !== null) {
        host = getUser(hostId);
        if (!host) throw new Error("Host user not found");
    } else {
        host = createUser(hostName);
    }

    const room = {
        id: nextRoomId++,
        title: title.trim(),
        password,
        host,
        members: [],
        viewOnlyMembers: [],
        videoUrl: "",
    };

    rooms.set(room.id, room);
    return room;
}

export function getRoom(id) {
    return rooms.get(Number(id)) ?? null;
}

export function listRooms() {
    return [...rooms.values()];
}

export function clearIdleRooms() {
    const removed = [];

    for (const [id, room] of rooms) {
        if (room.members.length === 0) {
            rooms.delete(id);
            removed.push(id);
        }
    }

    return removed;
}

export function serializeRoom(room) {
    return {
        id: room.id,
        title: room.title,
        locked: room.password.length > 0,
        host: room.host,
        members: room.members,
        viewOnlyMembers: room.viewOnlyMembers,
        videoUrl: room.videoUrl ?? "",
    };
}

export function setRoomVideoUrl(roomId, url) {
    const room = getRoom(roomId);
    if (!room) return null;

    room.videoUrl = typeof url === "string" ? url.trim() : "";
    return room;
}

export function joinRoom(roomId, user, { viewOnly = false } = {}) {
    const room = getRoom(roomId);
    if (!room) throw new Error("Room not found");

    if (!room.members.some((member) => member.id === user.id)) {
        room.members.push(user);
    }

    const index = room.viewOnlyMembers.indexOf(user.id);
    if (viewOnly && index === -1) {
        room.viewOnlyMembers.push(user.id);
    } else if (!viewOnly && index !== -1) {
        room.viewOnlyMembers.splice(index, 1);
    }

    return room;
}

export function leaveRoom(roomId, userId) {
    const room = getRoom(roomId);
    if (!room) return null;

    room.members = room.members.filter((member) => member.id !== userId);
    room.viewOnlyMembers = room.viewOnlyMembers.filter((id) => id !== userId);
    return room;
}

export function isViewOnly(room, userId) {
    return room.viewOnlyMembers.includes(userId);
}

export function setViewOnly(roomId, userId, viewOnly) {
    const room = getRoom(roomId);
    if (!room) throw new Error("Room not found");

    const id = Number(userId);
    if (!Number.isInteger(id)) throw new Error("Invalid user id");
    if (!room.members.some((member) => member.id === id)) {
        throw new Error("User is not in the room");
    }
    if (id === room.host.id) {
        throw new Error("Host cannot be view-only");
    }

    const index = room.viewOnlyMembers.indexOf(id);
    if (viewOnly && index === -1) {
        room.viewOnlyMembers.push(id);
    } else if (!viewOnly && index !== -1) {
        room.viewOnlyMembers.splice(index, 1);
    }

    return room;
}
