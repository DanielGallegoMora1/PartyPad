// Mando de PartyPad: se abre en el móvil al escanear el QR.
// Flujo: código de sala → nombre y avatar → espera en el lobby → partida.
// En la partida, cada ronda: instrucciones → cuenta atrás → control del minijuego → resultados. Al final, podio.
import { decode, encodeButton, encodeShake, encodeTilt } from '/shared/protocol.js';
import { COLORES } from '/shared/colores.js';
import { AVATARES } from '/shared/avatares.js';
import { CONJUNTOS, GROSORES, PINCELES } from '/shared/opciones.js';
import { abrirCamara, capturar, cerrarCamara, desdeArchivo, hayCamara } from './camara.js';
import { estadoPermiso, medirAgitado, medirApuntado, medirInclinacion, necesitaPermiso, pedirPermiso } from './sensores.js';

const CLAVE_SESION = 'partypad:sesion'; // { code, token } para reconectarse a la misma sala
const CLAVE_NOMBRE = 'partypad:nombre'; // para no tener que escribirlo cada vez
const CLAVE_AVATAR = 'partypad:avatar'; // y el avatar y el color, si siguen libres
const CLAVE_COLOR = 'partypad:color';
const CLAVE_FOTO = 'partypad:foto'; // la foto de perfil (data URL de un JPEG pequeño)
const FOTO = 'foto'; // avatarElegido cuando se usa la foto en vez de un emoji

const $ = (id) => document.getElementById(id);

let socket = null;
let yo = null; // { id, name, color, avatar, photo } cuando ya está dentro de una sala
let salaPendiente = normalizar(new URLSearchParams(location.search).get('sala'));
let ocupados = new Set();
let avatarElegido = null; // índice de AVATARES, o FOTO
let colorElegido = null;
let coloresOcupados = new Set();
let pulsado = false;
let medicion = null; // medición del sensor mientras se juega un minijuego de agitar o inclinar

// Almacenamiento: si el navegador no lo permite, solo se pierde la reconexión automática.
const guardado = {
  leer(clave) {
    try {
      return JSON.parse(localStorage.getItem(clave));
    } catch {
      return null;
    }
  },
  guardar(clave, valor) {
    try {
      localStorage.setItem(clave, JSON.stringify(valor));
    } catch {}
  },
  borrar(clave) {
    try {
      localStorage.removeItem(clave);
    } catch {}
  },
};

let fotoPerfil = guardado.leer(CLAVE_FOTO); // la última foto de perfil hecha, aunque ahora se use un emoji

function normalizar(code) {
  const limpio = String(code ?? '').toUpperCase().replace(/[^A-Z]/g, '');
  return limpio.length === 4 ? limpio : null;
}

const enviar = (msg) => socket?.readyState === WebSocket.OPEN && socket.send(JSON.stringify(msg));
const emoji = (indice) => AVATARES[indice]?.emoji ?? '?';

function mostrar(vista) {
  document.body.dataset.vista = vista;
  // La franja de avisos del minijuego solo tiene sentido mientras se juega.
  if (!['agitar', 'inclinar', 'apuntar', 'meta', 'dibujar', 'votar'].includes(vista)) pista(null);
}

function ponerColor(indice) {
  document.documentElement.style.setProperty('--jugador', COLORES[indice]?.hex ?? '');
}

// La URL refleja la sala, para que al recargar se vuelva a ella.
function urlSala(code) {
  const url = new URL(location.href);
  if (code) url.searchParams.set('sala', code);
  else url.searchParams.delete('sala');
  history.replaceState(null, '', url);
}

// Conexión

function conectar() {
  const protocolo = location.protocol === 'https:' ? 'wss:' : 'ws:';
  socket = new WebSocket(`${protocolo}//${location.host}/ws?rol=mando`);
  socket.binaryType = 'arraybuffer';

  socket.addEventListener('open', () => {
    $('reconectando').hidden = true;
    const sesion = guardado.leer(CLAVE_SESION);
    if (sesion && (!salaPendiente || salaPendiente === sesion.code)) {
      enviar({ type: 'rejoin', code: sesion.code, token: sesion.token });
    } else if (salaPendiente) {
      pedirInfo(salaPendiente);
    } else {
      mostrar('codigo');
    }
  });

  socket.addEventListener('message', ({ data }) => {
    if (typeof data === 'string') return alRecibir(JSON.parse(data));
    const msg = decode(data);
    if (msg?.type === 'vibrate') vibrar(msg.ms);
  });

  socket.addEventListener('close', ({ code }) => {
    soltar();
    if (code === 4004) {
      yo = null;
      mensaje('📱', 'Has entrado desde otro sitio', 'Has abierto esta sala en otra pestaña o dispositivo.', 'Usar este móvil', conectar);
      return;
    }
    if (yo) $('reconectando').hidden = false;
    setTimeout(conectar, 1000);
  });
}

