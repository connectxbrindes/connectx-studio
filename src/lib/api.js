import JSZip from 'jszip';
import { compressPreview } from '../utils/prepareImage';
import { deleteOriginals, getOriginal } from '../store/idbStorage';
import { supabase, supabaseAdmin, isSupabaseConfigured } from './supabaseClient';
import { products as mockProducts } from '../data/products';

// Duas sessões independentes (ver supabaseClient.js): `supabase` = sessão do
// Studio (unidade/reseller), `supabaseAdmin` = sessão do Painel (master).
// Cada função usa o client da sessão que ela precisa — funções do Painel só
// funcionam logado como master, funções do Studio só logado como unidade.
// Reads públicos (RLS `using(true)`) funcionam em qualquer um; ficam no
// client do consumidor principal.

/**
 * Fetches the active catalog from Supabase and transforms it into the
 * structure expected by the Storefront.
 * Fallbacks to mock data if Supabase is not configured or fails.
 */
/** `store: true` = catálogo da loja virtual (usa o pedido mínimo da loja). */
export async function fetchCatalog({ store = false } = {}) {
  if (!isSupabaseConfigured) {
    console.warn('Supabase not configured. Using mock catalog data.');
    return mockProducts;
  }

  const [{ data, error }, allBrandModels, giftIds] = await Promise.all([
    supabase
      .from('products')
      .select(`
        id,
        name,
        slug,
        base_price,
        store_price,
        min_order_qty,
        store_min_qty,
        description,
        cover_image_url,
        personalization_area,
        status,
        has_3d_viewer,
        model_3d_url,
        uses_device_models,
        allow_image_upload,
        allow_collections,
        category:categories ( id, name, slug ),
        subcategory:subcategories ( id, name, slug, category:categories ( id, name, slug ) ),
        brand:brands ( id, name, slug ),
        colors:product_colors ( id, name, hex, image_url, sort_order, stock_quantity ),
        sizes:product_sizes ( id, name, sort_order ),
        variants:product_model_variants ( brand_model_id, stock_quantity )
      `)
      .eq('status', 'active')
      // Ordem controlada no painel: menor sort_order primeiro. Define também o
      // "representante" de cada categoria no Passo 1 (o primeiro produto dela).
      .order('sort_order', { ascending: true })
      .order('name', { ascending: true }),
    fetchAllBrandModels(),
    // Loja: produtos brinde de lotes ativos — o brinde (1 un. com o código do
    // cartão) sai sem pedido mínimo.
    store
      ? supabase.rpc('campaign_product_ids').then(({ data: rows }) =>
          new Set((rows || []).map((row) => (typeof row === 'string' ? row : row.campaign_product_ids))))
      : Promise.resolve(new Set()),
  ]);

  if (error) {
    console.error('Error fetching catalog:', error);
    return mockProducts; // Fallback
  }

  // Marca/Modelo é um catálogo global (cadastrado nas abas Marca/Modelo do
  // admin) — qualquer produto com uses_device_models mostra o mesmo catálogo
  // completo, sem curadoria por produto. A prévia (mockup + máscara) também
  // é do modelo, cadastrada uma vez só e reaproveitada em qualquer produto.
  const globalModels = allBrandModels.map((m) => ({
    id: m.id,
    name: m.name,
    brandId: m.brand?.id || null,
    brandName: m.brand?.name || null,
    mockupImageUrl: m.mockup_image_url || null,
    maskImageUrl: m.mask_image_url || null,
  }));

  // Transform to match the structure the app expects
  const transformedProducts = data.map((p) => {
    // Sort options by sort_order
    const sortedColors = [...(p.colors || [])].sort((a, b) => a.sort_order - b.sort_order);
    const sortedSizes = [...(p.sizes || [])].sort((a, b) => a.sort_order - b.sort_order);

    // Um produto pode ter category_id direto OU chegar via subcategory_id
    // (que por sua vez aponta pra uma categoria) — sem isso, produtos só
    // com subcategoria somem do agrupamento por categoria no Studio.
    const effectiveCategory = p.category || p.subcategory?.category || null;

    // Estoque é por Produto+Modelo — sem variant cadastrado, o modelo ainda
    // aparece no seletor, só sem controle de estoque.
    const variantByModelId = new Map((p.variants || []).map((v) => [v.brand_model_id, v]));
    const productModels = p.uses_device_models
      ? globalModels.map((m) => ({
          ...m,
          stockQuantity: variantByModelId.has(m.id) ? variantByModelId.get(m.id).stock_quantity : null,
        }))
      : null;

    // Loja virtual tem pedido mínimo próprio; sem ele, vale o do cadastro.
    const minQty = store && p.store_min_qty > 0 ? p.store_min_qty : p.min_order_qty > 0 ? p.min_order_qty : 1;
    // Brinde da campanha na loja: libera a partir de 1 (o carrinho e o servidor
    // só aceitam abaixo do mínimo na linha coberta pelo código do cartão).
    const isGift = store && giftIds.has(p.id) && minQty > 1;

    return {
      id: p.id,
      name: p.name,
      slug: p.slug,
      description: p.description || '',
      price: Number(p.base_price),
      // Loja virtual: preço final por unidade (já com personalização).
      storePrice: p.store_price != null ? Number(p.store_price) : null,
      minOrderQty: isGift ? 1 : minQty,
      regularMinQty: isGift ? minQty : null,
      isStoreCatalog: store,
      // Sem capa cadastrada: usa a foto da primeira cor que tiver imagem.
      image: p.cover_image_url || sortedColors.find((c) => c.image_url)?.image_url || null,
      category: effectiveCategory,
      subcategory: p.subcategory ? { id: p.subcategory.id, name: p.subcategory.name, slug: p.subcategory.slug } : null,
      brand: p.brand || null,
      personalizationArea: p.personalization_area,
      hasViewer3d: Boolean(p.has_3d_viewer && p.model_3d_url),
      model3dUrl: p.model_3d_url || null,
      // Passo Personalizar: quais botões aparecem (cadastro do produto no Painel).
      allowImageUpload: p.allow_image_upload !== false,
      allowCollections: p.allow_collections !== false,
      options: {
        colors: sortedColors.map((c) => ({
          id: c.id,
          name: c.name,
          hex: c.hex,
          image: c.image_url,
          // null = sem controle de estoque (não bloqueia); número = saldo.
          stockQuantity: c.stock_quantity ?? null,
        })),
        sizes: sortedSizes.length > 0 ? sortedSizes.map((s) => ({ id: s.id, name: s.name })) : null,
        models: productModels,
      },
    };
  });

  return transformedProducts;
}

