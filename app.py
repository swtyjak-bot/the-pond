import re
import base64
import os
from dotenv import load_dotenv
import psycopg
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool
import uuid
from datetime import datetime

from flask import Flask, render_template, request, jsonify, url_for, send_from_directory, session, redirect
from functools import wraps
from werkzeug.security import generate_password_hash, check_password_hash
from flask_socketio import SocketIO, emit, join_room

BASE = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.environ.get("DATA_DIR", BASE)
os.makedirs(DATA_DIR, exist_ok=True)
DB = os.path.join(DATA_DIR, "pond.db")
UPLOADS = os.path.join(DATA_DIR, "uploads")
os.makedirs(UPLOADS, exist_ok=True)

app = Flask(__name__)
app.config["SECRET_KEY"] = os.environ.get("SECRET_KEY", "pond-dev-secret-change-me")
app.config["MAX_CONTENT_LENGTH"] = 4 * 1024 * 1024
socketio = SocketIO(app, cors_allowed_origins="*")


_db_ready = False

@app.before_request
def _ensure_db():
    global _db_ready
    if _db_ready:
        return
    init_db()
    _db_ready = True


ALLOWED = {"png", "jpg", "jpeg", "gif", "webp"}


# ---------- database ----------

def db():
    return pool.connection()



load_dotenv()
DATABASE_URL = os.environ.get("DATABASE_URL")
if not DATABASE_URL:
    try:
        DATABASE_URL = open(".env").read().strip()
    except OSError:
        DATABASE_URL = None

pool = ConnectionPool(
    DATABASE_URL,
    min_size=1,
    max_size=5,
    kwargs={"row_factory": dict_row, "sslmode": "require"},
    open=False,
)

pool.open()
pool.wait()


def init_db():
    with db() as conn:
        conn.execute("""
            CREATE TABLE IF NOT EXISTS servers (
                id SERIAL PRIMARY KEY,
                name TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS channels (
                id SERIAL PRIMARY KEY,
                server_id INTEGER NOT NULL,
                name TEXT NOT NULL,
                FOREIGN KEY (server_id) REFERENCES servers(id)
            );

            CREATE TABLE IF NOT EXISTS messages (
                id SERIAL PRIMARY KEY,
                channel_id INTEGER NOT NULL,
                "user" TEXT NOT NULL,
                username TEXT,
                avatar TEXT,
                body TEXT NOT NULL,
                ts TEXT NOT NULL,
                FOREIGN KEY (channel_id) REFERENCES channels(id)
            );

            CREATE TABLE IF NOT EXISTS users (
                id SERIAL PRIMARY KEY,
                email TEXT NOT NULL UNIQUE,
                username TEXT NOT NULL UNIQUE,
                password_hash TEXT NOT NULL,
                created TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS profiles (
                username TEXT PRIMARY KEY,
                display_name TEXT NOT NULL,
                avatar TEXT,
                updated TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS friendships (
                id SERIAL PRIMARY KEY,
                requester TEXT NOT NULL,
                addressee TEXT NOT NULL,
                status TEXT NOT NULL,
                created TEXT NOT NULL,
                UNIQUE(requester, addressee)
            );

            CREATE TABLE IF NOT EXISTS blocks (
                id SERIAL PRIMARY KEY,
                blocker TEXT NOT NULL,
                blocked TEXT NOT NULL,
                created TEXT NOT NULL,
                UNIQUE(blocker, blocked)
            );

            CREATE TABLE IF NOT EXISTS dms (
                dm_id TEXT PRIMARY KEY,
                a TEXT NOT NULL,
                b TEXT NOT NULL,
                updated TEXT
            );
        """)

        cols = [
            r["column_name"]
            for r in conn.execute(
                "SELECT column_name FROM information_schema.columns WHERE table_name = 'messages'"
            )
        ]
        if "username" not in cols:
            conn.execute("ALTER TABLE messages ADD COLUMN username TEXT")
        if "avatar" not in cols:
            conn.execute("ALTER TABLE messages ADD COLUMN avatar TEXT")
        if "dm_id" not in cols:
            conn.execute("ALTER TABLE messages ADD COLUMN dm_id TEXT")

        if conn.execute("SELECT COUNT(*) AS n FROM servers").fetchone()["n"] == 0:
            conn.execute("INSERT INTO servers (name) VALUES ('The Pond')")
            for name in ("general", "random", "lounge"):
                conn.execute(
                    "INSERT INTO channels (server_id, name) VALUES (1, %s)", (name,)
                )


