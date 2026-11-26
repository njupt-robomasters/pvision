import { post } from './workbench.js';

// IMU 与视觉延迟：车端逐帧算画面角增量，网页取一段时间内的画面角速度与 IMU 偏航角速度做互相关
// 采集与拟合都在服务端（web/live.py 的 start_delay / delay_fit），这里只管开始、停止、展示、写盘

export function setupDelayTest({source}) {
  const get = id => document.getElementById(id);
  const start = get('delay-start');
  const stop = get('delay-stop');
  const write = get('delay-write');
  const badge = get('delay-badge');
  const status = get('delay-status');
  const results = get('delay-results');
  const verdict = get('delay-verdict');

  let running = false, result = null, timer = null;

  const live = () => source() === 'live';
  const set = (el, text) => { if (el && el.textContent !== text) el.textContent = text; };

  function setButtons() {
    const ready = live();
    if (start) start.disabled = !ready || running;
    if (stop) stop.disabled = !ready || !running;
    if (write) write.disabled = !ready || running || !result;
  }

  function setBadge(text, active) {
    if (!badge) return;
    badge.textContent = text;
    badge.dataset.state = active ? 'active' : '';
  }

  function paint() {
    if (!results) return;
    if (!result) { results.hidden = true; return; }
    const rows = [
      ['图像滞后', `${(result.delay_s * 1000).toFixed(1)} ms`],
      ['相关系数', result.correlation.toFixed(3)],
      ['样本', `${result.samples} 对 · ${result.seconds.toFixed(1)} s`],
    ];
    results.replaceChildren(...rows.map(([name, value]) => {
      const div = document.createElement('div');
      const dt = document.createElement('dt'); dt.textContent = name;
      const dd = document.createElement('dd'); dd.textContent = value;
      div.append(dt, dd);
      return div;
    }));
    results.hidden = false;
    const trusted = result.correlation >= 0.6 && result.samples >= 40;
    set(verdict, trusted
      ? `图像比 IMU 滞后 ${(result.delay_s * 1000).toFixed(1)} ms，相关系数 ${result.correlation.toFixed(3)}，可以写入配置。`
      : `这一次不可信：相关系数 ${result.correlation.toFixed(3)}、样本 ${result.samples} 对。摆动幅度加大、速度匀速些再测。`);
  }

  async function finish() {
    clearTimeout(timer); timer = null;
    if (!running) return;
    running = false; setButtons(); setBadge('拟合中', true);
    const seconds = Number(get('delay-seconds')?.value) || 6;
    const limit = Number(get('delay-limit')?.value) || 0.2;
    try {
      result = await post('live/delay-fit', {seconds, limit});
      paint();
      setBadge('已测', false);
      set(status, '拟合完成');
    } catch (error) {
      result = null; paint();
      setBadge('待机', false);
      set(status, `拟合失败：${error.message}`);
    }
  }

  async function begin() {
    if (!live() || running) return;
    const seconds = Math.max(2, Math.min(20, Number(get('delay-seconds')?.value) || 6));
    result = null; paint();
    running = true; setButtons(); setBadge('采集中', true);
    set(status, `采集 ${seconds} s：现在摆动云台`);
    try {
      await post('live/delay-begin', {seconds});
      clearTimeout(timer);
      timer = setTimeout(finish, (seconds + 0.3) * 1000);
    } catch (error) {
      running = false; setButtons(); setBadge('待机', false);
      set(status, `启动失败：${error.message}`);
    }
  }

  async function writeConfig() {
    if (!result) return;
    try {
      const data = await post('live/delay-write', {value: result.delay_s});
      set(status, `已写入 ${data.path} 的 image_delay_s = ${data.value}`);
    } catch (error) {
      set(status, `写入失败：${error.message}`);
    }
  }

  if (start) start.onclick = begin;
  if (stop) stop.onclick = finish;
  if (write) write.onclick = writeConfig;
  setButtons();

  return {
    refreshButtons: setButtons,
    reset() { result = null; running = false; clearTimeout(timer); timer = null; paint(); setBadge('待机', false); setButtons(); },
  };
}