// ---------------------------------------------------------------------------
// Tabela de preços do revendedor — lista de produtos ativos com o valor que a
// unidade paga (products.reseller_price). Exibida no Studio (menu do topo).
// Usa a sessão do Studio (reseller); produtos já são legíveis pelo catálogo.
// ---------------------------------------------------------------------------

export async function fetchPriceTable() {
  if (!isSupabaseConfigured) return [];

  const { data, error } = await supabase
    .from('products')
    .select(`
      id, name, base_price, reseller_price,
      category:categories ( id, name ),
      subcategory:subcategories ( id, name, category:categories ( id, name ) )
    `)
    .eq('status', 'active')
    .order('name');

  if (error) {
    console.error('Error fetching price table:', error);
    return [];
  }

  return data.map((p) => {
    const category = p.category || p.subcategory?.category || null;
    return {
      id: p.id,
      name: p.name,
      categoryId: category?.id || null,
      categoryName: category?.name || 'Outros',
      resellerPrice: p.reseller_price != null ? Number(p.reseller_price) : null,
      basePrice: p.base_price != null ? Number(p.base_price) : null,
    };
  });
}

// ---------------------------------------------------------------------------
// Categorias/subcategorias (usadas nos selects do formulário de produto)
// ---------------------------------------------------------------------------

export async function fetchCategories() {
  if (!isSupabaseConfigured) return [];
  const { data, error } = await supabaseAdmin.from('categories').select('id, name, slug').order('name');
  if (error) {
    console.error('Error fetching categories:', error);
    return [];
  }
  return data;
}

export async function fetchSubcategories() {
  if (!isSupabaseConfigured) return [];
  const { data, error } = await supabaseAdmin
    .from('subcategories')
    .select('id, name, slug, category_id')
    .order('name');
  if (error) {
    console.error('Error fetching subcategories:', error);
    return [];
  }
  return data;
}

export async function saveCategory(categoryId, payload) {
  if (!isSupabaseConfigured) return { data: null, error: new Error('Supabase não configurado') };

  const query = categoryId
    ? supabaseAdmin.from('categories').update(payload).eq('id', categoryId).select().single()
    : supabaseAdmin.from('categories').insert(payload).select().single();

  const { data, error } = await query;
  if (error) console.error('Error saving category:', error);
  return { data, error };
}

export async function deleteCategory(categoryId) {
  if (!isSupabaseConfigured) return { error: new Error('Supabase não configurado') };
  const { error } = await supabaseAdmin.from('categories').delete().eq('id', categoryId);
  if (error) console.error('Error deleting category:', error);
  return { error };
}

