const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { URL } = require("url");
const { DeleteObjectCommand, PutObjectCommand, S3Client } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const { Pool } = require("pg");
const { Server } = require("socket.io");
const { initializeApp: initializeFirebaseApp, cert } = require("firebase-admin/app");
const { getMessaging } = require("firebase-admin/messaging");
const sharp = require("sharp");

loadEnvFile();

const port = process.env.PORT || 3001;
const clientUrl = process.env.CLIENT_URL || "*";
const nativeClientOrigins = ["https://localhost", "http://localhost", "capacitor://localhost"];
const allowedClientOrigins = parseAllowedOrigins(clientUrl, nativeClientOrigins);
const defaultConversationId = process.env.DEFAULT_CONVERSATION_ID || "public";
const messageHistoryLimit = Number(process.env.MESSAGE_HISTORY_LIMIT || 100);
const notificationHistoryLimit = Number(process.env.NOTIFICATION_HISTORY_LIMIT || 100);
const appAndroidLatestVersionCode = Number(process.env.APP_ANDROID_LATEST_VERSION_CODE || 1);
const appAndroidLatestVersionName = process.env.APP_ANDROID_LATEST_VERSION_NAME || "1";
const appAndroidDownloadUrl = process.env.APP_ANDROID_DOWNLOAD_URL || "";
const appAndroidUpdateMessage = process.env.APP_ANDROID_UPDATE_MESSAGE || "old version error";
const maxMessageTextLength = 1000;
const maxUsernameLength = 12;
const maxPingedUsers = 20;
const databaseUrl = process.env.DATABASE_URL;
const userIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const maxProfilePictureSizeBytes = 2 * 1024 * 1024;
const maxProfilePictureUploadBytes = 3 * 1024 * 1024;
const maxChatImageSizeBytes = 5 * 1024 * 1024;
const chatImageUploadAttempts = new Map();
const allowedProfilePictureTypes = new Map([
    ["image/png", "png"],
    ["image/jpeg", "jpg"],
    ["image/webp", "webp"],
]);

if (!databaseUrl) {
    throw new Error("DATABASE_URL is required. Add it to backend/.env before starting the server.");
}

const database = createPostgresDatabase({ connectionString: databaseUrl });
let firebaseMessaging = null;

function resolveFirebaseServiceAccount() {
    const jsonFromEnv = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

    if (jsonFromEnv) {
        try {
            return JSON.parse(jsonFromEnv);
        } catch (error) {
            console.error("FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON:", error.message);
            return null;
        }
    }

    const serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;

    if (serviceAccountPath) {
        if (!fs.existsSync(serviceAccountPath)) {
            console.error("FIREBASE_SERVICE_ACCOUNT_PATH points to a missing file; push notifications disabled.");
            return null;
        }

        return serviceAccountPath;
    }

    return null;
}

function initializeFirebaseMessaging() {
    const serviceAccount = resolveFirebaseServiceAccount();

    if (!serviceAccount) {
        console.error("FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_SERVICE_ACCOUNT_PATH missing; push notifications disabled.");
        return;
    }

    try {
        initializeFirebaseApp({
            credential: cert(serviceAccount),
        });
        firebaseMessaging = getMessaging();
        console.log("firebase messaging initialized for push notifications.");
    } catch (error) {
        console.error("failed to initialize firebase messaging:", error.message);
    }
}

