const socket = io();

const $ = (id) => document.getElementById(id);
const messagesEl = $("messages");
const inputEl = $("input");
const sendEl = $("send");
const channelNameEl = $("channel-name");
const meAvatar = $("me-avatar");
const meName = $("me-name");
const meHandle = $("me-handle");
const channelsEl = $("channels");
const scrimEl = $("scrim");

let currentChannel = null;
let viewingUser = null;
let me = {
  username: "",
  display_name: "",
  avatar: "",
};

/* ---------- helpers ---------- */

function paintAvatar(el, src, name) {
  el.innerHTML = "";
  if (src) {
    const img = document.createElement("img");
    img.src = src;
    img.alt = "";
    el.append(img);
  } else {
    el.textContent = (name[0] || "?").toUpperCase();
  }
}

function say(el, text, kind) {
  el.textContent = text;
  el.className = "profile-msg " + (kind || "");
}

function openModal(id) { $(id).classList.add("show"); }
function closeModal(id) { $(id).classList.remove("show"); }

document.querySelectorAll(".modal-close").forEach((b) => {
  b.onclick = () => closeModal(b.dataset.close);
});

document.querySelectorAll(".modal").forEach((m) => {
  m.onclick = (e) => { if (e.target === m) m.classList.remove("show"); };
});

/* ---------- me ---------- */

function paintServerIcon() {
  // leave the home/frog logo alone
}

function paintMe() {
  const label = me.display_name || me.username || "anon";
  const handle = me.username ? "@" + me.username : "";
  ["", "-2"].forEach((sfx) => {
    const nm = $("me-name" + sfx);
    const hd = $("me-handle" + sfx);
    const av = $("me-avatar" + sfx);
    if (nm) nm.textContent = label;
    if (hd) hd.textContent = handle;
    if (av) paintAvatar(av, me.avatar, label);
  });
  paintAvatar($("settings-avatar"), me.avatar, label);
  $("in-display").value = me.display_name || "";
  $("in-username").value = me.username || "";
  paintServerIcon();
}

function saveMeLocal() {
  localStorage.setItem("pond_username", me.username);
  localStorage.setItem("pond_display", me.display_name);
  localStorage.setItem("pond_avatar", me.avatar || "");
}


async function loadMeFromServer() {
  try {
    const res = await fetch("/api/me");
    if (res.status === 401) {
      window.location.href = "/login";
      return;
    }
    const data = await res.json();
    if (!data.logged_in) {
      window.location.href = "/login";
      return;
    }
    me.username = data.username;
    me.display_name = data.display_name || data.username;
    me.avatar = data.avatar || "";
    saveMeLocal();
    paintMe();
  } catch (e) {
    console.error(e);
  }
}

paintMe();
loadMeFromServer();

/* ---------- drawer ---------- */

function openDrawer() { channelsEl.classList.add("open"); scrimEl.classList.add("show"); }
function closeDrawer() { channelsEl.classList.remove("open"); scrimEl.classList.remove("show"); }

$("menu-btn").onclick = (e) => {
  e.stopPropagation();
  channelsEl.classList.contains("open") ? closeDrawer() : openDrawer();
};
scrimEl.onclick = closeDrawer;

/* ---------- channels ---------- */

document.querySelectorAll(".channel").forEach((btn) => {
  btn.onclick = () => {
    const id = Number(btn.dataset.id);
    if (window.innerWidth <= 700) closeDmsDrawer();
    if (id === currentChannel) return;

    currentChannel = id;
    currentDM = null;
    document.querySelectorAll(".channel").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");

    channelNameEl.textContent = btn.dataset.name;
    inputEl.placeholder = "Message #" + btn.dataset.name;
    inputEl.disabled = false;
    sendEl.disabled = false;

    messagesEl.innerHTML = "";
    socket.emit("join", { channel_id: id, viewer: me.username });

    // mobile: slide the chat into view
    const appEl = document.querySelector("#app");
    if (appEl) {
      appEl.classList.remove("home");
      appEl.classList.add("thread-open");
    }

    inputEl.focus();
  };
});

/* ---------- messages ---------- */

