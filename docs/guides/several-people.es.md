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

## Traer otra instalación como una persona

Si alguien ya usa su propia instalación de LOOP (por ejemplo una segunda instalación hecha con `HC_INSTANCE`), puedes
traerla a este servidor como una persona nueva: sus filas de la base de datos, sus archivos y, si quieres, su conexión con
Strava y Garmin. La herramienta es `services/loop-ingest/scripts/import-install.js`. Lee la **copia de la base de datos**
de la otra instalación (restaurada en una base de datos temporal del Postgres de este servidor, que no se modifica) y,
opcionalmente, su carpeta de datos. **No se puede deshacer** salvo restaurando la copia de seguridad de este servidor, así
que sigue los pasos en orden.

1. **Haz copia de seguridad de las dos instalaciones primero** ([`upgrading.es.md`](upgrading.es.md#antes-de-empezar-copia-de-seguridad-de-la-base-de-datos)):
   una copia en formato personalizado (`-Fc`) de cada base de datos, que conservarás hasta estar seguro. Las dos
   instalaciones deben tener la **misma versión** (la herramienta se niega si no): actualiza antes la más antigua.
2. **Para la otra instalación** (`docker compose stop` en su carpeta), para que no se escriba nada mientras la copias y,
   si también traes la conexión con Strava, para que dos instalaciones nunca renueven el mismo token de refresco.
3. **Crea aquí a la persona** si aún no existe: `docker compose exec loop-server node services/loop-ingest/scripts/user.js add maria`.
   No debe tener datos propios.
4. **Restaura la copia de la otra instalación en una base de datos temporal** del Postgres de este servidor (`other.dump`
   es la copia de la OTRA instalación del paso 1: cópiala antes al `backups/` de esta carpeta):

   ```sh
   docker compose exec loop-db sh -c 'createdb -U "$POSTGRES_USER" import_scratch'
   docker compose exec -T loop-db sh -c 'pg_restore --exit-on-error --no-owner -U "$POSTGRES_USER" -d import_scratch' < backups/other.dump
   ```

5. **Copia la carpeta de datos de la otra instalación** (opcional: el extracto, el perfil, el registro de comidas y la caché
   de la persona; la página no se copia, se construye cuando entra por primera vez). `loop-server-other` es el contenedor de
   la otra instalación (uno parado sirve); la carpeta debe quedar en `import-staging` dentro del volumen de datos de este servidor (el único sitio dentro de él que la herramienta acepta como origen; lo que copia `docker cp` pertenece a root, así que se entrega al usuario del servidor desde el HOST: el contenedor no puede cambiar propietarios, ni siquiera como root). Si los datos de la otra instalación traen una carpeta `files/`, bórrala antes de `./other-data` (la carpeta de archivos de este servidor es de solo lectura):

   ```sh
   docker cp loop-server-other:/data ./other-data
   docker cp ./other-data loop-server:/data/import-staging
   sudo chown -R "$(docker compose exec -T loop-server id -u)" \
     "$(docker inspect loop-server --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}')/import-staging"
   ```

6. **Simulacro**: lee las dos bases de datos, lo comprueba todo e imprime las filas por tabla y lo que se copiaría; no
   escribe nada. Una contraseña con caracteres como `@` o `/` debe ir codificada como URL en la dirección.

   ```sh
   docker compose exec loop-server sh -c 'SOURCE_DATABASE_URL="postgres://$POSTGRES_USER:$POSTGRES_PASSWORD@$DB_HOST:5432/import_scratch" node services/loop-ingest/scripts/import-install.js --as maria --source-data /data/import-staging --dry-run'
   ```

7. **Hazlo**: el mismo comando sin `--dry-run` (añade `--with-providers` para traer también su app de Strava, su clave de
   Garmin y el token de refresco de Strava). Termina con `imported … rows in … tables into maria`.

   ```sh
   docker compose exec loop-server sh -c 'SOURCE_DATABASE_URL="postgres://$POSTGRES_USER:$POSTGRES_PASSWORD@$DB_HOST:5432/import_scratch" node services/loop-ingest/scripts/import-install.js --as maria --source-data /data/import-staging'
   ```

8. **Pon su contraseña y comprueba**: `set-password maria` como arriba, entra como esa persona y compara algunas cifras (el
   registro de comidas de un día, el número de salidas en bici) con la otra instalación. Su página dice **being prepared**
   hasta su primera construcción.
9. **Limpia**: borra la base de datos temporal y la carpeta copiada.

   ```sh
   docker compose exec loop-db sh -c 'dropdb -U "$POSTGRES_USER" import_scratch'
   docker compose exec loop-server rm -rf /data/import-staging
   ```

Qué hace la herramienta y qué no hace nunca:

- Importa **solo al primer usuario de la otra instalación**, en la persona existente `--as`, en **una sola transacción**: si
  algo falla no se escribe nada. Los productos, recetas y entradas del registro de comidas reciben ids nuevos y conservan
  sus vínculos; todo lo demás conserva sus claves bajo el id nuevo de la persona. No se toca ninguna fila de nadie más, ni
  del primer usuario de aquí.
- Nunca trae las sesiones, la contraseña, los tokens de máquina (emite otros nuevos con `token add`) ni el estado de
  sincronización del otro servidor. La conexión con Strava y Garmin solo viaja con `--with-providers`.
- Se niega, sin escribir nada, cuando las dos instalaciones tienen versiones distintas, cuando el origen tiene datos de una
  segunda persona, cuando la persona ya tiene datos o cuando una carpeta donde copiaría no está vacía. Copia solo archivos
  (nunca un enlace simbólico), lista lo que omite y por qué, y nunca sobrescribe.
- Si la carpeta de archivos está montada en solo lectura (el `docker-compose.yml` por defecto lo hace con el `files/` del
  propietario), la herramienta no puede crear la carpeta de archivos de la persona y se detiene antes de escribir nada:
  deja `files/` fuera de la carpeta copiada y añade después la exportación de Salud y los manuales de la persona.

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

## Cambiar el nombre de una persona o quitarla

```sh
docker compose exec loop-server node services/loop-ingest/scripts/user.js rename maria maria2
docker compose exec -T loop-db sh -c 'pg_dump -U "$POSTGRES_USER" -Fc "$POSTGRES_DB"' > backups/before-delete.dump
docker compose exec loop-server node services/loop-ingest/scripts/user.js delete maria --dry-run
docker compose exec -it loop-server node services/loop-ingest/scripts/user.js delete maria
```

- `rename` cambia solo el nombre de usuario. Sus sesiones, tokens, conexiones de Strava y Garmin y datos se quedan como
  están, así que una persona con la sesión iniciada simplemente aparece con el nombre nuevo. Si el nombre ya está
  cogido, se rechaza.
- `delete` quita a la persona y **todo** lo suyo: cada fila de la base de datos y después sus carpetas `users/<id>/`
  dentro de la carpeta de datos, la del sitio y la de archivos. **Un borrado no se puede deshacer.** Haz antes una copia
  de la base de datos (el segundo comando de arriba) y guárdala hasta que estés seguro.
- `delete --dry-run` imprime cuántas filas tiene cada tabla de esa persona y qué carpetas quitaría, y no borra nada.
  Míralo primero.
- En un terminal, `delete` te pide que escribas otra vez el nombre de usuario. Sin terminal, añade `--confirm maria` (el
  nombre exacto); sin eso, o con otro nombre, no se borra nada.
- La carpeta de archivos es de solo lectura en la instalación por defecto, así que puede que su carpeta `users/<id>/`
  no se pueda quitar: la herramienta imprime su ruta, la quitas a mano y el código de salida sigue siendo 0.
- El primer usuario (el dueño de la instalación) nunca se borra, y un nombre de usuario desconocido se rechaza.
- Si falla la parte de la base de datos, no se borra nada: las filas vuelven y no se toca ninguna carpeta.
- Puedes borrar a una persona con el servidor en marcha, también mientras se construye su página: el servidor no arranca
  una construcción que la estuviera esperando y elimina lo que deje una construcción en curso.

## Desde la página: Personas, enlaces de contraseña y el modo entrenador

Desde la 1.12.0 el primer usuario de la instalación es su **administrador**, y casi todo lo anterior se puede hacer
desde la página en vez de con una terminal.

- **Personas.** El administrador abre su perfil → **Personas** → **Gestionar**. Ahí añade a una persona, la renombra o
  la borra, crea tokens de máquina (se muestran una vez: cópialo en ese momento) y conecta el Strava propio de esa
  persona (su id de cliente, luego el enlace de autorización, luego el secreto de cliente y el código) y su clave de
  Garmin.
- **Enlace de contraseña.** En el panel de una persona, **Enlace de contraseña** crea un enlace que sirve una vez y
  durante 48 horas. Se lo envías; lo abre y elige su propia contraseña. Un enlace nuevo anula el anterior.
- **Modo entrenador.** Cada persona puede activar **Compartir con mi entrenador** en su perfil (apagado por defecto).
  El administrador ve entonces **Ver su página** en el panel de esa persona: la página se abre en solo lectura bajo una
  barra con el botón **Volver a mi página**. Mientras se mira no se puede cambiar nada, y la persona puede dejar de
  compartir cuando quiera, lo que termina la vista.
- Otro administrador: `user.js admin <username> on` (y `off`; al único administrador no se le puede quitar). Compartir
  en nombre de alguien que te lo ha pedido: `user.js share <username> on`.

Quien administra la instalación siempre puede leer la base de datos: el interruptor de compartir trata de lo que la
página enseña y a quién, no es una barrera frente al operador.

## Lo que no existe

- **No hay registro propio**: un administrador añade a cada persona. Una contraseña olvidada se resuelve con un enlace
  de contraseña nuevo del administrador (o con `set-password`).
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