const server = http.createServer(async (req, res) => {
    try {
        setCorsHeaders(req, res);

        if (req.method === "OPTIONS") {
            res.writeHead(204);
            res.end();
            return;
        }

        const requestUrl = new URL(req.url, `http://${req.headers.host}`);

        if (req.method === "GET" && (requestUrl.pathname === "/" || requestUrl.pathname === "/health")) {
            sendJson(res, 200, { status: "ok" });
            return;
        }

        if (req.method === "GET" && requestUrl.pathname === "/app-version") {
            sendJson(res, 200, {
                android: {
                    latestVersionCode: appAndroidLatestVersionCode,
                    latestVersionName: appAndroidLatestVersionName,
                    downloadUrl: appAndroidDownloadUrl,
                    message: appAndroidUpdateMessage,
                },
            });
            return;
        }

        if (req.method === "POST" && requestUrl.pathname === "/uploads/profile-picture") {
            const payload = await readJsonBody(req);
            const upload = await createProfilePictureUpload(payload);

            sendJson(res, 201, upload);
            return;
        }

        if (req.method === "POST" && requestUrl.pathname === "/uploads/profile-picture/file") {
            const contentTypeHeader = Array.isArray(req.headers["content-type"])
                ? req.headers["content-type"][0]
                : req.headers["content-type"];
            const fileName =
                requestUrl.searchParams.get("fileName") || requestUrl.searchParams.get("filename") || "";
            const bytes = await readRawBody(req, maxProfilePictureUploadBytes);
            const upload = await saveProfilePictureFile({ contentTypeHeader, fileName, bytes });

            sendJson(res, 201, upload);
            return;
        }

        if (req.method === "GET" && requestUrl.pathname === "/messages") {
            const conversationId = requestUrl.searchParams.get("conversationId") || defaultConversationId;
            const limit = Number(requestUrl.searchParams.get("limit") || messageHistoryLimit);
            const after = requestUrl.searchParams.get("after");
            const messages = await database.getMessages({ conversationId, limit, after });

            sendJson(res, 200, { messages });
            return;
        }

        if (req.method === "POST" && requestUrl.pathname === "/uploads/chat-image/file") {
            checkChatImageUploadRate(req.socket.remoteAddress);
            const userId = validateUserId(requestUrl.searchParams.get("userId"));
            const conversationId = requestUrl.searchParams.get("conversationId") || defaultConversationId;
            if (!userId) {
                throw httpError(400, "User ID is required");
            }
            const bytes = await readRawBody(req, maxChatImageSizeBytes);
            const image = await saveChatImageFile({ bytes, userId, conversationId });
            sendJson(res, 201, { image });
            return;
        }

        if (req.method === "GET" && requestUrl.pathname === "/notifications") {
            const userId = validateUserId(requestUrl.searchParams.get("userId"));
            const limit = Number(requestUrl.searchParams.get("limit") || notificationHistoryLimit);
            const after = requestUrl.searchParams.get("after");
            const notifications = await database.getNotifications({ userId, limit, after });
            const unreadCount = await database.countUnreadNotifications(userId);

            sendJson(res, 200, { notifications, unreadCount });
            return;
        }

        if (req.method === "POST" && requestUrl.pathname === "/notifications/read") {
            const payload = await readJsonBody(req);
            const userId = validateUserId(payload.userId);

            if (!userId) {
                throw httpError(400, "User ID is required");
            }

            const result = await database.markNotificationsRead({
                userId,
                id: payload.id,
                conversationId: payload.conversationId,
            });

            if (payload.id) {
                io.to(userRoom(userId)).emit("notifications-read", { id: payload.id });
            } else if (payload.conversationId) {
                io.to(userRoom(userId)).emit("notifications-read", {
                    conversationId: payload.conversationId,
                });
            } else {
                io.to(userRoom(userId)).emit("notifications-read", { all: true });
            }

            sendJson(res, 200, result);
            return;
        }

        if (req.method === "POST" && requestUrl.pathname === "/push/subscribe") {
            const payload = await readJsonBody(req);
            const userId = validateUserId(payload.userId);
            const token = validatePushToken(payload.token);

            if (!userId) {
                throw httpError(400, "User ID is required");
            }

            if (!token) {
                throw httpError(400, "Push token is required");
            }

            await database.savePushSubscription({
                userId,
                token,
                conversationId: payload.conversationId || defaultConversationId,
            });

            sendJson(res, 201, { ok: true });
            return;
        }

        if (req.method === "DELETE" && requestUrl.pathname === "/push/subscribe") {
            const payload = await readJsonBody(req);
            const userId = validateUserId(payload.userId);
            const token = validatePushToken(payload.token);

            if (userId && token) {
                await database.removePushSubscription({ userId, token });
            }

            sendJson(res, 200, { ok: true });
            return;
        }

        if (req.method === "GET" && requestUrl.pathname === "/users") {
            const excludeUserId = requestUrl.searchParams.get("exclude") || requestUrl.searchParams.get("excludeUserId");
            const users = await database.listUsers({
                excludeUserId: excludeUserId || null,
                query: requestUrl.searchParams.get("q") || "",
                by: requestUrl.searchParams.get("by") || "all",
                limit: Number(requestUrl.searchParams.get("limit") || 50),
            });

            sendJson(res, 200, { users });
            return;
        }

        const userIdMatch = requestUrl.pathname.match(/^\/users\/([^/]+)$/);
        if (userIdMatch && (req.method === "PUT" || req.method === "POST")) {
            const pathUserId = validateUserId(decodeURIComponent(userIdMatch[1]));

            if (!pathUserId) {
                throw httpError(400, "User ID must be a valid UUID");
            }

            const payload = await readJsonBody(req);
            const username = validateUsername(payload.username);

            if (payload.userId) {
                const bodyUserId = validateUserId(payload.userId);

                if (bodyUserId && bodyUserId !== pathUserId) {
                    throw httpError(400, "User ID mismatch");
                }
            }

            const user = await database.upsertUser({
                userId: pathUserId,
                username: username || undefined,
                lastSeen: Date.now(),
            });

            sendJson(res, 200, { user });
            return;
        }

        if (userIdMatch && req.method === "GET") {
            const pathUserId = validateUserId(decodeURIComponent(userIdMatch[1]));

            if (!pathUserId) {
                throw httpError(400, "User ID must be a valid UUID");
            }

            const user = await database.getUser(pathUserId);

            if (!user) {
                throw httpError(404, "User not found");
            }

            sendJson(res, 200, { user });
            return;
        }

        if (req.method === "GET" && requestUrl.pathname === "/conversations") {
            const userId = validateUserId(requestUrl.searchParams.get("userId"));

            if (!userId) {
                throw httpError(400, "User ID is required");
            }

            const conversations = await database.getConversationsForUser(userId);

            sendJson(res, 200, { conversations });
            return;
        }

        if (req.method === "POST" && requestUrl.pathname === "/conversations") {
            const payload = await readJsonBody(req);
            const conversation = await createConversation(payload);

            for (const memberId of conversation.memberIds) {
                io.to(userRoom(memberId)).emit("conversation-invite", { conversation });
            }

            await notifyConversationInvite(conversation);

            sendJson(res, 201, { conversation });
            return;
        }

        if (req.method === "GET" && requestUrl.pathname === "/notifications/unread-by-conversation") {
            const userId = validateUserId(requestUrl.searchParams.get("userId"));

            if (!userId) {
                throw httpError(400, "User ID is required");
            }

            const unreadByConversation = await database.countUnreadByConversation(userId);

            sendJson(res, 200, { unreadByConversation });
            return;
        }

        const conversationMessagesMatch = requestUrl.pathname.match(/^\/conversations\/([^/]+)\/messages$/);
        if (req.method === "GET" && conversationMessagesMatch) {
            const conversationId = decodeURIComponent(conversationMessagesMatch[1]);
            const limit = Number(requestUrl.searchParams.get("limit") || messageHistoryLimit);
            const after = requestUrl.searchParams.get("after");
            const messages = await database.getMessages({ conversationId, limit, after });

            sendJson(res, 200, { messages });
            return;
        }

        if (req.method === "POST" && conversationMessagesMatch) {
            const conversationId = decodeURIComponent(conversationMessagesMatch[1]);
            const payload = await readJsonBody(req);
            const { message, isNew } = await saveIncomingMessage(payload, conversationId);

            if (isNew) {
                io.to(conversationRoom(conversationId)).emit("message", message);
                await notifyRecipients(message);
            }
            sendJson(res, 201, { message });
            return;
        }

        sendJson(res, 404, { error: "Not found" });
    } catch (error) {
        sendJson(res, error.statusCode || 500, { error: error.message || "Internal server error" });
    }
});

const io = new Server(server, {
    cors: {
        origin: allowedClientOrigins === "*" ? "*" : allowedClientOrigins,
    },
});

io.on("connection", (socket) => {
    const conversationId = socket.handshake.query.conversationId || defaultConversationId;
    socket.data.conversationId = String(conversationId);
    socket.join(conversationRoom(socket.data.conversationId));

    socket.on("identify", (payload) => {
        let userId = null;

        try {
            userId = validateUserId(payload && payload.userId);
        } catch {
            return;
        }

        if (userId) {
            socket.data.userId = userId;
            socket.join(userRoom(userId));
            let username = null;

            try {
                username = validateUsername(payload && payload.username, { allowEmpty: true });
            } catch {
                username = null;
            }

            database.upsertUser({ userId, username: username || undefined, lastSeen: Date.now() }).catch(() => {});
            database.ensurePublicMembership(userId).catch(() => {});
        }
    });

    socket.on("join-conversation", (payload) => {
        const nextId = String((payload && payload.conversationId) || defaultConversationId);
        const previousId = socket.data.conversationId;

        if (previousId && previousId !== nextId) {
            socket.leave(conversationRoom(previousId));
        }

        socket.data.conversationId = nextId;
        socket.join(conversationRoom(nextId));
    });

    socket.on("message", async (payload, ack) => {
        try {
            const { message, isNew } = await saveIncomingMessage(payload, payload.conversationId || conversationId);

            if (isNew) {
                io.to(conversationRoom(message.conversationId)).emit("message", message);
                await notifyRecipients(message);
            }

            if (typeof ack === "function") {
                ack({ ok: true, message });
            }
        } catch (error) {
            if (typeof ack === "function") {
                ack({ ok: false, error: error.message });
            }
        }
    });
});

startServer().catch((error) => {
    console.error("failed to start server:", error.message);
    process.exit(1);
});

async function startServer() {
    initializeFirebaseMessaging();
    await database.initialize();
    cleanupChatImageUploads().catch((error) => console.error("Image cleanup failed:", error.message));
    setInterval(() => {
        cleanupChatImageUploads().catch((error) => console.error("Image cleanup failed:", error.message));
    }, 60 * 60 * 1000).unref();

    server.listen(port, () => {
        console.log("running on port " + port);
    });
}

async function saveIncomingMessage(payload, conversationId) {
    const cleanMessage = validateMessagePayload(payload, conversationId);
    return database.saveMessage(cleanMessage);
}