def channel_exists(channel_id):
    with db() as conn:
        return conn.execute(
            "SELECT 1 FROM channels WHERE id = %s", (channel_id,)
        ).fetchone() is not None


def history(channel_id, viewer, limit=50):
    blocked = blocked_usernames(viewer)
    with db() as conn:
        rows = conn.execute(
            "SELECT user, username, body, ts FROM messages "
            "WHERE channel_id = %s ORDER BY id DESC LIMIT %s",
            (channel_id, limit),
        ).fetchall()
    out = []
    for r in reversed(rows):
        d = dict(r)
        if d["username"] in blocked:
            continue
        # always use the current profile avatar so updates apply to old messages
        p = get_profile(d["username"] or "")
        d["avatar"] = p.get("avatar")
        d["user"] = p.get("display_name") or d["user"]
        out.append(d)
    return out


def get_profile(username):
    with db() as conn:
        row = conn.execute(
            "SELECT * FROM profiles WHERE username = %s", (username,)
        ).fetchone()
    if row:
        return dict(row)
    return {"username": username, "display_name": username, "avatar": None}


def blocked_usernames(viewer):
    """Everyone the viewer blocked, plus everyone who blocked the viewer."""
    if not viewer:
        return set()
    with db() as conn:
        rows = conn.execute(
            "SELECT blocker, blocked FROM blocks WHERE blocker = %s OR blocked = %s",
            (viewer, viewer),
        ).fetchall()
    out = set()
    for r in rows:
        out.add(r["blocked"] if r["blocker"] == viewer else r["blocker"])
    return out


def friend_state(a, b):
    """none | friends | outgoing | incoming | blocked"""
    if a == b:
        return "self"
    with db() as conn:
        if conn.execute(
            "SELECT 1 FROM blocks WHERE (blocker = %s AND blocked = %s) OR (blocker = %s AND blocked = %s)",
            (a, b, b, a),
        ).fetchone():
            return "blocked"
        row = conn.execute(
            "SELECT requester, addressee, status FROM friendships "
            "WHERE (requester = %s AND addressee = %s) OR (requester = %s AND addressee = %s)",
            (a, b, b, a),
        ).fetchone()
    if not row:
        return "none"
    if row["status"] == "accepted":
        return "friends"
    return "outgoing" if row["requester"] == a else "incoming"


# ---------- routes ----------


# ---------- auth ----------

def current_user():
    return session.get("username")


def login_required(f):
    @wraps(f)
    def wrapped(*args, **kwargs):
        if not current_user():
            if request.path.startswith("/api/") or request.path.startswith("/socket.io"):
                return jsonify({"error": "Not logged in."}), 401
            return redirect("/login")
        return f(*args, **kwargs)
    return wrapped


@app.route("/register", methods=["GET", "POST"])
def register():
    if current_user():
        return redirect("/")
    if request.method == "GET":
        return render_template("register.html")
    email = (request.form.get("email") or "").strip().lower()
    username = (request.form.get("username") or "").strip()
    display = (request.form.get("display_name") or "").strip() or username
    password = request.form.get("password") or ""
    if not email or "@" not in email:
        return render_template("register.html", error="Enter a valid email.", email=email, username=username, display_name=display)
    if not re.match(r"^[A-Za-z0-9_]{2,24}$", username):
        return render_template("register.html", error="Username: 2–24 letters, numbers, underscore.", email=email, username=username, display_name=display)
    if len(password) < 6:
        return render_template("register.html", error="Password must be at least 6 characters.", email=email, username=username, display_name=display)
    pw_hash = generate_password_hash(password, method="pbkdf2:sha256")
    try:
        with db() as conn:
            conn.execute(
                "INSERT INTO users (email, username, password_hash, created) VALUES (%s, %s, %s, %s)",
                (email, username, pw_hash, datetime.now().isoformat()),
            )
            conn.execute(
                "INSERT INTO profiles (username, display_name, avatar, updated) VALUES (%s, %s, NULL, %s)",
                (username, display, datetime.now().isoformat()),
            )
    except psycopg.errors.UniqueViolation:
        return render_template("register.html", error="Email or username already taken.", email=email, username=username, display_name=display)
    session.clear()
    session["username"] = username
    session["email"] = email
    return redirect("/")