export async function saveSubcategory(subcategoryId, payload) {
  if (!isSupabaseConfigured) return { data: null, error: new Error('Supabase não configurado') };

  const query = subcategoryId
    ? supabaseAdmin.from('subcategories').update(payload).eq('id', subcategoryId).select().single()
    : supabaseAdmin.from('subcategories').insert(payload).select().single();

  const { data, error } = await query;
  if (error) console.error('Error saving subcategory:', error);
  return { data, error };
}

export async function deleteSubcategory(subcategoryId) {
  if (!isSupabaseConfigured) return { error: new Error('Supabase não configurado') };
  const { error } = await supabaseAdmin.from('subcategories').delete().eq('id', subcategoryId);
  if (error) console.error('Error deleting subcategory:', error);
  return { error };
}

// ---------------------------------------------------------------------------
// Marcas
// ---------------------------------------------------------------------------

export async function fetchBrands() {
  if (!isSupabaseConfigured) return [];
  const { data, error } = await supabaseAdmin.from('brands').select('id, name, slug').order('name');
  if (error) {
    console.error('Error fetching brands:', error);
    return [];
  }
  return data;
}

export async function saveBrand(brandId, payload) {
  if (!isSupabaseConfigured) return { data: null, error: new Error('Supabase não configurado') };

  const query = brandId
    ? supabaseAdmin.from('brands').update(payload).eq('id', brandId).select().single()
    : supabaseAdmin.from('brands').insert(payload).select().single();

  const { data, error } = await query;
  if (error) console.error('Error saving brand:', error);
  return { data, error };
}

export async function deleteBrand(brandId) {
  if (!isSupabaseConfigured) return { error: new Error('Supabase não configurado') };
  const { error } = await supabaseAdmin.from('brands').delete().eq('id', brandId);
  if (error) console.error('Error deleting brand:', error);
  return { error };
}

// ---------------------------------------------------------------------------
// Modelos de Marca (Brand Models)
// ---------------------------------------------------------------------------

export async function fetchAllBrandModels() {
  if (!isSupabaseConfigured) return [];
  const { data, error } = await supabaseAdmin
    .from('brand_models')
    .select('id, name, mockup_image_url, mask_image_url, bling_sku, brand:brands ( id, name )')
    .order('name');
  if (error) {
    console.error('Error fetching brand models:', error);
    return [];
  }
  return data;
}

export async function saveBrandModel(modelId, payload) {
  if (!isSupabaseConfigured) return { data: null, error: new Error('Supabase não configurado') };

  const query = modelId
    ? supabaseAdmin.from('brand_models').update(payload).eq('id', modelId).select('id, name, mockup_image_url, mask_image_url, bling_sku, brand:brands ( id, name )').single()
    : supabaseAdmin.from('brand_models').insert(payload).select('id, name, mockup_image_url, mask_image_url, bling_sku, brand:brands ( id, name )').single();

  const { data, error } = await query;
  if (error) console.error('Error saving brand model:', error);
  return { data, error };
}

export async function deleteBrandModel(modelId) {
  if (!isSupabaseConfigured) return { error: new Error('Supabase não configurado') };
  const { error } = await supabaseAdmin.from('brand_models').delete().eq('id', modelId);
  if (error) console.error('Error deleting brand model:', error);
  return { error };
}

// ---------------------------------------------------------------------------
// Produtos (admin)
// ---------------------------------------------------------------------------

export async function fetchAdminProducts() {
  if (!isSupabaseConfigured) return [];

  const { data, error } = await supabaseAdmin
    .from('products')
    .select(`
      id, name, slug, base_price, store_price, store_min_qty, reseller_price, min_order_qty, description, cover_image_url, personalization_area, status,
      ship_weight_kg, ship_height_cm, ship_width_cm, ship_length_cm,
      category_id, subcategory_id, brand_id, has_3d_viewer, model_3d_url, uses_device_models,
      allow_image_upload, allow_collections,
      category:categories ( id, name, slug ),
      subcategory:subcategories ( id, name, category:categories ( id, name ) ),
      brand:brands ( id, name ),
      colors:product_colors ( id, name, hex, image_url, sort_order, stock_quantity, bling_sku ),
      sizes:product_sizes ( id, name, sort_order ),
      variants:product_model_variants (
        id, brand_model_id, stock_quantity, bling_sku,
        brand_model:brand_models ( id, name, brand:brands ( id, name ) )
      )
    `)
    .order('name');

  if (error) {
    console.error('Error fetching admin products:', error);
    return [];
  }

  return data.map((p) => ({
    ...p,
    colors: [...(p.colors || [])].sort((a, b) => a.sort_order - b.sort_order),
    sizes: [...(p.sizes || [])].sort((a, b) => a.sort_order - b.sort_order),
  }));
}