async function createConversation(payload) {
    if (!payload || typeof payload !== "object") {
        throw httpError(400, "Conversation payload is required");
    }

    const name = String(payload.name || "").trim().slice(0, 80);

    if (!name) {
        throw httpError(400, "Conversation name is required");
    }

    const createdBy = validateUserId(payload.createdBy || payload.userId);
    const memberIds = validateConversationMemberIds(payload.memberIds || payload.userIds, createdBy);

    if (createdBy && !memberIds.includes(createdBy)) {
        memberIds.push(createdBy);
    }

    if (memberIds.length === 0) {
        throw httpError(400, "At least one member is required");
    }

    return database.createConversation({ name, memberIds, createdBy });
}

function validateConversationMemberIds(value, excludeUserId) {
    if (value === undefined || value === null) {
        return [];
    }

    if (!Array.isArray(value)) {
        throw httpError(400, "memberIds must be an array");
    }

    const seen = new Set();
    const memberIds = [];

    for (const rawValue of value) {
        if (memberIds.length >= 20) {
            break;
        }

        const memberId = validateUserId(rawValue);

        if (!memberId || seen.has(memberId)) {
            continue;
        }

        seen.add(memberId);
        memberIds.push(memberId);
    }

    return memberIds;
}

async function notifyRecipients(message) {
    const pingedUserIds = message.pingedUserIds || [];
    const replyRecipientId = message.replyTo?.userId || null;
    const notifyReplyAuthor = replyRecipientId &&
        replyRecipientId.toLowerCase() !== (message.userId || "").toLowerCase();

    if (notifyReplyAuthor) {
        const replyText = message.text.trim();
        const preview = replyText
            ? `${replyText.slice(0, 160)}${replyText.length > 160 ? "..." : ""}`
            : "a photo";

        await notifyUsers({
            conversationId: message.conversationId,
            type: "reply",
            title: message.sender,
            body: `Replied to your message: ${preview}`,
            data: {
                messageId: message.id,
                replyToMessageId: message.replyTo.id,
                profilePictureUrl: message.profilePictureUrl || null,
                profilePictureIndex: message.profilePictureIndex,
            },
        }, [replyRecipientId]);
    }

    const recipientUserIds = pingedUserIds.filter(
        (userId) => !notifyReplyAuthor || userId.toLowerCase() !== replyRecipientId.toLowerCase()
    );

    if (recipientUserIds.length > 0) {
        await notifyUsers({
            conversationId: message.conversationId,
            type: "message",
            title: message.sender,
            body: message.text || "Image",
            data: {
                messageId: message.id,
                profilePictureUrl: message.profilePictureUrl || null,
                profilePictureIndex: message.profilePictureIndex,
                pingedUserIds: recipientUserIds,
            },
        }, recipientUserIds);
    }
}

async function notifyConversationInvite(conversation) {
    const recipientUserIds = conversation.memberIds.filter(
        (userId) => userId.toLowerCase() !== conversation.createdBy?.toLowerCase()
    );

    await notifyUsers({
        conversationId: conversation.id,
        type: "system",
        title: "KHN Chat",
        body: `Invitation: ${conversation.name}`,
        data: {},
    }, recipientUserIds);
}

async function notifyUsers(notificationPayload, recipientUserIds) {
    if (recipientUserIds.length === 0) {
        return;
    }

    for (const userId of recipientUserIds) {
        const notification = await database.saveNotification({
            ...notificationPayload,
            userId,
        });

        io.to(userRoom(userId)).emit("notification", notification);
    }

    if (firebaseMessaging) {
        await sendPushNotifications(notificationPayload, recipientUserIds);
    } else {
        console.log("push: firebase messaging not initialized; device push skipped.");
    }
}

async function sendPushNotifications(notification, recipientUserIds) {
    if (recipientUserIds.length === 0) {
        return;
    }

    const subscriptions = await database.getPushSubscriptionsForUserIds(recipientUserIds);
    if (subscriptions.length === 0) {
        console.log(`push: no stored subscriptions for recipient(s) ${recipientUserIds.length}; skipping.`);
        return;
    }

    const tokens = subscriptions.map((subscription) => subscription.token);

    try {
        const response = await firebaseMessaging.sendEachForMulticast({
            tokens,
            notification: {
                title: notification.title,
                body: notification.body,
            },
            data: {
                title: notification.title,
                body: notification.body,
                conversationId: notification.conversationId,
                ...(notification.data?.messageId ? { messageId: notification.data.messageId } : {}),
                profilePictureUrl: notification.data?.profilePictureUrl || "",
            },
        });

        const failed = response.responses.filter((result) => !result.success).length;
        console.log(`push: sent to ${tokens.length} token(s), ${failed} failed.`);

        response.responses.forEach((result, index) => {
            if (!result.success && result.error) {
                console.log(
                    `push: token[${index}] failed: ${result.error.code || "unknown"} - ${result.error.message || ""}`
                );
            }
        });

        const staleTokens = response.responses
            .map((result, index) => (result.success ? null : tokens[index]))
            .filter(Boolean);

        for (const token of staleTokens) {
            await database.deletePushSubscriptionByToken(token);
        }
    } catch (error) {
        console.error("failed to send push notifications:", error.message);
    }
}

function validateMessagePayload(payload, conversationId) {
    if (!payload || typeof payload !== "object") {
        throw httpError(400, "Message payload is required");
    }

    const text = String(payload.text || "").trim();
    const sender = String(payload.sender || "unnamed").trim();
    const userId = validateUserId(payload.userId);
    const profilePictureIndex = Number(payload.profilePictureIndex || 0);
    const profilePictureUrl = validateProfilePictureUrl(payload.profilePictureUrl);
    const pingedUserIds = validatePingedUserIds(payload.pingedUserIds, userId);
    const imageId = validateUserId(payload.imageId);
    const replyToMessageId = validateReplyToMessageId(payload.replyToMessageId);
    const id = validateUserId(payload.id) || crypto.randomUUID();

    if (!text && !imageId) {
        throw httpError(400, "Message text or an image is required");
    }

    if (imageId && !userId) {
        throw httpError(400, "User ID is required for image messages");
    }

    if (text.length > maxMessageTextLength) {
        throw httpError(400, "Message text is above limit");
    }

    return {
        id,
        imageId,
        conversationId: String(conversationId || defaultConversationId),
        text,
        sender: sender || "unnamed",
        userId,
        profilePictureIndex: Number.isFinite(profilePictureIndex) ? profilePictureIndex : 0,
        profilePictureUrl,
        pingedUserIds,
        replyToMessageId,
    };
}

function validateReplyToMessageId(value) {
    if (value === undefined || value === null || value === "") {
        return null;
    }

    const messageId = String(value).trim();

    if (!userIdPattern.test(messageId)) {
        throw httpError(400, "Reply target is invalid");
    }

    return messageId.toLowerCase();
}

function validateUserId(value) {
    if (value === undefined || value === null || value === "") {
        return null;
    }

    const userId = String(value).trim();

    if (!userIdPattern.test(userId)) {
        throw httpError(400, "User ID must be a valid UUID");
    }

    return userId;
}

function validateUsername(value, options = {}) {
    if (value === undefined || value === null) {
        if (options.allowEmpty) {
            return null;
        }

        return null;
    }

    const username = String(value).trim();

    if (!username) {
        return null;
    }

    if (username.length > maxUsernameLength) {
        throw httpError(400, `Username must be ${maxUsernameLength} characters or fewer`);
    }

    return username;
}