function addMessage(m) {
  const wrap = document.createElement("div");
  wrap.className = "msg msg-group";

  const last = messagesEl.lastElementChild;
  if (last && last.dataset && last.dataset.username === (m.username || "") && last.dataset.ts === (m.ts || "")) {
    wrap.className = "msg msg-compact";
  }

  wrap.dataset.username = m.username || "";
  wrap.dataset.ts = m.ts || "";

  const av = document.createElement("div");
  av.className = "avatar";
  paintAvatar(av, m.avatar, m.user);
  if (m.username) av.onclick = () => showProfile(m.username);

  const body = document.createElement("div");
  body.className = "msg-body";

  const head = document.createElement("div");
  head.className = "msg-head";

  const user = document.createElement("span");
  user.className = "msg-user";
  user.textContent = m.user;
  if (m.username) user.onclick = () => showProfile(m.username);

  const ts = document.createElement("span");
  ts.className = "msg-ts";
  ts.textContent = m.ts;

  const text = document.createElement("div");
  text.className = "msg-text";
  const isMedia = /^(https?:\/\/|\/uploads\/|\/static\/uploads\/).+\.(gif|png|jpe?g|webp|mp4)$/i.test(m.body);
  if (isMedia) {
    text.classList.add("msg-media");
    if (/\.mp4$/i.test(m.body)) {
      const v = document.createElement("video");
      v.src = m.body;
      v.autoplay = true; v.loop = true; v.muted = true; v.playsInline = true;
      text.append(v);
    } else {
      const img = document.createElement("img");
      img.src = m.body;
      img.alt = "image";
      img.loading = "lazy";
      text.append(img);
    }
  } else {
    text.textContent = m.body;
  }

  head.append(user, ts);
  body.append(head, text);
  wrap.append(av, body);
  messagesEl.append(wrap);
}

function scrollDown() { messagesEl.scrollTop = messagesEl.scrollHeight; }

socket.on("history", (data) => {
  if (data.channel_id !== currentChannel) return;
  const atBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 60;
  messagesEl.innerHTML = "";
  if (!data.messages.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "No messages yet. Say something.";
    messagesEl.append(empty);
    return;
  }
  data.messages.forEach(addMessage);
  if (atBottom) scrollDown();
});

socket.on("message", (m) => {
  if (m.channel_id !== currentChannel) return;
  const empty = messagesEl.querySelector(".empty");
  if (empty) empty.remove();
  addMessage(m);
  scrollDown();
});

$("composer").onsubmit = (e) => {
  e.preventDefault();
  const body = inputEl.value.trim();
  if (!body) return;
  if (currentDM) {
    socket.emit("dm_send", { dm_id: currentDM.dm_id, username: me.username, body });
  } else if (currentChannel) {
    socket.emit("send", { channel_id: currentChannel, username: me.username, body });
  } else {
    return;
  }
  inputEl.value = "";
};

/* ---------- profile card ---------- */

const REL = {
  self: "This is you.",
  none: "Not friends yet.",
  friends: "You are friends.",
  outgoing: "Friend request sent.",
  incoming: "They sent you a request.",
  blocked: "Blocked.",
};

async function showProfile(username) {
  if (!username) return;
  // clicking yourself shows your own profile card

  viewingUser = username;
  const res = await fetch(`/api/profile/${encodeURIComponent(username)}?viewer=${encodeURIComponent(me.username)}`);
  const p = await res.json();

  $("pc-name").textContent = p.display_name || p.username;
  $("pc-handle").textContent = "@" + p.username;
  paintAvatar($("pc-avatar"), p.avatar, p.display_name || p.username);
  $("pc-relation").textContent = REL[p.relation] || "";
  say($("pc-msg"), "");

  const acts = $("pc-actions");
  acts.innerHTML = "";

  const mk = (label, cls, fn) => {
    const b = document.createElement("button");
    b.className = "btn " + (cls || "");
    b.textContent = label;
    b.onclick = fn;
    acts.append(b);
    return b;
  };

  if (p.relation === "self") {
    mk("Edit profile", "btn-primary", () => { closeModal("profile-card"); openSettings(); });
  } else if (p.relation === "none") {
    mk("Add friend", "btn-primary", () => act("/api/friends/request", "Add friend"));
  } else if (p.relation === "outgoing") {
    const b = mk("Request sent — cancel", "", () => act("/api/friends/remove", "Request sent"));
    b.disabled = false;
  } else if (p.relation === "incoming") {
    mk("Accept request", "btn-primary", () => act("/api/friends/accept", "Accept request"));
    mk("Decline", "", () => act("/api/friends/decline", "Decline"));
  } else if (p.relation === "friends") {
    mk("Remove friend", "", () => act("/api/friends/remove", "Remove friend"));
    mk("Block", "btn-danger", () => act("/api/block", "Block"));
  } else if (p.relation === "blocked") {
    mk("Unblock", "", () => act("/api/unblock", "Unblock"));
  }

  openModal("profile-card");
}

