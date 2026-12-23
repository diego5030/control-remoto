"""
Ayudante de Control remoto.

Mueve el mouse y escribe en este computador cuando lo pide la página de Control remoto.
No abre ninguna ventana. Para cerrarlo: botón "Apagar ayudante" en la página.

Seguridad:
  - Solo escucha en 127.0.0.1, así que nadie puede entrar desde otra máquina ni desde la red.
  - Solo acepta conexiones cuyo origen sea la página de abajo (el navegador no deja falsificarlo).
"""
import asyncio
import base64
import hashlib
import importlib
import json
import platform
import socket
import struct
import subprocess
import sys

VERSION = 1
PUERTO = 8766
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

    async def avisar_cursor():
        antes = None
        while True:
            ahora = control.cursor()
            if ahora != antes:
                antes = ahora
                enviar({"t": "cur", "x": ahora[0], "y": ahora[1]})
            await asyncio.sleep(0.03)

    aviso = asyncio.create_task(avisar_cursor())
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
                except Exception:
                    pass  # un mensaje mal formado o una letra rara no tumba al ayudante
    finally:
        aviso.cancel()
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
    asyncio.run(principal())
