export async function request(path, options) {
  const response = await fetch(`/api/observation/${path}`, { ...options, signal: AbortSignal.timeout(4000) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

export const post = (path, data) => request(path, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data)});

export function selectSource(select, sources) {
  const modes = {sim: sources.simulation, live: sources.telemetry};
  const preferred = new URL(location.href).searchParams.get('source');
  for (const option of select.options) option.disabled = !modes[option.value];
  select.value = modes[preferred] ? preferred : modes.live ? 'live' : 'sim';
  select.disabled = !(modes.sim && modes.live);
  reflectSource(select.value);
}

export function reflectSource(source) {
  const url = new URL(location.href);
  url.searchParams.set('source', source);
  history.replaceState(null, '', url);
  for (const link of document.querySelectorAll('a[data-source-link]')) {
    const target = new URL(link.href);
    target.searchParams.set('source', source);
    link.href = target;
  }
}

export function picker(container, entries, initial, select) {
  const buttons = entries.map(([key, text]) => {
    const button = document.createElement('button');
    button.type = 'button'; button.dataset.key = key; button.textContent = text;
    button.setAttribute('aria-pressed', String(key === initial));
    button.onclick = () => {
      for (const other of buttons) other.setAttribute('aria-pressed', String(other === button));
      select(key);
    };
    container.append(button);
    return button;
  });
}
