// Prepara a foto enviada pelo cliente para o editor.
//
// Fotos de celular chegam com 12–50 MP. O Safari do iPhone mostra essas fotos
// numa <img>, mas não consegue desenhá-las numa <canvas> (limite de ~16,7 MP):
// o drawImage não dá erro e simplesmente não desenha nada. Resultado: a prévia
// e a arte do pedido saíam sem a foto. Aqui a foto é reduzida para no máximo
// MAX_SIDE px no lado maior — sobra resolução pra impressão de brindes — e o
// editor/prévia passam a usar essa versão. O arquivo original continua
// guardado para o zip do pedido.

const MAX_SIDE = 2400;

const loadImg = (src) => new Promise((resolve, reject) => {
  const img = new Image();
  img.onload = () => resolve(img);
  img.onerror = () => reject(new Error('IMAGEM_ILEGIVEL'));
  img.src = src;
});

// A canvas ficou vazia? (o Safari falha em silêncio) — confere alguns pontos.
const isBlank = (ctx, w, h) => {
  const step = Math.max(1, Math.floor(Math.min(w, h) / 8));
  const { data } = ctx.getImageData(0, 0, w, h);
  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      if (data[(y * w + x) * 4 + 3] !== 0) return false;
    }
  }
  return true;
};

const toBlob = (canvas, type) => new Promise((resolve) => canvas.toBlob(resolve, type, 0.92));

/**
 * @returns {Promise<{ src: string, width: number, height: number, originalSrc: string }>}
 *   src = endereço (blob:) da versão para o editor; originalSrc = arquivo original.
 * @throws Error('IMAGEM_ILEGIVEL') quando o navegador não abre o arquivo (ex: HEIC fora do iPhone)
 */
export async function prepareUploadedImage(file) {
  const originalSrc = URL.createObjectURL(file);
  let img;
  try {
    img = await loadImg(originalSrc);
  } catch (err) {
    URL.revokeObjectURL(originalSrc);
    throw err;
  }
  const w0 = img.naturalWidth || 1000;
  const h0 = img.naturalHeight || 1000;
  const scale = Math.min(1, MAX_SIDE / Math.max(w0, h0));
  if (scale === 1) return { src: originalSrc, width: w0, height: h0, originalSrc };

  const w = Math.round(w0 * scale);
  const h = Math.round(h0 * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  // 1ª tentativa: o navegador já decodifica reduzido (não estoura o limite do iPhone).
  try {
    const bitmap = await createImageBitmap(file, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' });
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close?.();
  } catch { /* sem suporte — tenta abaixo */ }
  // 2ª tentativa: desenha a própria <img>.
  if (isBlank(ctx, w, h)) {
    try { ctx.drawImage(img, 0, 0, w, h); } catch { /* segue */ }
  }
  // Não deu pra reduzir: usa o original (no computador funciona normalmente).
  if (isBlank(ctx, w, h)) return { src: originalSrc, width: w0, height: h0, originalSrc };

  const keepsAlpha = /png|webp|gif/i.test(file.type);
  const blob = await toBlob(canvas, keepsAlpha ? 'image/png' : 'image/jpeg');
  if (!blob) return { src: originalSrc, width: w0, height: h0, originalSrc };
  return { src: URL.createObjectURL(blob), width: w0, height: h0, originalSrc };
}

/**
 * Comprime a prévia do pedido (só pra ver na tela; a impressão usa a arte e o
 * zip). WebP onde o navegador gera; no Safari, que não gera WebP, sai JPEG.
 */
export async function compressPreview(png) {
  const original = { blob: png, extension: 'png' };
  const url = URL.createObjectURL(png);
  try {
    const img = await loadImg(url);
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff'; // JPEG não tem transparência
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0);
    let blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', 0.85));
    if (blob?.type !== 'image/webp') blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
    if (!blob || blob.size >= png.size) return original;
    return { blob, extension: blob.type === 'image/webp' ? 'webp' : 'jpg' };
  } catch {
    return original;
  } finally {
    URL.revokeObjectURL(url);
  }
}