function alRecibir(msg) {
  switch (msg.type) {
    case 'room_info':
      if (!msg.exists) return errorCodigo('No hay ninguna sala con ese código', msg.code);
      if (msg.state !== 'lobby') return errorCodigo('La partida de esta sala ya ha empezado', msg.code);
      if (msg.full) return errorCodigo('La sala está llena', msg.code);
      ocupados = new Set(msg.takenAvatars);
      coloresOcupados = new Set(msg.takenColors);
      if (document.body.dataset.vista === 'perfil') pintarPaleta();
      else abrirPerfil(msg.code);
      break;

    case 'joined':
      yo = msg.player;
      salaPendiente = msg.code;
      guardado.guardar(CLAVE_SESION, { code: msg.code, token: msg.token });
      urlSala(msg.code);
      ponerColor(yo.color);
      pintarCara($('espera-avatar'), yo);
      $('espera-nombre').textContent = yo.name;
      $('espera-sala').textContent = msg.code;
      pintarCara($('partida-avatar'), yo);
      $('partida-nombre').textContent = yo.name;
      $('aviso-pantalla').hidden = msg.hostConnected;
      // A mitad de partida, el servidor manda justo después la fase en la que está.
      mostrar('espera');
      break;

    case 'join_error':
      $('unirme').disabled = false;
      if (msg.reason === 'avatar_taken' || msg.reason === 'color_taken') {
        $('error-perfil').textContent = `Alguien acaba de coger ese ${msg.reason === 'avatar_taken' ? 'avatar' : 'color'}. Elige otro.`;
        pedirInfo(salaPendiente);
      } else if (msg.reason === 'invalid_name') {
        $('error-perfil').textContent = 'Escribe un nombre';
      } else if (msg.reason === 'invalid_photo') {
        $('error-perfil').textContent = 'No se ha podido usar tu foto. Hazte otra o elige un avatar.';
      } else {
        const textos = { not_found: 'La sala ya no existe', started: 'La partida ya ha empezado', full: 'La sala está llena' };
        errorCodigo(textos[msg.reason] ?? 'No se ha podido entrar', salaPendiente);
      }
      break;

    case 'rejoin_error':
      // La sesión guardada ya no vale: se entra como jugador nuevo.
      guardado.borrar(CLAVE_SESION);
      yo = null;
      if (salaPendiente) pedirInfo(salaPendiente);
      else mostrar('codigo');
      break;

    case 'game_start':
      mantenerPantalla();
      break;

    case 'round_intro':
      alIntro(msg);
      break;

    case 'countdown':
      pararMedicion();
      ponerFin(msg.ms);
      mostrar('cuenta');
      pintarCuenta();
      break;

    case 'round_start':
      empezarControl(msg.minigame);
      break;

    case 'finished':
      alLlegar(msg.place);
      break;

    case 'reflex_wait':
      alEsperarSenal(msg);
      break;

    case 'reaction':
      alReaccionar(msg);
      break;

    case 'hint':
      alPista(msg);
      break;

    case 'draw_start':
      alEmpezarDibujo(msg);
      break;

    case 'vote_start':
      alVotar(msg);
      break;

    case 'round_end':
      alResultados(msg);
      break;

    case 'podium':
      alPodio(msg);
      break;

    case 'back_to_lobby':
      pararMedicion();
      soltarPantalla();
      if (yo) mostrar('espera');
      break;

    case 'host_status':
      $('aviso-pantalla').hidden = msg.connected;
      break;

    case 'kicked': {
      const code = salaPendiente;
      salirDeLaSala(false);
      mensaje('🚫', 'Te han expulsado', 'El anfitrión te ha sacado de la sala.', 'Volver a entrar', () => pedirInfo(code));
      break;
    }

    case 'room_closed':
      if (!yo && document.body.dataset.vista !== 'perfil') break;
      salirDeLaSala(true);
      mensaje('👋', 'La sala se ha cerrado', '¡Gracias por jugar!', 'Unirme a otra sala', () => mostrar('codigo'));
      break;
  }
}

function salirDeLaSala(olvidarSala) {
  pararMedicion();
  soltarPantalla();
  guardado.borrar(CLAVE_SESION);
  yo = null;
  ponerColor(null);
  $('aviso-pantalla').hidden = true;
  if (olvidarSala) {
    salaPendiente = null;
    urlSala(null);
  }
}

function pedirInfo(code) {
  salaPendiente = code;
  enviar({ type: 'room_info', code });
}

function mensaje(icono, titulo, texto, accion, alPulsar) {
  $('mensaje-icono').textContent = icono;
  $('mensaje-titulo').textContent = titulo;
  $('mensaje-texto').textContent = texto;
  $('mensaje-boton').textContent = accion;
  $('mensaje-boton').onclick = alPulsar;
  mostrar('mensaje');
}

// Código de sala

function errorCodigo(texto, code) {
  salaPendiente = null;
  urlSala(null);
  $('campo-codigo').value = code ?? '';
  $('error-codigo').textContent = texto;
  mostrar('codigo');
}

$('campo-codigo').addEventListener('input', (e) => {
  e.target.value = e.target.value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
  $('error-codigo').textContent = '';
});

$('form-codigo').addEventListener('submit', (e) => {
  e.preventDefault();
  const code = normalizar($('campo-codigo').value);
  if (!code) {
    $('error-codigo').textContent = 'El código tiene 4 letras';
    return;
  }
  pedirInfo(code);
});

