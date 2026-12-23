const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const { google } = require('googleapis');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { 
    cors: { origin: "*" },
    maxHttpBufferSize: 5e7 
});

app.use(express.static(path.join(__dirname, 'public')));

const DB_FILE = path.join(__dirname, 'database.json');
const DRIVE_FILE_ID = process.env.GOOGLE_DRIVE_FILE_ID;
const CLIENT_EMAIL = process.env.GOOGLE_CLIENT_EMAIL;
const RAW_PRIVATE_KEY = process.env.GOOGLE_PRIVATE_KEY;

let driveClient = null;
if (DRIVE_FILE_ID && CLIENT_EMAIL && RAW_PRIVATE_KEY) {
    const privateKey = RAW_PRIVATE_KEY.includes('\\n')
        ? RAW_PRIVATE_KEY.replace(/\\n/g, '\n')
        : RAW_PRIVATE_KEY;

    const auth = new google.auth.JWT({
        email: CLIENT_EMAIL,
        key: privateKey,
        scopes: ['https://www.googleapis.com/auth/drive']
    });
    driveClient = google.drive({ version: 'v3', auth });
}

let dbData = { users: {}, chats: {} };
let saveTimer = null;
let saveQueue = Promise.resolve();

async function initDatabase() {
    if (driveClient) {
        try {
            const res = await driveClient.files.get({
                fileId: DRIVE_FILE_ID,
                alt: 'media'
            });
            const parsed = typeof res.data === 'string' ? JSON.parse(res.data || '{}') : res.data;
            dbData = {
                users: parsed.users || {},
                chats: parsed.chats || {}
            };
            fs.writeFileSync(DB_FILE, JSON.stringify(dbData, null, 2), 'utf8');
            console.log('✅ تم تحميل database.json من Google Drive');
            return;
        } catch (err) {
            console.error('⚠️ تعذر التحميل من Google Drive، سيتم الرجوع للملف المحلي:', err.message);
        }
    }

    if (fs.existsSync(DB_FILE)) {
        try {
            const fileContent = fs.readFileSync(DB_FILE, 'utf8');
            const parsed = JSON.parse(fileContent || '{}');
            dbData = {
                users: parsed.users || {},
                chats: parsed.chats || {}
            };
        } catch (e) {
            console.log("خطأ في قراءة ملف القاعدة، يتم البدء ببيانات جديدة.");
        }
    }
}

async function flushDatabaseToDrive() {
    const serialized = JSON.stringify(dbData, null, 2);
    fs.writeFileSync(DB_FILE, serialized, 'utf8');

    if (!driveClient) return;

    saveQueue = saveQueue.then(async () => {
        try {
            await driveClient.files.update({
                fileId: DRIVE_FILE_ID,
                media: {
                    mimeType: 'application/json',
                    body: serialized
                }
            });
        } catch (err) {
            console.error('❌ فشل حفظ database.json في Google Drive:', err.message);
        }
    });
    await saveQueue;
}

function saveDatabase() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
        flushDatabaseToDrive();
    }, 800);
}

const onlineUsers = new Map(); 
const socketToUser = new Map(); 

const DEFAULT_USER_AVATAR = "https://cdn.phototourl.com/anon/2026-11-16-9f87e488-3e6b-4425-827a-d84b8fe352be.png";

function isValidEmail(email) {
    const re = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return re.test(email);
}

function getChatKey(user1, user2) {
    return [user1, user2].sort().join('___');
}

function broadcastOnlineStatus() {
    const onlineList = Array.from(onlineUsers.keys());
    io.emit('online_users_status', onlineList);
}

function emitTypingState(sender, to, isTyping, isGroup) {
    if (isGroup) {
        socket.broadcast?.emit?.('display_typing', { from: sender, to, isTyping });
    } else {
        const recipientSocketId = onlineUsers.get(to);
        if (recipientSocketId) {
            io.to(recipientSocketId).emit('display_typing', { from: sender, to: sender, isTyping });
        }
    }
}

