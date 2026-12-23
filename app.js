'use strict';
/*
  Control remoto
  1. Los dos aparatos conocen el mismo código. De él salen, con PBKDF2, un "buzón" y una clave.
  2. Se encuentran dejando mensajes cifrados (AES-GCM) en ese buzón, en servidores públicos que no pueden leerlos.
  3. Con eso abren una conexión directa WebRTC: video del computador al celular y órdenes de vuelta.
  4. La página del computador entrega las órdenes al ayudante local (ws://127.0.0.1), que mueve el mouse.
*/
(() => {
if (window.top !== window) return;   // nunca funcionar incrustada en otra página

const $ = id => document.getElementById(id);
const guardar = (k, v) => { try { localStorage.setItem('cr_' + k, JSON.stringify(v)); } catch (e) {} };
const leer = (k, d) => { try { const v = localStorage.getItem('cr_' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } };
const azar = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => b.toString(16).padStart(2, '0')).join('');

const STUN = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
const AYUDANTE = 'ws://127.0.0.1:8766';

/* ==================== Código ==================== */
const LETRAS = '23456789ABCDEFGHJKMNPQRSTVWXYZ';   // sin 0/O, 1/I/L ni U
const limpiarCodigo = s => String(s).toUpperCase().split('').filter(c => LETRAS.includes(c)).join('').slice(0, 12);
const verCodigo = c => (c.match(/.{1,4}/g) || []).join('-');
function crearCodigo() {
  let c = '';
  while (c.length < 12) for (const b of crypto.getRandomValues(new Uint8Array(24))) if (b < 240 && c.length < 12) c += LETRAS[b % 30];
  return c;
}
async function abrirCodigo(codigo) {
  const t = new TextEncoder();
  const base = await crypto.subtle.importKey('raw', t.encode(codigo), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: t.encode('control-remoto/1'), iterations: 400000 }, base, 384));
  const hex = Array.from(bits.slice(0, 16), b => b.toString(16).padStart(2, '0')).join('');
  return { buzon: hex, clave: await crypto.subtle.importKey('raw', bits.slice(16), 'AES-GCM', false, ['encrypt', 'decrypt']) };
}

/* ==================== Buzones: dos tipos de servidor, varios a la vez ==================== */
class Servidor {
  constructor(alRecibir) { this.alRecibir = alRecibir; this.cerrado = false; this.pausa = 1000; this.listo = false; }
  abrir() {
    if (this.cerrado) return;
    let s;
    try { s = this.ws = this.conectar(); } catch (e) { return; }
    s.onclose = () => { this.listo = false; if (!this.cerrado) { setTimeout(() => this.abrir(), this.pausa); this.pausa = Math.min(30000, this.pausa * 2); } };
  }
  alListo() { this.listo = true; this.pausa = 1000; if (this.avisoListo) this.avisoListo(); }
  latido() {}
  cerrar() { this.cerrado = true; if (this.ws) this.ws.close(); }
}
class PeerServer extends Servidor {
  constructor(buzon, yo, alRecibir) { super(alRecibir); Object.assign(this, { buzon, yo }); this.abrir(); }
  nombre(quien) { return 'cr' + this.buzon + quien; }
  conectar() {
    const s = new WebSocket('wss://0.peerjs.com/peerjs?key=peerjs&version=1.5.5&id=' + this.nombre(this.yo) + '&token=' + this.buzon.slice(0, 12));
    s.onmessage = e => {
      let m; try { m = JSON.parse(e.data); } catch (x) { return; }
      if (m.type === 'OPEN') this.alListo();
      else if (m.payload && typeof m.payload.d === 'string') this.alRecibir(m.payload.d);
    };
    return s;
  }
  enviar(para, d) { if (this.listo) this.ws.send(JSON.stringify({ type: 'CANDIDATE', dst: this.nombre(para), payload: { d } })); }
  latido() { if (this.listo) this.ws.send('{"type":"HEARTBEAT"}'); }
}
class Mqtt extends Servidor {
  constructor(url, buzon, yo, alRecibir) { super(alRecibir); Object.assign(this, { url, buzon, yo }); this.abrir(); }
  tema(quien) { return 'control-remoto/' + this.buzon + '/' + quien; }
  static paquete(tipo, ...partes) {
    const t = new TextEncoder(), trozos = partes.map(p => {
      if (typeof p !== 'string') return p;
      const b = t.encode(p); return [b.length >> 8, b.length & 255, ...b];
    });
    const cuerpo = trozos.flatMap(x => Array.from(x)), cab = [tipo];
    let n = cuerpo.length;
    do { let b = n % 128; n = n >> 7; cab.push(n ? b | 128 : b); } while (n);
    return new Uint8Array(cab.concat(cuerpo));
  }
  conectar() {
    const s = new WebSocket(this.url, 'mqtt'); s.binaryType = 'arraybuffer';
    let resto = new Uint8Array(0);
    s.onopen = () => s.send(Mqtt.paquete(0x10, 'MQTT', [4, 2, 0, 90], 'cr' + azar(9)));
    s.onmessage = e => {
      const nuevo = new Uint8Array(e.data), b = new Uint8Array(resto.length + nuevo.length);
      b.set(resto); b.set(nuevo, resto.length);
      let i = 0;
      while (i + 1 < b.length) {
        let largo = 0, mult = 1, j = i + 1, ok = false;
        while (j < b.length) { const x = b[j++]; largo += (x & 127) * mult; mult *= 128; if (!(x & 128)) { ok = true; break; } }
        if (!ok || j + largo > b.length) break;
        const tipo = b[i] >> 4, c = b.subarray(j, j + largo);
        if (tipo === 2 && c[1] === 0) s.send(Mqtt.paquete(0x82, [0, 1], this.tema(this.yo), [0]));
        else if (tipo === 9) this.alListo();
        else if (tipo === 3) this.alRecibir(new TextDecoder().decode(c.subarray(2 + (c[0] << 8 | c[1]))));
        i = j + largo;
      }
      resto = b.slice(i);
    };
    return s;
  }
  enviar(para, d) { if (this.listo) this.ws.send(Mqtt.paquete(0x30, this.tema(para), new TextEncoder().encode(d))); }
  latido() { if (this.listo) this.ws.send(new Uint8Array([0xC0, 0])); }
}

/* Buzón cifrado: manda por todos los servidores que respondan y descarta los repetidos. */
class Buzon {
  constructor({ buzon, clave }, yo, alMensaje) {
    Object.assign(this, { clave, yo, alMensaje, vistos: new Set() });
    const r = d => this.recibir(d);
    this.servidores = [new PeerServer(buzon, yo, r), new Mqtt('wss://broker.emqx.io:8084/mqtt', buzon, yo, r), new Mqtt('wss://broker.hivemq.com:8884/mqtt', buzon, yo, r)];
    for (const s of this.servidores) s.avisoListo = () => this.alAbrir && this.alAbrir();
    let n = 0;
    this.quitarReloj = reloj(() => { n++; this.servidores.forEach((s, i) => { if (i === 0 || n % 6 === 0) s.latido(); }); });
  }
  get listo() { return this.servidores.some(s => s.listo); }
  async enviar(para, m) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const claro = new TextEncoder().encode(JSON.stringify({ ...m, id: azar(8), de: this.yo, para }));
    const c = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, this.clave, claro));
    let s = ''; for (const b of iv) s += String.fromCharCode(b); for (const b of c) s += String.fromCharCode(b);
    s = btoa(s);
    for (const x of this.servidores) { try { x.enviar(para, s); } catch (e) {} }
  }
  async recibir(d) {
    let m;
    try {
      const b = Uint8Array.from(atob(d), c => c.charCodeAt(0));
      m = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.slice(0, 12) }, this.clave, b.slice(12))));
    } catch (e) { return; }                       // no lo escribió alguien con el código
    if (m.para !== this.yo || this.vistos.has(m.id)) return;
    this.vistos.add(m.id);
    if (this.vistos.size > 500) this.vistos.delete(this.vistos.values().next().value);
    this.alMensaje(m);
  }
  cerrar() { this.quitarReloj(); this.servidores.forEach(s => s.cerrar()); }
}

