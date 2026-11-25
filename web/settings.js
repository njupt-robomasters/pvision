import {readSettings, setSettings, setupSettings} from './observation_settings.js';
import {post, request, reflectSource, selectSource} from './workbench.js';

const get = id => document.getElementById(id);
const form = get('profile'), source = get('source');
let schema, sequence = 0;
async function modeChanged() {
  const current = ++sequence;
  reflectSource(source.value); form.hidden = true;
  get('feedback').textContent = ''; get('live-note').hidden = source.value !== 'live';
  if (source.value === 'live') return;
  try {
    const data = await request('settings');
    if (current !== sequence) return;
    if (!schema) setupSettings(form, data, data.current); else setSettings(form, data.current);
    schema = data; form.hidden = false;
    get('feedback').textContent = '当前会话参数 · 保存后下次启动自动加载';
  } catch (error) { if (current === sequence) get('feedback').textContent = error.message; }
}
form.onsubmit = async event => {
  event.preventDefault(); if (source.value !== 'sim' || !schema) return;
  const disabled = source.disabled; source.disabled = get('save').disabled = true;
  try { await post('sim-config', readSettings(form)); get('feedback').textContent = '已应用并保存 · 服务重启后自动加载'; }
  catch (error) { get('feedback').textContent = `保存失败：${error.message}`; }
  finally { source.disabled = disabled; get('save').disabled = false; }
};
get('defaults').onclick = () => { setSettings(form, schema.defaults); get('feedback').textContent = '已载入默认值，点击保存生效'; };
source.onchange = modeChanged;
try { selectSource(source, await request('sources')); await modeChanged(); }
catch (error) { get('feedback').textContent = error.message; }
