import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { createWizardSlice } from './slices/wizardSlice';
import { createConfiguratorSlice } from './slices/configuratorSlice';
import { createCartSlice } from './slices/cartSlice';
import { createIdentitySlice } from './slices/identitySlice';
import { createStoreSlice } from './slices/storeSlice';
import { idbStorage, purgeOldOriginals } from './idbStorage';

const CART_NAME = 'personalization-studio-cart-v2';

export const useStore = create(
  persist(
    (set, get) => ({
      ...createWizardSlice(set, get),
      ...createConfiguratorSlice(set, get),
      ...createCartSlice(set, get),
      ...createIdentitySlice(set, get),
      ...createStoreSlice(set, get),
    }),
    {
      name: CART_NAME,
      // IndexedDB (não localStorage): os itens guardam imagens em base64 que
      // estouram a cota de ~5MB do localStorage e faziam o carrinho voltar
      // vazio no reload. Ver src/store/idbStorage.js.
      storage: createJSONStorage(() => idbStorage),
      partialize: (state) => ({ items: state.items }),
    }
  )
);

purgeOldOriginals(CART_NAME);

// Só em desenvolvimento: acesso ao estado pelo console (debug/testes).
if (import.meta.env.DEV && typeof window !== 'undefined') window.__store = useStore;