/* Reloj cada 5 s en otro hilo: el navegador no lo frena cuando la página queda detrás de otras ventanas. */
const oyentesReloj = new Set();
let hiloReloj = null;
function reloj(f) {
  if (!hiloReloj) { hiloReloj = new Worker('reloj.js'); hiloReloj.onmessage = () => oyentesReloj.forEach(g => g()); }
  oyentesReloj.add(f);
  return () => oyentesReloj.delete(f);
}

/* Acepta "relay1.ejemplo.com:3478", con o sin "turn:" delante, y descarta lo que no sea una dirección. */
function servidorPuente(t) {
  const m = /^(?:turns?:)?([a-z0-9.-]+\.[a-z0-9-]+)(?::(\d{2,5}))?/i.exec(String(t || '').trim());
  return m ? m[1] + ':' + (m[2] || 3478) : '';
}

/* ==================== Computador ==================== */
const PC = {
  codigo: null, buzon: null, flujo: null, ws: null, info: null, celulares: new Map(), oculto: false,

  async iniciar() {
    this.codigo = leer('codigo', null);
    if (!this.codigo) guardar('codigo', this.codigo = crearCodigo());
    this.pintarCodigo();
    $('bAyuda').onclick = () => this.conectarAyudante(true);
    $('bApagar').onclick = () => { this.orden(['salir']); };
    $('bCompartir').onclick = () => this.compartir();
    $('bParar').onclick = () => this.parar();
    $('bVer').onclick = () => this.ocultar(!this.oculto);
    $('bNuevo').onclick = () => this.cambiarCodigo();
    $('afuera').onchange = e => { guardar('afuera', e.target.checked); this.entrada = null; this.orden(['afuera', e.target.checked]); this.pintarAfuera(); };
    this.pintarAfuera();
    window.addEventListener('online', () => { if (this.flujo) this.escuchar(); });
    $('selPantalla').onchange = e => this.orden(['pantalla', +e.target.value]);
    const t = leer('turn', {});
    $('tUrl').value = t.urls || ''; $('tUsr').value = t.username || ''; $('tCla').value = t.credential || '';
    $('bTurn').onclick = async () => {
      const b = $('bTurn'), d = servidorPuente($('tUrl').value), u = $('tUsr').value.trim(), k = $('tCla').value.trim();
      guardar('turn', { urls: d, username: u, credential: k });
      if (!d || !u || !k) { $('turnTxt').textContent = d || u || k ? 'Faltan datos: se necesitan la dirección, el usuario y la clave.' : 'Sin servidor.'; return; }
      b.disabled = true; $('turnTxt').textContent = 'Probando…';
      const pc = new RTCPeerConnection({ iceServers: this.hielo.slice(-1), iceTransportPolicy: 'relay' });
      const bien = await new Promise(r => {
        pc.onicecandidate = e => { if (e.candidate && e.candidate.candidate) r(true); };
        setTimeout(() => r(false), 9000);
        pc.createDataChannel('x'); pc.createOffer().then(o => pc.setLocalDescription(o));
      });
      pc.close(); b.disabled = false;
      $('turnTxt').textContent = bien ? 'Funciona. El celular ya puede entrar desde cualquier red.' : 'El servidor no respondió con esos datos. Revísalos y guarda otra vez.';
    };
    window.addEventListener('beforeunload', e => { if (this.flujo) e.preventDefault(); });
    // Solo se conecta sin preguntar si el permiso ya fue dado antes.
    try { if ((await navigator.permissions.query({ name: 'loopback-network' })).state === 'granted') this.conectarAyudante(false); } catch (e) { if (leer('ayudante', false)) this.conectarAyudante(false); }
  },

  aviso(t) { $('pcAviso').hidden = !t; $('pcAviso').textContent = t || ''; },

  pintarCodigo() {
    const caja = $('teclas'); caja.replaceChildren(...this.codigo.split('').map(c => { const s = document.createElement('span'); s.textContent = c; return s; }));
    caja.setAttribute('aria-label', 'Código ' + verCodigo(this.codigo));
    const q = qrcode(0, 'M'); q.addData(location.origin + location.pathname + '#' + verCodigo(this.codigo)); q.make();
    const n = q.getModuleCount(); let d = '';
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (q.isDark(y, x)) d += 'M' + x + ' ' + y + 'h1v1h-1z';
    const ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg'), p = document.createElementNS(ns, 'path');
    svg.setAttribute('viewBox', '0 0 ' + n + ' ' + n); svg.setAttribute('shape-rendering', 'crispEdges'); p.setAttribute('d', d); p.setAttribute('fill', '#10243a');
    svg.append(p); $('qr').replaceChildren(svg);
  },
  ocultar(si) { this.oculto = si; $('tarjeta').hidden = si; $('tapado').hidden = !si; $('bVer').textContent = si ? 'Mostrar código' : 'Ocultar código'; },
  async cambiarCodigo() {
    if ($('bNuevo').dataset.seguro !== '1') {
      $('bNuevo').dataset.seguro = '1'; $('bNuevo').textContent = 'Sí, cambiar y desvincular los celulares';
      setTimeout(() => { $('bNuevo').dataset.seguro = ''; $('bNuevo').textContent = 'Cambiar código'; }, 5000);
      return;
    }
    $('bNuevo').dataset.seguro = ''; $('bNuevo').textContent = 'Cambiar código';
    guardar('codigo', this.codigo = crearCodigo());
    this.pintarCodigo(); this.ocultar(false);
    for (const c of [...this.celulares.values()]) this.quitar(c, true);
    if (this.flujo) this.escuchar();
  },

  /* ----- Ayudante ----- */
  conectarAyudante(aviso) {
    if (this.ws) return;
    if (aviso) { $('bAyuda').disabled = true; $('bAyuda').textContent = 'Buscando…'; $('p1falta').hidden = true; }
    let ws;
    try { ws = this.ws = new WebSocket(AYUDANTE); } catch (e) { this.ws = null; return; }
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.t === 'hola') {
        this.info = m; guardar('ayudante', true); this.pintarAyudante(true); this.pintarAfuera();
        this.orden(['afuera', leer('afuera', false)]);
        if (this.flujo) { this.elegirPantalla(); this.orden(['activo', true]); }
        this.contar();
      } else if (m.t === 'puente') {
        this.puente = m.puerto ? m : null;
        if (!m.puerto && this.flujo) this.aviso('Cierra la ventana negra “Control remoto” de la versión anterior: ocupa el puente que usa el celular. Después deja de compartir y comparte otra vez.');
      } else if (m.t === 'red') {   // cambió de Wi-Fi: dar la dirección nueva y volver a anunciarse
        if (this.info) this.info.ips = m.ips;
        this.entrada = null;
        if (this.flujo) this.escuchar();
      } else if (m.t === 'afuera') { this.entrada = m.ip ? m : null; this.pintarAfuera(m);
      } else if (m.t === 'cur') for (const c of this.celulares.values()) if (c.mov && c.mov.readyState === 'open') c.mov.send(e.data);
    };
    ws.onclose = () => {
      const estaba = !!this.info; this.ws = null; this.info = null; this.puente = this.entrada = null; this.pintarAfuera();
      this.pintarAyudante(false, aviso && !estaba); this.contar();
      if (estaba) { clearTimeout(this.vuelve); this.vuelve = setTimeout(() => this.conectarAyudante(false), 4000); }
    };
  },
  pintarAyudante(si, falta) {
    $('p1').classList.toggle('hecho', si);
    $('p1txt').textContent = si ? 'Listo. El celular puede mover el mouse y escribir.' : 'Conecta la página con el ayudante de este computador.';
    $('bAyuda').hidden = si; $('bAyuda').disabled = false; $('bAyuda').textContent = 'Activar'; $('bApagar').hidden = !si;
    $('p1falta').hidden = !falta;
  },
  pintarAfuera(m) {
    const si = leer('afuera', false);
    $('afuera').checked = si;
    $('afueraTxt').textContent = !si ? 'Abre una entrada en tu router, con clave, solo mientras compartes.'
      : !this.info ? 'Falta activar el paso 1.' : !this.flujo ? 'Se abrirá cuando compartas la pantalla.' : !m ? 'Pidiendo la entrada al router…'
      : m.ip ? 'Entrada abierta. Prueba a entrar con datos móviles o desde otro Wi-Fi.'
      : m.error === 'compartida' ? 'El proveedor de internet de este lugar no permite entradas. Se intentará la conexión directa.'
      : 'El router de este lugar no permite abrir la entrada (función UPnP). Se intentará la conexión directa.';
  },
  orden(o) { if (this.info) this.ws.send(typeof o === 'string' ? o : JSON.stringify(o)); },
  elegirPantalla() {
    const ps = this.info ? this.info.pantallas : [], s = this.flujo.getVideoTracks()[0].getSettings();
    $('cualPantalla').hidden = ps.length < 2;
    $('selPantalla').replaceChildren(...ps.map((p, i) => new Option((i + 1) + ' (' + p[2] + '×' + p[3] + ')', i)));
    const i = Math.max(0, ps.findIndex(p => p[2] === s.width && p[3] === s.height));
    $('selPantalla').value = i; if (ps.length) this.orden(['pantalla', i]);
  },

  /* ----- Pantalla ----- */
  async compartir() {
    this.aviso('');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) return this.aviso('Este navegador no puede compartir la pantalla. Abre la página en Chrome o Edge en el computador.');
    let flujo;
    try {
      flujo = await navigator.mediaDevices.getDisplayMedia({
        video: { displaySurface: 'monitor', frameRate: { ideal: 60, max: 60 } }, audio: false,
        monitorTypeSurfaces: 'include', selfBrowserSurface: 'exclude', surfaceSwitching: 'exclude'
      });
    } catch (e) {
      if (e.name !== 'NotAllowedError') this.aviso('El navegador no pudo capturar la pantalla. Cierra otros programas que la estén grabando y prueba otra vez.');
      return;
    }
    const pista = flujo.getVideoTracks()[0];
    if (pista.getSettings().displaySurface && pista.getSettings().displaySurface !== 'monitor') {
      flujo.getTracks().forEach(t => t.stop());
      return this.aviso('Elegiste una ventana o una pestaña. Pulsa Compartir pantalla otra vez y elige “Pantalla completa”, para que el mouse coincida.');
    }
    this.flujo = flujo; pista.onended = () => this.parar();
    $('p2').classList.add('hecho'); $('bCompartir').hidden = true; $('bParar').hidden = false;
    $('p2txt').textContent = 'Compartiendo. Deja esta página abierta; puedes minimizarla.';
    if (this.info) { this.elegirPantalla(); this.orden(['activo', true]); }
    this.pintarAfuera(); this.escuchar();
  },
  parar() {
    if (!this.flujo) return;
    this.flujo.getTracks().forEach(t => t.stop()); this.flujo = null;
    for (const c of [...this.celulares.values()]) this.quitar(c, true);
    if (this.buzon) { this.buzon.cerrar(); this.buzon = null; }
    this.orden(['activo', false]); this.entrada = null; this.pintarAfuera();
    $('p2').classList.remove('hecho'); $('bCompartir').hidden = false; $('bParar').hidden = true; $('cualPantalla').hidden = true;
    $('p2txt').textContent = 'Elige “Pantalla completa” en la ventana que abre el navegador.';
  },
  async escuchar() {
    if (this.buzon) this.buzon.cerrar();
    const turno = this.turno = {}, llave = await abrirCodigo(this.codigo);
    if (turno !== this.turno || !this.flujo) return;
    this.buzon = new Buzon(llave, 'pc', m => this.mensaje(m));
    setTimeout(() => { if (turno === this.turno && this.buzon && !this.buzon.listo) this.aviso('No hay conexión con los servicios que juntan los aparatos. Revisa el internet de este computador.'); }, 12000);
    this.buzon.alAbrir = () => { if ($('pcAviso').textContent.startsWith('No hay conexión')) this.aviso(''); };
  },
  get nombre() { return this.info ? this.info.nombre : 'Mi computador'; },
  get hielo() {
    const t = leer('turn', {}), d = servidorPuente(t.urls);
    return d && t.username && t.credential ? STUN.concat({ urls: ['turn:' + d, 'turn:' + d + '?transport=tcp'], username: t.username, credential: t.credential }) : STUN;
  },

  /* El celular puede entrar por el puente del ayudante, dentro de este mismo computador. */
  get hieloCelular() {
    const p = this.puente;
    if (!p || !this.info) return this.hielo;
    const sitios = this.info.ips.slice(0, 3).map(ip => ip + ':' + p.puerto);
    if (this.entrada) sitios.push(this.entrada.ip + ':' + this.entrada.puerto);
    return this.hielo.concat({ urls: sitios.map(d => 'turn:' + d + '?transport=tcp'), username: p.usuario, credential: p.clave });
  },

  mensaje(m) {
    if (m.t === 'ping') return this.buzon.enviar(m.de, { t: 'pong', nombre: this.nombre });
    if (m.t === 'hola') return this.recibirCelular(m);
    const c = this.celulares.get(m.de);
    if (!c) return;
    if (m.t === 'respuesta') this.responder(c, m.sdp);
    else if (m.t === 'ruta') { if (c.pc.remoteDescription) c.pc.addIceCandidate(m.c).catch(() => {}); else c.rutas.push(m.c); }
    else if (m.t === 'adios') this.quitar(c);
  },
  async recibirCelular(m) {
    if (this.celulares.has(m.de)) return;
    if (this.celulares.size >= 4) { const v = [...this.celulares.values()].find(c => !c.dentro); if (!v) return; this.quitar(v); }
    const pc = new RTCPeerConnection({ iceServers: this.hielo, bundlePolicy: 'max-bundle' });
    const c = { id: m.de, nombre: String(m.nombre || 'Celular').slice(0, 30), pc, rutas: [], ultimo: 0, dentro: false };
    this.celulares.set(c.id, c);
    c.caduca = setTimeout(() => { if (!c.dentro) this.quitar(c); }, 30000);
    c.pista = this.flujo.getVideoTracks()[0].clone();
    const tr = pc.addTransceiver(c.pista, { direction: 'sendonly', sendEncodings: [{ maxBitrate: 8e6, priority: 'high', networkPriority: 'high' }] });
    c.envio = tr.sender;
    try {   // H.264 lo procesan los chips del computador y del iPhone: menos espera y menos batería
      const orden = m.simple ? ['video/VP8'] : ['video/H264', 'video/VP9', 'video/VP8'];
      const todos = RTCRtpSender.getCapabilities('video').codecs, extra = todos.filter(x => /rtx|red|ulpfec/i.test(x.mimeType));
      const lista = orden.flatMap(t => todos.filter(x => x.mimeType === t));
      if (lista.length) tr.setCodecPreferences(lista.concat(extra));
    } catch (e) {}
    c.ctl = pc.createDataChannel('ctl', { negotiated: true, id: 0 });
    c.mov = pc.createDataChannel('mov', { negotiated: true, id: 1, ordered: false, maxRetransmits: 0 });
    c.ctl.onmessage = c.mov.onmessage = e => this.delCelular(c, e.data);
    c.ctl.onopen = () => { c.dentro = true; this.pintarCelulares(); this.contar(); if (!this.oculto) this.ocultar(true); };
    c.ctl.onclose = () => this.quitar(c);
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') this.quitar(c); };
    pc.onicecandidate = e => { if (e.candidate && e.candidate.candidate) for (const r of this.rutasPropias(e.candidate)) this.buzon && this.buzon.enviar(c.id, { t: 'ruta', c: r }); };
    await pc.setLocalDescription(await pc.createOffer());
    this.buzon.enviar(c.id, { t: 'oferta', sdp: pc.localDescription.sdp, hielo: this.hieloCelular, puente: !!this.puente, afuera: !!this.entrada, ayudante: !!this.info });
  },
  /* El navegador esconde la dirección local tras un nombre ".local" que algunos routers no resuelven.
     El ayudante sí la conoce: se ofrece también, para que en la misma casa la conexión sea directa. */
  rutasPropias(cand) {
    const c = cand.toJSON(), p = c.candidate.split(' ');
    if (!this.info || p[7] !== 'host' || !p[4].endsWith('.local') || p[2].toLowerCase() !== 'udp') return [c];
    return [c].concat(this.info.ips.map((ip, i) => { const q = p.slice(); q[0] = 'candidate:9' + i + p[0].slice(10); q[4] = ip; return { ...c, candidate: q.join(' ') }; }));
  },
  async responder(c, sdp) {
    if (c.pc.signalingState !== 'have-local-offer') return;
    // Empezar con buena calidad en vez de arrancar borroso e ir subiendo.
    const lineas = sdp.split('\r\n'), video = (lineas.find(l => l.startsWith('m=video')) || '').split(' ')[3];
    let puesto = false;
    const nuevo = lineas.map(l => { if (l.startsWith('a=fmtp:' + video + ' ')) { puesto = true; return l + ';x-google-start-bitrate=4000'; } return l; });
    if (!puesto) { const i = nuevo.findIndex(l => l.startsWith('a=rtpmap:' + video + ' ')); if (i > 0) nuevo.splice(i + 1, 0, 'a=fmtp:' + video + ' x-google-start-bitrate=4000'); }
    await c.pc.setRemoteDescription({ type: 'answer', sdp: nuevo.join('\r\n') });
    c.rutas.splice(0).forEach(r => c.pc.addIceCandidate(r).catch(() => {}));
    this.calidad(c, 'auto');
  },
  calidad(c, cual) {
    const Q = { auto: ['motion', 8e6, 60, 1920], nitida: ['detail', 14e6, 30, 2560], fluida: ['motion', 8e6, 60, 1280], datos: ['motion', 1.2e6, 20, 1280] }[cual];
    if (!Q) return;
    c.pista.contentHint = Q[0];
    const p = c.envio.getParameters(); if (!p.encodings || !p.encodings.length) return;
    const ancho = c.pista.getSettings().width || 1920;
    Object.assign(p.encodings[0], { maxBitrate: Q[1], maxFramerate: Q[2], scaleResolutionDownBy: Math.max(1, ancho / Q[3]) });
    p.degradationPreference = cual === 'nitida' ? 'maintain-resolution' : 'maintain-framerate';
    c.envio.setParameters(p).catch(() => {});
  },
  delCelular(c, d) {
    if (typeof d !== 'string' || d.length > 3000) return;
    let m; try { m = JSON.parse(d); } catch (e) { return; }
    if (Array.isArray(m)) {
      if (m[0] === 'm') { if (m[1] <= c.ultimo) return; c.ultimo = m[1]; this.orden(['m', m[2], m[3]]); }     // posiciones viejas no sirven
      else if (m[0] === 'd' || m[0] === 'u') { c.ultimo = Math.max(c.ultimo, m[4] || 0); this.orden(['' + m[0], m[1], m[2], m[3]]); }
      else if (m[0] === 's' || m[0] === 't' || m[0] === 'k') this.orden(d);
    } else if (m.t === 'ping') { c.ctl.send(JSON.stringify({ t: 'pong', n: m.n, enc: c.codifica || 0 })); this.medir(c); }
    else if (m.t === 'calidad') this.calidad(c, m.q);
  },
  async medir(c) {
    for (const s of (await c.pc.getStats()).values()) if (s.type === 'outbound-rtp' && s.framesEncoded) {
      const a = c.antes || { f: 0, e: 0, p: 0, d: 0 }, f = s.framesEncoded - a.f, q = (s.packetsSent || 0) - a.p;
      if (f > 0) c.codifica = 1000 * ((s.totalEncodeTime - a.e) / f + (q > 0 ? ((s.totalPacketSendDelay || 0) - a.d) / q : 0));
      c.antes = { f: s.framesEncoded, e: s.totalEncodeTime, p: s.packetsSent || 0, d: s.totalPacketSendDelay || 0 };
    }
  },
  contar() {   // contarle al celular con quién habla
    if (!this.flujo) return;
    const s = this.flujo.getVideoTracks()[0].getSettings(), p = this.info && (this.info.pantallas[+$('selPantalla').value || 0]);
    const d = JSON.stringify({ t: 'info', nombre: this.nombre, control: !!this.info, w: p ? p[2] : s.width, h: p ? p[3] : s.height });
    for (const c of this.celulares.values()) if (c.ctl.readyState === 'open') c.ctl.send(d);
  },
  quitar(c, avisar) {
    if (this.celulares.get(c.id) !== c) return;
    this.celulares.delete(c.id); clearTimeout(c.caduca);
    if (avisar) { try { c.ctl.send('{"t":"adios"}'); } catch (e) {} }
    if (c.dentro) this.orden(['soltar']);
    setTimeout(() => { c.pc.close(); c.pista.stop(); }, avisar ? 200 : 0);
    this.pintarCelulares();
  },
  pintarCelulares() {
    const dentro = [...this.celulares.values()].filter(c => c.dentro);
    $('p3').classList.toggle('hecho', dentro.length > 0);
    $('p3txt').textContent = dentro.length ? 'Este computador se está manejando desde:' : 'Escanea el código con la cámara. Solo hace falta la primera vez.';
    $('listaCel').replaceChildren(...dentro.map(c => {
      const li = document.createElement('li'), s = document.createElement('span'), k = document.createElement('small'), b = document.createElement('button');
      s.textContent = c.nombre; k.textContent = 'Conectado'; s.append(k);
      b.className = 'enlace'; b.textContent = 'Desconectar'; b.onclick = () => this.quitar(c, true);
      li.append(s, b); return li;
    }));
  }
};