// Nombre y avatar

function crearPaleta() {
  const etiquetas = AVATARES.map(({ nombre, emoji }, i) => {
    const label = document.createElement('label');
    label.title = nombre;
    label.textContent = emoji;
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'avatar';
    input.value = i;
    input.setAttribute('aria-label', nombre);
    input.addEventListener('change', () => elegirAvatar(i));
    label.append(input);
    return label;
  });
  $('avatares').replaceChildren(...etiquetas);

  const colores = COLORES.map(({ nombre, hex }, i) => {
    const label = document.createElement('label');
    label.title = nombre;
    label.style.setProperty('--color', hex);
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'color';
    input.value = i;
    input.setAttribute('aria-label', nombre);
    input.addEventListener('change', () => elegirColor(i));
    label.append(input);
    return label;
  });
  $('colores').replaceChildren(...colores);
}

// Elige lo guardado de la última vez si sigue libre; si no, uno libre al azar.
function libreOGuardado(total, ocupadosAhora, clave) {
  const libres = Array.from({ length: total }, (_, i) => i).filter((i) => !ocupadosAhora.has(i));
  const anterior = guardado.leer(clave);
  if (Number.isInteger(anterior) && libres.includes(anterior)) return anterior;
  return libres.length ? libres[Math.floor(Math.random() * libres.length)] : null;
}

// Avatares libres: si el elegido (o el de la última vez) lo ha cogido otro, se elige uno libre al azar.
function pintarPaleta() {
  const inputs = $('avatares').querySelectorAll('input');
  inputs.forEach((input, i) => (input.disabled = ocupados.has(i)));
  // La foto nunca está ocupada: si la última vez se usó, se vuelve a usar.
  if (avatarElegido === null && fotoPerfil && guardado.leer(CLAVE_AVATAR) === FOTO) elegirAvatar(FOTO);
  if (avatarElegido === null || ocupados.has(avatarElegido)) elegirAvatar(libreOGuardado(AVATARES.length, ocupados, CLAVE_AVATAR));
  if (Number.isInteger(avatarElegido)) inputs[avatarElegido].checked = true;

  const colores = $('colores').querySelectorAll('input');
  colores.forEach((input, i) => (input.disabled = coloresOcupados.has(i)));
  if (colorElegido === null || coloresOcupados.has(colorElegido)) elegirColor(libreOGuardado(COLORES.length, coloresOcupados, CLAVE_COLOR));
  if (colorElegido !== null) colores[colorElegido].checked = true;
}

function elegirColor(i) {
  colorElegido = i;
  ponerColor(i);
  $('error-perfil').textContent = '';
}

function elegirAvatar(i) {
  avatarElegido = i;
  if (i === FOTO) {
    for (const input of $('avatares').querySelectorAll('input')) input.checked = false;
    pintarCara($('vista-previa'), { photo: fotoPerfil });
  } else pintarCara($('vista-previa'), { avatar: i });
  $('boton-foto').textContent = fotoPerfil ? '📷 Tu foto' : '📷 Hazte una foto';
  $('boton-foto').classList.toggle('elegido', i === FOTO);
  $('error-perfil').textContent = '';
}

// Un avatar de la página (vista previa, espera, ficha de la partida) con la foto o con el emoji.
// La foto es un data URL de JPEG, ya comprobado: el servidor no deja entrar otra cosa.
function pintarCara(el, { avatar, photo }) {
  el.classList.toggle('con-foto', Boolean(photo));
  el.style.backgroundImage = photo ? `url("${photo}")` : '';
  el.textContent = photo ? '' : avatar === null || avatar === undefined ? '?' : emoji(avatar);
}

// Foto de perfil

let streamCamara = null;
let fotoPendiente = null; // la foto recién hecha, hasta que se acepta

function estadoCamara(fase, texto) {
  // fase: 'vivo' (se ve la cámara), 'foto' (se ve la foto hecha) o 'sin-camara'
  $('camara-video').hidden = fase !== 'vivo';
  $('camara-foto').hidden = fase !== 'foto';
  $('camara-disparar').hidden = fase !== 'vivo';
  $('camara-usar').hidden = fase !== 'foto';
  $('camara-repetir').hidden = fase !== 'foto';
  $('camara-estado').textContent = texto;
}

async function encenderCamara() {
  if (!hayCamara()) {
    estadoCamara('sin-camara', 'Este navegador no deja usar la cámara aquí. Elige una foto de la galería.');
    return;
  }
  estadoCamara('vivo', 'Abriendo la cámara…');
  $('camara-disparar').disabled = true;
  try {
    streamCamara = await abrirCamara($('camara-video'));
    if ($('camara').hidden) return apagarCamara(); // se cerró mientras se abría
    $('camara-disparar').disabled = false;
    estadoCamara('vivo', 'Pon tu cara dentro del círculo');
  } catch (err) {
    const denegado = err?.name === 'NotAllowedError';
    estadoCamara('sin-camara', denegado ? 'No has dado permiso para usar la cámara. Puedes elegir una foto de la galería.' : 'No se ha podido abrir la cámara. Puedes elegir una foto de la galería.');
  }
}

