// 实时链路：一条 WebSocket 承担仿真 / 实车遥测推送和实时命令，网页不再轮询 REST。
// 上行是 JSON 文本，下行是 JSON 文本或二进制帧（4 字节大端头长度 + JSON 头 + JPEG）。

const RETRY_MS = 1000;
const TIMEOUT_MS = 5000;

export function createStream(handlers = {}) {
  const pending = new Map();
  const firsts = {sim: [], live: []};
  const latest = {sim: null, live: null};
  const windows = {sim: 30, live: 30};
  const wanted = {sim: true, live: true, image: false};
  const decoder = new TextDecoder();
  let nextId = 1, retry = null, connected = false;
  let socket = null;
  // 链路速率：最近 1 s 收到的字节数，窗口短一点，带宽变化看起来更快
  const traffic = [];
  // 画面到达时刻与服务器发出时刻：算到达帧率和端到端延迟
  const images = [];
  let clockOffset = null;  // 服务器墙上时钟 - 本机墙上时钟（秒），由 ping 往返估出来
  let pingTimer = null;

  // 一次 ping 给出偏差：请求与应答的中点当作服务器时刻对应的本机时刻
  async function syncClock() {
    const t0 = (performance.timeOrigin + performance.now()) / 1000;
    try {
      const data = await request('ping', {});
      if (Number.isFinite(data?.t)) {
        const t1 = (performance.timeOrigin + performance.now()) / 1000;
        clockOffset = data.t - (t0 + t1) / 2;
      }
    } catch {}
  }

  function send(message) {
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(message));
    return true;
  }

  function request(op, message) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      if (!send({id, op, ...message})) {
        reject(new Error('实时链路未连接'));
        return;
      }
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('实时链路无应答')); }, TIMEOUT_MS);
      pending.set(id, {resolve, reject, timer});
    });
  }

  function receive(message) {
    if (message.id != null) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.ok) entry.resolve(message.data);
      else entry.reject(new Error(message.error || '实时链路拒绝'));
      return;
    }
    if (message.type === 'sim' || message.type === 'live') {
      if (message.error) {
        handlers.error?.(message.type, message.error);
        return;
      }
      latest[message.type] = message.data;
      handlers[message.type]?.(message.data);
      for (const resolve of firsts[message.type].splice(0)) resolve(message.data);
    }
  }

  function decode(buffer) {
    const at = performance.now();
    const size = new DataView(buffer).getUint32(0);
    const header = JSON.parse(decoder.decode(new Uint8Array(buffer, 4, size)));
    images.push([at, Number.isFinite(header.sent) ? header.sent : null]);
    while (images.length && at - images[0][0] > 1000) images.shift();
    handlers.image?.(new Blob([new Uint8Array(buffer, 4 + size)], {type: 'image/jpeg'}), header);
  }

  function connect() {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(`${protocol}//${location.host}/ws`);
    socket.binaryType = 'arraybuffer';
    socket.onopen = () => {
      retry = null;
      // 重连后从当前时刻重新订阅，网页缓冲由 onreconnect 清空
      if (connected) send({op: 'reset', source: 'sim'}), send({op: 'reset', source: 'live'});
      send({op: 'watch', ...wanted});
      for (const name of ['sim', 'live']) send({op: 'window', source: name, value: windows[name]});
      if (connected) handlers.reconnect?.();
      connected = true;
      handlers.status?.('online');
      syncClock();
      clearInterval(pingTimer);
      pingTimer = setInterval(syncClock, 10000);
    };
    socket.onclose = () => {
      for (const [id, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error('实时链路已断开'));
        pending.delete(id);
      }
      handlers.status?.('offline');
      retry ??= setTimeout(connect, RETRY_MS);
    };
    socket.onerror = () => socket?.close();
    socket.onmessage = (event) => {
      const size = typeof event.data === 'string' ? event.data.length : event.data.byteLength ?? 0;
      const now = performance.now();
      traffic.push([now, size]);
      while (traffic.length && now - traffic[0][0] > 1000) traffic.shift();
      if (typeof event.data === 'string') receive(JSON.parse(event.data));
      else decode(event.data);
    };
  }

  connect();

  return {
    // 仿真走 op=sim，其余实时命令按 live/<path> 转成 op=live
    command: (path, body) => path === 'sim/session'
      ? request('sim', {body})
      : request('live', {path: path.replace(/^live\//, ''), body}),
    watch: (next) => {
      let changed = false;
      for (const [key, value] of Object.entries(next)) {
        if (wanted[key] !== value) { wanted[key] = value; changed = true; }
      }
      if (changed) send({op: 'watch', ...wanted});
    },
    window: (source, value) => {
      if (windows[source] === value) return;
      windows[source] = value;
      send({op: 'window', source, value});
    },
    // since=now：服务端只回当前状态，网页从这一刻开始记录
    reset: (source) => send({op: 'reset', source}),
    // 链路状态与带宽：Rate 是最近 2 s 的平均字节速率，Connected 看套接字是否还在
    stats: () => {
      const now = performance.now();
      while (traffic.length && now - traffic[0][0] > 1000) traffic.shift();
      const bytes = traffic.reduce((sum, [, size]) => sum + size, 0);
      const span = traffic.length ? Math.min(1000, now - traffic[0][0]) : 0;
      return {rate: span > 0 ? bytes / span * 1000 : 0, connected: socket?.readyState === WebSocket.OPEN};
    },
    // 画面：到达帧率按最近 1 s 的帧间隔算；延迟 = 本机当前时刻 - 服务器发出时刻（两边时钟已对齐）
    imageStats: () => {
      const now = performance.now();
      while (images.length && now - images[0][0] > 1000) images.shift();
      const span = images.length > 1 ? now - images[0][0] : 0;
      const fps = span > 0 ? (images.length - 1) / (span / 1000) : 0;
      const last = images.at(-1);
      const latency = clockOffset == null || last?.[1] == null
        ? null : (performance.timeOrigin + performance.now()) / 1000 + clockOffset - last[1];
      return {fps, latency, recent: images.length > 0 && now - last[0] < 1000};
    },
    next: (source) => new Promise(resolve => firsts[source].push(resolve)),
  };
}