/* Resume qué clase de rutas ofreció cada aparato, sin mostrar direcciones completas. */
function claseRuta(c) {
  const p = c.split(' '), a = p[4] || '';
  if (p[7] === 'relay') return 'puente';
  if (p[7] === 'srflx' || p[7] === 'prflx') return a.includes(':') ? 'internet v6' : 'internet';
  if (a.endsWith('.local')) return 'oculta';
  if (a.startsWith('100.')) return 'Tailscale';
  return a.includes(':') ? 'v6' : 'casa ' + a.split('.').slice(0, 3).join('.');
}

/* ==================== Celular: entrada ==================== */
const nombreAparato = () => /iPhone/.test(navigator.userAgent) ? 'iPhone' : /iPad/.test(navigator.userAgent) ? 'iPad' : /Android/.test(navigator.userAgent) ? 'Android' : 'Otro computador';
const Cel = {
  iniciar() {
    $('codigo').oninput = e => { e.target.value = verCodigo(limpiarCodigo(e.target.value)); };
    $('codigo').onkeydown = e => { if (e.key === 'Enter') this.conectar(); };
    $('bConectar').onclick = () => this.conectar();
    this.pintar();
    const c = limpiarCodigo(decodeURIComponent(location.hash.slice(1)));
    if (c.length === 12) { $('codigo').value = verCodigo(c); Visor.abrir(c); }
  },
  conectar() {
    const c = limpiarCodigo($('codigo').value);
    if (c.length < 12) return this.aviso('El código tiene 12 letras y números. Míralo en la página abierta en el computador.');
    this.aviso(''); Visor.abrir(c);
  },
  aviso(t) { $('celAviso').hidden = !t; $('celAviso').textContent = t || ''; },
  pintar() {
    const lista = leer('equipos', []);
    $('lblCodigo').textContent = lista.length ? 'Conectar otro computador' : 'Código que muestra el computador';
    $('guardados').replaceChildren(...lista.map(q => {
      const li = document.createElement('li'), a = document.createElement('button'), n = document.createElement('b'), s = document.createElement('small'), x = document.createElement('button');
      a.className = 'abrir'; n.textContent = q.nombre; s.textContent = 'Buscando…'; a.append(n, s); a.onclick = () => Visor.abrir(q.codigo);
      x.className = 'quitar'; x.textContent = 'Quitar'; x.setAttribute('aria-label', 'Quitar ' + q.nombre);
      x.onclick = () => { guardar('equipos', leer('equipos', []).filter(o => o.codigo !== q.codigo)); if (location.hash) history.replaceState(null, '', location.pathname); this.pintar(); };
      li.append(a, x); this.mirar(q, s); return li;
    }));
  },
  async mirar(q, s) {   // ¿está compartiendo ahora?
    const b = new Buzon(await abrirCodigo(q.codigo), azar(8), m => { if (m.t === 'pong') { s.textContent = 'Listo para conectar'; s.className = 'si'; b.cerrar(); } });
    b.alAbrir = () => b.enviar('pc', { t: 'ping' });
    setTimeout(() => { if (!s.className) { s.textContent = 'No está compartiendo'; b.cerrar(); } }, 9000);
  },
  recordar(codigo, nombre) {
    guardar('equipos', [{ codigo, nombre }].concat(leer('equipos', []).filter(o => o.codigo !== codigo)).slice(0, 6));
    history.replaceState(null, '', '#' + verCodigo(codigo));   // así el ícono de la pantalla de inicio entra directo
  }
};