function apagarCamara() {
  cerrarCamara(streamCamara, $('camara-video'));
  streamCamara = null;
}

function enseñarFoto(foto) {
  fotoPendiente = foto;
  $('camara-foto').src = foto;
  estadoCamara('foto', '¿Te gusta?');
}

function abrirFoto() {
  $('camara').hidden = false;
  // Si ya hay una foto, se enseña primero para usarla o repetirla.
  if (fotoPerfil) enseñarFoto(fotoPerfil);
  else encenderCamara();
}

function cerrarFoto() {
  apagarCamara();
  fotoPendiente = null;
  $('camara').hidden = true;
  $('boton-foto').focus();
}

$('boton-foto').addEventListener('click', abrirFoto);
$('camara-cancelar').addEventListener('click', cerrarFoto);
$('camara-galeria').addEventListener('click', () => $('archivo-foto').click());

$('camara-disparar').addEventListener('click', () => {
  const foto = capturar($('camara-video'));
  if (!foto) return estadoCamara('vivo', 'No ha salido bien. Prueba otra vez.');
  apagarCamara();
  enseñarFoto(foto);
});

$('camara-repetir').addEventListener('click', encenderCamara);

$('camara-usar').addEventListener('click', () => {
  fotoPerfil = fotoPendiente;
  guardado.guardar(CLAVE_FOTO, fotoPerfil);
  elegirAvatar(FOTO);
  cerrarFoto();
});

$('archivo-foto').addEventListener('change', async (e) => {
  const archivo = e.target.files?.[0];
  e.target.value = '';
  if (!archivo) return;
  apagarCamara();
  const foto = await desdeArchivo(archivo).catch(() => null);
  if (foto) enseñarFoto(foto);
  else estadoCamara('sin-camara', 'No se ha podido leer esa imagen. Prueba con otra.');
});

function abrirPerfil(code) {
  $('perfil-sala').textContent = code;
  $('error-perfil').textContent = '';
  $('unirme').disabled = false;
  if (!$('campo-nombre').value) $('campo-nombre').value = guardado.leer(CLAVE_NOMBRE) ?? '';
  urlSala(code);
  pintarPaleta();
  mostrar('perfil');
}

$('campo-nombre').addEventListener('input', () => ($('error-perfil').textContent = ''));

$('form-perfil').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $('campo-nombre').value.trim();
  if (!name) {
    $('error-perfil').textContent = 'Escribe un nombre';
    return;
  }
  if (avatarElegido === null || colorElegido === null) {
    $('error-perfil').textContent = avatarElegido === null ? 'Elige un avatar' : 'Elige un color';
    return;
  }
  guardado.guardar(CLAVE_NOMBRE, name);
  guardado.guardar(CLAVE_AVATAR, avatarElegido);
  const conFoto = avatarElegido === FOTO;
  guardado.guardar(CLAVE_COLOR, colorElegido);
  // El envío del formulario es un toque: buen momento para que iOS pida el permiso de movimiento.
  pedirPermiso();
  fijarVertical();
  $('unirme').disabled = true;
  enviar({
    type: 'join_room',
    code: salaPendiente,
    name,
    avatar: conFoto ? null : avatarElegido,
    photo: conFoto ? fotoPerfil : undefined,
    color: colorElegido,
  });
});

// Espera

$('salir').addEventListener('click', () => {
  enviar({ type: 'leave_room' });
  salirDeLaSala(true);
  $('campo-codigo').value = '';
  mostrar('codigo');
});

// Partida

const ICONOS = { agitar: '📳', inclinar: '🎯', tocar: '👆', apuntar: '🏹', opciones: '🔷', dibujar: '✏️' };
const MEDALLAS = ['🥇', '🥈', '🥉'];
let fin = 0; // performance.now() en que acaba la fase actual
let ultimaCuenta = null;

function ponerFin(ms) {
  fin = performance.now() + ms;
  ultimaCuenta = null;
}

function pintarCuenta() {
  if (document.body.dataset.vista !== 'cuenta') return;
  const s = Math.max(1, Math.ceil((fin - performance.now()) / 1000));
  if (s === ultimaCuenta) return;
  ultimaCuenta = s;
  const cuenta = $('cuenta');
  cuenta.textContent = s;
  cuenta.classList.remove('anima');
  void cuenta.offsetWidth; // reinicia la animación
  cuenta.classList.add('anima');
}
setInterval(pintarCuenta, 100);

// Que no se apague la pantalla mientras se juega, aunque nadie la toque al agitar.
let bloqueo = null;
async function mantenerPantalla() {
  if (bloqueo && !bloqueo.released) return;
  try {
    bloqueo = await navigator.wakeLock?.request('screen');
  } catch {}
}

function soltarPantalla() {
  bloqueo?.release().catch(() => {});
  bloqueo = null;
}

