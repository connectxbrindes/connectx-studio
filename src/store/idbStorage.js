// Armazenamento do carrinho em IndexedDB (em vez de localStorage).
//
// Cada item do carrinho carrega imagens em base64 — a miniatura (thumbnail) e
// a arte montada (artImage). Com 1-2 capas personalizadas com foto, isso soma
// vários MB e estoura a cota de ~5MB do localStorage. Quando a escrita
// estourava, o carrinho não era salvo e voltava VAZIO no próximo
// reload/navegação. O IndexedDB tem cota muito maior (centenas de MB), então
// o carrinho passa a persistir de forma confiável.
//
// Implementa a interface que o `createJSONStorage` do zustand espera
// (getItem/setItem/removeItem — podem ser assíncronos e devolver string|null).

const DB_NAME = 'personalization-studio';
const STORE_NAME = 'keyval';

function withStore(mode, run) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB_NAME, 1);
    open.onupgradeneeded = () => {
      if (!open.result.objectStoreNames.contains(STORE_NAME)) {
        open.result.createObjectStore(STORE_NAME);
      }
    };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(STORE_NAME, mode);
      const req = run(tx.objectStore(STORE_NAME));
      tx.oncomplete = () => {
        db.close();
        resolve(req ? req.result : undefined);
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}

// ---------------------------------------------------------------------------
// Fotos originais (qualidade máxima) guardadas no aparelho até o pedido ser
// fechado. Só sobem pro servidor no checkout — assim quem desiste no meio não
// deixa arquivo ocupando o armazenamento. A chave leva a data
// ("original:<timestamp>:<id>") pra limpar as antigas sem abrir cada arquivo.
// ---------------------------------------------------------------------------
const ORIGINAL_PREFIX = 'original:';
const ORIGINAL_MAX_AGE = 30 * 24 * 60 * 60 * 1000;

/** Guarda o arquivo e devolve a chave na hora (a gravação segue em paralelo). */
export function saveOriginal(file) {
  const key = `${ORIGINAL_PREFIX}${Date.now()}:${crypto.randomUUID()}`;
  withStore('readwrite', (store) => store.put(file, key)).catch((err) => {
    console.warn('Não foi possível guardar a foto original no aparelho:', err);
  });
  return key;
}

export async function getOriginal(key) {
  try {
    return (await withStore('readonly', (store) => store.get(key))) ?? null;
  } catch {
    return null;
  }
}

export async function deleteOriginals(keys) {
  if (!keys.length) return;
  try {
    await withStore('readwrite', (store) => {
      keys.forEach((key) => store.delete(key));
    });
  } catch {
    /* ignora: a limpeza por idade remove depois */
  }
}

/** Remove fotos com mais de 30 dias que não estão no carrinho salvo. */
export async function purgeOldOriginals(cartName) {
  try {
    const keys = (await withStore('readonly', (store) => store.getAllKeys())) || [];
    const old = keys.filter(
      (key) => String(key).startsWith(ORIGINAL_PREFIX) && Date.now() - Number(String(key).split(':')[1]) > ORIGINAL_MAX_AGE
    );
    if (!old.length) return;
    const cart = (await withStore('readonly', (store) => store.get(cartName))) || '';
    await deleteOriginals(old.filter((key) => !cart.includes(key)));
  } catch {
    /* ignora */
  }
}

export const idbStorage = {
  getItem: async (name) => {
    try {
      const value = await withStore('readonly', (store) => store.get(name));
      return value ?? null;
    } catch {
      return null;
    }
  },
  setItem: async (name, value) => {
    try {
      await withStore('readwrite', (store) => store.put(value, name));
    } catch {
      /* sem espaço/indisponível: mantém só em memória nesta sessão */
    }
  },
  removeItem: async (name) => {
    try {
      await withStore('readwrite', (store) => store.delete(name));
    } catch {
      /* ignora */
    }
  },
};