/* ==================== Celular: pantalla del computador ==================== */
const video = $('video'), escena = $('escena'), puntero = $('puntero');
const CFG = Object.assign({ calidad: 'auto', modo: 'raton', vel: 1.6, rueda: 3, inv: false, botones: true }, leer('ajustes', {}));

const Visor = {
  codigo: null, buzon: null, pc: null, ctl: null, mov: null, vivo: false, info: null, seq: 0, cur: { x: .5, y: .5 },
  Z: 1, tx: 0, ty: 0, caja: { x: 0, y: 0, w: 1, h: 1 },

  async abrir(codigo) {
    this.codigo = codigo; this.simple = false; this.fallas = 0;
    $('cel').hidden = $('pc').hidden = true; $('visor').hidden = false;
    document.documentElement.style.background = '#000';
    this.medidas(); this.conectar();
  },
  cerrar() {
    this.soltar(true); this.codigo = null; clearTimeout(this.otra);
    $('visor').hidden = true; $('cel').hidden = false; document.documentElement.style.background = '';
    kb.blur(); panel(null); Cel.pintar();
  },
  soltar(avisar) {
    this.vivo = false; this.intento = {}; clearInterval(this.pulso); clearInterval(this.busca);
    if (avisar && this.buzon) this.buzon.enviar('pc', { t: 'adios' });
    const b = this.buzon, p = this.pc; this.buzon = this.pc = this.ctl = this.mov = null;
    setTimeout(() => { if (b) b.cerrar(); }, avisar ? 400 : 0);
    if (p) { p.onconnectionstatechange = null; p.close(); }
    puntero.toggleAttribute('hidden', true); $('lat').textContent = '–'; $('lat').className = '';
  },
  estado(t, boton) { $('estado').textContent = t || ''; $('bReintentar').hidden = !boton; },

  async conectar() {
    clearTimeout(this.otra); this.soltar(); this.estado(this.fallas ? $('estado').textContent : 'Conectando con el computador…', this.fallas > 2);
    const intento = this.intento, llave = await abrirCodigo(this.codigo);
    if (intento !== this.intento) return;
    const yo = azar(8), rutas = [];
    let oferta = false;
    const d = this.diag = { pc: new Set(), cel: new Set(), ayudante: false };
    const inicio = Date.now();
    const b = this.buzon = new Buzon(llave, yo, async m => {
      if (intento !== this.intento) return;
      if (m.t === 'oferta' && !oferta) {
        oferta = true; d.ayudante = !!m.ayudante; d.puente = !!m.puente; d.afuera = !!m.afuera; clearInterval(this.busca); if (!this.fallas) this.estado('Abriendo la pantalla…');
        const pc = this.pc = new RTCPeerConnection({ iceServers: m.hielo || STUN, bundlePolicy: 'max-bundle' });
        this.ctl = pc.createDataChannel('ctl', { negotiated: true, id: 0 });
        this.mov = pc.createDataChannel('mov', { negotiated: true, id: 1, ordered: false, maxRetransmits: 0 });
        this.ctl.onopen = () => this.entrar(intento);
        this.ctl.onclose = () => { if (intento === this.intento) this.caida(); };
        this.ctl.onmessage = this.mov.onmessage = e => this.recibir(JSON.parse(e.data));
        pc.ontrack = e => {
          try { e.receiver.jitterBufferTarget = 0; } catch (x) {}
          if ('playoutDelayHint' in e.receiver) e.receiver.playoutDelayHint = 0;
          video.srcObject = new MediaStream([e.track]); video.play().catch(() => {});
        };
        pc.onicecandidate = e => { if (e.candidate && e.candidate.candidate) { d.cel.add(claseRuta(e.candidate.candidate)); b.enviar('pc', { t: 'ruta', c: e.candidate.toJSON() }); } };
        pc.onconnectionstatechange = () => {
          if (intento !== this.intento) return;
          if (pc.connectionState === 'failed') { if (this.vivo) this.caida(); else this.sinRuta(); }
        };
        await pc.setRemoteDescription({ type: 'offer', sdp: m.sdp });
        await pc.setLocalDescription(await pc.createAnswer());
        b.enviar('pc', { t: 'respuesta', sdp: pc.localDescription.sdp });
        rutas.splice(0).forEach(c => pc.addIceCandidate(c).catch(() => {}));
        setTimeout(() => { if (intento === this.intento && !this.vivo) this.sinRuta(); }, 16000);
      } else if (m.t === 'ruta') {
        d.pc.add(claseRuta(m.c.candidate));
        if (this.pc && this.pc.remoteDescription) this.pc.addIceCandidate(m.c).catch(() => {}); else rutas.push(m.c);
      }
    });
    const saludar = () => {
      if (oferta) return;
      b.enviar('pc', { t: 'hola', nombre: nombreAparato(), simple: this.simple });
      if (Date.now() - inicio > 11000) this.estado(b.listo ? 'El computador no está compartiendo. Abre la página allá y pulsa Compartir pantalla. Entro solo cuando esté listo.' : 'No hay internet en este celular.', false);
    };
    b.alAbrir = saludar; this.busca = setInterval(saludar, 3000);
  },
  sinRuta() {
    const d = this.diag, l = s => [...s].join(', ') || 'ninguna';
    this.soltar(true); this.fallas++;
    clearTimeout(this.otra); this.otra = setTimeout(() => this.codigo && this.conectar(), this.fallas < 3 ? 800 : 8000);
    if (this.fallas < 3) return this.estado('Buscando otro camino hacia el computador…');
    this.estado((d.ayudante ? (d.afuera ? 'Todavía no hay camino hacia el computador desde esta red.' : 'Desde esta red falta una entrada. En la página del computador marca “Entrar desde otros lugares”.') : 'Al computador le falta pulsar Activar (paso 1).') + ' Sigo intentando.'
      + '\n\nDetalle: ayudante ' + (d.ayudante ? 'sí' : 'no') + ', puente ' + (d.puente ? 'sí' : 'no') + ', entrada ' + (d.afuera ? 'sí' : 'no') + '. Computador: ' + l(d.pc) + '. Celular: ' + l(d.cel) + '.', true);
  },
  caida() { if (!this.codigo) return; this.soltar(); this.estado('Se cortó la conexión. Volviendo a entrar…'); clearTimeout(this.otra); this.otra = setTimeout(() => this.codigo && this.conectar(), 1200); },

  entrar(intento) {
    this.vivo = true; this.fallas = 0; this.estado(''); this.ultimoPong = performance.now(); this.st = null; this.ida = 0;
    this.decir({ t: 'calidad', q: CFG.calidad });
    const cuando = performance.now();
    this.pulso = setInterval(() => {
      if (intento !== this.intento) return;
      if (performance.now() - this.ultimoPong > 6000) return this.caida();
      this.decir({ t: 'ping', n: performance.now() });
      // Si en 7 s no aparece imagen, el formato de video no le sirvió a este celular: se pide el más compatible.
      if (!this.simple && !(this.st && this.st.f) && performance.now() - cuando > 7000) { this.simple = true; this.caida(); }
    }, 1000);
    ayuda();
    if (navigator.wakeLock) navigator.wakeLock.request('screen').catch(() => {});
  },
  decir(o) { if (this.ctl && this.ctl.readyState === 'open') this.ctl.send(JSON.stringify(o)); },
  recibir(m) {
    if (m.t === 'pong') { this.ultimoPong = performance.now(); const v = performance.now() - m.n; this.ida = this.ida ? this.ida * .6 + v * .4 : v; this.medir(m.enc); }
    else if (m.t === 'cur') { if (performance.now() - (this.movi || 0) > 350) { this.cur = { x: m.x, y: m.y }; this.pintarPuntero(); this.seguir(); } }
    else if (m.t === 'info') {
      this.info = m; puntero.toggleAttribute('hidden', !m.control); Cel.recordar(this.codigo, m.nombre); this.medidas();
      if (!m.control) ayuda('Solo puedes ver la pantalla. Para mover el mouse, pulsa Activar en la página del computador.');
    } else if (m.t === 'adios') { this.soltar(); this.estado('El computador dejó de compartir.', true); }
  },
  async medir(enc) {
    if (!this.pc) return;
    let espera = 0, tipo = '';
    const st = await this.pc.getStats(), todo = [...st.values()];
    const r = todo.find(s => s.type === 'inbound-rtp' && s.kind === 'video');
    if (r && r.framesDecoded) {
      const a = this.st || { j: 0, n: 0, d: 0, f: 0 }, n = r.jitterBufferEmittedCount - a.n, f = r.framesDecoded - a.f;
      if (n > 0 && f > 0) this.espera = 1000 * ((r.jitterBufferDelay - a.j) / n + ((r.totalDecodeTime || 0) - a.d) / f);
      this.st = { j: r.jitterBufferDelay, n: r.jitterBufferEmittedCount, d: r.totalDecodeTime || 0, f: r.framesDecoded };
      espera = this.espera || 0;
    }
    const par = todo.find(s => s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded');
    if (par) { const l = st.get(par.localCandidateId), e = st.get(par.remoteCandidateId); const t = [l && l.candidateType, e && e.candidateType]; tipo = t.includes('relay') ? 'por el puente de tu computador' : t.includes('srflx') ? 'directa por internet' : 'directa'; }
    const ms = Math.round(this.ida / 2 + espera + (enc || 0) + 1000 / ((r && r.framesPerSecond) || 60));
    $('lat').textContent = ms + ' ms'; $('lat').className = ms < 90 ? 'bien' : ms < 220 ? 'medio' : 'mal';
    $('aInfo').textContent = 'Conexión ' + tipo + '. Ida y vuelta ' + Math.round(this.ida) + ' ms. Imagen ' + video.videoWidth + '×' + video.videoHeight + (r && r.framesPerSecond ? ' a ' + Math.round(r.framesPerSecond) + ' cuadros.' : '.');
  },

  /* ----- Vista y zoom ----- */
  medidas() {
    const W = escena.clientWidth, H = escena.clientHeight, vw = video.videoWidth || 16, vh = video.videoHeight || 9, k = Math.min(W / vw, H / vh);
    this.caja = { w: vw * k, h: vh * k, x: (W - vw * k) / 2, y: (H - vh * k) / 2 };
    video.style.width = this.caja.w + 'px'; video.style.height = this.caja.h + 'px';
    this.vista();
  },
  vista() {
    const W = escena.clientWidth, H = escena.clientHeight, c = this.caja;
    // Sin dejar huecos: si la imagen es más grande que el espacio, sus bordes no entran; si es más pequeña, queda centrada.
    const ajustar = (t, lado, pos, tam) => { const g = tam * this.Z; return g <= lado ? (lado - g) / 2 - pos * this.Z : Math.min(-pos * this.Z, Math.max(lado - g - pos * this.Z, t)); };
    this.tx = ajustar(this.tx, W, c.x, c.w); this.ty = ajustar(this.ty, H, c.y, c.h);
    video.style.transform = 'translate(' + (this.tx + c.x * this.Z) + 'px,' + (this.ty + c.y * this.Z) + 'px) scale(' + this.Z + ')';
    $('zTxt').textContent = this.Z < 1.05 ? '1x' : this.Z.toFixed(1) + 'x'; $('bZoom').classList.toggle('on', this.Z > 1.05);
    this.pintarPuntero();
  },
  enPantalla() { const c = this.caja; return { x: this.tx + (c.x + this.cur.x * c.w) * this.Z, y: this.ty + (c.y + this.cur.y * c.h) * this.Z }; },
  pintarPuntero() { const p = this.enPantalla(); puntero.style.transform = 'translate(' + p.x + 'px,' + p.y + 'px)'; },
  seguir() {   // con zoom, la vista acompaña al mouse
    if (this.Z < 1.05 || G.pellizco) return;
    const W = escena.clientWidth, H = escena.clientHeight, p = this.enPantalla(), mx = W * .22, my = H * .22;
    if (p.x < mx) this.tx += mx - p.x; else if (p.x > W - mx) this.tx -= p.x - (W - mx);
    if (p.y < my) this.ty += my - p.y; else if (p.y > H - my) this.ty -= p.y - (H - my);
    this.vista();
  },
  zoom(z, cx, cy) {
    z = Math.min(6, Math.max(1, z)); if (z < 1.05) z = 1;
    const px = (cx - this.tx) / this.Z, py = (cy - this.ty) / this.Z;
    this.Z = z; this.tx = cx - px * z; this.ty = cy - py * z; this.vista();
  },

  /* ----- Mouse: el puntero se mueve aquí al instante y el computador lo alcanza ----- */
  poner(x, y) {
    this.cur = { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) }; this.movi = performance.now();
    this.pintarPuntero(); this.seguir();
    if (!this.cuadro) this.cuadro = requestAnimationFrame(() => { this.cuadro = 0; this.mandarPos(); });
  },
  mandarPos() { if (this.mov && this.mov.readyState === 'open') this.mov.send(JSON.stringify(['m', ++this.seq, +this.cur.x.toFixed(5), +this.cur.y.toFixed(5)])); },
  boton(que, b) { this.movi = performance.now(); this.decir([que, b, +this.cur.x.toFixed(5), +this.cur.y.toFixed(5), ++this.seq]); },
  clic(b) { this.boton('d', b); this.boton('u', b); },
  rueda(dx, dy) { const s = CFG.inv ? -1 : 1; this.decir(['s', +(dx * s).toFixed(2), +(dy * s).toFixed(2)]); }
};
video.addEventListener('resize', () => Visor.medidas());
video.addEventListener('loadedmetadata', () => Visor.medidas());