// Que la pantalla no gire al inclinar el móvil. El navegador solo deja fijar la orientación en pantalla completa
// (Android) o con el mando instalado como app, que ya va en vertical por el manifest. La pantalla completa solo se
// puede pedir desde un toque, y hay que llamarla sin esperar a nada antes, o el navegador la rechaza. En iPhone no
// hay ni una cosa ni la otra, y se queda como está.
const esMovil = matchMedia('(pointer: coarse)').matches;
const instalado = matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches;

function fijarVertical() {
  if (!esMovil || instalado || document.fullscreenElement) return;
  const raiz = document.documentElement;
  if (!raiz.requestFullscreen) return;
  raiz
    .requestFullscreen({ navigationUI: 'hide' })
    .then(() => screen.orientation?.lock?.('portrait'))
    .catch(() => {});
}

// Si se sale de la pantalla completa (gesto de atrás, cambio de app...), se vuelve a pedir al pulsar el siguiente
// botón mientras se está en una sala. Solo con botones, no con cualquier toque, para no mover la pantalla en mitad
// de un minijuego de tocar.
document.addEventListener(
  'click',
  (e) => {
    if (yo && e.target.closest?.('button')) fijarVertical();
  },
  true,
);

// El bloqueo se pierde al cambiar de app; se recupera al volver si sigue la partida.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && bloqueo) {
    bloqueo = null;
    mantenerPantalla();
  }
});

function alIntro(msg) {
  pararMedicion();
  mantenerPantalla();
  const { minigame } = msg;
  $('instr-ronda').textContent = `Ronda ${msg.round} de ${msg.rounds}`;
  $('instr-icono').textContent = ICONOS[minigame.control] ?? '🎮';
  $('instr-nombre').textContent = minigame.name;
  $('instr-texto').textContent = minigame.instructions;
  pintarPermiso(minigame.control);
  pista(null);
  mostrar('instrucciones');
}

// Qué hacer sin sensor de movimiento en cada control.
const SIN_SENSOR = {
  agitar: 'Sin sensor de movimiento: toca la pantalla muy rápido para avanzar.',
  inclinar: 'Sin sensor de movimiento: arrastra el dedo por el círculo para mover tu bola.',
  apuntar: 'Sin sensor de movimiento: arrastra el dedo por el recuadro para apuntar.',
};
let controlActual = null;

// En iOS, si aún no se ha dado permiso de movimiento, se ofrece el botón para darlo.
function pintarPermiso(control) {
  controlActual = control;
  const usaMovimiento = control in SIN_SENSOR;
  const permiso = estadoPermiso();
  $('activar-movimiento').hidden = !usaMovimiento || !necesitaPermiso || permiso !== 'pendiente';
  $('sin-movimiento').hidden = !usaMovimiento || permiso !== 'denegado';
  $('sin-movimiento').textContent = SIN_SENSOR[control] ?? '';
}

$('activar-movimiento').addEventListener('click', async () => {
  await pedirPermiso();
  pintarPermiso(controlActual);
});

const enviarBinario = (datos) => yo && socket.readyState === WebSocket.OPEN && socket.send(datos);

let juegoActual = null; // id del minijuego de la ronda
let toques = 0; // en Machaca, el mando cuenta sus propias pulsaciones

function empezarControl({ control, id, options, multi }) {
  pararMedicion();
  pista(null);
  juegoActual = id;
  if (control === 'agitar') empezarAgitar();
  else if (control === 'inclinar') empezarInclinar();
  else if (control === 'apuntar') empezarApuntar();
  else if (control === 'opciones') empezarOpciones(options, multi);
  else if (control === 'dibujar') empezarDibujo();
  else empezarToque();
}

// Dibujar (Dibuja): un lienzo cuadrado con coordenadas de 0 a 1000. Cada trazo se manda al servidor en trozos:
// 'start' con el primer punto, 'add' con los siguientes cada pocos milisegundos, y 'undo' o 'clear'.
const lienzo = $('lienzo');
const pincel = { c: 0, w: 1 };
let trazos = []; // los míos, para poder repintar al deshacer
let pendientes = []; // puntos aún sin mandar
let dibujando = false;

function empezarDibujo() {
  $('dibujo-tema').textContent = '';
  trazos = [];
  mostrar('dibujar');
  ajustarLienzo();
}

function alEmpezarDibujo(msg) {
  $('dibujo-tema').textContent = `Dibuja ${msg.prompt}`;
  trazos = (msg.strokes ?? []).map((t) => ({ ...t, p: [...t.p] }));
  if (document.body.dataset.vista !== 'dibujar') mostrar('dibujar');
  ajustarLienzo();
}

function ajustarLienzo() {
  const lado = lienzo.getBoundingClientRect().width || 300;
  const escala = devicePixelRatio || 1;
  lienzo.width = lienzo.height = Math.round(lado * escala);
  repintar();
}

function repintar() {
  const ctx = lienzo.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, lienzo.width, lienzo.height);
  for (const t of trazos) pintarTrazo(t, 0);
}

