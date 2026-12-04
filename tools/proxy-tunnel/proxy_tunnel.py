"""Dr. Claw 代理隧道（Python 版）

在本机和服务器之间建立 SSH 反向隧道，让服务器上的容器把 WebFetch / WebSearch
请求转发回本机代理。

    容器 → 服务器 172.17.0.1:7890 → socat → 127.0.0.1:7890
         → SSH 反向隧道 → 本机 127.0.0.1:12334（Hiddify）→ 境外站点

认证支持两种：填密码走密码认证，留空则用 ~/.ssh/id_ed25519 私钥。
"""

import json
import os
import socket
import subprocess
import threading
import tkinter as tk
from datetime import datetime
from tkinter import filedialog, messagebox, simpledialog, ttk

import paramiko

APP_DIR = os.path.join(os.environ.get("APPDATA", os.path.expanduser("~")), "DrClawProxyTunnel")
CONFIG_FILE = os.path.join(APP_DIR, "config.json")

DEFAULTS = {
    "server": "110.41.20.134",
    "user": "root",
    "password": "",
    "ssh_port": "22",
    "local_port": "12334",
    "remote_port": "7890",
    "key_path": os.path.join(os.path.expanduser("~"), ".ssh", "id_ed25519"),
    "auto_retry": True,
}


def load_config():
    data = dict(DEFAULTS)
    try:
        if os.path.exists(CONFIG_FILE):
            with open(CONFIG_FILE, "r", encoding="utf-8") as fh:
                saved = json.load(fh)
            for key in data:
                if key in saved and saved[key] not in (None, ""):
                    data[key] = saved[key]
    except Exception:
        pass
    return data


def save_config(data):
    try:
        os.makedirs(APP_DIR, exist_ok=True)
        with open(CONFIG_FILE, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2)
    except Exception:
        pass


def parse_port(text, fallback):
    try:
        value = int(text)
        if 0 < value < 65536:
            return value
    except (TypeError, ValueError):
        pass
    return fallback


def pipe(src, dst):
    """把 src 收到的字节原样写给 dst，任一方向断开就关掉两个。"""
    try:
        while True:
            chunk = src.recv(4096)
            if not chunk:
                break
            dst.sendall(chunk)
    except Exception:
        pass
    finally:
        for sock in (dst, src):
            try:
                sock.shutdown(socket.SHUT_WR)
            except Exception:
                pass