/* ----- Gestos sobre la pantalla ----- */
const G = { max: 0 };
const punto = t => { const r = escena.getBoundingClientRect(); return { x: t.clientX - r.left, y: t.clientY - r.top }; };
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const medio = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const vibra = () => { try { navigator.vibrate && navigator.vibrate(20); } catch (e) {} };
function irA(p) { const c = Visor.caja; Visor.poner(((p.x - Visor.tx) / Visor.Z - c.x) / c.w, ((p.y - Visor.ty) / Visor.Z - c.y) / c.h); }

escena.addEventListener('touchstart', e => {
  if (e.target.id === 'bReintentar') return;
  e.preventDefault(); ayuda('');
  const t = e.targetTouches;   // solo dedos sobre la pantalla: así se puede mantener "Clic izq." con otro dedo
  if (t.length === 1) {
    const p = punto(t[0]);
    Object.assign(G, { inicio: p, ultimo: p, t0: Date.now(), movido: false, max: 1, dos: null, arrastra: false });
    clearTimeout(G.largo);
    G.largo = setTimeout(() => { if (G.max > 1 || G.movido || !G.inicio) return; if (CFG.modo === 'toque') irA(G.inicio); G.arrastra = true; vibra(); Visor.boton('d', 'left'); }, 480);
  } else if (t.length === 2 && !G.arrastra) {
    clearTimeout(G.largo); G.max = 2;
    const a = punto(t[0]), b = punto(t[1]), m = medio(a, b);
    G.dos = { que: null, d0: dist(a, b), m0: m, ult: m, Z0: Visor.Z, px: (m.x - Visor.tx) / Visor.Z, py: (m.y - Visor.ty) / Visor.Z };
  }
}, { passive: false });