function pintarTrazo(t, desde) {
  const ctx = lienzo.getContext('2d');
  const k = lienzo.width / 1000;
  ctx.strokeStyle = ctx.fillStyle = PINCELES[t.c];
  ctx.lineWidth = GROSORES[t.w] * k;
  ctx.lineCap = ctx.lineJoin = 'round';
  ctx.beginPath();
  const inicio = Math.max(0, desde - 2);
  ctx.moveTo(t.p[inicio] * k, t.p[inicio + 1] * k);
  for (let i = inicio; i < t.p.length; i += 2) ctx.lineTo(t.p[i] * k, t.p[i + 1] * k);
  if (t.p.length === 2) ctx.lineTo(t.p[0] * k + 0.1, t.p[1] * k);
  ctx.stroke();
}

function coordenadas(e) {
  const r = lienzo.getBoundingClientRect();
  const x = Math.round(((e.clientX - r.left) / r.width) * 1000);
  const y = Math.round(((e.clientY - r.top) / r.height) * 1000);
  return [Math.max(0, Math.min(1000, x)), Math.max(0, Math.min(1000, y))];
}

lienzo.addEventListener('pointerdown', (e) => {
  if (document.body.dataset.vista !== 'dibujar') return;
  lienzo.setPointerCapture?.(e.pointerId);
  dibujando = true;
  const p = coordenadas(e);
  const t = { c: pincel.c, w: pincel.w, p };
  trazos.push(t);
  pintarTrazo(t, 0);
  enviar({ type: 'draw', op: 'start', c: t.c, w: t.w, p });
});

lienzo.addEventListener('pointermove', (e) => {
  if (!dibujando) return;
  const t = trazos.at(-1);
  const [x, y] = coordenadas(e);
  // Puntos muy juntos no aportan nada: se salta los que están a menos de 4 unidades del anterior.
  if (Math.hypot(x - t.p.at(-2), y - t.p.at(-1)) < 4) return;
  const desde = t.p.length;
  t.p.push(x, y);
  pendientes.push(x, y);
  pintarTrazo(t, desde);
});

for (const tipo of ['pointerup', 'pointercancel']) lienzo.addEventListener(tipo, () => {
  dibujando = false;
  mandarPendientes();
});

function mandarPendientes() {
  while (pendientes.length) enviar({ type: 'draw', op: 'add', p: pendientes.splice(0, 200) });
}
setInterval(mandarPendientes, 80);
addEventListener('resize', () => document.body.dataset.vista === 'dibujar' && ajustarLienzo());

$('deshacer').addEventListener('click', () => {
  if (!trazos.length) return;
  mandarPendientes();
  trazos.pop();
  repintar();
  enviar({ type: 'draw', op: 'undo' });
});

$('borrar').addEventListener('click', () => {
  mandarPendientes();
  trazos = [];
  repintar();
  enviar({ type: 'draw', op: 'clear' });
});

function crearPinceles() {
  $('pinceles').replaceChildren(
    ...PINCELES.map((hex, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'pincel';
      b.style.setProperty('--color', hex);
      b.setAttribute('aria-label', `Color ${i + 1}`);
      b.classList.toggle('activo', i === pincel.c);
      b.addEventListener('click', () => {
        pincel.c = i;
        for (const o of $('pinceles').children) o.classList.toggle('activo', o === b);
      });
      return b;
    }),
  );
  $('grosores').replaceChildren(
    ...GROSORES.map((g, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'grosor';
      b.style.setProperty('--tam', `${Math.max(6, g / 1.6)}px`);
      b.setAttribute('aria-label', ['Fino', 'Medio', 'Grueso'][i]);
      b.classList.toggle('activo', i === pincel.w);
      b.addEventListener('click', () => {
        pincel.w = i;
        for (const o of $('grosores').children) o.classList.toggle('activo', o === b);
      });
      return b;
    }),
  );
}

// Votar (Dibuja): una tarjeta por dibujo de los demás; se puede cambiar el voto hasta que acabe el tiempo.
function alVotar({ candidates }) {
  const botones = candidates.map((c) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'candidato';
    b.style.setProperty('--color', COLORES[c.color]?.hex ?? '#888');
    b.innerHTML = '<span class="avatar"></span><span class="nombre"></span>';
    // Las fotos solo llegan a la pantalla grande: aquí, quien la use sale con su inicial.
    b.querySelector('.avatar').textContent = AVATARES[c.avatar]?.emoji ?? [...c.name][0]?.toUpperCase() ?? '?';
    b.querySelector('.nombre').textContent = c.name;
    b.addEventListener('click', () => {
      enviarBinario(encodeButton(yo.id, c.id, true));
      for (const o of $('candidatos').children) o.classList.toggle('elegido', o === b);
    });
    return b;
  });
  $('candidatos').replaceChildren(...botones);
  $('votar-vacio').hidden = candidates.length > 0;
  mostrar('votar');
}