@app.route("/login", methods=["GET", "POST"])
def login():
    if current_user():
        return redirect("/")
    if request.method == "GET":
        return render_template("login.html")
    email = (request.form.get("email") or "").strip().lower()
    password = request.form.get("password") or ""
    with db() as conn:
        row = conn.execute("SELECT * FROM users WHERE email = %s", (email,)).fetchone()
    if not row or not check_password_hash(row["password_hash"], password):
        return render_template("login.html", error="Invalid email or password.", email=email)
    session.clear()
    session["username"] = row["username"]
    session["email"] = row["email"]
    return redirect("/")


@app.route("/logout")
def logout():
    session.clear()
    return redirect("/login")


@app.route("/api/me")
def api_me():
    u = current_user()
    if not u:
        return jsonify({"logged_in": False}), 401
    p = get_profile(u)
    return jsonify({
        "logged_in": True,
        "username": u,
        "email": session.get("email") or "",
        "display_name": p.get("display_name") or u,
        "avatar": p.get("avatar"),
    })


@app.route("/")
@login_required
def index():
    with db() as conn:
        servers = [dict(r) for r in conn.execute("SELECT * FROM servers")]
        channels = [dict(r) for r in conn.execute("SELECT * FROM channels")]
    return render_template("index.html", servers=servers, channels=channels)


@app.route("/api/profile/<username>")
def api_profile(username):
    viewer = request.args.get("viewer", "")
    p = get_profile(username)
    p["relation"] = friend_state(viewer, username) if viewer else "none"
    return jsonify(p)


@app.route("/api/profile", methods=["POST"])
def api_save_profile():
    data = request.get_json(silent=True) or {}
    old = (data.get("old_username") or "").strip()[:24]
    username = (data.get("username") or "").strip()[:24]
    display = (data.get("display_name") or "").strip()[:32]

    if not username or not display:
        return jsonify({"error": "Username and display name are required."}), 400
    if not username.replace("_", "").replace(".", "").isalnum():
        return jsonify({"error": "Username: letters, numbers, _ and . only."}), 400

    with db() as conn:
        taken = conn.execute(
            "SELECT 1 FROM profiles WHERE username = %s AND username != %s",
            (username, old),
        ).fetchone()
        if taken:
            return jsonify({"error": "That username is taken."}), 409

        avatar = None
        if old:
            row = conn.execute(
                "SELECT avatar FROM profiles WHERE username = %s", (old,)
            ).fetchone()
            if row:
                avatar = row["avatar"]

        conn.execute(
            "INSERT INTO profiles (username, display_name, avatar, updated) "
            "VALUES (%s, %s, %s, %s) "
            "ON CONFLICT(username) DO UPDATE SET "
            "display_name = excluded.display_name, updated = excluded.updated",
            (username, display, avatar, datetime.now().isoformat()),
        )
        if old and old != username:
            conn.execute("DELETE FROM profiles WHERE username = %s", (old,))
            conn.execute(
                "UPDATE friendships SET requester = %s WHERE requester = %s", (username, old)
            )
            conn.execute(
                "UPDATE friendships SET addressee = %s WHERE addressee = %s", (username, old)
            )
            conn.execute("UPDATE blocks SET blocker = %s WHERE blocker = %s", (username, old))
            conn.execute("UPDATE blocks SET blocked = %s WHERE blocked = %s", (username, old))

    return jsonify(get_profile(username))


