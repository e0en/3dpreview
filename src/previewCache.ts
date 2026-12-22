import type { FileLinks } from "./modelFiles";
import type { Model } from "./path";

// Version 2 stores the exterior-wall flag in the sign of each run ID.
export type Preview = {
  name: string;
  plate: string;
  links?: FileLinks;
  model: Model;
};

function openCache() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("print-preview", 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (db.objectStoreNames.contains("preview"))
        db.deleteObjectStore("preview");
      db.createObjectStore("preview");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function hasPreview() {
  const db = await openCache();
  return new Promise<boolean>((resolve, reject) => {
    const request = db.transaction("preview").objectStore("preview").getKey(0);
    db.close();
    request.onsuccess = () => resolve(request.result === 0);
    request.onerror = () => reject(request.error);
  });
}

// Replace the last preview atomically. Queue one chunk at a time so the browser
// doesn't need to serialize the entire model into another buffer at once.
export async function savePreview(preview?: Preview) {
  const db = await openCache();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction("preview", "readwrite");
    db.close();
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    const store = tx.objectStore("preview");
    store.clear();
    if (!preview) return;
    const { chunks, ...model } = preview.model;
    let index = 0;
    function next() {
      if (index === chunks.length) return;
      const chunk = chunks[index++];
      store.put(chunk, index).onsuccess = next;
    }
    const metadata = { ...preview, model, count: chunks.length };
    try {
      store.put(metadata, 0).onsuccess = next;
    } catch (error) {
      // Keep preview caching available if the browser cannot serialize handles.
      if (
        metadata.links &&
        error instanceof DOMException &&
        error.name === "DataCloneError"
      ) {
        delete metadata.links;
        store.put(metadata, 0).onsuccess = next;
      } else {
        tx.abort();
        reject(error);
      }
    }
  });
}

export async function restorePreview() {
  const db = await openCache();
  return new Promise<Preview | undefined>((resolve, reject) => {
    const tx = db.transaction("preview");
    db.close();
    tx.onabort = () => reject(tx.error);
    const request = tx.objectStore("preview").openCursor();
    let preview: (Preview & { count: number }) | undefined;
    const chunks: Float32Array[] = [];
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (cursor.key === 0) preview = cursor.value;
      else if (cursor.value instanceof Float32Array) chunks.push(cursor.value);
      cursor.continue();
    };
    tx.oncomplete = () => {
      if (!preview?.model || !chunks.length || chunks.length !== preview.count)
        return resolve(undefined);
      preview.model.chunks = chunks;
      resolve(preview);
    };
  });
}