export async function saveProduct(productId, payload) {
  if (!isSupabaseConfigured) return { data: null, error: new Error('Supabase não configurado') };

  const query = productId
    ? supabaseAdmin.from('products').update(payload).eq('id', productId).select().single()
    : supabaseAdmin.from('products').insert(payload).select().single();

  const { data, error } = await query;
  if (error) console.error('Error saving product:', error);
  return { data, error };
}

export async function deleteProduct(productId) {
  if (!isSupabaseConfigured) return { error: new Error('Supabase não configurado') };
  const { error } = await supabaseAdmin.from('products').delete().eq('id', productId);
  if (error) console.error('Error deleting product:', error);
  return { error };
}

/** Substitui cores/tamanhos de um produto pela lista atual do formulário.
 * Marca/Modelo não entram aqui — vêm do catálogo global (ver fetchCatalog). */
export async function replaceProductChildren(productId, { colors = [], sizes = [] }) {
  if (!isSupabaseConfigured) return { error: new Error('Supabase não configurado') };

  await Promise.all([
    supabaseAdmin.from('product_colors').delete().eq('product_id', productId),
    supabaseAdmin.from('product_sizes').delete().eq('product_id', productId),
  ]);

  const tasks = [];
  if (colors.length > 0) {
    tasks.push(
      supabaseAdmin.from('product_colors').insert(
        colors.map((c, index) => ({
          product_id: productId,
          name: c.name,
          hex: c.hex,
          image_url: c.image_url || null,
          sort_order: index,
          stock_quantity: c.stock_quantity === '' || c.stock_quantity == null ? null : Number(c.stock_quantity),
          bling_sku: c.bling_sku?.trim() || null,
        }))
      )
    );
  }
  if (sizes.length > 0) {
    tasks.push(
      supabaseAdmin
        .from('product_sizes')
        .insert(sizes.map((s, index) => ({ product_id: productId, name: s.name, sort_order: index })))
    );
  }

  const results = await Promise.all(tasks);
  const error = results.find((r) => r.error)?.error || null;
  if (error) console.error('Error replacing product children:', error);
  return { error };
}

export async function uploadProductImage(file) {
  if (!isSupabaseConfigured) return { url: null, error: new Error('Supabase não configurado') };

  const extension = file.name.split('.').pop();
  const path = `${crypto.randomUUID()}.${extension}`;
  const { error: uploadError } = await supabaseAdmin.storage.from('product-images').upload(path, file);

  if (uploadError) {
    console.error('Error uploading image:', uploadError);
    return { url: null, error: uploadError };
  }

  const { data } = supabaseAdmin.storage.from('product-images').getPublicUrl(path);
  return { url: data.publicUrl, error: null };
}

/** Sobe o arquivo .obj do Visualizador 3D de um produto. */
export async function uploadProductModel3D(file) {
  if (!isSupabaseConfigured) return { url: null, error: new Error('Supabase não configurado') };

  if (!file.name.toLowerCase().endsWith('.obj')) {
    return { url: null, error: new Error('O arquivo precisa ter a extensão .obj') };
  }

  const path = `${crypto.randomUUID()}.obj`;
  const { error: uploadError } = await supabaseAdmin.storage.from('product-models-3d').upload(path, file);

  if (uploadError) {
    console.error('Error uploading 3D model:', uploadError);
    return { url: null, error: uploadError };
  }

  const { data } = supabaseAdmin.storage.from('product-models-3d').getPublicUrl(path);
  return { url: data.publicUrl, error: null };
}

// ---------------------------------------------------------------------------
// Arquivos do pedido (bucket order-assets): prévia composta gerada no Passo 4,
// arte de impressão e o zip com as fotos originais de cada item — tudo
// exibido em Pedidos. Só sobem quando o pedido é fechado.
// ---------------------------------------------------------------------------

// `client` = sessão que sobe o arquivo (Studio por padrão; a loja virtual
// passa a sessão do cliente de varejo).
async function uploadOrderAsset(folder, blob, extension, client = supabase) {
  if (!isSupabaseConfigured) return { url: null, error: new Error('Supabase não configurado') };

  const path = `${folder}/${crypto.randomUUID()}.${extension}`;
  const { error: uploadError } = await client.storage.from('order-assets').upload(path, blob);

  if (uploadError) {
    console.error(`Error uploading order asset (${folder}):`, uploadError);
    return { url: null, error: uploadError };
  }

  const { data } = client.storage.from('order-assets').getPublicUrl(path);
  return { url: data.publicUrl, error: null };
}

/** Sobe a prévia composta pelo Studio, pra exibir no painel de Pedidos. */
export async function uploadOrderPreview(blob, extension, client) {
  return uploadOrderAsset('previews', blob, extension, client);
}