async function act(endpoint, label) {
  if (!viewingUser) return;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ me: me.username, them: viewingUser }),
  });
  const data = await res.json();
  if (!res.ok) return say($("pc-msg"), data.error || "That didn't work.", "err");
  say($("pc-msg"), label + " — done.", "ok");
  await loadFriends();
  setTimeout(() => {
    if ($("profile-card").classList.contains("show")) showProfile(viewingUser);
  }, 350);
}

/* ---------- friends ---------- */

function friendRow(p, actions) {
  const row = document.createElement("div");
  row.className = "friend-row";

  const av = document.createElement("div");
  av.className = "avatar";
  paintAvatar(av, p.avatar, p.display_name || p.username);
  av.onclick = () => showProfile(p.username);

  const info = document.createElement("div");
  info.className = "friend-info";
  const nm = document.createElement("div");
  nm.className = "friend-name";
  nm.textContent = p.display_name || p.username;
  const hd = document.createElement("div");
  hd.className = "friend-handle";
  hd.textContent = "@" + p.username;
  info.append(nm, hd);

  const acts = document.createElement("div");
  acts.className = "friend-actions";
  (actions || []).forEach((a) => {
    const b = document.createElement("button");
    b.className = "mini " + (a.cls || "");
    b.textContent = a.label;
    b.onclick = a.fn;
    acts.append(b);
  });

  row.append(av, info, acts);
  return row;
}

function fillList(elId, items, emptyText, actionsFor) {
  const el = $(elId);
  el.innerHTML = "";
  if (!items.length) {
    const e = document.createElement("div");
    e.className = "list-empty";
    e.textContent = emptyText;
    el.append(e);
    return;
  }
  items.forEach((p) => el.append(friendRow(p, actionsFor(p))));
}

async function loadFriends() {
  const res = await fetch(`/api/friends/${encodeURIComponent(me.username)}`);
  const data = await res.json();

  const badges = ["bell-badge", "bell-badge-2"].map((id) => $(id)).filter(Boolean);
  const n = data.incoming.length;
  badges.forEach((b) => {
    b.textContent = n;
    b.classList.toggle("show", n > 0);
  });

  fillList("incoming-list", data.incoming, "No pending requests.", (p) => [
    { label: "Accept", cls: "ok", fn: () => friendAct("/api/friends/accept", p.username) },
    { label: "Decline", cls: "no", fn: () => friendAct("/api/friends/decline", p.username) },
  ]);

  fillList("friends-list", data.friends, "No friends yet.", (p) => [
    { label: "Remove", fn: () => friendAct("/api/friends/remove", p.username) },
    { label: "Block", cls: "no", fn: () => friendAct("/api/block", p.username) },
  ]);

  fillList("outgoing-list", data.outgoing, "No sent requests.", (p) => [
    { label: "Cancel", fn: () => friendAct("/api/friends/remove", p.username) },
  ]);

  fillList("blocked-list", data.blocked, "Nobody blocked.", (p) => [
    { label: "Unblock", cls: "ok", fn: () => friendAct("/api/unblock", p.username) },
  ]);

  // Discord-style: treat all accepted friends as "online" for now
  fillList("online-list", data.friends, "No one's around right now.", (p) => [
    { label: "Message", cls: "ok", fn: () => openDM([me.username, p.username].sort().join("__"), p.display_name || p.username) },
    { label: "Remove", fn: () => friendAct("/api/friends/remove", p.username) },
  ]);
  const oc = $("online-count"); if (oc) oc.textContent = data.friends.length;
  const ac = $("all-count"); if (ac) ac.textContent = data.friends.length;
}

async function friendAct(endpoint, them) {
  await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ me: me.username, them }),
  });
  await loadFriends();
  if (currentChannel) socket.emit("join", { channel_id: currentChannel, viewer: me.username });
}

["bell-btn", "bell-btn-2"].forEach((id) => {
  const b = $(id);
  if (b) b.onclick = () => { showFriendsPage(); setFriendsTab("pending"); };
});

/* ---------- settings ---------- */

function paintThemeButtons() {
  const cur = document.documentElement.getAttribute("data-theme") || "pond";
  document.querySelectorAll(".theme-opt").forEach((b) => {
    b.classList.toggle("active", b.dataset.theme === cur);
  });
}

function setTheme(name) {
  document.documentElement.setAttribute("data-theme", name);
  localStorage.setItem("pond_theme", name);
  paintThemeButtons();
}