@app.route("/api/avatar", methods=["POST"])
def api_avatar():
    username = (request.form.get("username") or "").strip()[:24]
    file = request.files.get("avatar")
    if not username:
        return jsonify({"error": "Set a username first."}), 400
    if not file or "." not in file.filename:
        return jsonify({"error": "No image picked."}), 400

    ext = file.filename.rsplit(".", 1)[1].lower()
    if ext not in ALLOWED:
        return jsonify({"error": "Use png, jpg, gif or webp."}), 400

    raw = file.read()
    if len(raw) > 2 * 1024 * 1024:
        return jsonify({"error": "Image too big. Keep it under 2 MB."}), 400

    mime = {"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
            "gif": "image/gif", "webp": "image/webp"}[ext]
    path = f"data:{mime};base64," + base64.b64encode(raw).decode()

    with db() as conn:
        conn.execute(
            "INSERT INTO profiles (username, display_name, avatar, updated) "
            "VALUES (%s, %s, %s, %s) "
            "ON CONFLICT(username) DO UPDATE SET avatar = excluded.avatar",
            (username, username, path, datetime.now().isoformat()),
        )

    return jsonify({"avatar": path})


# ---------- friends ----------



@app.route("/uploads/<path:name>")
def serve_upload(name):
    return send_from_directory(UPLOADS, name)


@app.route("/api/gif", methods=["POST"])
def api_gif():
    f = request.files.get("file")
    if not f or not f.filename:
        return jsonify({"error": "No file."}), 400
    ext = f.filename.rsplit(".", 1)[-1].lower()
    if ext not in ALLOWED:
        return jsonify({"error": "Use png, jpg, gif or webp."}), 400
    name = uuid.uuid4().hex + "." + ext
    dest = os.path.join(UPLOADS, name)
    f.save(dest)
    return jsonify({"url": "/uploads/" + name})


@app.route("/api/friends/<username>")
def api_friends(username):
    with db() as conn:
        rows = conn.execute(
            "SELECT requester, addressee, status FROM friendships "
            "WHERE requester = %s OR addressee = %s",
            (username, username),
        ).fetchall()
        blocked_rows = conn.execute(
            "SELECT blocked FROM blocks WHERE blocker = %s", (username,)
        ).fetchall()

    friends, incoming, outgoing = [], [], []
    for r in rows:
        other = r["addressee"] if r["requester"] == username else r["requester"]
        entry = get_profile(other)
        if r["status"] == "accepted":
            friends.append(entry)
        elif r["requester"] == username:
            outgoing.append(entry)
        else:
            incoming.append(entry)

    blocked = [get_profile(r["blocked"]) for r in blocked_rows]
    return jsonify(
        {"friends": friends, "incoming": incoming, "outgoing": outgoing, "blocked": blocked}
    )


@app.route("/api/friends/request", methods=["POST"])
def api_friend_request():
    data = request.get_json(silent=True) or {}
    me = (data.get("me") or "").strip()
    them = (data.get("them") or "").strip()
    if not me or not them or me == them:
        return jsonify({"error": "Bad request."}), 400

    state = friend_state(me, them)
    if state == "blocked":
        return jsonify({"error": "You can't do that."}), 403
    if state == "friends":
        return jsonify({"error": "Already friends."}), 409
    if state == "outgoing":
        return jsonify({"error": "Request already sent."}), 409
    if state == "incoming":
        with db() as conn:
            conn.execute(
                "UPDATE friendships SET status = 'accepted' "
                "WHERE requester = %s AND addressee = %s",
                (them, me),
            )
        return jsonify({"ok": True, "relation": "friends"})

    with db() as conn:
        conn.execute(
            "INSERT INTO friendships (requester, addressee, status, created) "
            "VALUES (%s, %s, 'pending', %s)",
            (me, them, datetime.now().isoformat()),
        )
    return jsonify({"ok": True, "relation": "outgoing"})


