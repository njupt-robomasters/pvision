import argparse
import errno
import json
import math
import subprocess
from functools import partial
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from aim_params import SENTRY
from observation import DEFAULTS, FIELDS as SOURCE_FIELDS, RIG_FIELDS, SIM_PROFILE, Telemetry, drive_command, load_defaults
from observation_profiles import LiveProfile, SimAimProfile
from sim.aim import AimBackend
from sim.session import Simulation
from sim.world import FlatWorld


BUILD = Path(__file__).resolve().parents[1] / "build"
FIELDS = {
    "yaw_deg": (-90, 90, 40), "yaw_hz": (0.2, 4, 1.2), "yaw_damping": (0.1, 2, 0.55),
    "pitch_deg": (-45, 45, -18), "pitch_hz": (0.2, 4, 0.8), "pitch_damping": (0.1, 2, 0.8),
}


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, defaults, live_profile, aim_profiles, simulation, telemetry, **kwargs):
        self.defaults = defaults
        self.live_profile = live_profile
        self.aim_profiles = aim_profiles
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
            return self.send_json(200, json.dumps(dict(fields=SOURCE_FIELDS, defaults=self.defaults,
                                                       origin=str(DEFAULTS), current=self.simulation.settings,
                                                       rig_fields=list(RIG_FIELDS))).encode())
        if url.path == '/api/observation/profile/live':
            return self.handle_live_profile()
        if url.path == '/api/observation/profile/aim':
            return self.handle_aim_profiles()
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

    def handle_live_profile(self, operation=None):
        if self.live_profile is None:
            return self.observation_error(503, '当前服务未启用 UDP 接收')
        try:
            profile = self.live_profile.describe() if operation is None else self.live_profile.update(operation)
        except (ValueError, OverflowError) as error:
            return self.observation_error(400, str(error))
        except FileNotFoundError:
            return self.observation_error(404, '尚无观测配置文件')
        except OSError as error:
            return self.observation_error(503, f'配置文件读写失败：{error}')
        return self.send_json(200, json.dumps(profile).encode())

    def handle_aim_profiles(self, operation=None):
        if self.simulation is None:
            return self.observation_error(503, '当前服务仅接收遥测')
        try:
            profile = (self.aim_profiles.describe(self.simulation) if operation is None
                       else self.aim_profiles.update(operation, self.simulation))
        except (ValueError, OverflowError) as error:
            return self.observation_error(400, str(error))
        except FileNotFoundError as error:
            return self.observation_error(404, f'后端参数文件不存在：{Path(error.filename).name}')
        except (OSError, RuntimeError) as error:
            return self.observation_error(503, f'后端参数操作失败：{error}')
        return self.send_json(200, json.dumps(profile).encode())

    def do_POST(self):
        path = urlsplit(self.path).path
        if path == "/api/observation/settings":
            return self.observation_error(405, "仿真选项仅在会话内应用")
        edit_live = path == '/api/observation/profile/live'
        edit_aim = path == '/api/observation/profile/aim'
        if path != "/api/observation/session" and not (edit_live or edit_aim):
            return self.send_error(404)
        if not edit_live and self.simulation is None:
            return self.observation_error(503, "当前服务仅接收遥测")
        if self.headers.get_content_type() != "application/json":
            return self.observation_error(415, "请求需要 JSON 参数")
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 4096:
                raise ValueError("请求长度超出范围")
            payload = json.loads(self.rfile.read(size))
            if edit_live:
                if not isinstance(payload, dict):
                    raise ValueError('观测配置操作格式有误')
                return self.handle_live_profile(payload)
            if edit_aim:
                if not isinstance(payload, dict):
                    raise ValueError('后端参数操作格式有误')
                return self.handle_aim_profiles(payload)
            data = drive_command(payload)
        except (ValueError, OverflowError) as error:
            return self.observation_error(400, str(error))
        try:
            epoch = self.simulation.update(data)
            self.send_json(200, json.dumps({"epoch": epoch}).encode())
        except ValueError as error:
            return self.observation_error(400, str(error))
        except (OSError, RuntimeError, subprocess.SubprocessError) as error:
            self.log_error("observation: %s", error)
            self.observation_error(503, "仿真后端当前不可用")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8766)
    parser.add_argument('--profile-dir', type=Path, default=DEFAULTS.parent, help='实车观测配置目录')
    parser.add_argument('--aim-profile', type=Path, default=SIM_PROFILE,
                        help='仿真火控参数文件（车端自瞄参数 + 虚拟云台）')
    parser.add_argument("--telemetry-port", type=int)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--telemetry-only", action="store_true", help="只读接收遥测，不加载仿真或 EKF 进程")
    parser.add_argument("--telemetry-bind", default="127.0.0.1")
    options = parser.parse_args()
    if options.telemetry_only and not options.telemetry_port:
        parser.error("--telemetry-only 需要 --telemetry-port")
    defaults = None
    telemetry = simulation = backend = live_profile = aim_profiles = None
    try:
        if not options.telemetry_only:
            aim_profiles = SimAimProfile(options.aim_profile.absolute())
            defaults = load_defaults(aim_profiles.path)
            backend = AimBackend(BUILD / "aim_backend", SENTRY)
            initial = aim_profiles.initial
            simulation = Simulation(FlatWorld(), defaults, {key: value for key, value in initial.items() if key not in RIG_FIELDS}, backend)
        if options.telemetry_port:
            live_profile = LiveProfile(options.profile_dir.absolute())
            telemetry = Telemetry((options.telemetry_bind, options.telemetry_port))
        handler = partial(Handler, defaults=defaults, live_profile=live_profile, aim_profiles=aim_profiles,
                          simulation=simulation, telemetry=telemetry)
        with ThreadingHTTPServer(("127.0.0.1", options.port), handler) as server:
            print(f'自瞄后端 http://127.0.0.1:{server.server_port}/', flush=True)
            server.serve_forever()
    except KeyboardInterrupt:
        pass
    except OSError as error:
        if error.errno != errno.EADDRINUSE:
            raise
        raise SystemExit(f'端口 {options.port} 已被占用：用 `ss -ltnp | grep :{options.port}` 查看占用进程，'
                         f'停止旧服务或用 --port 换端口') from None
    finally:
        if telemetry:
            telemetry.socket.close()
        if simulation:
            simulation.close()
        elif backend:
            backend.close()


if __name__ == '__main__':
    main()