function openSettings() {
  paintMe();
  paintThemeButtons();
  say($("profile-msg"), "");
  const label = me.display_name || me.username || "anon";
  const handle = me.username ? "@" + me.username : "";
  const dl = $("settings-display-label"); if (dl) dl.textContent = label;
  const hl = $("settings-handle-label"); if (hl) hl.textContent = handle;
  const ad = $("af-display"); if (ad) ad.textContent = label;
  const au = $("af-username"); if (au) au.textContent = me.username || "—";
  document.querySelectorAll(".snav-item[data-spane]").forEach((b) => {
    b.classList.toggle("active", b.dataset.spane === "account");
  });
  document.querySelectorAll(".settings-pane").forEach((p) => p.classList.remove("active"));
  const acc = $("spane-account"); if (acc) acc.classList.add("active");
  const el = $("settings");
  if (el) el.classList.add("show");
}

function closeSettings() {
  const el = $("settings");
  if (el) el.classList.remove("show");
}

function showSettingsPane(name) {
  document.querySelectorAll(".snav-item[data-spane]").forEach((b) => {
    b.classList.toggle("active", b.dataset.spane === name);
  });
  document.querySelectorAll(".settings-pane").forEach((p) => p.classList.remove("active"));
  const pane = $("spane-" + name);
  if (pane) pane.classList.add("active");
}

["settings-btn", "settings-btn-2"].forEach((id) => { const b = $(id); if (b) b.onclick = openSettings; });

document.querySelectorAll(".theme-opt").forEach((b) => {
  b.onclick = () => setTheme(b.dataset.theme);
});

$("save-profile").onclick = async () => {
  const display = $("in-display").value.trim();
  const username = $("in-username").value.trim();
  if (!display || !username) return say($("profile-msg"), "Both fields are required.", "err");

  const res = await fetch("/api/profile", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      old_username: me.username,
      username: username,
      display_name: display,
    }),
  });
  const data = await res.json();
  if (!res.ok) return say($("profile-msg"), data.error || "Could not save.", "err");

  me.username = data.username;
  me.display_name = data.display_name;
  me.avatar = data.avatar || "";
  saveMeLocal();
  paintMe();
  say($("profile-msg"), "Saved.", "ok");
  loadFriends();
};

$("in-avatar").onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  if (!me.username) return say($("profile-msg"), "Save a username first.", "err");

  const fd = new FormData();
  fd.append("avatar", file);
  fd.append("username", me.username);

  say($("profile-msg"), "Uploading…");
  const res = await fetch("/api/avatar", { method: "POST", body: fd });
  const data = await res.json();
  if (!res.ok) return say($("profile-msg"), data.error || "Upload failed.", "err");

  me.avatar = data.avatar;
  saveMeLocal();
  paintMe();
  say($("profile-msg"), "Picture updated.", "ok");
};

/* ---------- DMs ---------- */

let currentDM = null;

async function loadDMs() {
  const [dmRes, frRes] = await Promise.all([
    fetch(`/api/dm/list/${encodeURIComponent(me.username)}`),
    fetch(`/api/friends/${encodeURIComponent(me.username)}`),
  ]);
  const threads = await dmRes.json();
  const fr = await frRes.json();
  const friends = (fr.friends || []).filter((f) => f.username !== me.username);

  const el = $("dm-list");
  el.innerHTML = "";

  const seen = new Set();
  const rows = [];

  threads.forEach((t) => {
    seen.add(t.username);
    rows.push({ username: t.username, label: t.display_name || t.username, avatar: t.avatar, dm_id: t.dm_id });
  });
  friends.forEach((f) => {
    if (seen.has(f.username)) return;
    rows.push({
      username: f.username,
      label: f.display_name || f.username,
      avatar: f.avatar,
      dm_id: [me.username, f.username].sort().join("__"),
    });
  });

  if (!rows.length) {
    const e = document.createElement("div");
    e.className = "dm-empty";
    e.textContent = "No friends yet. Add someone from a profile card.";
    el.append(e);
    return;
  }

  rows.forEach((d) => {
    const row = document.createElement("div");
    row.className = "dm-item" + (currentDM && currentDM.dm_id === d.dm_id ? " active" : "");

    const av = document.createElement("div");
    av.className = "avatar";
    paintAvatar(av, d.avatar, d.label);

    const nm = document.createElement("div");
    nm.className = "dm-name";
    nm.textContent = d.label;

    row.append(av, nm);
    row.onclick = () => openDM(d.dm_id, d.label);
    el.append(row);
  });
}