@app.route("/api/friends/accept", methods=["POST"])
def api_friend_accept():
    data = request.get_json(silent=True) or {}
    me = (data.get("me") or "").strip()
    them = (data.get("them") or "").strip()
    with db() as conn:
        cur = conn.execute(
            "UPDATE friendships SET status = 'accepted' "
            "WHERE requester = %s AND addressee = %s AND status = 'pending'",
            (them, me),
        )
    if cur.rowcount == 0:
        return jsonify({"error": "No such request."}), 404
    return jsonify({"ok": True, "relation": "friends"})


@app.route("/api/friends/decline", methods=["POST"])
def api_friend_decline():
    data = request.get_json(silent=True) or {}
    me = (data.get("me") or "").strip()
    them = (data.get("them") or "").strip()
    with db() as conn:
        conn.execute(
            "DELETE FROM friendships WHERE requester = %s AND addressee = %s AND status = 'pending'",
            (them, me),
        )
    return jsonify({"ok": True, "relation": "none"})


@app.route("/api/friends/remove", methods=["POST"])
def api_friend_remove():
    data = request.get_json(silent=True) or {}
    me = (data.get("me") or "").strip()
    them = (data.get("them") or "").strip()
    with db() as conn:
        conn.execute(
            "DELETE FROM friendships "
            "WHERE (requester = %s AND addressee = %s) OR (requester = %s AND addressee = %s)",
            (me, them, them, me),
        )
    return jsonify({"ok": True, "relation": "none"})


# ---------- blocks ----------

@app.route("/api/block", methods=["POST"])
def api_block():
    data = request.get_json(silent=True) or {}
    me = (data.get("me") or "").strip()
    them = (data.get("them") or "").strip()
    if not me or not them or me == them:
        return jsonify({"error": "Bad request."}), 400

    with db() as conn:
        conn.execute(
            "INSERT INTO blocks (blocker, blocked, created) VALUES (%s, %s, %s) ON CONFLICT DO NOTHING",
            (me, them, datetime.now().isoformat()),
        )
        conn.execute(
            "DELETE FROM friendships "
            "WHERE (requester = %s AND addressee = %s) OR (requester = %s AND addressee = %s)",
            (me, them, them, me),
        )
    return jsonify({"ok": True, "relation": "blocked"})


@app.route("/api/unblock", methods=["POST"])
def api_unblock():
    data = request.get_json(silent=True) or {}
    me = (data.get("me") or "").strip()
    them = (data.get("them") or "").strip()
    with db() as conn:
        conn.execute(
            "DELETE FROM blocks WHERE blocker = %s AND blocked = %s", (me, them)
        )
    return jsonify({"ok": True, "relation": "none"})


# ---------- socket events ----------

@socketio.on("join")
def on_join(data):
    channel_id = int(data["channel_id"])
    viewer = (data.get("viewer") or "").strip()
    if not channel_exists(channel_id):
        return
    join_room(f"ch{channel_id}")
    emit("history", {"channel_id": channel_id, "messages": history(channel_id, viewer)})


@socketio.on("send")
def on_send(data):
    channel_id = int(data["channel_id"])
    username = (data.get("username") or data.get("user") or "anon").strip()[:24] or "anon"
    body = (data.get("body") or "").strip()
    if not body or len(body) > 2000 or not channel_exists(channel_id):
        return

    profile = get_profile(username)
    display = profile["display_name"] or username
    avatar = profile["avatar"]
    ts = datetime.now().strftime("%H:%M")

    with db() as conn:
        conn.execute(
            "INSERT INTO messages (channel_id, \"user\", username, avatar, body, ts) "
            "VALUES (%s, %s, %s, %s, %s, %s)",
            (channel_id, display, username, avatar, body, ts),
        )

    payload = {
        "channel_id": channel_id,
        "user": display,
        "username": username,
        "avatar": avatar,
        "body": body,
        "ts": ts,
    }
    emit("message", payload, to=f"ch{channel_id}")


