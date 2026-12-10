(function () {
  "use strict";

  const DB_NAME = "benevosuite_db";
  const DB_VERSION = 1;
  const STATE_STORE = "state";
  const STATE_KEY = "app_state_v1";
  const HANDLE_STORE = "fileHandles";
  const LINKED_HANDLE_KEY = "linked_backup_handle";
  const LOCAL_MIRROR_KEY = "benevosuite_state_mirror_v1";

  let dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB indisponible"));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STATE_STORE)) {
          db.createObjectStore(STATE_STORE);
        }
        if (!db.objectStoreNames.contains(HANDLE_STORE)) {
          db.createObjectStore(HANDLE_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("Erreur ouverture IndexedDB"));
    });
    return dbPromise;
  }

  async function idbGet(storeName, key) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbPut(storeName, key, value) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readwrite");
      tx.objectStore(storeName).put(value, key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }

  function base64ToBytes(b64) {
    const binary = atob(b64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  function bytesToBase64(bytes) {
    const chunkSize = 0x8000;
    const parts = [];
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
      parts.push(String.fromCharCode.apply(null, sub));
    }
    return btoa(parts.join(""));
  }

  async function streamTransform(bytes, stream) {
    const blob = new Blob([bytes]);
    const transformed = blob.stream().pipeThrough(stream);
    const buffer = await new Response(transformed).arrayBuffer();
    return new Uint8Array(buffer);
  }

  function triggerDownload(fileName, mimeType, bytes) {
    try {
      const blob = new Blob([bytes], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = fileName;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      return true;
    } catch (err) {
      console.error("Erreur téléchargement fichier:", err);
      return false;
    }
  }

  // Demande le stockage persistant dès le démarrage (protège IndexedDB sur Firefox & Chrome)
  if (navigator.storage && typeof navigator.storage.persist === "function") {
    navigator.storage.persist().catch(() => {});
  }

  function detectSafari() {
    try {
      const ua = navigator.userAgent || "";
      return /Safari/i.test(ua) && !/Chrome|Chromium|CriOS|FxiOS|Edg|OPR|Android/i.test(ua);
    } catch (_) {
      return false;
    }
  }

  function detectStandalonePwa() {
    try {
      return (
        (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) ||
        Boolean(navigator.standalone)
      );
    } catch (_) {
      return false;
    }
  }

  window.benevosuiteWeb = {
    supportsFileSystemAccess() {
      return typeof window.showSaveFilePicker === "function";
    },

    isSafari() {
      return detectSafari();
    },

    isStandalonePwa() {
      return detectStandalonePwa();
    },

    loadLocalMirrorSync() {
      try {
        return localStorage.getItem(LOCAL_MIRROR_KEY);
      } catch (_) {
        return null;
      }
    },

    async loadState() {
      try {
        const idbValue = await idbGet(STATE_STORE, STATE_KEY);
        if (typeof idbValue === "string" && idbValue.length > 0) {
          try {
            localStorage.setItem(LOCAL_MIRROR_KEY, idbValue);
          } catch (_) {}
          return idbValue;
        }
      } catch (err) {
        console.warn("Lecture IndexedDB impossible, utilisation du miroir local:", err);
      }
      try {
        return localStorage.getItem(LOCAL_MIRROR_KEY);
      } catch (_) {
        return null;
      }
    },

    async saveState(jsonString) {
      try {
        localStorage.setItem(LOCAL_MIRROR_KEY, jsonString);
      } catch (_) {}
      try {
        await idbPut(STATE_STORE, STATE_KEY, jsonString);
        return true;
      } catch (err) {
        console.warn("Écriture IndexedDB impossible:", err);
        return true;
      }
    },

    async pickBackupDestinationAndWrite(suggestedFileName, jsonContent) {
      if (typeof window.showSaveFilePicker === "function") {
        try {
          const handle = await window.showSaveFilePicker({
            suggestedName: suggestedFileName,
            types: [
              {
                description: "Sauvegarde JSON FFS bénévolat",
                accept: { "application/json": [".json"] }
              }
            ]
          });
          const writable = await handle.createWritable();
          await writable.write(jsonContent);
          await writable.close();
          try {
            await idbPut(HANDLE_STORE, LINKED_HANDLE_KEY, handle);
          } catch (e) {
            console.warn("Impossible de mémoriser le FileSystemFileHandle:", e);
          }
          return "fsa://" + LINKED_HANDLE_KEY;
        } catch (err) {
          if (err && err.name === "AbortError") {
            return null;
          }
          throw err;
        }
      }

      // Navigateurs sans File System Access API (Safari / Firefox / mobile) : téléchargement direct
      const bytes = new TextEncoder().encode(jsonContent);
      triggerDownload(suggestedFileName, "application/json", bytes);
      return null;
    },

    async writeBackupToLinkedHandle(_uri, jsonContent, allowPrompt) {
      if (typeof window.showSaveFilePicker !== "function") {
        return false;
      }
      try {
        const handle = await idbGet(HANDLE_STORE, LINKED_HANDLE_KEY);
        if (!handle) return false;

        let perm = await handle.queryPermission({ mode: "readwrite" });
        if (perm !== "granted" && allowPrompt) {
          try {
            perm = await handle.requestPermission({ mode: "readwrite" });
          } catch (_) {
            return false;
          }
        }
        if (perm !== "granted") return false;

        const writable = await handle.createWritable();
        await writable.write(jsonContent);
        await writable.close();
        return true;
      } catch (err) {
        console.warn("Synchronisation fichier lié impossible:", err);
        return false;
      }
    },

    async pickBackupFileAndRead() {
      if (typeof window.showOpenFilePicker === "function") {
        try {
          const [handle] = await window.showOpenFilePicker({
            multiple: false,
            types: [
              {
                description: "Sauvegarde JSON FFS bénévolat",
                accept: { "application/json": [".json"], "text/plain": [".txt"] }
              }
            ]
          });
          if (!handle) return null;
          const file = await handle.getFile();
          return await file.text();
        } catch (err) {
          if (err && err.name === "AbortError") {
            return null;
          }
          throw err;
        }
      }

      return new Promise((resolve, reject) => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = ".json,application/json,text/plain";
        input.style.display = "none";

        let settled = false;
        const finish = (val) => {
          if (settled) return;
          settled = true;
          input.remove();
          resolve(val);
        };

        input.addEventListener("change", async () => {
          const file = input.files && input.files[0];
          if (!file) {
            finish(null);
            return;
          }
          try {
            const text = await file.text();
            finish(text);
          } catch (e) {
            settled = true;
            input.remove();
            reject(e);
          }
        });

        input.addEventListener("cancel", () => finish(null));
        document.body.appendChild(input);
        input.click();
      });
    },

    downloadBase64File(fileName, mimeType, base64Content) {
      const bytes = base64ToBytes(base64Content);
      return triggerDownload(fileName, mimeType, bytes);
    },

    async inflateRawBase64(base64Input) {
      const inputBytes = base64ToBytes(base64Input);
      const outBytes = await streamTransform(inputBytes, new DecompressionStream("deflate-raw"));
      return bytesToBase64(outBytes);
    },

    async deflateRawBase64(base64Input) {
      const inputBytes = base64ToBytes(base64Input);
      const outBytes = await streamTransform(inputBytes, new CompressionStream("deflate-raw"));
      return bytesToBase64(outBytes);
    }
  };
})();