async function openDM(dmId, label) {
  const appEl = document.querySelector("#app");
  if (appEl) {
    appEl.classList.remove("server-open");
    appEl.classList.add("thread-open");
    document.querySelectorAll("#servers .server-icon").forEach((i) => i.classList.remove("active"));
  }
  closeDmsDrawer();
  const res = await fetch("/api/dm/open", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ me: me.username, them: dmId.split("__").find((u) => u !== me.username) }),
  });
  const data = await res.json();
  if (!res.ok) return;

  currentDM = { dm_id: data.dm_id };
  currentChannel = null;

  document.querySelectorAll(".channel").forEach((b) => b.classList.remove("active"));
  channelNameEl.textContent = "@ " + label;
  inputEl.placeholder = "Message " + label;
  inputEl.disabled = false;
  sendEl.disabled = false;

  messagesEl.innerHTML = "";
  socket.emit("dm_join", { dm_id: data.dm_id, viewer: me.username });
  loadDMs();
  if (window.innerWidth <= 700) closeDrawer();
  inputEl.focus();
}

socket.on("dm_history", (data) => {
  if (!currentDM || data.dm_id !== currentDM.dm_id) return;
  messagesEl.innerHTML = "";
  if (!data.messages.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "No messages yet. Say something.";
    messagesEl.append(empty);
    return;
  }
  data.messages.forEach(addMessage);
  scrollDown();
});

socket.on("dm_message", (m) => {
  if (!currentDM || m.dm_id !== currentDM.dm_id) return;
  const empty = messagesEl.querySelector(".empty");
  if (empty) empty.remove();
  addMessage(m);
  scrollDown();
});
/* ---------- mobile drawers ---------- */

function openDmsDrawer() {
  const d = $("dms");
  if (d) d.classList.add("open");
  const sc = $("scrim");
  if (sc) sc.classList.add("show");
}

function closeDmsDrawer() {
  const d = $("dms");
  if (d) d.classList.remove("open");
  const sc = $("scrim");
  if (sc) sc.classList.remove("show");
}

const scrimMobile = $("scrim");
if (scrimMobile) scrimMobile.onclick = closeDmsDrawer;

const headerEl = $("chat-header");
if (headerEl && !document.getElementById("mobile-menu")) {
  const mb = document.createElement("button");
  mb.id = "mobile-menu";
  mb.type = "button";
  mb.textContent = "\u2190";
  mb.setAttribute("aria-label", "Direct messages");
  mb.onclick = () => {
    const a = document.querySelector("#app");
    if (a) a.classList.remove("thread-open");
  };
  headerEl.prepend(mb);
}


/* ---------- friends full page ---------- */
function showFriendsPage() {
  const app = document.querySelector("#app");
  if (!app) return;
  app.classList.add("home");
  app.classList.remove("thread-open");
  currentChannel = null;
  currentDM = null;
  document.querySelectorAll(".channel").forEach((b) => b.classList.remove("active"));
  document.querySelectorAll(".dm-item").forEach((b) => b.classList.remove("active"));
  loadFriends();
}

function setFriendsTab(tab) {
  document.querySelectorAll(".ftab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  document.querySelectorAll(".friends-pane").forEach((p) => p.classList.remove("active"));
  const pane = $("pane-" + tab);
  if (pane) pane.classList.add("active");
}

document.querySelectorAll(".ftab").forEach((b) => {
  b.onclick = () => setFriendsTab(b.dataset.tab);
});

const friendsRowBtn = $("friends-row");
if (friendsRowBtn) friendsRowBtn.onclick = () => { showFriendsPage(); setFriendsTab("online"); };

const addFriendBtn = $("add-friend-btn");
const addFriendInput = $("add-friend-input");
async function sendFriendRequest() {
  const them = (addFriendInput && addFriendInput.value || "").trim();
  if (!them) return;
  const res = await fetch("/api/friends/request", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ me: me.username, them }),
  });
  const data = await res.json();
  const msg = $("add-friend-msg");
  if (!res.ok) {
    if (msg) { msg.textContent = data.error || "Could not send request."; msg.className = "profile-msg err"; }
    return;
  }
  if (msg) { msg.textContent = "Friend request sent to @" + them; msg.className = "profile-msg ok"; }
  if (addFriendInput) addFriendInput.value = "";
  await loadFriends();
}
if (addFriendBtn) addFriendBtn.onclick = sendFriendRequest;
if (addFriendInput) addFriendInput.onkeydown = (e) => { if (e.key === "Enter") sendFriendRequest(); };