/** Sobe o zip com as imagens originais de um item do pedido. */
export async function uploadOrderOriginalsZip(blob, client) {
  return uploadOrderAsset('zips', blob, 'zip', client);
}

/** Sobe a arte montada (PNG transparente, sem mockup) que a produção usa direto. */
export async function uploadOrderArt(blob, client) {
  return uploadOrderAsset('art', blob, 'png', client);
}

// ---------------------------------------------------------------------------
// Variação por Modelo (estoque + mockup por Produto+Modelo)
// ---------------------------------------------------------------------------

/** Substitui a lista de variações (marca/modelo + estoque + mockup) de um
 * produto pela lista atual do formulário — mesmo padrão de replaceProductChildren. */
export async function replaceProductModelVariants(productId, variants = []) {
  if (!isSupabaseConfigured) return { error: new Error('Supabase não configurado') };

  await supabaseAdmin.from('product_model_variants').delete().eq('product_id', productId);

  if (variants.length === 0) return { error: null };

  const { error } = await supabaseAdmin.from('product_model_variants').insert(
    variants.map((v) => ({
      product_id: productId,
      brand_model_id: v.brandModelId,
      stock_quantity: v.stockQuantity,
      bling_sku: v.blingSku?.trim() || null,
    }))
  );

  if (error) console.error('Error replacing product model variants:', error);
  return { error };
}

// ---------------------------------------------------------------------------
// Revendedores / pontos de venda
// ---------------------------------------------------------------------------

export async function fetchResellers() {
  if (!isSupabaseConfigured) return [];
  const { data, error } = await supabaseAdmin.from('resellers').select('*').order('name');
  if (error) {
    console.error('Error fetching resellers:', error);
    return [];
  }
  return data;
}

export async function saveReseller(resellerId, payload) {
  if (!isSupabaseConfigured) return { data: null, error: new Error('Supabase não configurado') };

  const query = resellerId
    ? supabaseAdmin.from('resellers').update(payload).eq('id', resellerId).select().single()
    : supabaseAdmin.from('resellers').insert(payload).select().single();

  const { data, error } = await query;
  if (error) console.error('Error saving reseller:', error);
  return { data, error };
}

export async function deleteReseller(resellerId) {
  if (!isSupabaseConfigured) return { error: new Error('Supabase não configurado') };
  const { error } = await supabaseAdmin.from('resellers').delete().eq('id', resellerId);
  if (error) console.error('Error deleting reseller:', error);
  return { error };
}

/** Cria ou redefine o login (usuário/senha) de uma unidade. Chama a Edge
 * Function porque criar/editar um usuário de autenticação exige a service
 * role key, que nunca pode ir pro bundle do frontend. Usa a sessão do Painel
 * (master): a Edge Function valida o token de quem chamou. */
export async function provisionResellerLogin({ action, resellerId, email, password }) {
  if (!isSupabaseConfigured) return { error: new Error('Supabase não configurado') };

  const { data, error } = await supabaseAdmin.functions.invoke('create-reseller-login', {
    body: { action, resellerId, email, password },
  });

  if (error) {
    console.error('Error provisioning reseller login:', error);
    return { error };
  }
  if (data?.error) return { error: new Error(data.error) };
  return { error: null };
}

/** Dispara a sincronização de estoque com o Tiny sob demanda (botão do painel).
 * Chama a Edge Function `tiny-stock-sync`, que valida a sessão do painel
 * (master ou staff com permissão de produtos) — nenhum segredo vai pro
 * frontend. Retorna o resumo { atualizados, produtos_tiny_no_periodo, ... }. */
/**
 * Um lote da sincronização de estoque com o Tiny.
 * body: {} = modo rápido (movimentação ~27 dias); { all:true, offset, limit } =
 * leitura direta por SKU (reflete ajuste manual de saldo), paginada.
 */
export async function syncTinyStock(body = {}) {
  if (!isSupabaseConfigured) return { data: null, error: new Error('Supabase não configurado') };

  const { data, error } = await supabaseAdmin.functions.invoke('tiny-stock-sync', { body });
  if (error) {
    console.error('Error syncing Tiny stock:', error);
    return { data: null, error };
  }
  if (data?.error) return { data: null, error: new Error(data.error) };
  return { data, error: null };
}

/**
 * Sincronização direta COMPLETA (todos os SKUs, direto no Tiny), em lotes.
 * Reflete ajustes manuais de saldo feitos no painel do Tiny. Chama a função por
 * lotes (offset/limit) até terminar; em rate limit (erro 6) espera e repete o
 * mesmo lote. `onProgress({ processados, total, atualizados })` atualiza a UI.
 */