function validatePingedUserIds(value, excludeUserId) {
    if (value === undefined || value === null) {
        return [];
    }

    if (!Array.isArray(value)) {
        throw httpError(400, "pingedUserIds must be an array");
    }

    const seen = new Set();
    const pingedUserIds = [];

    for (const rawValue of value) {
        if (pingedUserIds.length >= maxPingedUsers) {
            break;
        }

        const pingedUserId = validateUserId(rawValue);

        if (!pingedUserId || pingedUserId === excludeUserId || seen.has(pingedUserId)) {
            continue;
        }

        seen.add(pingedUserId);
        pingedUserIds.push(pingedUserId);
    }

    return pingedUserIds;
}

function validatePushToken(value) {
    if (value === undefined || value === null) {
        return null;
    }

    const token = String(value).trim();

    if (!token || token.length > 4096) {
        return null;
    }

    return token;
}

async function createProfilePictureUpload(payload) {
    const upload = validateProfilePictureUploadPayload(payload);
    const config = getS3ProfilePictureConfig();
    const objectKey = `profile-pictures/${crypto.randomUUID()}.${upload.extension}`;
    const publicUrl = `${config.publicBaseUrl}/${objectKey}`;
    const command = new PutObjectCommand({
        Bucket: config.bucket,
        Key: objectKey,
        ContentType: upload.contentType,
    });
    const uploadUrl = await getSignedUrl(config.client, command, { expiresIn: 300 });

    return {
        uploadUrl,
        publicUrl,
        key: objectKey,
    };
}

function checkChatImageUploadRate(address) {
    const now = Date.now();
    for (const [key, attempt] of chatImageUploadAttempts) {
        if (now - attempt.startedAt >= 60 * 1000) {
            chatImageUploadAttempts.delete(key);
        }
    }
    const attempt = chatImageUploadAttempts.get(address) || { startedAt: now, count: 0 };
    if (attempt.count >= 10) {
        throw httpError(429, "Too many image uploads. Please wait a minute.");
    }
    attempt.count += 1;
    chatImageUploadAttempts.set(address, attempt);
}

async function saveChatImageFile({ bytes, userId, conversationId }) {
    if (!bytes.length || bytes.length > maxChatImageSizeBytes) {
        throw httpError(400, "Image must be nonempty and 5 MB or smaller");
    }
    let output;
    try {
        const input = sharp(bytes, { limitInputPixels: 40 * 1000 * 1000 });
        const metadata = await input.metadata();
        if (!["jpeg", "png", "webp"].includes(metadata.format) || (metadata.pages || 1) > 1) {
            throw new Error("Unsupported image");
        }
        output = await input.rotate()
            .resize({ width: 2560, height: 2560, fit: "inside", withoutEnlargement: true })
            .webp({ quality: 90 }).toBuffer({ resolveWithObject: true });
    } catch {
        throw httpError(400, "Use a valid, still PNG, JPG, or WebP image (up to 40 megapixels)");
    }
    if (output.data.length > maxChatImageSizeBytes) {
        throw httpError(400, "Image must be 5 MB or smaller");
    }
    const config = getS3ProfilePictureConfig();
    const id = crypto.randomUUID();
    const image = {
        id,
        key: `chat-images/${id}.webp`,
        contentType: "image/webp",
        sizeBytes: output.data.length,
        width: output.info.width,
        height: output.info.height,
    };
    await config.client.send(new PutObjectCommand({
        Bucket: config.bucket,
        Key: image.key,
        Body: output.data,
        ContentType: image.contentType,
    }));
    try {
        await database.saveChatImageUpload({ image, userId, conversationId });
    } catch (error) {
        await config.client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: image.key })).catch(() => {});
        throw error;
    }
    return { ...image, url: `${config.publicBaseUrl}/${image.key}` };
}

async function cleanupChatImageUploads() {
    await database.removeExpiredChatImageUploads(async (image) => {
        const config = getS3ProfilePictureConfig();
        await config.client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: image.key }));
    });
}

async function saveProfilePictureFile({ contentTypeHeader, fileName, bytes }) {
    const rawContentType = String(contentTypeHeader || "").split(",")[0];
    const contentType = normalizeProfilePictureContentType(rawContentType, fileName);
    const extension = allowedProfilePictureTypes.get(contentType);

    if (!extension) {
        throw httpError(400, "Profile picture must be a PNG, JPG, or WebP image");
    }

    if (!bytes || bytes.length === 0) {
        throw httpError(400, "Profile picture is empty");
    }

    if (bytes.length > maxProfilePictureSizeBytes) {
        throw httpError(400, "Profile picture must be 2 MB or smaller");
    }

    const config = getS3ProfilePictureConfig();
    const objectKey = `profile-pictures/${crypto.randomUUID()}.${extension}`;

    await config.client.send(
        new PutObjectCommand({
            Bucket: config.bucket,
            Key: objectKey,
            Body: bytes,
            ContentType: contentType,
        })
    );

    return {
        publicUrl: `${config.publicBaseUrl}/${objectKey}`,
        key: objectKey,
    };
}

function getS3ProfilePictureConfig() {
    const bucket = process.env.S3_PROFILE_PICTURES_BUCKET;
    const publicBaseUrl = normalizeUrlBase(process.env.S3_PROFILE_PICTURES_PUBLIC_BASE_URL);

    if (!process.env.AWS_REGION || !bucket || !publicBaseUrl) {
        throw httpError(500, "S3 profile picture uploads are not configured");
    }

    return {
        bucket,
        publicBaseUrl,
        client: new S3Client({
            region: process.env.AWS_REGION,
            requestChecksumCalculation: "WHEN_REQUIRED",
        }),
    };
}

function validateProfilePictureUploadPayload(payload) {
    if (!payload || typeof payload !== "object") {
        throw httpError(400, "Upload metadata is required");
    }

    const contentType = normalizeProfilePictureContentType(payload.contentType, payload.fileName);
    const sizeBytes = Number(payload.sizeBytes);
    const extension = allowedProfilePictureTypes.get(contentType);

    if (!extension) {
        throw httpError(400, "Profile picture must be a PNG, JPG, or WebP image");
    }

    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
        throw httpError(400, "Profile picture size is required");
    }

    if (sizeBytes > maxProfilePictureSizeBytes) {
        throw httpError(400, "Profile picture must be 2 MB or smaller");
    }

    return {
        contentType,
        sizeBytes,
        extension,
    };
}

function normalizeProfilePictureContentType(contentType, fileName) {
    let normalized = String(contentType || "")
        .trim()
        .toLowerCase()
        .split(";")[0]
        .trim();

    const aliases = new Map([
        ["image/jpg", "image/jpeg"],
        ["image/pjpeg", "image/jpeg"],
        ["image/x-jpeg", "image/jpeg"],
        ["image/x-png", "image/png"],
    ]);

    if (aliases.has(normalized)) {
        normalized = aliases.get(normalized);
    }

    if (!normalized || normalized === "application/octet-stream") {
        normalized = inferProfilePictureContentTypeFromFileName(fileName) || normalized;
    }

    return normalized;
}

function inferProfilePictureContentTypeFromFileName(fileName) {
    const extension = String(fileName || "").trim().toLowerCase().split(".").pop();

    if (extension === "png") {
        return "image/png";
    }

    if (extension === "jpg" || extension === "jpeg") {
        return "image/jpeg";
    }

    if (extension === "webp") {
        return "image/webp";
    }

    return null;
}

