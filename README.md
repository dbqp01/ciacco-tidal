# TIDAL para Ciacco

Sidecar HTTP comunitario y no oficial para Ciacco. El catálogo se consulta con
un token de aplicación y la reproducción usa el OAuth device del usuario.

## Estado

- Node 20+, sin dependencias de ejecución.
- Inicio desde `pages/home`, búsqueda de canciones/álbumes/artistas/listas,
  álbumes, listas, artistas, radio, relacionados y letras best-effort.
- Audio por proxy local con `Range`/`206`. Prefiere FLAC `LOSSLESS` (BTS) y cae
  a AAC `HIGH`/`LOW`; los manifests DASH se separan en segmentos y el proxy
  los concatena por rangos. No se piden formatos HI_RES por defecto para evitar
  depender de DASH/fMP4 en el decodificador de Ciacco.
- OAuth device desde la UI de Cuenta de Ciacco, con refresco de token y
  `auth.json` privado en el directorio de datos del plugin.
- Catálogo público sin cuenta; reproducir/descargar exige conectar TIDAL.
- **Cuenta y plan:** reproducir/descargar exige una cuenta TIDAL con suscripción
  activa. La calidad AAC puede estar disponible en planes básicos; FLAC
  (`LOSSLESS`) requiere un plan con calidad lossless (HiFi/Plus o equivalente
  según el país). La cuenta no exime de las restricciones regionales de cada pista.

## Uso

```powershell
cd C:\Users\akimi\Desktop\ciacco-providers\ciacco-tidal
npm run check
npm test
npm start
```

El sidecar escucha en `http://127.0.0.1:7398`. En Ciacco instala esta carpeta
como plugin local, actívala y pulsa **Conectar cuenta**: se muestra un código y
un enlace de TIDAL; la UI consulta automáticamente el estado hasta completar el
flujo. El proceso debe quedar abierto porque este repositorio no publica
artefactos gestionados con URL/SHA-256 todavía.

Para cambiar la aplicación OAuth:

```powershell
$env:TIDAL_CLIENT_ID="..."
$env:TIDAL_CLIENT_SECRET="..."
npm start
```

También se acepta `TIDDL_AUTH="client_id;client_secret"` y
`TIDAL_COUNTRY_CODE=PE` para el catálogo. No uses un país distinto al de la
cuenta para esperar disponibilidad.

## Verificación

`npm test` cubre el mapeo, el OAuth device, el manifiesto FLAC BTS y el proxy
multipart con seek entre segmentos. La API pública de catálogo se comprobó en
vivo con el token de aplicación; la reproducción real requiere una cuenta
TIDAL conectada y no se ejecutó en este entorno.

## Límites

- Es un conector no oficial: TIDAL puede cambiar endpoints o hacer caducar el
  par de cliente público. `TIDAL_CLIENT_ID`/`TIDAL_CLIENT_SECRET` permite usar
  credenciales propias.
- No hay importación de playlists/Me gusta todavía; las capacidades del
  manifiesto reflejan solo lo implementado.
- La licencia del plugin es Apache-2.0; las grabaciones y marcas pertenecen a
  sus titulares. No se incluye audio ni credenciales de usuario.