escena.addEventListener('touchmove', e => {
  e.preventDefault();
  const t = e.targetTouches;
  if (G.dos) {
    if (t.length < 2) return;
    const a = punto(t[0]), b = punto(t[1]), d = dist(a, b), m = medio(a, b), D = G.dos;
    if (!D.que) { if (Math.abs(d - D.d0) > 22) { D.que = 'zoom'; G.pellizco = true; } else if (dist(m, D.m0) > 9) D.que = 'rueda'; }
    if (D.que === 'zoom') {
      Visor.Z = Math.min(6, Math.max(1, D.Z0 * d / D.d0)); Visor.tx = m.x - D.px * Visor.Z; Visor.ty = m.y - D.py * Visor.Z; Visor.vista();
    } else if (D.que === 'rueda') {
      G.rx = (G.rx || 0) + (m.x - D.ult.x); G.ry = (G.ry || 0) + (m.y - D.ult.y);
      const paso = 8, k = CFG.rueda / 3 * .25, nx = Math.trunc(G.rx / paso), ny = Math.trunc(G.ry / paso);
      if (nx || ny) { G.rx -= nx * paso; G.ry -= ny * paso; Visor.rueda(-nx * k, ny * k); }
    }
    D.ult = m; return;
  }
  if (!G.inicio || !t.length) return;
  const p = punto(t[0]), dx = p.x - G.ultimo.x, dy = p.y - G.ultimo.y;
  if (!G.movido && dist(p, G.inicio) > 7) { G.movido = true; if (!G.arrastra) clearTimeout(G.largo); }
  if (G.movido) {
    if (CFG.modo === 'toque') { if (G.arrastra) irA(p); else if (Visor.Z > 1.05) { Visor.tx += dx; Visor.ty += dy; Visor.vista(); } }
    else {
      const f = CFG.vel * (1 + Math.min(Math.hypot(dx, dy), 30) / 8) / (Visor.Z > 1.05 ? Math.sqrt(Visor.Z) : 1), i = Visor.info || { w: 1920, h: 1080 };
      Visor.poner(Visor.cur.x + dx * f / i.w, Visor.cur.y + dy * f / i.h);
    }
  }
  G.ultimo = p;
}, { passive: false });