export async function syncTinyStockFull({ onProgress, lote = 25, signal } = {}) {
  if (!isSupabaseConfigured) return { data: null, error: new Error('Supabase não configurado') };

  let offset = 0;
  let total = null;
  let atualizados = 0;
  const naoEncontrados = [];

  while (true) {
    if (signal?.aborted) return { data: null, error: new Error('Cancelado') };

    const { data, error } = await syncTinyStock({ all: true, offset, limit: lote });
    if (error) return { data: null, error };

    total = data.total ?? total;
    atualizados += data.atualizados ?? 0;
    if (Array.isArray(data.nao_encontrados)) naoEncontrados.push(...data.nao_encontrados);

    if (data.rate_limited) {
      // Tiny limitou; espera ~60s e repete a partir de onde parou.
      onProgress?.({ processados: data.processados ?? offset, total, atualizados, esperando: true });
      await new Promise((r) => setTimeout(r, 60000));
      offset = data.processados ?? offset; // reprocessa o SKU que travou
      continue;
    }

    offset = data.proximo_offset ?? total ?? offset;
    onProgress?.({ processados: offset, total, atualizados, esperando: false });

    if (data.proximo_offset == null) break;
  }

  return { data: { total, atualizados, nao_encontrados: naoEncontrados }, error: null };
}

// ---------------------------------------------------------------------------
// Usuários do Painel (staff) — gestão só pelo master
// ---------------------------------------------------------------------------

/** Lista os usuários do painel (papel staff) com e-mail e permissões. */
export async function fetchPanelUsers() {
  if (!isSupabaseConfigured) return [];
  const { data, error } = await supabaseAdmin
    .from('profiles')
    .select('id, email, permissions, created_at')
    .eq('role', 'staff')
    .order('created_at', { ascending: false });
  if (error) {
    console.error('Error fetching panel users:', error);
    return [];
  }
  return data;
}

/** Cria/edita/redefine senha/exclui um usuário do painel. Passa pela Edge
 * Function (service role) porque mexe em usuário de autenticação; ela valida
 * que quem chamou é master. Sessão do Painel. */
export async function managePanelUser({ action, userId, email, password, permissions }) {
  if (!isSupabaseConfigured) return { error: new Error('Supabase não configurado') };

  const { data, error } = await supabaseAdmin.functions.invoke('manage-panel-user', {
    body: { action, userId, email, password, permissions },
  });

  if (error) {
    console.error('Error managing panel user:', error);
    return { error };
  }
  if (data?.error) return { error: new Error(data.error) };
  return { error: null };
}

/** Papel + permissões da sessão do Painel (master ou staff) — usado pelo
 * AdminGuard pra gatear seções. */
export async function fetchAdminProfile() {
  if (!isSupabaseConfigured) return null;

  const { data: userData } = await supabaseAdmin.auth.getUser();
  if (!userData?.user) return null;

  const { data, error } = await supabaseAdmin
    .from('profiles')
    .select('role, permissions')
    .eq('id', userData.user.id)
    .single();

  if (error || !data) {
    console.error('Error fetching admin profile:', error);
    return null;
  }
  return { role: data.role, permissions: data.permissions || [] };
}

/** Identidade da sessão do Studio (a unidade/reseller logada, ou master) —
 * usada pra saber quem está operando o Studio (Header + reseller_id do pedido). */
export async function fetchCurrentIdentity() {
  if (!isSupabaseConfigured) return null;

  const { data: userData } = await supabase.auth.getUser();
  if (!userData?.user) return null;

  const { data, error } = await supabase
    .from('profiles')
    .select('role, reseller_id, reseller:resellers ( name, hide_prices )')
    .eq('id', userData.user.id)
    .single();

  if (error || !data) {
    console.error('Error fetching current identity:', error);
    return null;
  }

  return {
    role: data.role,
    resellerId: data.reseller_id || null,
    resellerName: data.reseller?.name || null,
    // Duas coisas separadas de propósito:
    // - hidePrices: esconde os VALORES do fluxo (carrinho, Revisão, Meus
    //   Pedidos) pra TODOS no Studio (decisão temporária do negócio).
    // - showPriceTable: libera a página "Tabela de Preços" (valor que a
    //   unidade paga), exceto nas contas de apresentação/demo.
    hidePrices: true,
    showPriceTable: !Boolean(data.reseller?.hide_prices),
  };
}

// ---------------------------------------------------------------------------
// Pedidos
// ---------------------------------------------------------------------------