io.on('connection', (socket) => {

    socket.on('request_verification_code', ({ email, username }, callback) => {
        const cleanEmail = email ? email.trim().toLowerCase() : '';
        const cleanName = username ? username.trim() : '';

        if (!cleanEmail || !cleanName) return callback({ success: false, msg: 'يرجى إدخال البريد واسم المستخدم' });
        if (!isValidEmail(cleanEmail)) return callback({ success: false, msg: 'البريد الإلكتروني غير صالح' });
        
        for (let uname in dbData.users) {
            if (dbData.users[uname].email === cleanEmail) {
                return callback({ success: false, msg: 'هذا البريد مسجل مسبقاً!' });
            }
        }
        if (dbData.users[cleanName]) return callback({ success: false, msg: 'اسم المستخدم مستخدم مسبقاً!' });

        const randomCode = Math.floor(100 + Math.random() * 900).toString();
        socket.tempCode = randomCode;
        socket.tempEmail = cleanEmail;

        callback({ success: true, msg: `تم تجهيز رمز التحقق: [ ${randomCode} ]` });
    });

    socket.on('register_with_code', async ({ email, username, password, code }, callback) => {
        const cleanEmail = email ? email.trim().toLowerCase() : '';
        const cleanName = username ? username.trim() : '';

        if (!socket.tempCode || socket.tempCode !== code.trim()) {
            return callback({ success: false, msg: 'رمز التحقق غير صحيح!' });
        }

        const hashedPassword = await bcrypt.hash(password, 10);
        
        dbData.users[cleanName] = { 
            email: cleanEmail, 
            passwordHash: hashedPassword, 
            avatar: DEFAULT_USER_AVATAR,
            contacts: [],
            friendRequests: [] 
        };
        saveDatabase();

        callback({ success: true, msg: 'تم توثيق بريدك وإنشاء وحفظ الحساب بنجاح! 🎉' });
    });

    socket.on('login', async ({ identifier, password }, callback) => {
        const cleanId = identifier ? identifier.trim() : '';
        if (!cleanId || !password) return callback({ success: false, msg: 'يرجى إدخال البيانات' });

        let targetUsername = cleanId;
        if (cleanId.includes('@')) {
            for (let uname in dbData.users) {
                if (dbData.users[uname].email === cleanId.toLowerCase()) { targetUsername = uname; break; }
            }
        }

        const user = dbData.users[targetUsername];
        if (!user) return callback({ success: false, msg: 'المستخدم غير موجود' });

        const match = await bcrypt.compare(password, user.passwordHash);
        if (!match) return callback({ success: false, msg: 'كلمة المرور غير صحيحة' });

        onlineUsers.set(targetUsername, socket.id);
        socketToUser.set(socket.id, targetUsername);

        if (!user.friendRequests) user.friendRequests = [];
        if (!user.avatar) user.avatar = DEFAULT_USER_AVATAR;

        callback({ 
            success: true, 
            username: targetUsername, 
            avatar: user.avatar, 
            email: user.email,
            contacts: user.contacts,
            friendRequests: user.friendRequests
        });
        broadcastOnlineStatus();
        broadcastAllUsersAvatars();
    });

    socket.on('auto_login', ({ username }, callback) => {
        const cleanName = username ? username.trim() : '';
        const user = dbData.users[cleanName];
        if (user) {
            onlineUsers.set(cleanName, socket.id);
            socketToUser.set(socket.id, cleanName);
            if (!user.friendRequests) user.friendRequests = [];
            if (!user.avatar) user.avatar = DEFAULT_USER_AVATAR;

            callback({ 
                success: true, 
                username: cleanName, 
                avatar: user.avatar, 
                email: user.email,
                contacts: user.contacts,
                friendRequests: user.friendRequests
            });
            broadcastOnlineStatus();
            broadcastAllUsersAvatars();
        } else {
            callback({ success: false });
        }
    });

    socket.on('update_profile', ({ newAvatar, newUsername }, callback) => {
        const oldUsername = socketToUser.get(socket.id);
        if (!oldUsername) return callback({ success: false, msg: 'غير مسجل دخول!' });

        const userData = dbData.users[oldUsername];
        if (!userData) return callback({ success: false, msg: 'المستخدم غير موجود!' });

        let finalUsername = oldUsername;

        if (newUsername && newUsername.trim() !== oldUsername) {
            finalUsername = newUsername.trim();
            if (dbData.users[finalUsername]) return callback({ success: false, msg: 'اسم المستخدم مستخدم مسبقاً!' });
            
            dbData.users[finalUsername] = userData;
            delete dbData.users[oldUsername];
            
            onlineUsers.delete(oldUsername);
            onlineUsers.set(finalUsername, socket.id);
            socketToUser.set(socket.id, finalUsername);
        }

        if (newAvatar) {
            userData.avatar = newAvatar;
        }

        saveDatabase();

        callback({ success: true, username: finalUsername, avatar: userData.avatar });
        broadcastOnlineStatus();
        broadcastAllUsersAvatars();
    });

    function broadcastAllUsersAvatars() {
        const avatarsMap = {};
        for (let uname in dbData.users) {
            avatarsMap[uname] = dbData.users[uname].avatar || DEFAULT_USER_AVATAR;
        }
        io.emit('users_avatars_sync', avatarsMap);
    }

    socket.on('send_friend_request', ({ targetUsername }, callback) => {
        const sender = socketToUser.get(socket.id);
        const cleanTarget = targetUsername ? targetUsername.trim() : '';

        if (!cleanTarget) return callback({ success: false, msg: 'يرجى إدخال اسم المستخدم!' });
        if (!dbData.users[cleanTarget]) return callback({ success: false, msg: 'المستخدم غير موجود!' });
        if (cleanTarget === sender) return callback({ success: false, msg: 'لا يمكنك إضافة نفسك!' });

        const targetUser = dbData.users[cleanTarget];
        if (targetUser.contacts.some(c => c.username === sender)) {
            return callback({ success: false, msg: 'أنتما أصدقاء بالفعل!' });
        }

        if (!targetUser.friendRequests) targetUser.friendRequests = [];
        if (targetUser.friendRequests.includes(sender)) {
            return callback({ success: false, msg: 'تم إرسال الطلب مسبقاً وهو بانتظار القبول!' });
        }

        targetUser.friendRequests.push(sender);
        saveDatabase();

        const targetSocketId = onlineUsers.get(cleanTarget);
        if (targetSocketId) {
            io.to(targetSocketId).emit('new_friend_request', { from: sender, requests: targetUser.friendRequests });
        }

        callback({ success: true, msg: 'تم إرسال طلب الصداقة بنجاح! ⏳' });
    });

    socket.on('respond_friend_request', ({ fromUser, accept }, callback) => {
        const username = socketToUser.get(socket.id);
        if (!username) return callback({ success: false });

        const myUser = dbData.users[username];
        const friendUser = dbData.users[fromUser];

        if (myUser && myUser.friendRequests) {
            myUser.friendRequests = myUser.friendRequests.filter(u => u !== fromUser);
        }

        if (accept && myUser && friendUser) {
            if (!myUser.contacts.some(c => c.username === fromUser)) {
                myUser.contacts.push({ username: fromUser, isGroup: false });
            }
            if (!friendUser.contacts.some(c => c.username === username)) {
                friendUser.contacts.push({ username: username, isGroup: false });
            }
        }

        saveDatabase();

        const senderSocketId = onlineUsers.get(fromUser);
        if (senderSocketId && accept) {
            io.to(senderSocketId).emit('friend_request_accepted', { 
                by: username, 
                contacts: friendUser.contacts 
            });
        }

        callback({ 
            success: true, 
            contacts: myUser.contacts, 
            friendRequests: myUser.friendRequests 
        });
    });

    socket.on('add_group', ({ groupName }, callback) => {
        const username = socketToUser.get(socket.id);
        if (!username) return;
        const user = dbData.users[username];
        if (user && !user.contacts.some(c => c.username === groupName)) {
            user.contacts.push({ username: groupName, isGroup: true });
            saveDatabase();
            callback({ success: true, contacts: user.contacts });
        }
    });

    socket.on('get_chat_history', ({ peer }, callback) => {
        const sender = socketToUser.get(socket.id);
        if (!sender) return callback([]);
        const chatKey = getChatKey(sender, peer);
        const history = dbData.chats[chatKey] || [];
        callback(history);
    });

    socket.on('get_group_history', ({ groupName }, callback) => {
        const history = dbData.chats[groupName] || [];
        callback(history);
    });

    socket.on('typing', ({ to, isTyping, isGroup }) => {
        const sender = socketToUser.get(socket.id);
        if (!sender) return;

        if (isGroup) {
            socket.broadcast.emit('display_typing', { from: sender, to, isTyping: !!isTyping });
        } else {
            const recipientSocketId = onlineUsers.get(to);
            if (recipientSocketId) {
                io.to(recipientSocketId).emit('display_typing', { from: sender, to: sender, isTyping: !!isTyping });
            }
        }
    });

    socket.on('send_message', ({ to, message, file, fileType, isGroup }) => {
        const sender = socketToUser.get(socket.id);
        if (!sender) return;

        const payload = {
            from: sender,
            to: to,
            message: message || '',
            file: file || null,
            fileType: fileType || null,
            isGroup: !!isGroup,
            timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        };

        if (isGroup) {
            if (!dbData.chats[to]) dbData.chats[to] = [];
            dbData.chats[to].push(payload);
            saveDatabase();
            socket.broadcast.emit('display_typing', { from: sender, to, isTyping: false });
            io.emit('receive_group_message', payload);
        } else {
            const chatKey = getChatKey(sender, to);
            if (!dbData.chats[chatKey]) dbData.chats[chatKey] = [];
            dbData.chats[chatKey].push(payload);
            saveDatabase();

            const recipientSocketId = onlineUsers.get(to);
            if (recipientSocketId) {
                io.to(recipientSocketId).emit('display_typing', { from: sender, to: sender, isTyping: false });
                io.to(recipientSocketId).emit('receive_message', payload);
            }
            socket.emit('receive_message', payload);
        }
    });

    socket.on('call_user', ({ to, offer, isVideo }) => {
        const caller = socketToUser.get(socket.id);
        const recipientSocketId = onlineUsers.get(to);
        if (recipientSocketId) io.to(recipientSocketId).emit('incoming_call', { from: caller, offer, isVideo });
    });

    socket.on('answer_call', ({ to, answer }) => {
        const recipientSocketId = onlineUsers.get(to);
        if (recipientSocketId) io.to(recipientSocketId).emit('call_answered', { answer });
    });

    socket.on('ice_candidate', ({ to, candidate }) => {
        const recipientSocketId = onlineUsers.get(to);
        if (recipientSocketId) io.to(recipientSocketId).emit('ice_candidate', { candidate });
    });

    socket.on('end_call', ({ to }) => {
        const recipientSocketId = onlineUsers.get(to);
        if (recipientSocketId) io.to(recipientSocketId).emit('call_ended');
    });

    socket.on('disconnect', () => {
        const user = socketToUser.get(socket.id);
        if (user) {
            if (onlineUsers.get(user) === socket.id) {
                onlineUsers.delete(user);
            }
            socketToUser.delete(socket.id);
            io.emit('display_typing', { from: user, to: user, isTyping: false });
            broadcastOnlineStatus();
        }
    });
});

const PORT = process.env.PORT || 3000;
initDatabase().then(() => {
    server.listen(PORT, () => console.log(`🚀 -Nexus-messenger v23.0 يعمل بنجاح على المنفذ: ${PORT}`));
});