function finToque(e) {
  if (e.target.id === 'bReintentar') return;
  e.preventDefault();
  if (e.targetTouches.length) return;
  clearTimeout(G.largo);
  const corto = Date.now() - G.t0 < 450, cancelado = e.type === 'touchcancel';
  if (G.arrastra) Visor.boton('u', 'left');
  else if (cancelado) { /* nada */ }
  else if (G.dos) { if (!G.dos.que && corto) { if (CFG.modo === 'toque') irA(G.dos.m0); Visor.clic('right'); } }
  else if (G.inicio && !G.movido) { if (CFG.modo === 'toque') irA(G.inicio); Visor.clic('left'); }
  if (Visor.Z < 1.05) { Visor.Z = 1; Visor.vista(); }
  G.inicio = G.dos = null; G.arrastra = G.pellizco = false; G.rx = G.ry = 0;
}
escena.addEventListener('touchend', finToque, { passive: false });
escena.addEventListener('touchcancel', finToque, { passive: false });

/* Desde otro computador, con mouse */
const dePunto = e => { if (e.pointerType !== 'mouse' || e.target.id === 'bReintentar') return false; irA(punto(e)); return true; };
const NB = ['left', 'middle', 'right'];
escena.addEventListener('pointermove', dePunto);
escena.addEventListener('pointerdown', e => { if (dePunto(e) && NB[e.button]) { escena.setPointerCapture(e.pointerId); Visor.boton('d', NB[e.button]); } });
escena.addEventListener('pointerup', e => { if (dePunto(e) && NB[e.button]) Visor.boton('u', NB[e.button]); });
escena.addEventListener('contextmenu', e => e.preventDefault());
escena.addEventListener('wheel', e => { e.preventDefault(); if (e.ctrlKey) { const p = punto(e); Visor.zoom(Visor.Z * (e.deltaY < 0 ? 1.15 : 1 / 1.15), p.x, p.y); } else Visor.rueda(0, e.deltaY > 0 ? -1 : 1); }, { passive: false });