function validateProfilePictureUrl(value) {
    if (!value) {
        return null;
    }

    const profilePictureUrl = String(value).trim();
    const publicBaseUrl = normalizeUrlBase(process.env.S3_PROFILE_PICTURES_PUBLIC_BASE_URL);

    if (!publicBaseUrl || !profilePictureUrl.startsWith(`${publicBaseUrl}/profile-pictures/`)) {
        throw httpError(400, "Profile picture URL is not allowed");
    }

    return profilePictureUrl;
}

const messageSelectColumns = `
    m.id,
    m.conversation_id,
    m.text,
    m.sender,
    m.user_id,
    m.timestamp,
    m.profile_picture_index,
    m.profile_picture_url,
    m.pinged_user_ids,
    m.image,
    p.id AS reply_id,
    p.sender AS reply_sender,
    p.user_id AS reply_user_id,
    p.text AS reply_text,
    p.profile_picture_index AS reply_profile_picture_index,
    p.profile_picture_url AS reply_profile_picture_url,
    p.image AS reply_image
`;

async function getMessageById(queryable, id) {
    const result = await queryable.query(
        `
            SELECT ${messageSelectColumns}
            FROM messages m
            LEFT JOIN messages p ON p.id = m.reply_to_message_id
            WHERE m.id = $1
        `,
        [id]
    );

    return result.rows[0] ? mapMessageRow(result.rows[0]) : null;
}

