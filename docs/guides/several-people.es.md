> [English](several-people.md) · **Español**

# Varias personas en un servidor

Un mismo servidor LOOP puede atender a varias personas. Cada persona tiene su propio acceso, sus propios datos, su
propia página, sus propios tokens de máquina (para el Atajo de iOS y para el clon del coach) y su propia conexión con
Strava y Garmin; nadie ve los datos de nadie más. Lo gestionas todo desde la línea de comandos del servidor: no hay
formulario de registro. Los comandos suponen un servidor instalado desde las imágenes
([`README.es.md` → Instalación](../../README.es.md#instalación)), ejecutados en la carpeta que contiene su `docker-compose.yml`. Todo se
hace con una sola herramienta, `services/loop-ingest/scripts/user.js`, que se ejecuta dentro del contenedor
`loop-server`.

## Qué cambia al poner la primera contraseña

Mientras nadie tenga contraseña, el servidor se comporta como siempre (**modo abierto**): quien llega a la página actúa
como el primer usuario, sin iniciar sesión. Una actualización no cambia nada hasta que pones una primera contraseña. En
cuanto cualquier usuario tiene contraseña, el modo abierto termina: todas las personas deben iniciar sesión, y la
página de quien no ha iniciado sesión es una página de acceso sin ningún dato. Los datos que ya tenías pertenecen al
usuario 1, cuyo nombre de usuario es `owner` (`list`, más abajo, lo muestra): pon primero esa contraseña, con el
servidor en marcha, y el modo abierto termina en un par de segundos.

```sh
docker compose exec -it loop-server node services/loop-ingest/scripts/user.js set-password owner
```

Actualiza `loop-web` y `loop-server` a la vez (las dos imágenes avanzan con `HC_VERSION`,
[`upgrading.md`](upgrading.es.md)): el nuevo servicio de la página consulta una ruta que un servidor más antiguo no tiene.

## Añadir a una persona

Ejecuta cada paso y mira lo que imprime.

```sh
docker compose exec loop-server node services/loop-ingest/scripts/user.js list
docker compose exec loop-server node services/loop-ingest/scripts/user.js add maria
docker compose exec -it loop-server node services/loop-ingest/scripts/user.js set-password maria
```

- `list` imprime los nombres de usuario, si tienen contraseña y la fecha de creación.
- `add` crea el usuario **sin** contraseña (todavía no puede iniciar sesión). Un nombre de usuario son letras
  minúsculas, dígitos, punto, guion bajo o guion, de 1 a 64 caracteres.
- `set-password` pide la contraseña dos veces sin mostrarla (de 12 a 256 caracteres). Nunca es un argumento. Ejecuta el
  mismo comando más adelante para **restablecer** una contraseña: además cierra todas las sesiones abiertas de esa
  persona.
- Con una entrada por tubería (sin terminal), la contraseña es toda la entrada menos un salto de línea final:
  `printf '%s' "$PW" | docker compose exec -T loop-server node services/loop-ingest/scripts/user.js set-password maria`.

Dile a la persona la dirección de la página (`http://<server-ip>:8090`), su nombre de usuario y su contraseña.

## Dar un token de máquina a una persona

La subida del Atajo de iOS y un clon del coach no usan la contraseña: envían un token de máquina que pertenece a una
sola persona. El `INGEST_TOKEN` del servidor sigue siendo el token del primer usuario. Para cualquier otra persona:

```sh
docker compose exec loop-server node services/loop-ingest/scripts/user.js token add maria phone
docker compose exec loop-server node services/loop-ingest/scripts/user.js token list maria
docker compose exec loop-server node services/loop-ingest/scripts/user.js token revoke <id>
```

- `token add <username> [label]` imprime el token una sola vez, solo, por la salida estándar (el resto va a la salida
  de errores). Nada puede volver a mostrarlo: guárdalo ahora, y si se pierde, revócalo y crea otro.
- `token list` muestra el id, la etiqueta, las fechas y si está revocado de cada token (nunca un token).
  `token revoke <id>` anula un token al instante.
- **El Atajo**: usa ese token en la cabecera `Authorization` (`Bearer <token>`) en lugar del `INGEST_TOKEN`
  ([`docs/ios-shortcut.es.md`](../ios-shortcut.es.md)).
- **El clon del coach** (en el ordenador de esa persona, en su propio clon): `npm run connect -- http://<server-ip>:8088`,
  y pega ese token cuando lo pida. Después `npm run sync` replica los datos propios de esa persona
  ([`docs/data-pipeline.md` → Coach as a client](../data-pipeline.md#coach-as-a-client-of-a-loop-server), en inglés).

## Conectar su Strava y su Garmin

Cada persona usa su **propia** app de la API de Strava (un client id y un client secret; una app puede estar limitada
a un solo atleta) y su propia clave de Garmin. Los valores del `.env` del servidor (`STRAVA_*`, `GARMIN_API_KEY`)
pertenecen solo al primer usuario; nadie más los usa nunca.

```sh
docker compose exec -it loop-server node services/loop-ingest/scripts/user.js strava maria --client-id <their app's id>
docker compose exec -it loop-server node services/loop-ingest/scripts/user.js garmin maria --expires YYYY-MM-DD
```

- `strava` imprime una URL de autorización: la persona la abre con la sesión iniciada en **su** cuenta de Strava y
  autoriza. El navegador acaba en una página de `localhost` que no carga, y es lo esperado: copia el valor de `code` de
  la barra de direcciones (o la dirección entera). El comando pide, sin mostrarlo, el client secret y después ese
  código. Su app de Strava debe tener `localhost` como dominio de retorno de la autorización. Un código es de un solo
  uso y caduca pronto: si Strava lo rechaza, ejecuta el comando otra vez con uno nuevo.
- `garmin` pide la clave sin mostrarla. `--expires` es opcional: la fecha que Garmin muestra para la clave, para que la
  página avise con una semana de antelación.
- Para desconectar: el mismo comando con `--remove` (`strava maria --remove`, `garmin maria --remove`).
- El servidor recoge el cambio en la siguiente **Sincronización** de esa persona o en su descarga programada.

## Qué ve cada persona

- Solo su propia página, después de iniciar sesión; la ficha del perfil tiene el botón de cerrar sesión. Quien no ha
  iniciado sesión recibe la página de acceso, sin datos.
- La primera página de una persona nueva dice **Tu página se está preparando** y se
  recarga sola cada 10 segundos hasta su primera construcción, que el servidor solicita cuando abre la página por
  primera vez (como mucho una solicitud por minuto).
- Su propio registro de comidas, diario, ajustes, estado de sincronización, Strava y Garmin. Nada se comparte entre
  personas.

## Dónde están sus archivos

El primer usuario no se mueve: su carpeta de datos, su carpeta de archivos y su carpeta del sitio siguen exactamente
donde estaban. Cada otra persona recibe la misma estructura un nivel más abajo, en `users/<id>/` dentro de cada una de
las tres raíces: la carpeta de datos (`HC_DATA_DIR`), la carpeta de archivos (`HC_FILES_DIR`, o `files/` dentro de la
carpeta de datos) y la carpeta del sitio (`HC_SITE_DIR`). Haz copia de ellas como antes: las carpetas `users/` están
dentro. Detalles: [`docs/lan-services.md` → The page and its data routes](../lan-services.md#the-page-and-its-data-routes) (en inglés).

## Comprobar que ha funcionado

- `list` muestra a la persona con la contraseña puesta.
- Inicia sesión en `http://<server-ip>:8090` como esa persona: ves la ficha de acceso y después su página (o "Tu página se está
  preparando" la primera vez, hasta que termine la construcción).
- `docker compose exec loop-server ls -a /site` **no** debe listar `.hc-open-mode` después de la primera contraseña.
- `curl -s -o /dev/null -w '%{http_code}\n' http://<server-ip>:8090/users/2/index.html` imprime `404`: la carpeta de
  otra persona nunca es accesible por URL.
- Tras su paso de Strava o Garmin, pulsa **Sincronizar** en su página: consulta la
  [resolución de problemas](troubleshooting.es.md) si una fuente sigue vacía.

## Lo que no existe

- **No hay registro propio**, ni restablecimiento de contraseña desde la página: lo hace el operador con la
  herramienta.
- **No hay botón "conectar Strava"** en la página: el operador lo conecta con `strava` y `garmin`, como arriba.
- **No hay ningún comando para borrar un usuario** en esta herramienta (solo tiene `add`, `set-password`, `list`,
  `token` y los comandos de proveedores). Para impedir que alguien inicie sesión, restablece su contraseña a una que
  nadie conozca y revoca sus tokens.
- Una instalación en modo host (los servicios se ejecutan desde un clon) no admite contraseñas ni varias personas: usa
  las imágenes.

## Notas de seguridad

- Las contraseñas, los client secret, los códigos de autorización y las claves de Garmin **nunca** son argumentos, así
  que ningún historial de la shell ni lista de procesos los conserva; la herramienta los pide sin mostrarlos o los lee
  de una entrada por tubería.
- Un token de máquina se guarda solo como un hash; se muestra una vez.
- El inicio de sesión está limitado por dirección de cliente y por nombre de usuario: demasiadas contraseñas erróneas
  devuelven `429` durante un rato ([resolución de problemas](troubleshooting.es.md)).
- Los secretos de los proveedores están en la base de datos en claro, como siempre ha estado el refresh token de
  Strava: protege tus copias de seguridad.
- Mientras el servicio de datos está caído, una instalación que exige iniciar sesión responde `503` en vez de servir
  una página, a propósito.

La referencia de todo esto es [`docs/lan-services.md`](../lan-services.md) (inicio de sesión, tokens de máquina,
cómo se sirve una página, proveedores por usuario) y [`services/loop-ingest/README.md`](../../services/loop-ingest/README.md),
ambos en inglés.