/* ----- Botones de abajo ----- */
function pulsador(el, abajo, arriba) {
  let si = false;
  const a = e => { e.preventDefault(); if (si) return; si = true; el.classList.add('on'); vibra(); abajo(); };
  const b = e => { if (e.cancelable) e.preventDefault(); if (!si) return; si = false; el.classList.remove('on'); if (arriba) arriba(); };
  el.addEventListener('pointerdown', e => { el.setPointerCapture(e.pointerId); a(e); });
  el.addEventListener('pointerup', b); el.addEventListener('pointercancel', b);
  el.addEventListener('touchstart', e => e.preventDefault(), { passive: false });   // sin zoom ni menú del navegador
  el.addEventListener('click', e => { if (e.detail === 0) { abajo(); if (arriba) arriba(); } });   // teclado o lector de pantalla
}
[['mI', 'left'], ['mM', 'middle'], ['mD', 'right']].forEach(([id, b]) => pulsador($(id), () => Visor.boton('d', b), () => Visor.boton('u', b)));
[['mArr', 1], ['mAba', -1]].forEach(([id, s]) => {
  let t1, t2; const paso = () => Visor.rueda(0, s * Math.max(1, Math.round(CFG.rueda / 2)));
  pulsador($(id), () => { paso(); t1 = setTimeout(() => { t2 = setInterval(paso, 70); }, 350); }, () => { clearTimeout(t1); clearInterval(t2); });
});

/* ----- Teclado ----- */
const kb = $('kb'), BASE = '  '; let antes = BASE;
const limpiarKb = () => { kb.value = antes = BASE; };
kb.addEventListener('input', () => {
  const v = kb.value; let i = 0;
  while (i < antes.length && i < v.length && antes[i] === v[i]) i++;
  const borrar = antes.length - i, nuevo = v.slice(i);
  if (borrar) Visor.decir(['k', ['backspace'], borrar]);
  if (nuevo) Visor.decir(['t', nuevo]);
  antes = v;
  if (!v.startsWith(BASE) || v.length > 60) limpiarKb();
});
kb.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); Visor.decir(['k', ['enter']]); limpiarKb(); } });
kb.addEventListener('focus', () => { limpiarKb(); $('bTeclado').classList.add('on'); });
kb.addEventListener('blur', () => $('bTeclado').classList.remove('on'));
let teniaFoco = false;
$('bTeclado').addEventListener('pointerdown', () => { teniaFoco = document.activeElement === kb; });
$('bTeclado').onclick = () => { if (teniaFoco) kb.blur(); else { panel(null); kb.focus(); } };

/* ----- Barra, paneles y ajustes ----- */
function panel(id) {
  for (const [p, b] of [['panelTeclas', 'bTeclas'], ['panelAjustes', 'bAjustes']]) {
    const ver = p === id && $(p).hidden; $(p).hidden = !ver; $(b).classList.toggle('on', ver); $(b).setAttribute('aria-pressed', ver);
  }
  Visor.medidas();
}
$('bTeclas').onclick = () => panel('panelTeclas');
$('bAjustes').onclick = () => panel('panelAjustes');
$('bSalir').onclick = () => Visor.cerrar();
$('bReintentar').onclick = () => { Visor.fallas = 0; Visor.conectar(); };
window.addEventListener('online', () => { if (Visor.codigo && !Visor.vivo) { Visor.fallas = 0; Visor.conectar(); } });
$('bZoom').onclick = () => {   // 1x, 2x, 3x y vuelve, centrado en el mouse
  const p = Visor.enPantalla(), z = Visor.Z < 1.9 ? 2 : Visor.Z < 2.9 ? 3 : 1; Visor.zoom(z, p.x, p.y);
};
$('panelTeclas').addEventListener('click', e => { const k = e.target.dataset.k; if (k) { vibra(); Visor.decir(['k', k.split('+')]); } });
let tAyuda;
function ayuda(t) {
  if (t === undefined) t = leer('visto', 0) > 2 ? '' : CFG.modo === 'raton' ? 'Desliza para mover el mouse y toca para hacer clic. Con dos dedos subes o bajas; pellizca para acercar.' : 'Toca donde quieras hacer clic. Con dos dedos subes o bajas; pellizca para acercar.';
  clearTimeout(tAyuda); $('ayuda').textContent = t;
  if (t) { guardar('visto', leer('visto', 0) + 1); tAyuda = setTimeout(() => { $('ayuda').textContent = ''; }, 7000); }
}
function ajustes() {
  $('aCalidad').value = CFG.calidad; $('aModo').value = CFG.modo; $('aVel').value = CFG.vel; $('aRueda').value = CFG.rueda; $('aInv').checked = CFG.inv; $('aBot').checked = CFG.botones;
  $('raton').hidden = !CFG.botones;
}
for (const [id, k, f] of [['aCalidad', 'calidad'], ['aModo', 'modo'], ['aVel', 'vel', Number], ['aRueda', 'rueda', Number], ['aInv', 'inv'], ['aBot', 'botones']])
  $(id).addEventListener('input', e => {
    CFG[k] = e.target.type === 'checkbox' ? e.target.checked : f ? f(e.target.value) : e.target.value;
    guardar('ajustes', CFG); ajustes(); Visor.medidas(); if (k === 'calidad') Visor.decir({ t: 'calidad', q: CFG.calidad });
  });

/* El teclado del iPhone tapa la página: la vista se encoge para que la pantalla siga visible. */
function alto() {
  const v = window.visualViewport; if (!v) return;
  document.documentElement.style.setProperty('--alto', v.height + 'px'); $('visor').style.top = v.offsetTop + 'px'; Visor.medidas();
}
if (window.visualViewport) { visualViewport.addEventListener('resize', alto); visualViewport.addEventListener('scroll', alto); }
new ResizeObserver(() => { if (!$('visor').hidden) Visor.medidas(); }).observe(escena);
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !Visor.codigo) return;
  if (Visor.vivo) { Visor.decir({ t: 'ping', n: performance.now() }); const t = performance.now(); setTimeout(() => { if (Visor.vivo && Visor.ultimoPong < t) Visor.caida(); }, 1500); if (navigator.wakeLock) navigator.wakeLock.request('screen').catch(() => {}); }
});

/* ==================== Entrada ==================== */
function ir(rol) { guardar('rol', rol); history.replaceState(null, '', location.pathname); location.reload(); }
window.addEventListener('hashchange', () => location.reload());
document.querySelectorAll('[data-ir]').forEach(b => { b.onclick = () => ir(b.dataset.ir); });
ajustes();
const movil = /iPhone|iPad|Android|Mobile/.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.userAgent));
const rol = limpiarCodigo(decodeURIComponent(location.hash.slice(1))).length === 12 ? 'cel' : leer('rol', movil ? 'cel' : 'pc');
$(rol).hidden = false;
(rol === 'pc' ? PC : Cel).iniciar();
})();
