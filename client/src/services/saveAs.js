const safeName = (n) => String(n).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 200) || 'download';

/** Hands a File/Blob to the browser's download manager. Works from disk-backed Files without loading them into RAM. */
export function saveAs(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeName(name);
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 120_000);
}
