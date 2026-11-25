import argparse
import json
import math
import subprocess
from functools import partial
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from observation import (FIELDS as SOURCE_FIELDS, SIM_CONFIG, Telemetry, drive_command, load_defaults,
                         load_sim_config, save_sim_config, validate)
from sim.session import ArmorObserver, Simulation
from sim.world import FlatWorld


BUILD = Path(__file__).resolve().parents[1] / "build"
FIELDS = {
    "yaw_deg": (-90, 90, 40), "yaw_hz": (0.2, 4, 1.2), "yaw_damping": (0.1, 2, 0.55),
    "pitch_deg": (-45, 45, -18), "pitch_hz": (0.2, 4, 0.8), "pitch_damping": (0.1, 2, 0.8),
}


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, defaults, simulation, telemetry, sim_config=SIM_CONFIG, **kwargs):
        self.defaults = defaults
        self.simulation = simulation
        self.telemetry = telemetry
        self.sim_config = sim_config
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
            if self.defaults is None:
                return self.observation_error(503, "当前服务仅接收遥测")
            return self.send_json(200, json.dumps(dict(fields=SOURCE_FIELDS, defaults=self.defaults,
                                                       current=self.simulation.settings,
                                                       path=str(self.sim_config))).encode())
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
        if path not in ("/api/observation/session", "/api/observation/sim-config"):
            return self.send_error(404)
        if self.simulation is None:
            return self.observation_error(503, "当前服务仅接收遥测")
        if self.headers.get_content_type() != "application/json":
            return self.observation_error(415, "请求需要 JSON 参数")
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 4096:
                raise ValueError("请求长度超出范围")
            payload = json.loads(self.rfile.read(size))
            data = ({'action': 'settings', 'values': validate(payload)} if path.endswith('/sim-config')
                    else drive_command(payload))
        except (ValueError, OverflowError) as error:
            return self.observation_error(400, str(error))
        try:
            with self.simulation.condition:
                if data['action'] == 'reload-settings':
                    data = {'action': 'settings', 'values': load_sim_config(self.defaults, self.sim_config)}
                if path.endswith('/sim-config'):
                    if self.simulation.error:
                        raise RuntimeError(self.simulation.error)
                    save_sim_config(data['values'], self.sim_config)
                epoch = self.simulation.update(data)
            self.send_json(200, json.dumps({"epoch": epoch}).encode())
        except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
            self.log_error("observation: %s", error)
            self.observation_error(503, "仿真后端当前不可用")


def main(sim_config=SIM_CONFIG):
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8766)
    parser.add_argument("--telemetry-port", type=int)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--telemetry-only", action="store_true", help="只读接收遥测，不加载仿真或 EKF 进程")
    parser.add_argument("--telemetry-bind", default="127.0.0.1")
    options = parser.parse_args()
    if options.telemetry_only and not options.telemetry_port:
        parser.error("--telemetry-only 需要 --telemetry-port")
    defaults = None if options.telemetry_only else load_defaults()
    telemetry = simulation = observer = None
    try:
        if not options.telemetry_only:
            observer = ArmorObserver(BUILD / "observation_ekf")
            simulation = Simulation(FlatWorld(), load_sim_config(defaults, sim_config), observer)
        if options.telemetry_port:
            telemetry = Telemetry((options.telemetry_bind, options.telemetry_port))
        handler = partial(Handler, defaults=defaults, simulation=simulation, telemetry=telemetry, sim_config=sim_config)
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