// Avisos del minijuego (hint): título, texto, si ha ido bien o mal y si se bloquean los botones.
// En las vistas de tocar y de opciones van dentro de la vista; en las demás, en una franja arriba.
function alPista({ title = '', text = '', mood = '', lock }) {
  const vista = document.body.dataset.vista;
  if (vista === 'partida') {
    $('toque-senal').textContent = title;
    const estado = $('toque-estado');
    estado.textContent = text;
    estado.className = `toque-estado ${mood}`;
    if (lock !== undefined) boton.classList.toggle('usado', lock);
  } else if (vista === 'opciones') {
    $('opciones-titulo').textContent = title;
    const estado = $('opciones-estado');
    estado.textContent = text;
    estado.className = `opciones-estado ${mood}`;
    if (lock === false) bloquearOpciones(false);
    if (lock === true) bloquearOpciones(true);
  } else {
    pista([title, text].filter(Boolean).join(' · '), mood);
  }
}

function pista(texto, mood = '') {
  const el = $('pista-juego');
  el.hidden = !texto;
  el.textContent = texto ?? '';
  el.className = `pista-juego ${mood}`;
}

// Opciones: botones con el color y la forma de las respuestas de la pantalla (4 en el Quiz, 8 en Colores).
function empezarOpciones(conjunto, multi) {
  crearOpciones(CONJUNTOS[conjunto] ?? CONJUNTOS.respuestas, multi);
  $('opciones-titulo').textContent = '';
  $('opciones-estado').textContent = 'Mira la pantalla grande';
  $('opciones-estado').className = 'opciones-estado';
  bloquearOpciones(true);
  mostrar('opciones');
}

function bloquearOpciones(si) {
  for (const b of document.querySelectorAll('.opcion')) {
    b.disabled = si;
    if (!si) b.classList.remove('elegida');
  }
}

// multi: se puede pulsar varias veces por turno (Simón dice); si no, el primer toque bloquea los botones.
function crearOpciones(opciones, multi = false) {
  const botones = opciones.map(({ nombre, hex, forma }, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'opcion';
    b.style.setProperty('--color', hex);
    b.textContent = forma;
    b.setAttribute('aria-label', nombre);
    b.addEventListener('pointerdown', () => {
      if (b.disabled || !yo) return;
      enviarBinario(encodeButton(yo.id, i, true));
      enviarBinario(encodeButton(yo.id, i, false));
      if (multi) {
        b.classList.remove('destello');
        void b.offsetWidth;
        b.classList.add('destello');
        return;
      }
      bloquearOpciones(true);
      b.classList.add('elegida');
    });
    b.addEventListener('contextmenu', (e) => e.preventDefault());
    return b;
  });
  $('opciones').replaceChildren(...botones);
  $('opciones').classList.toggle('ocho', opciones.length > 4);
}

// Tocar: un botón grande. En Reflejos, el servidor avisa de cada señal y responde con el tiempo de cada pulsación.
function empezarToque() {
  $('toque-senal').textContent = '';
  pintarToque('', '');
  toques = 0;
  if (juegoActual === 'machaca') pintarToque('0', 'contador');
  mostrar('partida');
}

function pintarToque(texto, clase) {
  const estado = $('toque-estado');
  estado.textContent = texto;
  estado.className = `toque-estado ${clase}`;
  boton.classList.toggle('usado', clase !== '' && clase !== 'contador');
}

function alEsperarSenal(msg) {
  $('toque-senal').textContent = `Señal ${msg.signal} de ${msg.signals}`;
  pintarToque('Mira la pantalla grande y pulsa cuando se ponga verde', '');
}

function alReaccionar(msg) {
  if (msg.early) pintarToque(`¡Demasiado pronto! +${msg.ms / 1000} s`, 'mal');
  else if (msg.missed) pintarToque('¡Se te ha pasado!', 'mal');
  else pintarToque(`⚡ ${msg.ms} ms`, 'bien');
}

function empezarAgitar() {
  medicion = medirAgitado({
    alCambiar(nivel) {
      $('medidor').style.transform = `scale(${0.25 + nivel * 0.75})`;
      $('agitar-pista').textContent = medicion?.hayAcelerometro() ? 'Más fuerte, más rápido' : 'Toca la pantalla muy rápido';
    },
    alEnviar(nivel) {
      enviarBinario(encodeShake(yo.id, nivel));
    },
  });
  mostrar('agitar');
}

function empezarInclinar() {
  const nivel = $('nivel');
  medicion = medirInclinacion({
    alCambiar(x, y) {
      // La bola del nivel va hacia donde rodará la bola de la pantalla.
      $('burbuja').style.left = `${50 + x * 35}%`;
      $('burbuja').style.top = `${50 + y * 35}%`;
      $('inclinar-pista').textContent = medicion?.hayGiroscopio()
        ? 'Si la bola se mueve sola, pulsa Recalibrar con el móvil en reposo'
        : 'Arrastra el dedo por el círculo';
    },
    alEnviar(x, y) {
      enviarBinario(encodeTilt(yo.id, x, y));
    },
  });
  nivel.onpointerdown = nivel.onpointermove = (e) => {
    if (e.type === 'pointermove' && !e.buttons && e.pointerType === 'mouse') return;
    nivel.setPointerCapture?.(e.pointerId);
    const r = nivel.getBoundingClientRect();
    medicion?.arrastrar(((e.clientX - r.left) / r.width) * 2 - 1, ((e.clientY - r.top) / r.height) * 2 - 1);
  };
  nivel.onpointerup = nivel.onpointercancel = () => medicion?.arrastrar(0, 0);
  mostrar('inclinar');
}