export async function fetchOrders() {
  if (!isSupabaseConfigured) return [];

  const { data, error } = await supabaseAdmin
    .from('orders')
    .select(`
      id, order_number, sequence_number, customer_name, customer_contact, customer_note, seller_name, quantity,
      personalization_fee, unit_price, line_total, status, cancel_reason, created_at, status_changed_at,
      preview_image_url, original_files_zip_url, art_image_url,
      reseller_id, reseller_name, pickup_location,
      reseller:resellers ( name, short_name, contact_name ),
      product:products ( name ),
      color:product_colors ( name ),
      size:product_sizes ( name ),
      model:brand_models ( id, name )
    `)
    .order('created_at', { ascending: false });

  if (error) {
    console.error('Error fetching orders:', error);
    return [];
  }
  return data;
}

/** Pedidos da unidade logada (reseller) — RLS ("orders reseller read own")
 * já restringe pro que ela mesma fez, não precisa filtrar aqui. Sessão do Studio. */
/** Studio: códigos da campanha vinculados à unidade logada. */
export async function fetchMyTokens() {
  if (!isSupabaseConfigured) return [];
  const { data, error } = await supabase.rpc('my_campaign_tokens');
  if (error) {
    console.error('Error fetching my tokens:', error);
    return [];
  }
  return data || [];
}

export async function fetchMyOrders() {
  if (!isSupabaseConfigured) return [];

  const { data, error } = await supabase
    .from('orders')
    .select(`
      id, order_number, sequence_number, customer_name, customer_contact, customer_note, seller_name, quantity,
      line_total, status, cancel_reason, created_at, preview_image_url,
      product:products ( name ),
      color:product_colors ( name ),
      size:product_sizes ( name ),
      model:brand_models ( name )
    `)
    .order('created_at', { ascending: false });

  if (error) {
    console.error('Error fetching my orders:', error);
    return [];
  }
  return data;
}

/** Relatório de produção: itens num intervalo de datas (por data do pedido),
 * filtrados por status (`status='all'` traz todos). A categoria vem do produto
 * (direto ou via subcategoria) e é filtrada no cliente. `fromISO`/`toISO` são
 * os limites (UTC) do intervalo. */
export async function fetchProductionReport(fromISO, toISO, status = 'completed') {
  if (!isSupabaseConfigured) return [];

  // Com um status específico (ex: "Concluído"), o período filtra pelo dia em
  // que o pedido ENTROU nesse status — reflete a produção do dia, não a data
  // em que o pedido foi criado. Com "Todos", usa a data de criação mesmo.
  const dateColumn = status && status !== 'all' ? 'status_changed_at' : 'created_at';

  let query = supabaseAdmin
    .from('orders')
    .select(`
      sequence_number, order_number, created_at, status_changed_at, quantity, line_total, status, cancel_reason,
      customer_name, customer_contact, customer_note, seller_name, reseller_name, pickup_location,
      product:products ( name, category:categories ( id, name ), subcategory:subcategories ( category:categories ( id, name ) ) ),
      color:product_colors ( name ), size:product_sizes ( name ), model:brand_models ( name )
    `)
    .gte(dateColumn, fromISO)
    .lte(dateColumn, toISO)
    .order(dateColumn, { ascending: true });

  if (status && status !== 'all') query = query.eq('status', status);

  const { data, error } = await query;
  if (error) {
    console.error('Error fetching production report:', error);
    return [];
  }
  return data;
}

export async function updateOrderStatus(orderId, status, cancelReason) {
  if (!isSupabaseConfigured) return { error: new Error('Supabase não configurado') };
  const payload = { status };
  // Ao cancelar, grava o motivo; ao sair de "cancelado" pra outro status, limpa.
  if (status === 'canceled') payload.cancel_reason = (cancelReason || '').trim() || null;
  else payload.cancel_reason = null;
  const { error } = await supabaseAdmin.from('orders').update(payload).eq('id', orderId);
  if (error) console.error('Error updating order status:', error);
  return { error };
}

/** Cancelamento pela unidade no Studio — usa a função segura cancel_order:
 * a unidade só consegue cancelar o próprio pedido (validado no banco). */
export async function cancelOrder(orderId, reason) {
  if (!isSupabaseConfigured) return { error: new Error('Supabase não configurado') };
  const { error } = await supabase.rpc('cancel_order', { p_order_id: orderId, p_reason: reason || '' });
  if (error) console.error('Error canceling order:', error);
  return { error };
}

/** Foto original do elemento: a primeira fonte que abrir. */
async function loadOriginal(el) {
  const fromUrl = async (url) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`original → ${res.status}`);
    return res.blob();
  };
  // Ordem: já no servidor (coleções e carrinhos antigos) → guardado no
  // aparelho → arquivo local desta sessão → versão reduzida do editor.
  const sources = [
    el.originalImageUrl && (() => fromUrl(el.originalImageUrl)),
    el.originalKey && (() => getOriginal(el.originalKey)),
    ...[el.originalBlobUrl, el.src].filter((u) => u?.startsWith('blob:')).map((u) => () => fromUrl(u)),
  ].filter(Boolean);
  for (const load of sources) {
    try {
      const blob = await load();
      if (blob) return blob;
    } catch { /* tenta a próxima */ }
  }
  return null;
}