function createPostgresDatabase(config) {
    const pool = new Pool({
        connectionString: config.connectionString,
        ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: false } : undefined,
    });

    return {
        async initialize() {
            await pool.query(`
                CREATE TABLE IF NOT EXISTS messages (
                    id UUID PRIMARY KEY,
                    conversation_id TEXT NOT NULL,
                    text TEXT NOT NULL,
                    sender TEXT NOT NULL,
                    timestamp BIGINT NOT NULL,
                    profile_picture_index INTEGER NOT NULL DEFAULT 0,
                    reply_to_message_id UUID REFERENCES messages (id) ON DELETE SET NULL,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );

                CREATE INDEX IF NOT EXISTS messages_conversation_timestamp_idx
                    ON messages (conversation_id, timestamp);
            `);

            await pool.query(`
                ALTER TABLE messages
                ADD COLUMN IF NOT EXISTS profile_picture_url TEXT;

                ALTER TABLE messages
                ADD COLUMN IF NOT EXISTS user_id UUID;

                ALTER TABLE messages
                ADD COLUMN IF NOT EXISTS pinged_user_ids JSONB;

                ALTER TABLE messages
                ADD COLUMN IF NOT EXISTS image JSONB;

                ALTER TABLE messages
                ADD COLUMN IF NOT EXISTS reply_to_message_id UUID REFERENCES messages (id) ON DELETE SET NULL;

                CREATE INDEX IF NOT EXISTS messages_reply_to_message_id_idx
                    ON messages (reply_to_message_id);
            `);

            await pool.query(`
                CREATE TABLE IF NOT EXISTS notifications (
                    id UUID PRIMARY KEY,
                    user_id UUID NOT NULL,
                    conversation_id TEXT NOT NULL,
                    type TEXT NOT NULL DEFAULT 'message',
                    title TEXT NOT NULL,
                    body TEXT NOT NULL,
                    data JSONB,
                    is_read BOOLEAN NOT NULL DEFAULT FALSE,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );

                CREATE INDEX IF NOT EXISTS notifications_user_created_idx
                    ON notifications (user_id, created_at DESC);
            `);

            await pool.query(`
                CREATE TABLE IF NOT EXISTS push_subscriptions (
                    id UUID PRIMARY KEY,
                    user_id UUID NOT NULL,
                    token TEXT NOT NULL,
                    conversation_id TEXT NOT NULL,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    UNIQUE (user_id, token)
                );

                CREATE INDEX IF NOT EXISTS push_subscriptions_user_idx
                    ON push_subscriptions (user_id);
            `);

            await pool.query(`
                CREATE TABLE IF NOT EXISTS conversations (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    created_by UUID,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );

                CREATE TABLE IF NOT EXISTS conversation_members (
                    conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
                    user_id UUID NOT NULL,
                    joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    PRIMARY KEY (conversation_id, user_id)
                );

                CREATE INDEX IF NOT EXISTS conversation_members_user_idx
                    ON conversation_members (user_id);

                CREATE TABLE IF NOT EXISTS chat_image_uploads (
                    id UUID PRIMARY KEY,
                    conversation_id TEXT NOT NULL REFERENCES conversations (id),
                    user_id UUID NOT NULL,
                    image JSONB NOT NULL,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'deleted')),
                    message_id UUID REFERENCES messages (id) ON DELETE SET NULL
                );

                ALTER TABLE chat_image_uploads
                ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'sent', 'deleted'));

                ALTER TABLE chat_image_uploads
                ADD COLUMN IF NOT EXISTS message_id UUID REFERENCES messages (id) ON DELETE SET NULL;
            `);

            await pool.query(
                `
                    INSERT INTO conversations (id, name)
                    VALUES ($1, $2)
                    ON CONFLICT (id) DO NOTHING
                `,
                [defaultConversationId, "General"]
            );

            await pool.query(
                `
                    UPDATE conversations
                    SET name = $2
                    WHERE id = $1 AND name = $3
                `,
                [defaultConversationId, "General", "Public"]
            );

            await pool.query(`
                CREATE TABLE IF NOT EXISTS users (
                    id UUID PRIMARY KEY,
                    username TEXT NOT NULL DEFAULT 'unnamed',
                    last_seen BIGINT NOT NULL DEFAULT 0,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );

                CREATE INDEX IF NOT EXISTS users_username_idx
                    ON users (username);

                CREATE INDEX IF NOT EXISTS users_last_seen_idx
                    ON users (last_seen DESC);

                ALTER TABLE users
                ADD COLUMN IF NOT EXISTS tag TEXT;

                CREATE INDEX IF NOT EXISTS users_tag_idx
                    ON users (tag);
            `);

            await pool.query(`
                INSERT INTO users (id, username, last_seen)
                SELECT
                    user_id AS id,
                    COALESCE(MAX(username), 'unnamed') AS username,
                    COALESCE(MAX(seen_at), 0)::BIGINT AS last_seen
                FROM (
                    SELECT user_id, sender AS username, timestamp AS seen_at
                    FROM messages
                    WHERE user_id IS NOT NULL
                    UNION ALL
                    SELECT user_id, title AS username, EXTRACT(EPOCH FROM created_at) * 1000 AS seen_at
                    FROM notifications
                    WHERE user_id IS NOT NULL AND type = 'message'
                    UNION ALL
                    SELECT user_id, NULL AS username, EXTRACT(EPOCH FROM created_at) * 1000 AS seen_at
                    FROM push_subscriptions
                    WHERE user_id IS NOT NULL
                ) AS legacy
                GROUP BY user_id
                ON CONFLICT (id) DO NOTHING
            `);

            await backfillUserTags(pool);
        },

        async upsertUser({ userId, username, lastSeen, client }) {
            if (!userId) {
                return null;
            }

            const runner = client || pool;
            const cleanUsername = username ? String(username).trim() : "";
            const seenAt = Number.isFinite(Number(lastSeen)) ? Number(lastSeen) : Date.now();
            const tag = getUserTag(userId);

            if (cleanUsername) {
                const result = await runner.query(
                    `
                        INSERT INTO users (id, username, tag, last_seen, updated_at)
                        VALUES ($1, $2, $3, $4, NOW())
                        ON CONFLICT (id) DO UPDATE
                            SET username = EXCLUDED.username,
                                tag = EXCLUDED.tag,
                                last_seen = GREATEST(users.last_seen, EXCLUDED.last_seen),
                                updated_at = NOW()
                        RETURNING id, username, tag, last_seen
                    `,
                    [userId, cleanUsername, tag, seenAt]
                );

                return mapUserRow(result.rows[0]);
            }

            const result = await runner.query(
                `
                    INSERT INTO users (id, tag, last_seen)
                    VALUES ($1, $2, $3)
                    ON CONFLICT (id) DO UPDATE
                        SET tag = EXCLUDED.tag,
                            last_seen = GREATEST(users.last_seen, EXCLUDED.last_seen),
                            updated_at = NOW()
                    RETURNING id, username, tag, last_seen
                `,
                [userId, tag, seenAt]
            );

            return mapUserRow(result.rows[0]);
        },

        async getUser(userId) {
            if (!userId) {
                return null;
            }

            const result = await pool.query(
                `
                    SELECT id, username, tag, last_seen
                    FROM users
                    WHERE id = $1
                `,
                [userId]
            );

            if (!result.rows.length) {
                return null;
            }

            return mapUserRow(result.rows[0]);
        },

        async ensurePublicMembership(userId) {
            if (!userId) {
                return;
            }

            await pool.query(
                `
                    INSERT INTO conversations (id, name)
                    VALUES ($1, $2)
                    ON CONFLICT (id) DO NOTHING
                `,
                [defaultConversationId, "General"]
            );

            await pool.query(
                `
                    INSERT INTO conversation_members (conversation_id, user_id)
                    VALUES ($1, $2)
                    ON CONFLICT DO NOTHING
                `,
                [defaultConversationId, userId]
            );

            await this.upsertUser({ userId, lastSeen: Date.now() });
        },

        async saveChatImageUpload({ image, userId, conversationId }) {
            await pool.query(
                "INSERT INTO chat_image_uploads (id, conversation_id, user_id, image) VALUES ($1, $2, $3, $4)",
                [image.id, conversationId, userId, JSON.stringify(image)]
            );
        },

        async removeExpiredChatImageUploads(deleteImage) {
            const client = await pool.connect();
            try {
                await client.query("BEGIN");
                const uploads = await client.query(
                    `SELECT id, image FROM chat_image_uploads
                     WHERE status = 'pending' AND created_at <= NOW() - INTERVAL '24 hours'
                     LIMIT 100 FOR UPDATE SKIP LOCKED`
                );
                for (const upload of uploads.rows) {
                    await deleteImage(upload.image);
                    await client.query("UPDATE chat_image_uploads SET status = 'deleted' WHERE id = $1", [upload.id]);
                }
                await client.query("COMMIT");
            } catch (error) {
                await client.query("ROLLBACK");
                throw error;
            } finally {
                client.release();
            }
        },

        async saveMessage(message) {
            const id = message.id;
            const timestamp = Date.now();
            const client = await pool.connect();

            try {
                await client.query("BEGIN");
                await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [id]);
                const existing = await client.query("SELECT * FROM messages WHERE id = $1", [id]);
                if (existing.rows.length) {
                    const saved = mapMessageRow(existing.rows[0]);
                    if (saved.conversationId !== message.conversationId || saved.userId !== message.userId ||
                        saved.text !== message.text || (saved.image?.id || null) !== message.imageId ||
                        (existing.rows[0].reply_to_message_id || null) !== message.replyToMessageId) {
                        throw httpError(409, "Message ID is already in use");
                    }
                    const duplicate = await getMessageById(client, id);
                    await client.query("COMMIT");
                    return { message: duplicate, isNew: false };
                }

                if (message.replyToMessageId) {
                    const replyTarget = await client.query(
                        "SELECT id, conversation_id FROM messages WHERE id = $1 FOR SHARE",
                        [message.replyToMessageId]
                    );
                    if (!replyTarget.rows.length ||
                        replyTarget.rows[0].conversation_id !== message.conversationId) {
                        throw httpError(400, "failed couldn't find the reply user");
                    }
                }

                let image = null;
                if (message.imageId) {
                    const upload = await client.query(
                        `SELECT image FROM chat_image_uploads
                         WHERE id = $1 AND conversation_id = $2 AND user_id = $3
                         AND status = 'pending' AND created_at > NOW() - INTERVAL '24 hours' FOR UPDATE`,
                        [message.imageId, message.conversationId, message.userId]
                    );
                    if (!upload.rows.length) {
                        throw httpError(400, "Image upload expired or is unavailable. Please upload it again.");
                    }
                    image = upload.rows[0].image;
                }

                if (message.userId && message.conversationId === defaultConversationId) {
                    await client.query(
                        `
                            INSERT INTO conversation_members (conversation_id, user_id)
                            VALUES ($1, $2)
                            ON CONFLICT DO NOTHING
                        `,
                        [defaultConversationId, message.userId]
                    );
                }

                await client.query(
                    `
                        INSERT INTO messages (
                            id,
                            conversation_id,
                            text,
                            sender,
                            user_id,
                            timestamp,
                            profile_picture_index,
                            profile_picture_url,
                            pinged_user_ids,
                            image,
                            reply_to_message_id
                        )
                        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
                    `,
                    [
                        id,
                        message.conversationId,
                        message.text,
                        message.sender,
                        message.userId,
                        timestamp,
                        message.profilePictureIndex,
                        message.profilePictureUrl,
                        JSON.stringify(message.pingedUserIds || []),
                        JSON.stringify(image),
                        message.replyToMessageId,
                    ]
                );

                if (message.imageId) {
                    await client.query(
                        "UPDATE chat_image_uploads SET status = 'sent', message_id = $2 WHERE id = $1",
                        [message.imageId, id]
                    );
                }

                if (message.userId) {
                    await this.upsertUser({
                        userId: message.userId,
                        username: message.sender && message.sender !== "unnamed" ? message.sender : undefined,
                        lastSeen: timestamp,
                        client,
                    });
                }

                const saved = await getMessageById(client, id);
                await client.query("COMMIT");
                return { message: saved, isNew: true };
            } catch (error) {
                await client.query("ROLLBACK");
                throw error;
            } finally {
                client.release();
            }
        },

        async getMessages({ conversationId, limit, after }) {
            const safeLimit = Math.min(Math.max(Number(limit) || messageHistoryLimit, 1), 500);
            const afterTimestamp = Number(after);
            const params = [conversationId, safeLimit];
            let afterClause = "";

            if (after && Number.isFinite(afterTimestamp)) {
                params.push(afterTimestamp);
                afterClause = "AND m.timestamp > $3";
            }

            const result = await pool.query(
                `
                    SELECT ${messageSelectColumns}
                    FROM messages m
                    LEFT JOIN messages p ON p.id = m.reply_to_message_id
                    WHERE m.conversation_id = $1
                    ${afterClause}
                    ORDER BY m.timestamp DESC
                    LIMIT $2
                `,
                params
            );

            return result.rows.reverse().map(mapMessageRow);
        },

        async saveNotification(notification) {
            const id = crypto.randomUUID();

            const result = await pool.query(
                `
                    INSERT INTO notifications (
                        id,
                        user_id,
                        conversation_id,
                        type,
                        title,
                        body,
                        data
                    )
                    VALUES ($1, $2, $3, $4, $5, $6, $7)
                    RETURNING
                        id,
                        user_id,
                        conversation_id,
                        type,
                        title,
                        body,
                        data,
                        is_read,
                        created_at
                `,
                [
                    id,
                    notification.userId,
                    notification.conversationId,
                    notification.type || "message",
                    notification.title,
                    notification.body,
                    JSON.stringify(notification.data || {}),
                ]
            );

            if (notification.userId) {
                await this.upsertUser({ userId: notification.userId, lastSeen: Date.now() }).catch(() => {});
            }

            return mapNotificationRow(result.rows[0]);
        },

        async getNotifications({ userId, limit, after }) {
            if (!userId) {
                return [];
            }

            const safeLimit = Math.min(Math.max(Number(limit) || notificationHistoryLimit, 1), 500);
            const afterDate = new Date(Number(after));
            const params = [userId, safeLimit];
            let afterClause = "";

            if (after && Number.isFinite(afterDate.getTime())) {
                params.push(afterDate);
                afterClause = "AND created_at < $3";
            }

            const result = await pool.query(
                `
                    SELECT
                        id,
                        user_id,
                        conversation_id,
                        type,
                        title,
                        body,
                        data,
                        is_read,
                        created_at
                    FROM notifications
                    WHERE user_id = $1
                    ${afterClause}
                    ORDER BY created_at DESC
                    LIMIT $2
                `,
                params
            );

            return result.rows.map(mapNotificationRow);
        },

        async markNotificationsRead({ userId, id, conversationId }) {
            if (!userId) {
                return { updated: 0 };
            }

            const params = [userId];
            let extraClause = "";

            if (id) {
                params.push(id);
                extraClause = "AND id = $2";
            } else if (conversationId) {
                params.push(String(conversationId));
                extraClause = "AND conversation_id = $2";
            }

            const result = await pool.query(
                `
                    UPDATE notifications
                    SET is_read = TRUE
                    WHERE user_id = $1
                    ${extraClause}
                `,
                params
            );

            return { updated: result.rowCount };
        },

        async countUnreadNotifications(userId) {
            if (!userId) {
                return 0;
            }

            const result = await pool.query(
                `
                    SELECT COUNT(*)::int AS count
                    FROM notifications
                    WHERE user_id = $1 AND is_read = FALSE
                `,
                [userId]
            );

            return result.rows[0].count;
        },

        async savePushSubscription({ userId, token, conversationId }) {
            await pool.query(
                `
                    INSERT INTO push_subscriptions (id, user_id, token, conversation_id)
                    VALUES ($1, $2, $3, $4)
                    ON CONFLICT (user_id, token) DO UPDATE
                        SET conversation_id = EXCLUDED.conversation_id
                `,
                [crypto.randomUUID(), userId, token, conversationId]
            );

            if (userId) {
                await this.upsertUser({ userId, lastSeen: Date.now() }).catch(() => {});
            }
        },

        async removePushSubscription({ userId, token }) {
            await pool.query(
                `
                    DELETE FROM push_subscriptions
                    WHERE user_id = $1 AND token = $2
                `,
                [userId, token]
            );
        },

        async deletePushSubscriptionByToken(token) {
            await pool.query(
                `
                    DELETE FROM push_subscriptions
                    WHERE token = $1
                `,
                [token]
            );
        },

        async getPushSubscriptionsForUserIds(userIds) {
            if (userIds.length === 0) {
                return [];
            }

            const result = await pool.query(
                `
                    SELECT user_id, token
                    FROM push_subscriptions
                    WHERE user_id = ANY($1)
                `,
                [userIds]
            );

            return result.rows;
        },

        async createConversation({ name, memberIds, createdBy }) {
            const id = crypto.randomUUID();
            const client = await pool.connect();

            try {
                await client.query("BEGIN");
                await client.query(
                    `
                        INSERT INTO conversations (id, name, created_by)
                        VALUES ($1, $2, $3)
                    `,
                    [id, name, createdBy]
                );

                for (const memberId of memberIds) {
                    await client.query(
                        `
                            INSERT INTO conversation_members (conversation_id, user_id)
                            VALUES ($1, $2)
                            ON CONFLICT DO NOTHING
                        `,
                        [id, memberId]
                    );
                }

                for (const memberId of memberIds) {
                    await client.query(
                        `
                            INSERT INTO users (id, tag, last_seen)
                            VALUES ($1, $2, $3)
                            ON CONFLICT (id) DO UPDATE
                                SET tag = EXCLUDED.tag,
                                    last_seen = GREATEST(users.last_seen, EXCLUDED.last_seen),
                                    updated_at = NOW()
                        `,
                        [memberId, getUserTag(memberId), Date.now()]
                    );
                }

                await client.query("COMMIT");
            } catch (error) {
                await client.query("ROLLBACK");
                throw error;
            } finally {
                client.release();
            }

            const members = await this.getConversationMembers(id);

            return {
                id,
                name,
                createdBy,
                createdAt: Date.now(),
                memberIds: members,
            };
        },

        async getConversationMembers(conversationId) {
            const result = await pool.query(
                `
                    SELECT user_id
                    FROM conversation_members
                    WHERE conversation_id = $1
                    ORDER BY joined_at ASC
                `,
                [conversationId]
            );

            return result.rows.map((row) => row.user_id);
        },

        async getConversationsForUser(userId) {
            if (!userId) {
                return [];
            }

            await this.ensurePublicMembership(userId);

            const result = await pool.query(
                `
                    SELECT
                        c.id,
                        c.name,
                        c.created_by,
                        c.created_at,
                        COALESCE(m.last_message_at, NULL) AS last_message_at,
                        (
                            SELECT COUNT(*)
                            FROM conversation_members cm2
                            WHERE cm2.conversation_id = c.id
                        )::int AS member_count
                    FROM conversations c
                    INNER JOIN conversation_members cm ON cm.conversation_id = c.id
                    LEFT JOIN (
                        SELECT conversation_id, MAX(timestamp) AS last_message_at
                        FROM messages
                        GROUP BY conversation_id
                    ) m ON m.conversation_id = c.id
                    WHERE cm.user_id = $1
                    ORDER BY COALESCE(m.last_message_at, 0) DESC, c.created_at DESC
                `,
                [userId]
            );

            const memberRows = await pool.query(
                `
                    SELECT conversation_id, user_id
                    FROM conversation_members
                    WHERE conversation_id IN (
                        SELECT conversation_id
                        FROM conversation_members
                        WHERE user_id = $1
                    )
                `,
                [userId]
            );

            const membersByConversation = new Map();

            for (const row of memberRows.rows) {
                if (!membersByConversation.has(row.conversation_id)) {
                    membersByConversation.set(row.conversation_id, []);
                }

                membersByConversation.get(row.conversation_id).push(row.user_id);
            }

            return result.rows.map((row) => ({
                id: row.id,
                name: row.name,
                createdBy: row.created_by,
                createdAt: new Date(row.created_at).getTime(),
                lastMessageAt: row.last_message_at ? Number(row.last_message_at) : null,
                memberCount: row.member_count,
                memberIds: membersByConversation.get(row.id) || [],
            }));
        },

        async listUsers({ excludeUserId, query, by, limit }) {
            const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
            const params = [];
            let excludeClause = "";
            let searchClause = "";

            if (excludeUserId) {
                params.push(excludeUserId);
                excludeClause = `WHERE users.id != $${params.length}`;
            }

            if (query && String(query).trim()) {
                const trimmed = String(query).trim().replace(/^@+/, "");
                const likePattern = `%${trimmed}%`;
                const mode = String(by || "all").toLowerCase();
                const matchUsername = mode !== "tag" && mode !== "label" && mode !== "id" && mode !== "userid" && mode !== "user_id";
                const matchTag = mode !== "username" && mode !== "name";
                const conditions = [];

                if (matchUsername && trimmed) {
                    params.push(likePattern);
                    conditions.push(`users.username ILIKE $${params.length}`);
                }

                if (matchTag && trimmed) {
                    params.push(likePattern);
                    conditions.push(`users.tag ILIKE $${params.length}`);
                }

                if (conditions.length > 0) {
                    searchClause = `${excludeClause ? "AND" : "WHERE"} (${conditions.join(" OR ")})`;
                }
            }

            params.push(safeLimit);

            const result = await pool.query(
                `
                    SELECT id AS user_id, username, tag, last_seen
                    FROM users
                    ${excludeClause}
                    ${searchClause}
                    ORDER BY last_seen DESC
                    LIMIT $${params.length}
                `,
                params
            );

            return result.rows.map((row) => ({
                userId: row.user_id,
                username: row.username || "unnamed",
                tag: row.tag || getUserTag(row.user_id),
                lastSeen: row.last_seen ? Number(row.last_seen) : null,
            }));
        },

        async countUnreadByConversation(userId) {
            if (!userId) {
                return {};
            }

            const result = await pool.query(
                `
                    SELECT conversation_id, COUNT(*)::int AS count
                    FROM notifications
                    WHERE user_id = $1 AND is_read = FALSE
                    GROUP BY conversation_id
                `,
                [userId]
            );

            const counts = {};

            for (const row of result.rows) {
                counts[row.conversation_id] = row.count;
            }

            return counts;
        },
    };
}

