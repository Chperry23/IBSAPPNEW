/** Save a Blob to the user's device under the given filename. */
export function downloadBlob(blob, filename) {
  const url = window.URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.style.display = 'none';
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // Give the browser a moment to start the download before revoking.
  setTimeout(() => window.URL.revokeObjectURL(url), 10000);
}

export function safeFilename(name, fallback = 'file') {
  const cleaned = String(name || '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || fallback;
}

export function today() {
  return new Date().toISOString().split('T')[0];
}
