const $ = (id) => document.getElementById(id);

const show = async () => {
  const { status = {}, base = '' } = await chrome.storage.local.get(['status', 'base']);
  $('dot').className = `dot${status.connected ? ' on' : ''}`;
  $('conn').textContent = status.connected ? 'Connected to Resale HQ' : (status.error || 'Not connected to Resale HQ');
  $('note').textContent = status.syncing ? 'Syncing…' : (status.note || '');
  $('last').textContent = status.lastSync ? `Last sync ${new Date(status.lastSync).toLocaleString()}` : '';
  $('sync').disabled = !!status.syncing;
  if (document.activeElement !== $('base')) $('base').value = base;
};

$('sync').addEventListener('click', () => { $('sync').disabled = true; chrome.runtime.sendMessage('syncNow'); setTimeout(show, 300); });
$('base').addEventListener('change', async () => {
  await chrome.storage.local.set({ base: $('base').value.trim() });
  chrome.runtime.sendMessage('poll');
});
chrome.storage.onChanged.addListener(show);
chrome.runtime.sendMessage('poll');
show();