const EXTENSION_BY_TYPE = { 'image/jpeg': 'jpg', 'image/svg+xml': 'svg' };
const extensionOf = (blob) =>
  EXTENSION_BY_TYPE[blob.type] || (blob.type.startsWith('image/') && blob.type.slice(6)) || blob.name?.split('.').pop() || 'png';

// O que já subiu de cada item do carrinho: se o pedido falhar e o cliente
// tentar de novo, reaproveita em vez de subir outra cópia.
const uploadedAssets = new Map();

/** Sobe a prévia do item (capturada no Passo 4, comprimida aqui), a arte de
 * impressão e um zip com as imagens originais (qualidade máxima) — pra
 * aparecer completo no painel de Pedidos. Uma falha aqui não deve travar o
 * checkout, só deixa aquele campo vazio no pedido. */
export async function buildOrderAssets(item, client) {
  const done = uploadedAssets.get(item.id) || {};
  if (item.id) uploadedAssets.set(item.id, done);

  try {
    if (item.thumbnail && !done.previewUrl) {
      const { blob, extension } = await compressPreview(await (await fetch(item.thumbnail)).blob());
      const { url } = await uploadOrderPreview(blob, extension, client);
      done.previewUrl = url;
    }
  } catch (err) {
    console.error('Error uploading order preview:', err);
  }

  try {
    if (item.artImage && !done.artUrl) {
      const artBlob = await (await fetch(item.artImage)).blob();
      const { url } = await uploadOrderArt(artBlob, client);
      done.artUrl = url;
    }
  } catch (err) {
    console.error('Error uploading order art:', err);
  }

  try {
    const imageElements = (item.elements || []).filter((el) => el.type === 'image');
    if (imageElements.length > 0 && !done.zipUrl) {
      const zip = new JSZip();
      const blobs = await Promise.all(imageElements.map(loadOriginal));
      blobs.forEach((blob, index) => {
        if (blob) zip.file(`imagem-${index + 1}.${extensionOf(blob)}`, blob);
      });
      if (Object.keys(zip.files).length > 0) {
        const zipBlob = await zip.generateAsync({ type: 'blob' });
        const { url } = await uploadOrderOriginalsZip(zipBlob, client);
        done.zipUrl = url;
      }
    }
  } catch (err) {
    console.error('Error building order originals zip:', err);
  }

  return { previewUrl: done.previewUrl || null, zipUrl: done.zipUrl || null, artUrl: done.artUrl || null };
}

/** Pedido gravado: libera as fotos guardadas no aparelho. */
export function releaseOrderAssets(cartItems) {
  cartItems.forEach((item) => uploadedAssets.delete(item.id));
  return deleteOriginals(cartItems.flatMap((item) => (item.elements || []).map((el) => el.originalKey).filter(Boolean)));
}

/** Grava um pedido por item do carrinho — chamado a partir do "Finalizar
 * Compra". `customer.resellerId` vem da identidade logada (a unidade que
 * está operando o Studio), não de um campo de formulário. Sessão do Studio. */
export async function submitOrders(cartItems, customer) {
  if (!isSupabaseConfigured) {
    console.warn('Supabase not configured. Order not persisted.');
    return { error: null, skipped: true };
  }

  const rows = await Promise.all(
    cartItems.map(async (item) => {
      const { previewUrl, zipUrl, artUrl } = await buildOrderAssets(item);
      return {
        customer_name: customer.name,
        customer_contact: customer.contact || null,
        customer_note: customer.note || null,
        seller_name: customer.seller || null,
        reseller_id: customer.resellerId || null,
        product_id: item.productId,
        color_id: item.colorId || null,
        size_id: item.sizeId || null,
        model_id: item.modelId || null,
        quantity: item.quantity,
        personalization_snapshot: item.elements && item.elements.length > 0 ? item.elements : null,
        personalization_fee: item.personalizationFee,
        unit_price: item.unitPrice,
        line_total: item.lineTotal,
        preview_image_url: previewUrl,
        original_files_zip_url: zipUrl,
        art_image_url: artUrl,
      };
    })
  );

  // Via RPC (função security definer) em vez de insert direto: a policy de
  // orders só permite escrita pro master. A função também desconta o
  // estoque do modelo escolhido, atomicamente.
  const { error } = await supabase.rpc('place_order', { order_rows: rows });
  if (error) console.error('Error submitting orders:', error);
  else releaseOrderAssets(cartItems);
  return { error, skipped: false };
}
