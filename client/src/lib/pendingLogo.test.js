import { savePendingLogo, takePendingLogo, clearPendingLogo } from './pendingLogo';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const pngFile = () => new File([PNG], 'logo.png', { type: 'image/png' });
const bytesOf = (file) => new Promise((resolve) => {
  const reader = new FileReader();
  reader.onload = () => resolve(new Uint8Array(reader.result));
  reader.readAsArrayBuffer(file);
});

describe('pending registration logo', () => {
  afterEach(() => clearPendingLogo());

  it('returns the same image for the same account, once', async () => {
    await savePendingLogo(pngFile(), 'Owner@Alpha.example');
    const file = takePendingLogo('owner@alpha.example');

    expect(file).not.toBeNull();
    expect(file.type).toBe('image/png');
    expect(file.name).toBe('logo.png');
    expect(Array.from(await bytesOf(file))).toEqual(Array.from(PNG));
    expect(takePendingLogo('owner@alpha.example')).toBeNull();
  });

  it('never hands a logo to a different account, and discards it', async () => {
    await savePendingLogo(pngFile(), 'owner@alpha.example');
    expect(takePendingLogo('someone@else.example')).toBeNull();
    expect(takePendingLogo('owner@alpha.example')).toBeNull();
  });

  it('drops a logo older than the verification link lifetime', async () => {
    const savedAt = Date.UTC(2026, 0, 1);
    await savePendingLogo(pngFile(), 'owner@alpha.example', savedAt);
    expect(takePendingLogo('owner@alpha.example', savedAt + 49 * 60 * 60 * 1000)).toBeNull();
  });

  it('ignores missing or corrupt storage', () => {
    expect(takePendingLogo('owner@alpha.example')).toBeNull();
    localStorage.setItem('spin:pendingLogo', '{not json');
    expect(takePendingLogo('owner@alpha.example')).toBeNull();
  });
});
