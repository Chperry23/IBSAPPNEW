const MAX_BYTES = 20 * 1024 * 1024;

export async function readDispatchFiles(fileList) {
  const files = Array.from(fileList || []).slice(0, 8);
  const next = [];
  const errors = [];
  for (const file of files) {
    if (file.size > MAX_BYTES) {
      errors.push(`${file.name} is over 20 MB`);
      continue;
    }
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || '');
        const comma = result.indexOf(',');
        resolve(comma >= 0 ? result.slice(comma + 1) : result);
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    const mime = file.type
      || (/\.zip$/i.test(file.name) ? 'application/zip' : 'application/octet-stream');
    next.push({
      filename: file.name,
      mime_type: mime,
      description: file.name,
      base64,
    });
  }
  return { files: next, errors };
}

export const DISPATCH_FILE_ACCEPT = 'image/*,.pdf,.txt,.log,.xlsx,.xls,.zip,application/zip';
