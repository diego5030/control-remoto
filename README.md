# Control remoto

Página para ver y manejar un computador desde el celular. Se publica con GitHub Pages; no tiene servidor propio ni guarda datos.

- `index.html`, `app.css`, `app.js`: la página (computador y celular).
- `Ayudante.pyw`: mueve el mouse y escribe. Las órdenes solo entran por 127.0.0.1 y desde la dirección escrita en `ORIGENES`. Mientras se comparte abre un puente TURN propio en el puerto 8765.
- `qr.js`: qrcode-generator (MIT). `rubik.woff2`: tipografía Rubik (SIL OFL).

Los aparatos se encuentran con mensajes cifrados en PeerJS Cloud, EMQX y HiveMQ; la clave sale del código y nunca se envía. El video y las órdenes van directo por WebRTC.

Al cambiar `app.js` o `app.css`, subir el número `?v=` en `index.html`.