function mapUserRow(row) {
    if (!row) {
        return null;
    }

    return {
        userId: row.id,
        username: row.username || "unnamed",
        tag: row.tag || getUserTag(row.id),
        lastSeen: row.last_seen ? Number(row.last_seen) : null,
    };
}

async function backfillUserTags(queryable) {
    const missing = await queryable.query(
        `SELECT id FROM users WHERE tag IS NULL LIMIT 500`
    );

    for (const row of missing.rows) {
        await queryable.query(`UPDATE users SET tag = $2 WHERE id = $1`, [row.id, getUserTag(row.id)]);
    }

    if (missing.rows.length === 500) {
        await backfillUserTags(queryable);
    }
}

function mapChatImage(image) {
    if (!image) {
        return null;
    }

    return {
        ...image,
        url: `${normalizeUrlBase(process.env.S3_PROFILE_PICTURES_PUBLIC_BASE_URL)}/${image.key}`,
    };
}

function mapMessageRow(row) {
    const image = mapChatImage(row.image);

    return {
        id: row.id,
        conversationId: row.conversation_id,
        text: row.text,
        sender: row.sender,
        userId: row.user_id,
        timestamp: Number(row.timestamp),
        profilePictureIndex: row.profile_picture_index,
        profilePictureUrl: row.profile_picture_url,
        pingedUserIds: row.pinged_user_ids || [],
        image,
        replyTo: row.reply_id ? {
            id: row.reply_id,
            sender: row.reply_sender,
            userId: row.reply_user_id,
            text: row.reply_text,
            profilePictureIndex: row.reply_profile_picture_index,
            profilePictureUrl: row.reply_profile_picture_url,
            imageUrl: mapChatImage(row.reply_image)?.url || null,
        } : null,
    };
}

