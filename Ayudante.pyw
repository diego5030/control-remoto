"""
Ayudante de Control remoto.

Mueve el mouse y escribe en este computador cuando lo pide la página de Control remoto.
No abre ninguna ventana. Para cerrarlo: botón "Apagar ayudante" en la página.

Seguridad:
  - Las órdenes solo se reciben en 127.0.0.1 y solo desde la página de abajo (el navegador no deja falsificar el origen).
  - Mientras se comparte la pantalla abre además un puente (TURN) en la red de la casa, puerto 8765, para que el
    celular llegue aunque el router o el firewall estorben. Pide una clave nueva cada vez y solo comunica con el
    navegador de este mismo computador; lo que pasa por él va cifrado.
  - Solo si se marca "Entrar desde otros lugares" en la página, pide al router (UPnP) una entrada hacia ese puente.
    La quita al dejar de compartir y, si el computador se apaga de golpe, el router la borra en una hora.
"""
import asyncio
import base64
import hashlib
import hmac
import importlib
import ipaddress
import json
import platform
import re
import secrets
import socket
import struct
import subprocess
import sys
import time
import urllib.parse
import urllib.request

VERSION = 3
PUERTO = 8766
PUERTO_PUENTE = 8765
ORIGENES = {"https://diego5030.github.io"}

ES_WINDOWS = platform.system() == "Windows"
ES_MAC = platform.system() == "Darwin"

# Coordenadas en píxeles reales aunque Windows tenga escala de 125 % o 150 %.
if ES_WINDOWS:
    import ctypes
    from ctypes import wintypes
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        ctypes.windll.user32.SetProcessDPIAware()


def instalar_si_falta(modulo):
    try:
        importlib.import_module(modulo)
    except ModuleNotFoundError:
        subprocess.run([sys.executable, "-m", "pip", "install", "--user", "--quiet", modulo],
                       creationflags=0x08000000 if ES_WINDOWS else 0, check=False)
        importlib.invalidate_caches()


instalar_si_falta("pynput")
from pynput.keyboard import Controller as Teclado, Key  # noqa: E402
from pynput.mouse import Button, Controller as Raton  # noqa: E402

raton = Raton()
teclado = Teclado()
BOTONES = {"left": Button.left, "right": Button.right, "middle": Button.middle}
TECLAS = {
    "enter": Key.enter, "esc": Key.esc, "tab": Key.tab, "backspace": Key.backspace, "delete": Key.delete,
    "space": Key.space, "up": Key.up, "down": Key.down, "left": Key.left, "right": Key.right,
    "home": Key.home, "end": Key.end, "pageup": Key.page_up, "pagedown": Key.page_down,
    "ctrl": Key.ctrl, "alt": Key.alt, "shift": Key.shift, "win": Key.cmd,
    "mod": Key.cmd if ES_MAC else Key.ctrl, "f4": Key.f4, "f5": Key.f5, "f11": Key.f11,
}


def pantallas():
    """Lista de pantallas: [izquierda, arriba, ancho, alto]; la principal va primero."""
    if ES_WINDOWS:
        lista = []
        tipo = ctypes.WINFUNCTYPE(ctypes.c_int, wintypes.HMONITOR, wintypes.HDC,
                                  ctypes.POINTER(wintypes.RECT), wintypes.LPARAM)

        def cada_una(_monitor, _dc, rect, _dato):
            r = rect.contents
            lista.append([r.left, r.top, r.right - r.left, r.bottom - r.top])
            return 1

        ctypes.windll.user32.EnumDisplayMonitors(None, None, tipo(cada_una), 0)
    else:
        instalar_si_falta("mss")
        import mss
        with mss.mss() as s:
            lista = [[m["left"], m["top"], m["width"], m["height"]] for m in s.monitors[1:]]
    lista.sort(key=lambda p: (p[0] != 0 or p[1] != 0, p[0], p[1]))
    return lista


