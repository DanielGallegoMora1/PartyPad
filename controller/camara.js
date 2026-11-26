// Foto de perfil: se hace con la cámara frontal del móvil (getUserMedia) o se elige de la galería si no hay cámara.
// La foto se recorta al cuadrado del centro, se reduce a LADO × LADO píxeles en un canvas y se comprime a JPEG.
// Así una foto de varios megas se queda en unos 8-12 KB y viaja en el mismo mensaje con el que se entra en la sala.

export const LADO = 160; // píxeles del lado de la foto
const CALIDAD = 0.8; // calidad del JPEG, de 0 a 1
export const MAX_FOTO = 40_000; // caracteres del data URL como mucho (el servidor tampoco acepta más)

// getUserMedia solo existe con HTTPS (o en localhost).
export const hayCamara = () => Boolean(navigator.mediaDevices?.getUserMedia);

// Abre la cámara frontal y la muestra en el <video>. Devuelve el stream, para poder pararlo después.
export async function abrirCamara(video) {
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 640 } },
    audio: false,
  });
  video.srcObject = stream;
  await video.play().catch(() => {});
  return stream;
}

export function cerrarCamara(stream, video) {
  stream?.getTracks().forEach((t) => t.stop());
  if (video) video.srcObject = null;
}

// Recorta el cuadrado del centro de la imagen (un <video>, <img> o ImageBitmap de ancho × alto) y lo comprime.
// espejo: las cámaras frontales se ven como un espejo en la vista previa; la foto se guarda igual que se ha visto.
function comprimir(fuente, ancho, alto, espejo) {
  const lado = Math.min(ancho, alto);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = LADO;
  const ctx = canvas.getContext('2d');
  if (espejo) {
    ctx.translate(LADO, 0);
    ctx.scale(-1, 1);
  }
  ctx.drawImage(fuente, (ancho - lado) / 2, (alto - lado) / 2, lado, lado, 0, 0, LADO, LADO);
  // Si aun así ocupa demasiado (una foto con mucho detalle), se baja la calidad.
  for (let calidad = CALIDAD; calidad >= 0.4; calidad -= 0.1) {
    const foto = canvas.toDataURL('image/jpeg', calidad);
    if (foto.length <= MAX_FOTO) return foto;
  }
  return null;
}

// El fotograma que se está viendo en la cámara. Si la cámara aún no da imagen, no hay foto (saldría negra).
export const capturar = (video) => (video.videoWidth ? comprimir(video, video.videoWidth, video.videoHeight, true) : null);

// Una imagen elegida en un <input type="file">.
export async function desdeArchivo(archivo) {
  const url = URL.createObjectURL(archivo);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return comprimir(img, img.naturalWidth, img.naturalHeight, false);
  } finally {
    URL.revokeObjectURL(url);
  }
}