@app.route("/api/dm/list/<username>")
def api_dm_list(username):
    with db() as conn:
        rows = conn.execute(
            "SELECT dm_id, a, b, updated FROM dms WHERE a = %s OR b = %s ORDER BY updated DESC",
            (username, username),
        ).fetchall()
    out = []
    for r in rows:
        other = r["b"] if r["a"] == username else r["a"]
        p = get_profile(other)
        out.append({
            "dm_id": r["dm_id"],
            "username": p["username"],
            "display_name": p["display_name"],
            "avatar": p["avatar"],
        })
    return jsonify(out)


@app.route("/api/dm/open", methods=["POST"])
def api_dm_open():
    data = request.get_json() or {}
    me_u = (data.get("me") or "").strip()
    them = (data.get("them") or "").strip()
    if not me_u or not them or me_u == them:
        return jsonify({"error": "Bad request."}), 400
    a, b = sorted([me_u, them])
    dm_id = f"{a}__{b}"
    with db() as conn:
        conn.execute(
            "INSERT INTO dms (dm_id, a, b, updated) VALUES (%s, %s, %s, %s) "
            "ON CONFLICT(dm_id) DO UPDATE SET updated = excluded.updated",
            (dm_id, a, b, datetime.now().isoformat()),
        )
    return jsonify({"dm_id": dm_id, "them": them})


@socketio.on("dm_join")
def on_dm_join(data):
    dm_id = data.get("dm_id")
    viewer = data.get("viewer")
    if not dm_id:
        return
    join_room("dm" + dm_id)
    with db() as conn:
        rows = conn.execute(
            "SELECT user, username, body, ts FROM messages "
            "WHERE channel_id = -1 AND dm_id = %s ORDER BY id ASC LIMIT 100",
            (dm_id,),
        ).fetchall()
    msgs = []
    for r in rows:
        d = dict(r)
        p = get_profile(d["username"] or "")
        d["avatar"] = p.get("avatar")
        d["user"] = p.get("display_name") or d["user"]
        msgs.append(d)
    emit("dm_history", {"dm_id": dm_id, "messages": msgs}, to="dm" + dm_id)


@socketio.on("dm_send")
def on_dm_send(data):
    dm_id = data.get("dm_id")
    username = data.get("username")
    body = (data.get("body") or "").strip()[:2000]
    if not dm_id or not username or not body:
        return
    profile = get_profile(username)
    display = profile["display_name"] or username
    avatar = profile["avatar"]
    ts = datetime.now().strftime("%H:%M")
    with db() as conn:
        conn.execute(
            "INSERT INTO messages (channel_id, \"user\", username, avatar, body, ts, dm_id) "
            "VALUES (-1, %s, %s, %s, %s, %s, %s)",
            (display, username, avatar, body, ts, dm_id),
        )
        conn.execute("UPDATE dms SET updated = %s WHERE dm_id = %s", (datetime.now().isoformat(), dm_id))
    emit("dm_message", {
        "dm_id": dm_id, "user": display, "username": username,
        "avatar": avatar, "body": body, "ts": ts,
    }, to="dm" + dm_id)



def seed_users():
    """Create the admin account once, from env vars. No-op if it already exists."""
    email = os.environ.get("ADMIN_EMAIL")
    password = os.environ.get("ADMIN_PASSWORD")
    username = os.environ.get("ADMIN_USERNAME", "SWTYJakFN")
    if not email or not password:
        return
    with db() as conn:
        row = conn.execute("SELECT id FROM users WHERE email = %s", (email,)).fetchone()
        if row:
            if os.environ.get("ADMIN_RESET_PASSWORD") == "1":
                conn.execute(
                    "UPDATE users SET password_hash = %s WHERE id = %s",
                    (generate_password_hash(password), row["id"]),
                )
                print("reset admin password:", username, flush=True)
            return
        conn.execute(
            "INSERT INTO users (email, username, password_hash) VALUES (%s, %s, %s)",
            (email, username, generate_password_hash(password)),
        )
    print("seeded admin:", username, flush=True)

if __name__ == "__main__":
    socketio.run(app, host="0.0.0.0", port=5001, debug=True, allow_unsafe_werkzeug=True)