def direcciones():
    """Direcciones de este equipo en la red de la casa, para conectar directo y sin rodeos."""
    ips = []
    for destino in ("10.255.255.255", "192.168.255.255", "172.31.255.255", "100.100.100.100"):
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            try:
                s.connect((destino, 1))  # no envía nada: solo pregunta qué red se usaría
                ips.append(s.getsockname()[0])
            except OSError:
                pass
    try:
        ips += [i[4][0] for i in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)]
    except OSError:
        pass
    return [ip for ip in dict.fromkeys(ips) if not ip.startswith(("127.", "169.254.", "0."))][:6]


def mantener_despierto(si):
    if ES_WINDOWS:
        ES_CONTINUOUS, SISTEMA, PANTALLA = 0x80000000, 0x1, 0x2
        ctypes.windll.kernel32.SetThreadExecutionState(ES_CONTINUOUS | (SISTEMA | PANTALLA if si else 0))


class Control:
    """Convierte los mensajes de la página en acciones del mouse y del teclado."""

    def __init__(self):
        self.pantallas = pantallas()
        self.actual = 0
        self.apretados = set()

    def mover(self, x, y):
        izq, arr, ancho, alto = self.pantallas[self.actual]
        x, y = min(1.0, max(0.0, float(x))), min(1.0, max(0.0, float(y)))
        raton.position = (izq + round(x * (ancho - 1)), arr + round(y * (alto - 1)))

    def cursor(self):
        izq, arr, ancho, alto = self.pantallas[self.actual]
        x, y = raton.position
        return round((x - izq) / max(1, ancho - 1), 5), round((y - arr) / max(1, alto - 1), 5)

    def soltar(self):
        for b in list(self.apretados):
            raton.release(BOTONES[b])
        self.apretados.clear()

    def tecla(self, nombre):
        nombre = str(nombre)
        return TECLAS.get(nombre.lower()) or (nombre if len(nombre) == 1 else None)

    def hacer(self, m):
        accion = m[0]
        if accion == "m":
            self.mover(m[1], m[2])
        elif accion in ("d", "u") and m[1] in BOTONES:
            self.mover(m[2], m[3])
            if accion == "d":
                self.apretados.add(m[1])
                raton.press(BOTONES[m[1]])
            else:
                self.apretados.discard(m[1])
                raton.release(BOTONES[m[1]])
        elif accion == "s":
            dx, dy = (min(20.0, max(-20.0, float(v))) for v in m[1:3])
            # En Windows se aceptan fracciones de paso: el desplazamiento queda suave.
            raton.scroll(*((dx, dy) if ES_WINDOWS else (round(dx), round(dy))))
        elif accion == "t":
            for letra in str(m[1])[:500]:
                if letra in "\r\n":
                    teclado.tap(Key.enter)
                else:
                    teclado.type(letra)
        elif accion == "k":
            teclas = [self.tecla(t) for t in m[1][:4]]
            if teclas and None not in teclas:
                for _ in range(min(100, max(1, int(m[2]) if len(m) > 2 else 1))):
                    for t in teclas:
                        teclado.press(t)
                    for t in reversed(teclas):
                        teclado.release(t)
        elif accion == "pantalla":
            self.actual = min(len(self.pantallas) - 1, max(0, int(m[1])))
        elif accion == "activo":
            mantener_despierto(bool(m[1]))
        elif accion == "soltar":
            self.soltar()


# ---------- Puente: servidor TURN mínimo por TCP (RFC 5766) ----------
MAGIA = 0x2112A442


