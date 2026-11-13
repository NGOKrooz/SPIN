// A logo chosen during registration cannot be uploaded until the owner has
// verified their email (the workspace stays closed until then). It is kept in
// this browser - localStorage, so the verification link may open in another
// tab - and uploaded on the first visit to the verified workspace.

const KEY = 'spin:pendingLogo';
const MAX_AGE_MS = 48 * 60 * 60 * 1000; // matches the verification link lifetime

const readAsDataUrl = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(file);
});

function dataUrlToFile(dataUrl, name, type) {
  const base64 = String(dataUrl).split(',')[1] || '';
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new File([bytes], name, { type });
}

export async function savePendingLogo(file, ownerEmail, now = Date.now()) {
  const dataUrl = await readAsDataUrl(file);
  localStorage.setItem(KEY, JSON.stringify({
    dataUrl,
    name: file.name || 'logo',
    type: file.type,
    ownerEmail: String(ownerEmail || '').trim().toLowerCase(),
    savedAt: now,
  }));
}

export function clearPendingLogo() {
  try { localStorage.removeItem(KEY); } catch (err) { /* storage unavailable */ }
}

// Returns the saved logo as a File for this account and removes it, or null.
// Logos saved for another account, or older than the link lifetime, are dropped.
export function takePendingLogo(ownerEmail, now = Date.now()) {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(KEY) || 'null');
  } catch (err) {
    saved = null;
  }
  if (!saved) return null;
  clearPendingLogo();
  const sameOwner = saved.ownerEmail === String(ownerEmail || '').trim().toLowerCase();
  if (!sameOwner || !saved.dataUrl || now - saved.savedAt > MAX_AGE_MS) return null;
  try {
    return dataUrlToFile(saved.dataUrl, saved.name, saved.type);
  } catch (err) {
    return null;
  }
}