class TunnelApp:
    def __init__(self, root):
        self.root = root
        self.cfg = load_config()

        self.client = None
        self.transport = None
        self.running = False
        self.stop_event = threading.Event()
        self.worker = None
        self.started_at = None

        self.root.title("Dr. Claw 代理隧道")
        self.root.geometry("620x520")
        self.root.minsize(560, 460)

        self._build_ui()
        self.root.protocol("WM_DELETE_WINDOW", self.on_close)
        self.root.after(1000, self._tick)

    # ---------------------------------------------------------------- UI

    def _build_ui(self):
        pad = {"padx": 6, "pady": 4}

        conn = ttk.LabelFrame(self.root, text="连接设置")
        conn.pack(fill="x", padx=12, pady=(12, 6))

        ttk.Label(conn, text="服务器地址").grid(row=0, column=0, sticky="w", **pad)
        self.var_server = tk.StringVar(value=self.cfg["server"])
        ttk.Entry(conn, textvariable=self.var_server, width=24).grid(row=0, column=1, sticky="w", **pad)

        ttk.Label(conn, text="SSH 端口").grid(row=0, column=2, sticky="w", **pad)
        self.var_ssh_port = tk.StringVar(value=self.cfg["ssh_port"])
        ttk.Entry(conn, textvariable=self.var_ssh_port, width=8).grid(row=0, column=3, sticky="w", **pad)

        ttk.Label(conn, text="SSH 用户").grid(row=1, column=0, sticky="w", **pad)
        self.var_user = tk.StringVar(value=self.cfg["user"])
        ttk.Entry(conn, textvariable=self.var_user, width=14).grid(row=1, column=1, sticky="w", **pad)
        ttk.Button(conn, text="配置免密登录", width=14, command=self.configure_key).grid(
            row=1, column=2, columnspan=2, sticky="w", **pad
        )

        ttk.Label(conn, text="私钥文件").grid(row=2, column=0, sticky="w", **pad)
        self.var_key = tk.StringVar(value=self.cfg["key_path"])
        ttk.Entry(conn, textvariable=self.var_key).grid(row=2, column=1, columnspan=2, sticky="we", **pad)
        ttk.Button(conn, text="浏览", width=6, command=self.pick_key).grid(row=2, column=3, sticky="w", **pad)

        ttk.Label(conn, text="本地代理端口").grid(row=3, column=0, sticky="w", **pad)
        self.var_local = tk.StringVar(value=self.cfg["local_port"])
        ttk.Entry(conn, textvariable=self.var_local, width=10).grid(row=3, column=1, sticky="w", **pad)

        ttk.Label(conn, text="服务器端口").grid(row=3, column=2, sticky="w", **pad)
        self.var_remote = tk.StringVar(value=self.cfg["remote_port"])
        ttk.Entry(conn, textvariable=self.var_remote, width=10).grid(row=3, column=3, sticky="w", **pad)

        self.var_retry = tk.BooleanVar(value=self.cfg.get("auto_retry", True))
        ttk.Checkbutton(conn, text="断线后自动重连", variable=self.var_retry).grid(
            row=4, column=1, sticky="w", **pad
        )
        ttk.Label(conn, text="使用 SSH 私钥认证，首次请点「配置免密登录」上传公钥", foreground="#666666").grid(
            row=5, column=0, columnspan=4, sticky="w", padx=6, pady=(0, 6)
        )

        actions = ttk.Frame(self.root)
        actions.pack(fill="x", padx=12, pady=6)

        self.btn_start = ttk.Button(actions, text="建立隧道", command=self.start)
        self.btn_start.pack(side="left")
        self.btn_stop = ttk.Button(actions, text="断开", command=self.stop, state="disabled")
        self.btn_stop.pack(side="left", padx=8)
        self.btn_test = ttk.Button(actions, text="测试本地代理", command=self.test_local)
        self.btn_test.pack(side="left")

        self.var_status = tk.StringVar(value="状态：未连接")
        ttk.Label(self.root, textvariable=self.var_status, foreground="#b00020").pack(
            anchor="w", padx=18, pady=(0, 4)
        )

        log_frame = ttk.LabelFrame(self.root, text="日志")
        log_frame.pack(fill="both", expand=True, padx=12, pady=(4, 12))

        self.txt_log = tk.Text(log_frame, height=12, wrap="word", state="disabled")
        scroll = ttk.Scrollbar(log_frame, orient="vertical", command=self.txt_log.yview)
        self.txt_log.configure(yscrollcommand=scroll.set)
        self.txt_log.pack(side="left", fill="both", expand=True, padx=(6, 0), pady=6)
        scroll.pack(side="right", fill="y", padx=(0, 6), pady=6)

    def pick_key(self):
        path = filedialog.askopenfilename(title="选择私钥文件", initialdir=os.path.expanduser("~/.ssh"))
        if path:
            self.var_key.set(path)

    def configure_key(self):
        """生成（如缺失）并上传 SSH 公钥。密码只在本次操作中用到，不落盘。"""
        server = self.var_server.get().strip()
        user = self.var_user.get().strip()
        ssh_port = parse_port(self.var_ssh_port.get(), 22)
        key_path = self.var_key.get().strip() or os.path.join(os.path.expanduser("~"), ".ssh", "id_ed25519")

        if not server or not user:
            messagebox.showwarning("参数缺失", "请先填写服务器地址和用户名")
            return

        password = simpledialog.askstring(
            "配置免密登录",
            f"输入 {user}@{server} 的密码\n（仅用于上传公钥，不会保存）",
            show="*",
            parent=self.root,
        )
        if not password:
            return

        def work():
            try:
                if not os.path.exists(key_path):
                    os.makedirs(os.path.dirname(key_path), exist_ok=True)
                    self.log(f"生成新密钥：{key_path}")
                    subprocess.run(
                        ["ssh-keygen", "-t", "ed25519", "-N", "", "-C", "dr-claw-tunnel", "-f", key_path],
                        check=True,
                        capture_output=True,
                    )

                pub_path = key_path + ".pub"
                if not os.path.exists(pub_path):
                    raise RuntimeError(f"公钥文件不存在：{pub_path}")
                with open(pub_path, "r", encoding="utf-8") as fh:
                    pub = fh.read().strip()

                self.log(f"正在上传公钥到 {user}@{server}…")
                client = paramiko.SSHClient()
                try:
                    client.load_system_host_keys()
                except Exception:
                    pass
                client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
                client.connect(
                    hostname=server,
                    port=ssh_port,
                    username=user,
                    password=password,
                    timeout=15,
                    banner_timeout=15,
                    auth_timeout=15,
                )
                cmd = (
                    "mkdir -p ~/.ssh && chmod 700 ~/.ssh && "
                    "touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys; "
                    f"grep -qxF '{pub}' ~/.ssh/authorized_keys || echo '{pub}' >> ~/.ssh/authorized_keys"
                )
                _stdin, stdout, stderr = client.exec_command(cmd)
                rc = stdout.channel.recv_exit_status()
                err = stderr.read().decode("utf-8", "replace").strip()
                client.close()
                if rc != 0:
                    raise RuntimeError(f"写入 authorized_keys 失败：{err or rc}")

                self.log("公钥已写入服务器，现在可以点「建立隧道」")
                self.root.after(
                    0, lambda: messagebox.showinfo("完成", "免密登录配置完成，可以建立隧道了")
                )
            except Exception as exc:
                self.log(f"配置失败：{exc}")
                self.root.after(0, lambda: messagebox.showerror("配置失败", str(exc)))

        threading.Thread(target=work, daemon=True).start()

    # ------------------------------------------------------------- log

    def log(self, message):
        stamp = datetime.now().strftime("%H:%M:%S")
        text = f"[{stamp}] {message}\n"
        self.txt_log.configure(state="normal")
        self.txt_log.insert("end", text)
        self.txt_log.see("end")
        self.txt_log.configure(state="disabled")

    def set_status(self, text, color="#b00020"):
        self.var_status.set(f"状态：{text}")

    def _tick(self):
        if self.running and self.started_at:
            secs = int((datetime.now() - self.started_at).total_seconds())
            h, rem = divmod(secs, 3600)
            m, s = divmod(rem, 60)
            self.var_status.set(f"状态：隧道运行中 {h:02d}:{m:02d}:{s:02d}")
        self.root.after(1000, self._tick)

    # ----------------------------------------------------------- control

    def start(self):
        if self.running:
            self.log("隧道已经在运行")
            return

        server = self.var_server.get().strip()
        user = self.var_user.get().strip()
        if not server or not user:
            messagebox.showwarning("参数缺失", "请先填写服务器地址和用户名")
            return

        cfg = {
            "server": server,
            "user": user,
            "ssh_port": self.var_ssh_port.get().strip() or "22",
            "local_port": self.var_local.get().strip() or "12334",
            "remote_port": self.var_remote.get().strip() or "7890",
            "key_path": self.var_key.get().strip(),
            "auto_retry": bool(self.var_retry.get()),
        }
        save_config(cfg)
        self.cfg = cfg

        self.running = True
        self.stop_event.clear()
        self.started_at = None
        self.btn_start.configure(state="disabled")
        self.btn_stop.configure(state="normal")
        self.set_status("连接中…")

        self.worker = threading.Thread(target=self._run, args=(cfg,), daemon=True)
        self.worker.start()

    def stop(self):
        self.running = False
        self.stop_event.set()
        self._close_quietly()
        self.btn_start.configure(state="normal")
        self.btn_stop.configure(state="disabled")
        self.set_status("已断开")
        self.log("隧道已断开")

    def _close_quietly(self):
        try:
            if self.transport is not None:
                self.transport.close()
        except Exception:
            pass
        try:
            if self.client is not None:
                self.client.close()
        except Exception:
            pass
        self.transport = None
        self.client = None

    # ------------------------------------------------------------ tunnel

    def _run(self, cfg):
        while self.running:
            try:
                self._connect_once(cfg)
            except Exception as exc:
                if self.running:
                    self.log(f"连接失败：{exc}")
                    self.set_status("连接失败")
            if not self.running:
                break
            if not cfg.get("auto_retry", True):
                self.running = False
                self.btn_start.configure(state="normal")
                self.btn_stop.configure(state="disabled")
                break
            self.log("5 秒后重连…")
            if self.stop_event.wait(5):
                break

    def _connect_once(self, cfg):
        server = cfg["server"]
        user = cfg["user"]
        ssh_port = parse_port(cfg.get("ssh_port"), 22)
        local_port = parse_port(cfg.get("local_port"), 12334)
        remote_port = parse_port(cfg.get("remote_port"), 7890)
        key_path = cfg.get("key_path") or ""

        self.log(f"正在连接 {user}@{server}:{ssh_port}（本地 {local_port} → 服务器 {remote_port}）")

        client = paramiko.SSHClient()
        try:
            client.load_system_host_keys()
        except Exception:
            pass
        client.set_missing_host_key_policy(paramiko.AutoAddPolicy())

        connect_kwargs = {
            "hostname": server,
            "port": ssh_port,
            "username": user,
            "timeout": 15,
            "banner_timeout": 15,
            "auth_timeout": 15,
        }
        if not key_path or not os.path.exists(key_path):
            raise RuntimeError(f"私钥文件不存在：{key_path}\n请先点「配置免密登录」")
        connect_kwargs["key_filename"] = key_path
        self.log(f"使用私钥认证：{key_path}")

        client.connect(**connect_kwargs)
        transport = client.get_transport()
        if transport is None:
            raise RuntimeError("SSH 传输层未建立")

        transport.request_port_forward("127.0.0.1", remote_port)
        self.client = client
        self.transport = transport
        self.started_at = datetime.now()

        self.log(f"隧道已建立：服务器 127.0.0.1:{remote_port} ← 本机 127.0.0.1:{local_port}")
        self.set_status("隧道运行中")

        while self.running and transport.is_active():
            channel = transport.accept(1.0)
            if channel is None:
                continue
            threading.Thread(
                target=self._handle_channel, args=(channel, local_port), daemon=True
            ).start()

        if self.running:
            self.log("SSH 连接已断开")

    def _handle_channel(self, channel, local_port):
        try:
            sock = socket.create_connection(("127.0.0.1", local_port), timeout=8)
        except Exception as exc:
            self.log(f"本机代理 {local_port} 连接失败：{exc}")
            try:
                channel.close()
            except Exception:
                pass
            return

        threading.Thread(target=pipe, args=(channel, sock), daemon=True).start()
        threading.Thread(target=pipe, args=(sock, channel), daemon=True).start()

    # -------------------------------------------------------------- misc

    def test_local(self):
        port = parse_port(self.var_local.get(), 12334)
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=5):
                self.log(f"本机 127.0.0.1:{port} 可连通，代理正在监听")
        except Exception as exc:
            self.log(f"本机 127.0.0.1:{port} 连接失败：{exc}")

    def on_close(self):
        self.running = False
        self.stop_event.set()
        self._close_quietly()
        self.root.destroy()


def main():
    root = tk.Tk()
    try:
        root.iconbitmap(default="")
    except Exception:
        pass
    TunnelApp(root)
    root.mainloop()


if __name__ == "__main__":
    main()
