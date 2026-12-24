// Keeps the song and its audio on this device (IndexedDB). Nothing is sent anywhere.

let opening;
function db() {
  opening ||= new Promise((resolve, reject) => {
    const request = indexedDB.open('kd-studio', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('kv');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return opening;
}

async function run(mode, work) {
  const tx = (await db()).transaction('kv', mode);
  const request = work(tx.objectStore('kv'));
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(request.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

export const saveSong = song => run('readwrite', s => s.put(song, 'song'));
export const loadSong = () => run('readonly', s => s.get('song'));

export const saveAudio = (id, buffer) => run('readwrite', s => s.put({
  sampleRate: buffer.sampleRate,
  channels: Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c).slice()),
}, 'audio:' + id));

export async function loadAudio(id) {
  const stored = await run('readonly', s => s.get('audio:' + id));
  if (!stored) return null;
  const buffer = new AudioBuffer({ length: stored.channels[0].length, numberOfChannels: stored.channels.length, sampleRate: stored.sampleRate });
  stored.channels.forEach((data, c) => buffer.copyToChannel(data, c));
  return buffer;
}

export async function dropAudioExcept(keep) {
  const keys = await run('readonly', s => s.getAllKeys());
  for (const key of keys)
    if (key.startsWith?.('audio:') && !keep.has(key.slice(6))) await run('readwrite', s => s.delete(key));
}

export const clearAll = () => run('readwrite', s => s.clear());