const dmAddBtn = $("dm-add");
if (dmAddBtn) {
  dmAddBtn.onclick = () => {
    const box = $("dm-search-input");
    if (box) {
      box.focus();
      box.select();
      box.placeholder = "Type a username and press Enter";
    }
  };
}
const dmSearchInput = $("dm-search-input");
if (dmSearchInput) {
  dmSearchInput.onkeydown = async (e) => {
    if (e.key !== "Enter") return;
    const name = dmSearchInput.value.trim();
    if (!name) return;
    await openDM([me.username, name].sort().join("__"), name);
    dmSearchInput.value = "";
  };
}


/* ---------- settings nav ---------- */
document.querySelectorAll(".snav-item[data-spane]").forEach((b) => {
  b.onclick = () => showSettingsPane(b.dataset.spane);
});
document.querySelectorAll("[data-close=settings]").forEach((b) => {
  b.onclick = () => closeSettings();
});
document.querySelectorAll(".af-edit[data-jump]").forEach((b) => {
  b.onclick = () => showSettingsPane(b.dataset.jump);
});
const logoutBtn = $("logout-btn");
if (logoutBtn) logoutBtn.onclick = () => { window.location.href = "/logout"; };
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeSettings();
});

/* ---------- boot ---------- */



paintThemeButtons();
loadFriends();
loadDMs();
initServerRail();
setInterval(loadFriends, 20000);

// iOS kills sockets when the tab is backgrounded; rejoin on wake
socket.on("connect", () => {
  if (currentChannel) socket.emit("join", { channel_id: currentChannel, viewer: me.username });
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  if (!socket.connected) socket.connect();
  if (currentChannel) socket.emit("join", { channel_id: currentChannel, viewer: me.username });
  loadFriends();
});

/* ---------- collapsible server rail ---------- */

function initServerRail() {
  const rail = document.querySelector("#servers");
  const app = document.querySelector("#app");
  if (!rail || !app) return;

  app.classList.add("home");

  const initial = rail.querySelector(".home-icon");
  if (initial) initial.classList.add("active");

  rail.querySelectorAll(".server-icon").forEach((icon) => {
    icon.onclick = () => {
      const sid = icon.dataset.id;
      rail.querySelectorAll(".server-icon").forEach((i) => i.classList.remove("active"));
      icon.classList.add("active");
      closeDmsDrawer();
      if (sid === "home") {
        showFriendsPage();
        setFriendsTab("online");
        return;
      }
      app.classList.remove("home");
      app.classList.remove("thread-open");
      const first = document.querySelector('.channel[data-server="' + sid + '"]');
      if (first) first.click();
      else {
        channelNameEl.textContent = "pick a channel";
        messagesEl.innerHTML = "";
        inputEl.disabled = true;
        sendEl.disabled = true;
      }
    };
  });
}




/* ---------- image sending ---------- */
(function () {
  const btn = $("img-btn");
  const file = $("img-file");
  if (!btn || !file) return;

  btn.onclick = () => file.click();

  file.onchange = async () => {
    const f = file.files[0];
    if (!f) return;
    const fd = new FormData();
    fd.append("file", f);
    btn.disabled = true;
    try {
      const r = await fetch("/api/gif", { method: "POST", body: fd });
      const j = await r.json();
      if (j.url) {
        if (currentDM) socket.emit("dm_send", { dm_id: currentDM.dm_id, username: me.username, body: j.url });
        else if (currentChannel) socket.emit("send", { channel_id: currentChannel, username: me.username, body: j.url });
      }
    } finally {
      btn.disabled = false;
      file.value = "";
    }
  };
})();


/* ---------- logout ---------- */
(function () {
  function addLogout() {
    const body = document.querySelector("#settings .settings-body");
    if (!body || document.getElementById("logout-btn")) return;
    const btn = document.createElement("button");
    btn.id = "logout-btn";
    btn.className = "btn btn-danger";
    btn.textContent = "Log Out";
    btn.style.marginTop = "20px";
    btn.onclick = () => { window.location.href = "/logout"; };
    body.appendChild(btn);
  }
  const open = window.openSettings;
  if (typeof openSettings === "function") {
    const _orig = openSettings;
    window.openSettings = function () {
      _orig();
      addLogout();
    };
  }
  document.addEventListener("DOMContentLoaded", addLogout);
  setTimeout(addLogout, 500);
})();
