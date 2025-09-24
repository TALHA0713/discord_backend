const express = require("express");
const mongoose = require("mongoose");
const dotenv = require("dotenv");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { Server } = require("socket.io");
const http = require("http");
const crypto = require("crypto");

dotenv.config();

const app = express();
app.use(express.json());
app.use(cors());

// --- MongoDB Connection ---
mongoose
  .connect(process.env.MONGO_URI, { dbName: "discord_clone" })
  .then(() => console.log("✅ Connected to MongoDB"))
  .catch((err) => console.error("❌ MongoDB error:", err));

// --- User Schema ---
const userSchema = new mongoose.Schema(
  {
    username: { type: String, required: true, unique: true },
    emailOrPhone: { type: String, required: true, unique: true },
    password: { type: String, required: true },
    avatar: { type: String, default: "" },
    bio: { type: String, default: "" }, // user bio/status line
    isOnline: { type: Boolean, default: false }, // online/offline
    status: {
      text: { type: String, default: "" },
      expiresAt: { type: Date, default: null },
    },
    friends: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    friendRequests: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    resetPasswordToken: { type: String, default: "" },
    resetPasswordExpires: { type: Date, default: null },
  },
  { timestamps: true }
);

const User = mongoose.model("User", userSchema);

// --- Chat Schema ---
const messageSchema = new mongoose.Schema({
  sender: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  text: { type: String, required: true },
  type: { type: String, enum: ["text", "image", "file"], default: "text" },
  createdAt: { type: Date, default: Date.now },
});

const chatSchema = new mongoose.Schema(
  {
    name: { type: String, default: "" },
    isGroup: { type: Boolean, default: false },
    participants: [
      {
        _id: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        username: String,
        avatar: String,
        bio: String,
        isOnline: Boolean,
        status: {
          text: String,
          expiresAt: Date,
        },
        memberSince: Date,
      },
    ],
    messages: [messageSchema],
    admins: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    avatar: { type: String, default: "" },
  },
  { timestamps: true }
);

// --- Notification Schema ---
const notificationSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  from: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  type: {
    type: String,
    enum: ["friend_request", "friend_accept", "friend_reject", "message"],
  },
  status: {
    type: String,
    enum: ["pending", "accepted", "rejected"],
    default: "pending",
  }, // NEW
  message: String,
  isRead: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now },
});

const Notification = mongoose.model("Notification", notificationSchema);

const Chat = mongoose.model("Chat", chatSchema);

const SECRET = process.env.SECRET || "super_secret_key";