class Puente:
    def __init__(self):
        self.usuario, self.clave = secrets.token_hex(6), secrets.token_hex(16)
        self.llave = hashlib.md5(f"{self.usuario}:casa:{self.clave}".encode()).digest()
        self.nonce = secrets.token_hex(12).encode()
        self.ips = set(direcciones()) | {"127.0.0.1"}
        self.servidor, self.activos = None, set()

    async def abrir(self):
        if not self.servidor:
            self.servidor = await asyncio.start_server(self.cliente, "0.0.0.0", PUERTO_PUENTE)

    def cerrar(self):
        if self.servidor:
            self.servidor.close()
            self.servidor = None
        for w in list(self.activos):
            w.close()

    @staticmethod
    def atributo(tipo, valor):
        return struct.pack(">HH", tipo, len(valor)) + valor + bytes(-len(valor) % 4)

    @staticmethod
    def xor_dir(ip, puerto):
        return struct.pack(">BBHI", 0, 1, puerto ^ (MAGIA >> 16), struct.unpack(">I", socket.inet_aton(ip))[0] ^ MAGIA)

    @staticmethod
    def leer_dir(v):
        _, familia, puerto, ip = struct.unpack(">BBHI", v[:8])
        return (socket.inet_ntoa(struct.pack(">I", ip ^ MAGIA)), puerto ^ (MAGIA >> 16)) if familia == 1 else None

    def mensaje(self, tipo, tid, atributos, firmar=True):
        cuerpo = b"".join(self.atributo(t, v) for t, v in atributos)
        if firmar:
            firma = hmac.new(self.llave, struct.pack(">HHI", tipo, len(cuerpo) + 24, MAGIA) + tid + cuerpo, "sha1").digest()
            cuerpo += self.atributo(0x0008, firma)
        return struct.pack(">HHI", tipo, len(cuerpo), MAGIA) + tid + cuerpo

    def autentico(self, crudo, ats):
        firma, usuario = ats.get(0x0008), ats.get(0x0006)
        if not firma or usuario != self.usuario.encode() or ats.get(0x0015) != self.nonce:
            return False
        hasta = ats["firma_en"]
        previo = crudo[:2] + struct.pack(">H", hasta + 24 - 20) + crudo[4:hasta]
        return hmac.compare_digest(hmac.new(self.llave, previo, "sha1").digest(), firma)

    async def cliente(self, r, w):
        if len(self.activos) >= 12:
            return w.close()
        self.activos.add(w)
        w.get_extra_info("socket").setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        estado = {"udp": None, "canales": {}, "por_dir": {}}
        try:
            while True:
                cab = await asyncio.wait_for(r.readexactly(4), 60 if estado["udp"] else 10)
                tipo, largo = struct.unpack(">HH", cab)
                if tipo & 0xC000 == 0x4000:                       # datos por un canal ya abierto
                    datos = (await r.readexactly(largo + (-largo % 4)))[:largo]
                    destino = estado["canales"].get(tipo)
                    if destino and estado["udp"]:
                        estado["udp"].sendto(datos, destino)
                    continue
                if tipo & 0xC000 or largo > 4096:
                    return
                crudo = cab + await r.readexactly(16 + largo)
                await self.pedido(w, estado, tipo, crudo)
        except (asyncio.IncompleteReadError, asyncio.TimeoutError, OSError, struct.error):
            pass
        finally:
            self.activos.discard(w)
            if estado["udp"]:
                estado["udp"].close()
            w.close()

    async def pedido(self, w, estado, tipo, crudo):
        tid, ats, pares, i = crudo[8:20], {}, [], 20
        while i + 4 <= len(crudo):
            t, n = struct.unpack(">HH", crudo[i:i + 4])
            if t == 0x0008:
                ats["firma_en"] = i
            v = crudo[i + 4:i + 4 + n]
            if t == 0x0012:
                pares.append(self.leer_dir(v))
            ats[t] = v
            i += 4 + n + (-n % 4)
        if tipo == 0x0016:                                        # envío suelto hacia el navegador
            if estado["udp"] and pares and pares[0] and pares[0][0] in self.ips:
                estado["udp"].sendto(ats.get(0x0013, b""), pares[0])
            return
        origen = w.get_extra_info("peername")
        if tipo == 0x0001:
            return w.write(self.mensaje(0x0101, tid, [(0x0020, self.xor_dir(*origen[:2]))], False))

        def error(codigo, texto, extra=()):
            w.write(self.mensaje(tipo | 0x0110, tid, [(0x0009, bytes([0, 0, codigo // 100, codigo % 100]) + texto), *extra], False))

        if tipo not in (0x0003, 0x0004, 0x0008, 0x0009):
            return error(400, b"Bad Request")
        if not self.autentico(crudo, ats):
            return error(401, b"Unauthorized", [(0x0014, b"casa"), (0x0015, self.nonce)])
        respuesta = []
        if tipo == 0x0003:                                        # pedir un puente
            if estado["udp"]:
                return error(437, b"Allocation Mismatch")
            propia = w.get_extra_info("sockname")[0]

            class Vuelta(asyncio.DatagramProtocol):
                def datagram_received(_, datos, de):              # noqa: N805
                    if de[0] not in self.ips or w.transport.get_write_buffer_size() > 400_000:
                        return                                    # red atorada: mejor perder que acumular retraso
                    canal = estado["por_dir"].get(de)
                    if canal:
                        w.write(struct.pack(">HH", canal, len(datos)) + datos + bytes(-len(datos) % 4))
                    else:
                        w.write(self.mensaje(0x0017, secrets.token_bytes(12), [(0x0012, self.xor_dir(*de)), (0x0013, datos)], False))

            udp, _ = await asyncio.get_running_loop().create_datagram_endpoint(Vuelta, local_addr=(propia, 0))
            udp.get_extra_info("socket").setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 1 << 20)
            estado["udp"] = udp
            respuesta = [(0x0016, self.xor_dir(*udp.get_extra_info("sockname"))), (0x0020, self.xor_dir(*origen[:2])), (0x000D, struct.pack(">I", 600))]
        elif not estado["udp"]:
            return error(437, b"Allocation Mismatch")
        elif tipo == 0x0004:                                      # renovar o terminar
            vida = struct.unpack(">I", ats.get(0x000D, struct.pack(">I", 600)))[0]
            respuesta = [(0x000D, struct.pack(">I", min(600, vida)))]
            if vida == 0:
                estado["udp"].close()
                estado["udp"] = None
        else:                                                     # permisos y canales: solo hacia este computador
            if not pares or any(p is None or p[0] not in self.ips for p in pares):
                return error(403, b"Forbidden")
            if tipo == 0x0009:
                canal = struct.unpack(">H", ats[0x000C][:2])[0]
                if not 0x4000 <= canal <= 0x7FFE:
                    return error(400, b"Bad Request")
                estado["canales"][canal], estado["por_dir"][pares[0]] = pares[0], canal
        w.write(self.mensaje(tipo | 0x0100, tid, respuesta))


# ---------- Entrada desde fuera: el router la abre si se le pide (UPnP) ----------
SIN_PROXY = urllib.request.build_opener(urllib.request.ProxyHandler({}))


class Router:
    def __init__(self):
        self.control = self.servicio = self.externo = self.local = None

    def buscar(self, ip):
        """Encuentra el router de la red donde está `ip`."""
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.bind((ip, 0))
            s.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 2)
            s.settimeout(0.5)
            for tipo in ("WANIPConnection:1", "WANIPConnection:2", "WANPPPConnection:1"):
                s.sendto((f"M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 1\r\n"
                          f"ST: urn:schemas-upnp-org:service:{tipo}\r\n\r\n").encode(), ("239.255.255.250", 1900))
            limite, vistos = time.monotonic() + 3, set()
            while time.monotonic() < limite:
                try:
                    datos, de = s.recvfrom(4096)
                except OSError:
                    continue
                m = re.search(rb"(?im)^location:\s*(http://\S+)", datos)
                url = m and m[1].decode("latin-1")
                # Solo se le cree a un aparato de la misma casa que habla de sí mismo.
                if not url or url in vistos or urllib.parse.urlsplit(url).hostname != de[0] or not ipaddress.ip_address(de[0]).is_private:
                    continue
                vistos.add(url)
                try:
                    if self.leer(url):
                        self.local = ip
                        return True
                except (OSError, ValueError):
                    pass
        return False

    def leer(self, url):
        with SIN_PROXY.open(url, timeout=4) as r:
            xml = r.read(200_000).decode("utf-8", "replace")
        for bloque in re.findall(r"<service>(.*?)</service>", xml, re.S):
            tipo = re.search(r"<serviceType>\s*(urn:schemas-upnp-org:service:WAN(?:IP|PPP)Connection:\d)\s*<", bloque)
            ruta = re.search(r"<controlURL>\s*(\S+?)\s*<", bloque)
            if tipo and ruta:
                control = urllib.parse.urljoin(url, ruta[1])
                if urllib.parse.urlsplit(control).hostname == urllib.parse.urlsplit(url).hostname:
                    self.control, self.servicio = control, tipo[1]
                    return True
        return False

    def pedir(self, accion, **datos):
        cuerpo = "".join(f"<{k}>{v}</{k}>" for k, v in datos.items())
        xml = ('<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" '
               's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>'
               f'<u:{accion} xmlns:u="{self.servicio}">{cuerpo}</u:{accion}></s:Body></s:Envelope>')
        q = urllib.request.Request(self.control, xml.encode(), {"Content-Type": 'text/xml; charset="utf-8"',
                                                                "SOAPAction": f'"{self.servicio}#{accion}"'})
        with SIN_PROXY.open(q, timeout=5) as r:
            return r.read(50_000).decode("utf-8", "replace")

    def abrir(self, ips):
        """Devuelve (ip pública, puerto) o el motivo por el que no se pudo."""
        if not (self.control and self.local in ips):
            self.control = self.externo = None
            if not any(self.buscar(ip) for ip in ips if ipaddress.ip_address(ip).is_private):
                return "sin_router"
        try:
            m = re.search(r"<NewExternalIPAddress>\s*([\d.]+)", self.pedir("GetExternalIPAddress"))
            publica = m and m[1]
            if not publica or not ipaddress.ip_address(publica).is_global:
                return "compartida"                               # el proveedor pone otro router por encima
            for _ in range(3):
                puerto = self.externo or 20000 + secrets.randbelow(40000)
                try:
                    self.pedir("AddPortMapping", NewRemoteHost="", NewExternalPort=puerto, NewProtocol="TCP", NewInternalPort=PUERTO_PUENTE,
                               NewInternalClient=self.local, NewEnabled=1, NewPortMappingDescription="Control remoto", NewLeaseDuration=3600)
                    self.externo = puerto
                    return publica, puerto
                except OSError:
                    self.externo = None
        except (OSError, ValueError):
            self.control = None
        return "rechazado"

    def cerrar(self):
        if self.control and self.externo:
            try:
                self.pedir("DeletePortMapping", NewRemoteHost="", NewExternalPort=self.externo, NewProtocol="TCP")
            except OSError:
                pass
        self.externo = None


# ---------- WebSocket mínimo (RFC 6455), sin librerías extra ----------
async def leer_mensaje(r):
    """Devuelve (código, datos) de un mensaje completo."""
    codigo, partes, total = None, [], 0
    while True:
        b1, b2 = await r.readexactly(2)
        largo = b2 & 0x7F
        if largo == 126:
            largo = struct.unpack(">H", await r.readexactly(2))[0]
        elif largo == 127:
            largo = struct.unpack(">Q", await r.readexactly(8))[0]
        total += largo
        if total > 65536 or not b2 & 0x80:
            raise ConnectionError("mensaje no válido")
        mascara = await r.readexactly(4)
        datos = await r.readexactly(largo)
        datos = bytes(c ^ mascara[i & 3] for i, c in enumerate(datos))
        op = b1 & 0x0F
        if op >= 8:
            return op, datos
        codigo = op or codigo
        partes.append(datos)
        if b1 & 0x80:
            return codigo, b"".join(partes)


def armar(op, datos):
    n = len(datos)
    cabeza = bytes([0x80 | op, n]) if n < 126 else bytes([0x80 | op, 126]) + struct.pack(">H", n)
    return cabeza + datos


async def atender(r, w):
    try:
        pedido = (await asyncio.wait_for(r.readuntil(b"\r\n\r\n"), 5)).decode("latin-1").split("\r\n")
        cab = {k.strip().lower(): v.strip() for k, _, v in (linea.partition(":") for linea in pedido[1:])}
        permitido = (cab.get("origin") in ORIGENES
                     and cab.get("host") == f"127.0.0.1:{PUERTO}"
                     and cab.get("upgrade", "").lower() == "websocket"
                     and "sec-websocket-key" in cab)
        if not permitido:
            w.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            await w.drain()
            return
        clave = cab["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
        acepta = base64.b64encode(hashlib.sha1(clave.encode()).digest()).decode()
        w.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                 f"Sec-WebSocket-Accept: {acepta}\r\n\r\n").encode())
        w.get_extra_info("socket").setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        await conversar(r, w)
    except (asyncio.IncompleteReadError, asyncio.LimitOverrunError, asyncio.TimeoutError, OSError):
        pass
    finally:
        w.close()


async def conversar(r, w):
    control = Control()

    def enviar(obj):
        w.write(armar(1, json.dumps(obj, separators=(",", ":")).encode()))

    enviar({"t": "hola", "v": VERSION, "nombre": socket.gethostname(),
            "pantallas": control.pantallas, "ips": direcciones()})
    puente, router = Puente(), Router()
    estado = {"compartiendo": False, "afuera": False, "cambio": asyncio.Event()}

    async def vigilar_red():
        """Avisa a la página cuando cambia la dirección y mantiene la entrada del router al día."""
        ips, ultimo, renovar = direcciones(), None, 0
        try:
            while True:
                try:
                    await asyncio.wait_for(estado["cambio"].wait(), 4)
                except asyncio.TimeoutError:
                    pass
                forzar = estado["cambio"].is_set()
                estado["cambio"].clear()
                ahora = await asyncio.to_thread(direcciones)
                if ahora != ips:
                    ips, renovar = ahora, 0
                    puente.ips = set(ips) | {"127.0.0.1"}
                    enviar({"t": "red", "ips": ips})
                if not (estado["compartiendo"] and estado["afuera"]):
                    if router.externo:
                        await asyncio.to_thread(router.cerrar)
                    ultimo, renovar = None, 0
                elif ips and (forzar or time.monotonic() > renovar):
                    r = await asyncio.to_thread(router.abrir, ips)
                    renovar = time.monotonic() + (1500 if isinstance(r, tuple) else 60)
                    if r != ultimo or forzar:
                        ultimo = r
                        enviar({"t": "afuera", "ip": r[0], "puerto": r[1]} if isinstance(r, tuple) else {"t": "afuera", "error": r})
        finally:
            if router.externo:
                asyncio.get_running_loop().run_in_executor(None, router.cerrar)

    async def avisar_cursor():
        antes = None
        while True:
            ahora = control.cursor()
            if ahora != antes:
                antes = ahora
                enviar({"t": "cur", "x": ahora[0], "y": ahora[1]})
            await asyncio.sleep(0.03)

    aviso = asyncio.create_task(avisar_cursor())
    red = asyncio.create_task(vigilar_red())
    try:
        while True:
            op, datos = await leer_mensaje(r)
            if op == 8:
                return
            if op == 9:
                w.write(armar(10, datos))
            elif op == 1:
                try:
                    m = json.loads(datos)
                    if m == ["salir"]:
                        FIN.set()
                        return
                    control.hacer(m)
                    if m[0] == "afuera":
                        estado["afuera"] = bool(m[1])
                        estado["cambio"].set()
                    if m[0] == "activo":
                        estado["compartiendo"] = bool(m[1])
                        estado["cambio"].set()
                        if m[1]:
                            try:
                                await puente.abrir()
                                enviar({"t": "puente", "puerto": PUERTO_PUENTE, "usuario": puente.usuario, "clave": puente.clave})
                            except OSError:
                                enviar({"t": "puente", "puerto": 0})   # ocupado: suele ser la versión vieja abierta
                        else:
                            puente.cerrar()
                except Exception:
                    pass  # un mensaje mal formado o una letra rara no tumba al ayudante
    finally:
        aviso.cancel()
        red.cancel()
        puente.cerrar()
        control.soltar()
        mantener_despierto(False)


FIN = None


async def principal():
    global FIN
    FIN = asyncio.Event()
    try:
        servidor = await asyncio.start_server(atender, "127.0.0.1", PUERTO)
    except OSError:
        return  # ya hay un ayudante abierto
    async with servidor:
        await FIN.wait()


if __name__ == "__main__":
    # En Windows, el otro tipo de bucle deja de recibir UDP tras un aviso de puerto cerrado.
    with asyncio.Runner(loop_factory=asyncio.SelectorEventLoop) as corredor:
        corredor.run(principal())