function mapNotificationRow(row) {
    return {
        id: row.id,
        userId: row.user_id,
        conversationId: row.conversation_id,
        type: row.type,
        title: row.title,
        body: row.body,
        data: row.data,
        isRead: row.is_read,
        createdAt: new Date(row.created_at).getTime(),
    };
}

function loadEnvFile() {
    const envPath = path.join(__dirname, ".env");

    if (!fs.existsSync(envPath)) {
        return;
    }

    const envFile = fs.readFileSync(envPath, "utf8");
    for (const line of envFile.split(/\r?\n/)) {
        const trimmed = line.trim();

        if (!trimmed || trimmed.startsWith("#")) {
            continue;
        }

        const separatorIndex = trimmed.indexOf("=");
        if (separatorIndex === -1) {
            continue;
        }

        const key = trimmed.slice(0, separatorIndex).trim();
        const rawValue = trimmed.slice(separatorIndex + 1).trim();
        const value = rawValue.replace(/^["']|["']$/g, "");

        if (!process.env[key]) {
            process.env[key] = value;
        }
    }
}

function parseAllowedOrigins(value, extraOrigins = []) {
    if (!value || value === "*") {
        return "*";
    }

    return Array.from(
        new Set([
            ...value
                .split(",")
                .map((origin) => normalizeOrigin(origin))
                .filter(Boolean),
            ...extraOrigins,
        ])
    );
}

function normalizeOrigin(origin) {
    return String(origin || "").trim().replace(/\/$/, "");
}

function normalizeUrlBase(url) {
    return String(url || "").trim().replace(/\/+$/, "");
}

function conversationRoom(conversationId) {
    return `conversation:${conversationId}`;
}

function getUserTag(userId) {
    const compactUserId = String(userId || "").replaceAll("-", "");
    let hash = 0;

    for (const character of compactUserId) {
        hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
    }

    return hash.toString(36).toUpperCase().padStart(6, "0").slice(-6);
}

function userRoom(userId) {
    return `user:${userId}`;
}

function sendJson(res, statusCode, payload) {
    res.writeHead(statusCode, { "Content-Type": "application/json" });
    res.end(JSON.stringify(payload));
}

function setCorsHeaders(req, res) {
    const requestOrigin = normalizeOrigin(req.headers.origin);

    if (allowedClientOrigins === "*") {
        res.setHeader("Access-Control-Allow-Origin", "*");
    } else if (allowedClientOrigins.includes(requestOrigin)) {
        res.setHeader("Access-Control-Allow-Origin", requestOrigin);
    }

    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function readRawBody(req, maxBytes) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let totalBytes = 0;
        let rejected = false;

        req.on("data", (chunk) => {
            if (rejected) {
                return;
            }

            totalBytes += chunk.length;

            if (totalBytes > maxBytes) {
                rejected = true;
                reject(httpError(413, "Upload is too large"));
                req.destroy();
                return;
            }

            chunks.push(chunk);
        });

        req.on("end", () => {
            if (!rejected) {
                resolve(Buffer.concat(chunks));
            }
        });

        req.on("error", reject);
    });
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        let body = "";

        req.on("data", (chunk) => {
            body += chunk;

            if (body.length > 1024 * 1024) {
                reject(httpError(413, "Request body is too large"));
                req.destroy();
            }
        });

        req.on("end", () => {
            try {
                resolve(body ? JSON.parse(body) : {});
            } catch {
                reject(httpError(400, "Invalid JSON body"));
            }
        });

        req.on("error", reject);
    });
}

function httpError(statusCode, message) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}