$('recalibrar').addEventListener('click', () => medicion?.recalibrar());

// Apuntar: el recuadro muestra dónde está la mirilla en la pantalla grande y, sin giroscopio, hace de touchpad.
function empezarApuntar() {
  const mira = $('mira');
  medicion = medirApuntado({
    alCambiar(x, y) {
      $('punto-mira').style.left = `${50 + x * 50}%`;
      $('punto-mira').style.top = `${50 + y * 50}%`;
      $('apuntar-pista').textContent = medicion?.hayGiroscopio()
        ? 'Apunta con el móvil a la pantalla. Si se desvía, pulsa Centrar mirando al centro'
        : 'Arrastra el dedo por el recuadro para apuntar';
    },
    alEnviar(x, y) {
      enviarBinario(encodeTilt(yo.id, x, y));
    },
  });
  let anterior = null;
  mira.onpointerdown = (e) => {
    mira.setPointerCapture?.(e.pointerId);
    anterior = { x: e.clientX, y: e.clientY };
  };
  mira.onpointermove = (e) => {
    if (!anterior) return;
    const r = mira.getBoundingClientRect();
    medicion?.mover(((e.clientX - anterior.x) / r.width) * 2, ((e.clientY - anterior.y) / r.height) * 2);
    anterior = { x: e.clientX, y: e.clientY };
  };
  mira.onpointerup = mira.onpointercancel = () => (anterior = null);
  mostrar('apuntar');
}

$('centrar').addEventListener('click', () => medicion?.recalibrar());

const disparar = $('disparar');
disparar.addEventListener('pointerdown', (e) => {
  disparar.setPointerCapture?.(e.pointerId);
  disparar.classList.add('pulsado');
  if (yo) enviarBinario(encodeButton(yo.id, 0, true));
});
for (const tipo of ['pointerup', 'pointercancel']) {
  disparar.addEventListener(tipo, () => {
    if (!disparar.classList.contains('pulsado')) return;
    disparar.classList.remove('pulsado');
    if (yo) enviarBinario(encodeButton(yo.id, 0, false));
  });
}
disparar.addEventListener('contextmenu', (e) => e.preventDefault());

function pararMedicion() {
  medicion?.parar();
  // Para el estudio de compresión: lecturas tomadas frente a mensajes enviados (compresión delta).
  const { tomadas, enviadas } = medicion?.estadisticas() ?? {};
  if (tomadas) enviar({ type: 'input_stats', samples: tomadas, sent: enviadas });
  medicion = null;
}

$('zona-agitar').addEventListener('pointerdown', () => medicion?.tocar());

function alLlegar(puesto) {
  pararMedicion();
  $('meta-puesto').textContent = `${puesto}º`;
  mostrar('meta');
}

function alResultados(msg) {
  pararMedicion();
  $('res-ronda').textContent = `Ronda ${msg.round} de ${msg.rounds}`;
  $('res-puesto').textContent = msg.place ? `${msg.place}º` : '–';
  $('res-puntos').textContent = `+${msg.points} puntos`;
  $('res-total').textContent = `Llevas ${msg.total} puntos · vas ${msg.overall}º`;
  mostrar('resultados');
}

function alPodio(msg) {
  pararMedicion();
  $('podio-medalla').textContent = MEDALLAS[msg.place - 1] ?? '🎉';
  $('podio-titulo').textContent = msg.place === 1 ? '¡Has ganado!' : `Has quedado ${msg.place}º`;
  $('podio-total').textContent = `${msg.total} puntos`;
  mostrar('podio');
}

const boton = $('boton');

function enviarBoton(pressed) {
  if (!yo || socket.readyState !== WebSocket.OPEN) return;
  socket.send(encodeButton(yo.id, 0, pressed));
}

// iOS Safari no tiene navigator.vibrate: en su lugar la pantalla del móvil destella.
function vibrar(ms) {
  if (navigator.vibrate?.(ms)) return;
  document.body.classList.remove('vibra');
  void document.body.offsetWidth; // reinicia la animación
  document.body.classList.add('vibra');
}

function pulsar(e) {
  if (pulsado) return;
  pulsado = true;
  boton.setPointerCapture?.(e.pointerId);
  boton.classList.add('pulsado');
  enviarBoton(true);
  if (juegoActual === 'machaca' && document.body.dataset.vista === 'partida') pintarToque(String(++toques), 'contador');
}

function soltar() {
  if (!pulsado) return;
  pulsado = false;
  boton.classList.remove('pulsado');
  enviarBoton(false);
}

boton.addEventListener('pointerdown', pulsar);
boton.addEventListener('pointerup', soltar);
boton.addEventListener('pointercancel', soltar);
boton.addEventListener('contextmenu', (e) => e.preventDefault());

crearPaleta();
crearPinceles();
conectar();

// PWA: el Service Worker guarda el mando en caché para que cargue al instante (solo con HTTPS o en localhost).
navigator.serviceWorker?.register('/mando/sw.js', { scope: '/mando/' }).catch(() => {});