// --- Auth Middleware ---
const authMiddleware = (req, res, next) => {
  const token = req.headers["authorization"]?.split(" ")[1];
  if (!token) return res.status(401).json({ message: "No token provided" });

  try {
    const decoded = jwt.verify(token, SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    res.status(401).json({ message: "Invalid or expired token" });
  }
};

// --- Auth Routes ---
app.post("/api/auth/register", async (req, res) => {
  try {
    const { username, emailOrPhone, password } = req.body;

    const existingUsername = await User.findOne({ username });
    if (existingUsername)
      return res.status(400).json({ message: "Username already exists" });

    const existingEmail = await User.findOne({ emailOrPhone });
    if (existingEmail)
      return res.status(400).json({ message: "Email/Phone already in use" });

    const hashedPassword = await bcrypt.hash(password, 10);
    const user = new User({ username, emailOrPhone, password: hashedPassword });
    await user.save();

    res
      .status(201)
      .json({ message: "User registered", user: { username, emailOrPhone } });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    const { emailOrPhone, password } = req.body;
    const user = await User.findOne({ emailOrPhone });
    if (!user) return res.status(400).json({ message: "Invalid credentials" });

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch)
      return res.status(400).json({ message: "Invalid credentials" });

    user.isOnline = true;
    await user.save();

    const token = jwt.sign({ id: user._id, username: user.username }, SECRET, {
      expiresIn: "1h",
    });

    // emit status change to friends
    io.emit("statusUpdated", { userId: user._id, isOnline: true });

    res.json({ message: "Login successful", token, userId: user._id });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

// --- User Routes ---
app.get("/api/users", authMiddleware, async (req, res) => {
  const users = await User.find().select("-password");
  res.json(users);
});

app.get("/api/users/me", authMiddleware, async (req, res) => {
  const user = await User.findById(req.user.id)
    .select("-password")
    .populate("friends", "username avatar status");
  res.json(user);
});

// Update avatar or status
app.put("/api/users/me/update-profile", authMiddleware, async (req, res) => {
  try {
    const updates = {};
    if (req.body.username) updates.username = req.body.username;
    if (req.body.avatar) updates.avatar = req.body.avatar;
    if (req.body.bio) updates.bio = req.body.bio;
    if (req.body.status) updates.status = req.body.status;

    const user = await User.findByIdAndUpdate(
      req.user.id,
      { $set: updates },
      { new: true }
    ).select("-password");

    io.emit("profileUpdated", {
      userId: user._id,
      bio: user.bio,
      avatar: user.avatar,
      status: user.status,
    });

    res.json(user);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Delete status manually
app.delete("/api/users/me/delete-status", authMiddleware, async (req, res) => {
  const user = await User.findById(req.user.id);
  user.status.text = "";
  user.status.expiresAt = null;
  await user.save();
  res.json({ message: "Status deleted" });
});

app.post("/api/auth/logout", authMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: "User not found" });

    user.isOnline = false;
    await user.save();

    io.emit("statusUpdated", { userId: user._id, isOnline: false });

    res.json({ message: "Logged out successfully" });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

app.get("/api/users/me/friends", authMiddleware, async (req, res) => {
  try {
    const userId = req.user.id;
    const userObjectId = new mongoose.Types.ObjectId(userId);

    // Fetch user with friends populated
    const user = await User.findById(userId).populate(
      "friends",
      "username avatar bio isOnline status createdAt"
    );

    if (!user) return res.status(404).json({ message: "User not found" });

    // Fetch chats where user is a participant (embedded _id match)
    const chats = await Chat.find({
      participants: { $elemMatch: { _id: userObjectId } },
    })
      .select("participants messages isGroup name")
      .lean();

    // Format friends data
    const friendsData = user.friends.map((f) => ({
      _id: f._id,
      username: f.username,
      avatar: f.avatar,
      bio: f.bio,
      isOnline: f.isOnline,
      status: f.status,
      memberSince: f.createdAt,
    }));

    // Format chats: include only last 100 messages sorted oldest → newest
    const formattedChats = chats.map((c) => ({
      _id: c._id,
      name: c.name,
      isGroup: c.isGroup,
      participants: c.participants,
      messages: (c.messages || [])
        .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
        .slice(-100),
    }));

    res.json({
      friends: friendsData,
      chats: formattedChats,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

// --- FRIEND REQUEST SYSTEM ---
// Send friend request
app.post(
  "/api/users/:username/send-request",
  authMiddleware,
  async (req, res) => {
    try {
      const { username } = req.params;
      const targetUser = await User.findOne({ username });
      if (!targetUser)
        return res.status(404).json({ message: "User not found" });
      if (targetUser._id.equals(req.user.id))
        return res
          .status(400)
          .json({ message: "Cannot send request to yourself" });

      const me = await User.findById(req.user.id);
      if (me.friends.includes(targetUser._id))
        return res.status(400).json({ message: "Already friends" });
      if (targetUser.friendRequests.includes(me._id))
        return res.status(400).json({ message: "Friend request already sent" });

      // --- Save friend request ---
      targetUser.friendRequests.push(me._id);
      await targetUser.save();

      // --- Save notification in DB ---
      const notif = new Notification({
        user: targetUser._id,
        from: me._id,
        type: "friend_request",
        message: `${me.username} sent you a friend request`,
      });
      await notif.save();

      // --- Clean payload for frontend ---
      const payload = {
        title: "New Friend Request",
        subtitle: `${me.username} sent you a friend request`,
        time: new Date().toISOString(),
      };

      // --- Emit clean real-time notification ---
      io.to(targetUser._id.toString()).emit("new_notification", payload);

      res.json({ message: `Friend request sent to ${username}` });
    } catch (err) {
      res.status(500).json({ message: "Server error", error: err.message });
    }
  }
);

// Get incoming friend requests
app.get("/api/users/me/friend-requests", authMiddleware, async (req, res) => {
  const user = await User.findById(req.user.id).populate(
    "friendRequests",
    "username avatar status"
  );
  res.json(user.friendRequests);
});

// Accept friend request
// --- ACCEPT FRIEND REQUEST ---
// Accept friend request
app.post(
  "/api/users/:requesterId/accept-request",
  authMiddleware,
  async (req, res) => {
    try {
      const user = await User.findById(req.user.id);
      const requester = await User.findById(req.params.requesterId);

      if (!requester)
        return res.status(404).json({ message: "Requester not found" });

      if (!user.friendRequests.includes(requester._id))
        return res
          .status(400)
          .json({ message: "No friend request from this user" });

      // Update friends
      user.friends.push(requester._id);
      requester.friends.push(user._id);
      user.friendRequests = user.friendRequests.filter(
        (id) => !id.equals(requester._id)
      );

      await user.save();
      await requester.save();

      // Update original friend request notification status
      await Notification.findOneAndUpdate(
        { user: user._id, from: requester._id, type: "friend_request" },
        { $set: { status: "accepted" } } // <-- NEW
      );

      // Create accept notification for requester
      const notif = new Notification({
        user: requester._id,
        from: user._id,
        type: "friend_accept",
        status: "accepted", // <-- NEW
        message: `${user.username} accepted your friend request`,
      });
      await notif.save();

      // Emit realtime notification
      io.to(requester._id.toString()).emit("new_notification", {
        title: "Friend Request Accepted",
        subtitle: `${user.username} accepted your request`,
        time: new Date().toISOString(),
        type: "friend_accept",
        status: "accepted", // <-- NEW
      });

      res.json({ message: `You are now friends with ${requester.username}` });
    } catch (err) {
      res.status(500).json({ message: "Server error", error: err.message });
    }
  }
);

// Reject friend request
// --- REJECT FRIEND REQUEST ---
// Reject friend request
app.post(
  "/api/users/:requesterId/reject-request",
  authMiddleware,
  async (req, res) => {
    try {
      const user = await User.findById(req.user.id);
      const requester = await User.findById(req.params.requesterId);

      if (!requester)
        return res.status(404).json({ message: "Requester not found" });

      if (!user.friendRequests.includes(requester._id))
        return res
          .status(400)
          .json({ message: "No friend request from this user" });

      // Remove the request from recipient's friendRequests
      user.friendRequests = user.friendRequests.filter(
        (id) => !id.equals(requester._id)
      );
      await user.save();

      // Update original friend request notification status if exists
      await Notification.findOneAndUpdate(
        { user: user._id, from: requester._id, type: "friend_request" },
        { $set: { status: "rejected" } }
      );

      // Create a new notification for requester showing rejection
      const notif = new Notification({
        user: requester._id, // who receives the notification
        from: user._id, // who rejected
        type: "friend_reject",
        status: "rejected",
        message: `${user.username} rejected your friend request`,
      });
      await notif.save();

      // Emit real-time notification to requester
      io.to(requester._id.toString()).emit("new_notification", {
        title: "Friend Request Rejected",
        subtitle: `${user.username} rejected your request`,
        from: user._id.toString(), // ID of the user who rejected
        to: requester._id.toString(), // ID of the requester
        time: new Date().toISOString(),
        type: "friend_reject",
        status: "rejected",
      });

      res.json({ message: "Friend request rejected" });
    } catch (err) {
      res.status(500).json({ message: "Server error", error: err.message });
    }
  }
);

// Get all notifications for logged-in user
app.get("/api/notifications", authMiddleware, async (req, res) => {
  try {
    const notifs = await Notification.find({ user: req.user.id })
      .populate("from", "username avatar")
      .sort({ createdAt: -1 });
    res.json(notifs);
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

// Mark as read
// Mark all notifications as read
app.post("/api/notifications/mark-read", authMiddleware, async (req, res) => {
  try {
    await Notification.updateMany(
      { user: req.user.id, isRead: false },
      { $set: { isRead: true } }
    );
    res.json({ message: "Notifications marked as read" });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

// --- CHAT ROUTES ---
// 1-to-1 chat
// helper function to format participant data (like /me/friends)
async function getUserParticipantData(userId) {
  const user = await User.findById(userId).select(
    "username avatar bio isOnline status createdAt"
  );

  if (!user) return null;

  return {
    _id: user._id,
    username: user.username,
    avatar: user.avatar,
    bio: user.bio,
    isOnline: user.isOnline,
    status: user.status,
    memberSince: user.createdAt,
  };
}

app.post("/api/chats/:friendId", authMiddleware, async (req, res) => {
  try {
    const { friendId } = req.params;
    const limit = 150;

    // find existing chat by participant _id inside the embedded array
    let chat = await Chat.findOne({
      $and: [
        { participants: { $elemMatch: { _id: req.user.id } } },
        { participants: { $elemMatch: { _id: friendId } } },
      ],
    });

    if (chat) {
      const lastMessages = chat.messages
        .sort((a, b) => a.createdAt - b.createdAt)
        .slice(-limit);

      console.log("chat aleardy exist");

      return res.json({
        message: "Chat room already exists",
        chatId: chat._id,
        participants: chat.participants, // already embedded
        messages: lastMessages,
      });
    }

    // fetch both users with full data
    const meData = await getUserParticipantData(req.user.id);
    const friendData = await getUserParticipantData(friendId);

    console.log(meData, friendData);

    if (!meData || !friendData) {
      return res.status(404).json({ message: "User not found" });
    }

    // create chat with embedded participants
    chat = new Chat({
      participants: [meData, friendData],
      isGroup: false,
      messages: [],
    });
    await chat.save();

    console.log();

    res.json({
      message: "Chat room created",
      chatId: chat._id,
      participants: chat.participants,
      messages: [],
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});

// Optimized /api/chats/:chatId/messages with pagination
app.get("/api/chats/:chatId/messages", authMiddleware, async (req, res) => {
  try {
    const { chatId } = req.params;
    const page = parseInt(req.query.page) || 1; // page number
    const limit = parseInt(req.query.limit) || 100; // messages per page

    // Calculate slice indices for MongoDB
    const skip = (page - 1) * limit;

    // Fetch only the requested messages from MongoDB
    const chat = await Chat.findById(chatId)
      .select({
        participants: 1,
        messages: { $slice: [-skip - limit, limit] }, // get last N messages for page
      })
      .populate("messages.sender", "username avatar");

    if (!chat) return res.status(404).json({ message: "Chat not found" });

    // messages are returned oldest → newest
    const messages = chat.messages.sort((a, b) => a.createdAt - b.createdAt);

    res.json({
      chatId: chat._id,
      participants: chat.participants,
      messages,
      page,
      limit,
      hasMore: chat.messages.length === limit, // if we got a full page, there might be more
    });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

// Group chat creation
app.post("/api/chats/group", authMiddleware, async (req, res) => {
  const { name, participantIds } = req.body;
  const chat = new Chat({
    name,
    isGroup: true,
    participants: [...participantIds, req.user.id],
    admins: [req.user.id],
  });
  await chat.save();
  res.json(chat);
});

// Add user to group
app.post("/api/chats/:chatId/add-user", authMiddleware, async (req, res) => {
  const { userId } = req.body;
  const chat = await Chat.findById(req.params.chatId);
  if (!chat || !chat.isGroup)
    return res.status(400).json({ message: "Not a group chat" });

  if (!chat.participants.includes(userId)) chat.participants.push(userId);
  await chat.save();
  res.json(chat);
});

// Get all chats for user
app.get("/api/chats", authMiddleware, async (req, res) => {
  const chats = await Chat.find({ participants: req.user.id })
    .populate("participants", "username avatar status")
    .select("participants messages name isGroup admins avatar");
  res.json(chats);
});

// Send message
app.post("/api/chats/:chatId/messages", authMiddleware, async (req, res) => {
  const { text, type } = req.body;
  const chat = await Chat.findById(req.params.chatId).populate(
    "participants",
    "_id"
  );
  if (!chat) return res.status(404).json({ message: "Chat not found" });

  const message = { sender: req.user.id, text, type: type || "text" };
  chat.messages.push(message);
  await chat.save();

  // 1. Emit to chat room (active chat users)
  io.to(req.params.chatId).emit("new_message", {
    chatId: req.params.chatId,
    ...message,
  });

  // 2. Emit to personal rooms (for notifications)
  chat.participants.forEach((participant) => {
    if (participant._id.toString() !== req.user.id) {
      io.to(participant._id.toString()).emit("new_message_notification", {
        chatId: req.params.chatId,
        from: req.user.id,
        text: message.text,
        type: message.type,
      });
    }
  });

  res.json({ message: "Message sent", chat });
});

app.post("/api/auth/forgot-password", async (req, res) => {
  const { emailOrPhone } = req.body;
  const user = await User.findOne({ emailOrPhone });
  if (!user) return res.status(404).json({ message: "User not found" });

  const token = crypto.randomBytes(20).toString("hex");
  user.resetPasswordToken = token;
  user.resetPasswordExpires = Date.now() + 3600 * 1000; // 1 hour
  await user.save();

  // TODO: Send via email/SMS in production
  res.json({ message: "Password reset token generated", resetToken: token });
});

// Reset password using token
app.post("/api/auth/reset-password", async (req, res) => {
  const { token, newPassword } = req.body;
  const user = await User.findOne({
    resetPasswordToken: token,
    resetPasswordExpires: { $gt: Date.now() },
  });

  if (!user)
    return res.status(400).json({ message: "Invalid or expired token" });

  const hashedPassword = await bcrypt.hash(newPassword, 10);
  user.password = hashedPassword;
  user.resetPasswordToken = "";
  user.resetPasswordExpires = null;
  await user.save();

  res.json({ message: "Password has been reset successfully" });
});

// --- SERVER + SOCKET.IO ---
const PORT = process.env.PORT || 3000;
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

io.on("connection", (socket) => {
  console.log("User connected:", socket.id);

  // Inside io.on("connection", (socket) => { ... })
  socket.on("send_message", async (data) => {
    try {
      const { chatId, text, type, senderId } = data;
      // 1. Find chat
      const chat = await Chat.findById(chatId).populate("participants", "_id");
      if (!chat) {
        socket.emit("error", { message: "Chat not found" });
        return;
      }

      // 2. Save message to DB
      const message = { sender: senderId, text, type: type || "text" };
      chat.messages.push(message);
      const savedChat = await chat.save();
      const savedMessage = savedChat.messages.slice(-1)[0]; // get DB saved message with _id & createdAt

      // 3. Emit to all users in chat room (sender will also see immediately)
      io.to(chatId).emit("new_message", {
        chatId,
        ...savedMessage.toObject(),
        senderSelf: senderId, // frontend can check if this message is from the sender
      });

      // 4. Emit personal notifications to participants except sender
      chat.participants.forEach((participant) => {
        if (participant._id.toString() !== senderId) {
          io.to(participant._id.toString()).emit("new_message_notification", {
            chatId,
            from: senderId,
            text: savedMessage.text,
            type: savedMessage.type,
          });
        }
      });
    } catch (err) {
      console.error("Error sending message:", err);
      socket.emit("error", { message: "Failed to send message" });
    }
  });

  // Keep track of which user is using this socket
  socket.on("join_user_room", async (userId) => {
    socket.userId = userId; // attach userId to socket
    socket.join(userId);

    // mark user online
    await User.findByIdAndUpdate(userId, { isOnline: true });
    io.emit("statusUpdated", { userId, isOnline: true });

    console.log(`User ${userId} joined their personal room`);
  });

  // Join chat room
  socket.on("join_chat", (chatId) => {
    socket.join(chatId);
    console.log(`User joined chat room ${chatId}`);
  });

  socket.on("disconnect", async () => {
    console.log("User disconnected:", socket.id);

    if (socket.userId) {
      await User.findByIdAndUpdate(socket.userId, { isOnline: false });
      io.emit("statusUpdated", { userId: socket.userId, isOnline: false });
    }
  });
});

// --- AUTO-CLEAR EXPIRED STATUS ---
setInterval(async () => {
  const now = new Date();
  await User.updateMany(
    { "status.expiresAt": { $lte: now } },
    { $set: { "status.text": "", "status.expiresAt": null } }
  );
}, 60 * 60 * 1000); // every hour

server.listen(PORT, () =>
  console.log(`🚀 Backend running on http://localhost:${PORT}`)
);
