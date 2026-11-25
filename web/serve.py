import argparse
import json
import math
import subprocess
from functools import partial
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from observation import DEFAULTS, FIELDS as SOURCE_FIELDS, Telemetry, drive_command
from observation_profiles import Profile
from sim.session import ArmorObserver, Simulation
from sim.world import FlatWorld


BUILD = Path(__file__).resolve().parents[1] / "build"
FIELDS = {
    "yaw_deg": (-90, 90, 40), "yaw_hz": (0.2, 4, 1.2), "yaw_damping": (0.1, 2, 0.55),
    "pitch_deg": (-45, 45, -18), "pitch_hz": (0.2, 4, 0.8), "pitch_damping": (0.1, 2, 0.8),
}


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, profiles, simulation, telemetry, **kwargs):
        self.profiles = profiles
        self.simulation = simulation
        self.telemetry = telemetry
        super().__init__(*args, directory=BUILD / "web-sim", **kwargs)

    def log_request(self, code="-", size="-"):
        path = urlsplit(self.path).path
        if code in (HTTPStatus.OK, HTTPStatus.NO_CONTENT) and path in (
            "/api/observation/session", "/api/observation/telemetry",
        ):
            return
        super().log_request(code, size)

    def send_json(self, status, data):
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        url = urlsplit(self.path)
        if url.path in ('/index.html', '/observation.html', '/rig.html', '/response.html', '/settings.html'):
            self.send_response(302)
            self.send_header('Location', '/')
            self.end_headers()
            return
        if url.path in ("/api/observation/session", "/api/observation/telemetry"):
            try:
                query = parse_qs(url.query, max_num_fields=2)
                epoch = int(query.get("epoch", [-1])[0])
                since = int(query.get("since", [-1])[0])
            except ValueError:
                return self.observation_error(400, "历史索引有误")
            if url.path.endswith("/telemetry"):
                result = self.telemetry.snapshot(epoch, since) if self.telemetry else {"status": "disabled", "frames": []}
            else:
                if self.simulation is None:
                    return self.observation_error(503, "当前服务仅接收遥测")
                result = self.simulation.snapshot(epoch, since)
            return self.send_json(200, json.dumps(result).encode())
        if url.path == "/api/observation/settings":
            if self.simulation is None:
                return self.observation_error(503, "当前服务仅接收遥测")
            return self.send_json(200, json.dumps(dict(fields=SOURCE_FIELDS, **self.profiles['sim'].describe(),
                                                       current=self.simulation.settings)).encode())
        if url.path == '/api/observation/profile/live' and self.telemetry:
            return self.send_json(200, json.dumps(self.profiles['live'].describe()).encode())
        if url.path == "/api/observation/sources":
            return self.send_json(200, json.dumps({"simulation": self.simulation is not None,
                                                   "telemetry": self.telemetry is not None}).encode())
        if self.simulation is None and url.path in ('/api/response', '/api/parameters'):
            return self.observation_error(503, '当前服务仅接收遥测')
        if url.path == "/api/parameters":
            return self.send_json(200, json.dumps(FIELDS).encode())
        if url.path != "/api/response":
            return super().do_GET()
        try:
            fields = parse_qs(url.query, keep_blank_values=True, strict_parsing=True, max_num_fields=6)
            if fields.keys() != FIELDS.keys():
                raise ValueError
            args = []
            for name, (minimum, maximum, _) in FIELDS.items():
                value = float(fields[name][0])
                if not math.isfinite(value) or not minimum <= value <= maximum:
                    raise ValueError
                args.append(str(value))
        except ValueError:
            return self.send_json(400, b'{"error":"invalid parameters"}')
        try:
            result = subprocess.run([BUILD / "camera_rig", *args], capture_output=True, check=True, timeout=5)
        except (OSError, subprocess.SubprocessError) as error:
            self.log_error("camera_rig: %s", error)
            return self.send_json(503, b'{"error":"simulation unavailable"}')
        self.send_json(200, result.stdout)

    def observation_error(self, status, message):
        self.send_json(status, json.dumps({"error": message}).encode())

    def do_POST(self):
        path = urlsplit(self.path).path
        if path == "/api/observation/settings":
            return self.observation_error(405, "仿真选项仅在会话内应用")
        source = {'/api/observation/profile/sim': 'sim', '/api/observation/profile/live': 'live'}.get(path)
        if path != "/api/observation/session" and not source:
            return self.send_error(404)
        if source == 'live' and self.telemetry is None:
            return self.observation_error(503, '服务未启用实车遥测')
        if source != 'live' and self.simulation is None:
            return self.observation_error(503, "当前服务仅接收遥测")
        if self.headers.get_content_type() != "application/json":
            return self.observation_error(415, "请求需要 JSON 参数")
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 4096:
                raise ValueError("请求长度超出范围")
            payload = json.loads(self.rfile.read(size))
            if source:
                profile = self.profiles[source]
                if source == 'sim':
                    with self.simulation.condition:
                        if self.simulation.error:
                            return self.observation_error(503, '仿真后端当前不可用')
                        profile.save(payload)
                        self.simulation.update({'action': 'settings', 'values': profile.saved})
                else:
                    profile.save(payload)
                return self.send_json(200, json.dumps(profile.describe()).encode())
            data = drive_command(payload)
        except (ValueError, OverflowError) as error:
            return self.observation_error(400, str(error))
        except OSError as error:
            return self.observation_error(503, f'保存配置失败：{error}')
        try:
            epoch = self.simulation.update(data)
            self.send_json(200, json.dumps({"epoch": epoch}).encode())
        except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
            self.log_error("observation: %s", error)
            self.observation_error(503, "仿真后端当前不可用")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8766)
    parser.add_argument('--profile-dir', type=Path, default=DEFAULTS.parent, help='工作台本地配置目录')
    parser.add_argument("--telemetry-port", type=int)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--telemetry-only", action="store_true", help="只读接收遥测，不加载仿真或 EKF 进程")
    parser.add_argument("--telemetry-bind", default="127.0.0.1")
    options = parser.parse_args()
    if options.telemetry_only and not options.telemetry_port:
        parser.error("--telemetry-only 需要 --telemetry-port")
    directory = options.profile_dir.resolve()
    directory.mkdir(parents=True, exist_ok=True)
    profiles = {}
    telemetry = simulation = observer = None
    try:
        if not options.telemetry_only:
            profiles['sim'] = Profile(directory, 'sim')
            observer = ArmorObserver(BUILD / "observation_ekf")
            simulation = Simulation(FlatWorld(), profiles['sim'].saved.copy(), observer)
        if options.telemetry_port:
            profiles['live'] = Profile(directory, 'live')
            telemetry = Telemetry((options.telemetry_bind, options.telemetry_port))
        handler = partial(Handler, profiles=profiles, simulation=simulation, telemetry=telemetry)
        with ThreadingHTTPServer(("127.0.0.1", options.port), handler) as server:
            print(f'自瞄后端 http://127.0.0.1:{server.server_port}/', flush=True)
            server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        if telemetry:
            telemetry.socket.close()
        if simulation:
            simulation.close()
        elif observer:
            observer.close()


if __name__ == '__main__':
    main()
