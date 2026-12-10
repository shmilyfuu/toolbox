"use strict";
const get = id => document.getElementById(id);
const form = get('settings');
const padding = get('padding');
const epsilon = get('epsilon');
const color = get('color');
const swatch = get('colorSwatch');
const link = get('linkLayers');
const run = get('run');
const status = get('status');
let busy = false;
function setBusy(value) {
  busy = !!value;
  [padding, epsilon, color, swatch, link, run].forEach(el => { el.disabled = busy; });
}
function report(message, isError = false) {
  status.textContent = message;
  status.className = isError ? 'error' : '';
}
function normalizedHex(value) {
  const match = String(value).trim().match(/^#?([0-9a-f]{6})$/i);
  return match ? '#' + match[1].toUpperCase() : null;
}
function preview() {
  const hex = normalizedHex(color.value);
  swatch.style.backgroundColor = hex || '#777777';
  color.className = hex ? '' : 'invalid-color';
}
function send(message) {
  if (busy) return;
  setBusy(true);
  try {
    window.uxpHost.postMessage(message);
  } catch (err) {
    setBusy(false);
    report('无法连接 Photoshop：' + (err.message || String(err)), true);
  }
}
color.addEventListener('input', preview);
color.addEventListener('change', () => {
  const hex = normalizedHex(color.value);
  if (hex) color.value = hex;
  preview();
});
swatch.addEventListener('click', () => send({type:'pickColor', color:color.value}));
form.addEventListener('submit', event => {
  event.preventDefault();
  if (busy) return;
  send({type:'generate', padding:padding.value, epsilon:epsilon.value, color:color.value, linkLayers:link.checked});
});
window.addEventListener('message', event => {
  if (event.origin !== 'com.local.cutoutborder.uxp') return;
  const message = event.data;
  if (!message || typeof message !== 'object') return;
  if (message.type === 'busy') setBusy(message.busy);
  if (message.type === 'status') report(message.message, message.isError);
  if (message.type === 'color') {
    const hex = normalizedHex(message.hex);
    if (hex) { color.value = hex; preview(); }
  }
});
preview();
try { window.uxpHost.postMessage({type:'ready'}); }
catch (err) { report('无法连接 Photoshop：' + (err.message || String(err)), true); }
