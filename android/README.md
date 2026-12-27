# Inventario — APK para Android

Versión instalable (APK) de la app de `public/inventario`. Usa la misma interfaz web dentro de un WebView
y agrega acceso nativo a la cámara (escáner y fotos) y guardado del PDF en **Descargas**.

- APK listo: `release/Inventario.apk` (Android 7.0 o superior).
- Compilar de nuevo (Ubuntu/Debian): `./build.sh`. Las herramientas están indicadas al inicio del script.

`inventario.keystore` es la llave con la que se firma el APK (contraseña en `build.sh`). **No la borres**:
las actualizaciones de la app deben firmarse con la misma llave; si cambia, Android obliga a desinstalar
la versión anterior y se perderían los datos guardados en el teléfono.

## App del trabajador

`./build.sh` genera también `release/InventarioTrabajador.apk` (paquete `com.corpoautonoma.inventario.trabajador`,
manifiesto `AndroidManifest-trabajador.xml`, íconos en `res-trabajador/`). Usa el mismo código nativo y abre
`worker.html` en lugar de `index.html`.

### Cómo se conectan (sin internet ni cuentas)

- El celular principal activa **Datos → Trabajadores**. `SyncService` (servicio en primer plano con notificación)
  mantiene `SyncServer`: un servidor HTTP en el puerto 8765 del WiFi local, que funciona con la app cerrada.
- El trabajador escanea un QR con la IP, el puerto, una clave y un identificador del celular principal; con la
  clave recibe un token propio. El dueño puede cambiar la clave del QR, dar rol de Editor o desvincular celulares.
- `SyncServer` guarda en `files/sync/` una copia de los productos sin fotos (la envía la app web), los celulares
  vinculados y la bandeja de eventos de los trabajadores (conteos, productos nuevos y cambios de precio), que la
  app web aplica a su base de datos al abrirse.
- Si cambia la IP del celular principal, el trabajador lo vuelve a encontrar por difusión UDP (puerto 8799).
- Los trabajadores guardan una copia de los productos para consultar sin conexión y una cola de lo que falta enviar.
