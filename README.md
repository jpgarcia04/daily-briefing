# daily-briefing

**Alfred** es un mayordomo de noticias para Telegram que funciona sin servidor: corre en GitHub Actions,
lee tus fuentes (RSS, Google News, Hacker News, GitHub, resultados de fútbol) cada hora, una IA gratuita
elige lo que te interesa según tu perfil y te manda un noticiero al día con un resumen de cada noticia. Lo que
merece verse antes, te lo manda en cuanto sale.

Así se ve (ejemplo inventado):

```
🎩 Buenas tardes, Alex. Tu noticiero del miércoles 9 de diciembre.

⚽ Fútbol
• Resultado: Athletic 2-0 Betis · LaLiga
• Nico Williams, baja tres semanas por una lesión muscular (AS)
   Se pierde los próximos cuatro partidos de liga.

🤖 IA
• Google lanza Gemini 4 con contexto de 2 millones de tokens (Google)
   Nuevo modelo multimodal disponible en AI Studio desde hoy. Para un desarrollador...
```

## Cómo funciona

**Cada hora** (revisión):

1. **Recoge** unas 3.000 noticias de todas las fuentes del catálogo y se queda con las nuevas: las que no ha
   leído, enviado ni guardado ya.
2. **Filtra sin IA**: quita lo viejo y las duplicadas.
3. **Puntúa con IA** (una llamada): de 1 a 10 según tu interés en cada tema. Agrupa las que cuentan la misma
   historia y baja la nota de las que repiten algo que ya te contó.
4. Lo que llega a la nota de aviso (8,5 por defecto; cada tema puede pedir más con `alert_min_score`) y salió hace menos de 3 horas, **te lo manda ya**, con
   resumen. Antes de mandarlo, una pregunta corta a la IA comprueba que no sea la misma historia que ya te contó
   contada por otro medio o con otro enfoque. Lo urgente (un driver, una BIOS, un fichaje cerrado...) suena; lo demás llega en silencio. Entre las
   23:00 y las 9:00 no manda nada.
5. Lo demás que podría entrar en el noticiero **lo guarda** en tu repo de datos.

**A las 13:00** (noticiero): junta lo guardado durante el día con lo que acaba de salir, elige lo mejor de cada
tema, **escribe los resúmenes** con el texto completo del artículo cuando lo hay (del RSS o de la página, si su
`robots.txt` lo permite), quita las historias repetidas (también las que ya salieron en un aviso) y lo manda con una plantilla fija. Nunca repite lo que
ya te mandó.

Al final, si lo activas, va **🧠 Aprende algo hoy**: un tema al azar contado por encima en unas 90 palabras,
para descubrir algo nuevo cada día. Cada día la IA propone diez temas de un campo distinto (física, química, cuerpo humano...)
como títulos de Wikipedia, y Wikipedia confirma cuáles existen. Se descartan biografías e historia, la IA elige
uno (si ninguno encaja, pide otros) y lo escribe a partir del artículo completo: empieza por lo que choca con la
intuición, explica el porqué con un ejemplo cotidiano y cierra con un dato. Explica con sus palabras, pero las
cifras, fechas y nombres tienen que salir del artículo, porque de memoria a veces se los inventa. Nunca
repite un artículo y lleva el enlace. Si le contestas, te cuenta más.

Si la IA falla a esa hora, el noticiero sale igual con lo que ya se puntuó durante el día; si no hay nada,
ordenado solo por señales objetivas, y lo avisa.

### Háblale

Contéstale a cualquier mensaje de Alfred (o escríbele) y te responde en la siguiente revisión de cada hora:

- **"explícamelo"**, **"cuéntame más"** sobre una noticia: la busca en Google Noticias, lee varios artículos y
  te cuenta lo que no te había dicho, con enlaces a las fuentes. Si citas el titular, sabe cuál es.
- **"¿qué pasó con…?"**: busca y te contesta igual, solo con lo que ha leído.
- **"¿qué es…?"**, **"no entiendo qué es X"**: te lo explica como un profesor, con lo que sabe el modelo y el
  artículo de la noticia; solo busca si el término es muy nuevo. Explica al nivel de `about` del perfil.
- **"más de esto"** / **"menos de esto"**: lo apunta en `state/preferences.json` (repo de datos) y lo tiene en
  cuenta al puntuar. **"preferencias"** las lista y **"olvida la 2"** borra una.
- **Ajustes de redacción**: "los resúmenes de IA más cortos", "explica más lo técnico", "titulares sin emojis".
  Se guardan en el mismo archivo (marcados como `ajuste`) y la IA los lee al escribir titulares y resúmenes.
  Son instrucciones para la IA, no reglas fijas: lo que va por código (secciones, horarios, fuentes,
  marcadores del fútbol) no cambia con ellos.
- **"silencio 2 h"**, **"no me avises hasta mañana"**: pausa los avisos (el noticiero sale igual). **"estado"**:
  cómo va Alfred.

Puedes pedirle varias cosas en un mensaje ("explícame esto y silencio hasta mañana"; hasta 3) y recuerda la
conversación de las últimas 48 h (10 intercambios, en `state/sent.json` del repo de datos), así que entiende
"¿y eso?" o "lo de antes". Usa la cadena `llm.chat` del perfil (si no hay, `llm.write`).

Solo escucha al chat de `TELEGRAM_CHAT_ID`: lo que otra persona le escriba al bot se ignora.

### Dos repos: el motor y tus datos

- **Este repo (público)**: el código, una configuración de ejemplo y los workflows. En un repo público,
  los minutos de GitHub Actions son gratis e ilimitados.
- **Un repo privado de datos** (por defecto `<tu-usuario>/alfred-data`): tu perfil, tus fuentes y el estado
  (lo que ya se envió) y un registro privado de puntuaciones (`log/`, un archivo por día, se borra a los
  90 días) para afinar umbrales con datos. No tiene workflows: los de aquí lo abren con un token o una
  deploy key.

Los logs de Actions de un repo público los puede ver cualquiera, así que Alfred solo escribe números en ellos
(cuántas fuentes, cuántas noticias, qué modelo), nunca titulares, mensajes ni nombres de fuentes: una fuente
que falla sale como su posición y su tipo (`#7 google_news (HTTP 429)`); el detalle va al registro privado.

### Workflows

| Workflow | Cuándo | Qué hace |
|---|---|---|
| Alfred | cada hora y a mano | la primera ejecución pasadas las 13:00 (Madrid) manda el noticiero; las demás son la revisión de cada hora. A mano: `preview` manda el noticiero sin apuntar nada, `daily` cuenta como el de hoy, `hourly` hace la revisión ya y `scheduled` hace lo mismo que el cron (es el que usa el disparador externo del paso 8) |
| Comprobar fuentes | a mano, y en los PR que tocan fuentes | prueba que cada fuente responde |
| Hola de Alfred | a mano | manda un "hola" de prueba |
| CI | push y PR | `npm test` |

## Úsalo tú

Clonar o hacer fork de este repo **no** te da las claves de nadie: los *secrets* de GitHub Actions no viajan
con el código. Tampoco te llevas datos ajenos: los ejemplos de `config/` son genéricos y la configuración real
de cada uno vive en su propio repo privado. Todo lo de abajo es gratis.

### 1. Copia el repo

Haz **fork** (o *Use this template*). En un fork, GitHub desactiva los workflows programados hasta que entras
en la pestaña **Actions** y los activas.

### 2. Crea tu bot de Telegram

1. Habla con [@BotFather](https://t.me/BotFather), manda `/newbot` y sigue los pasos. Te da el **token** del bot.
2. Escríbele cualquier cosa a tu bot nuevo.
3. Abre `https://api.telegram.org/bot<TOKEN>/getUpdates` en el navegador y copia el número de `"chat":{"id": ...}`.
   Ese es tu **chat id**.

### 3. Saca las claves de las APIs

| Servicio | Para qué | Dónde | ¿Obligatoria? |
|---|---|---|---|
| Gemini (Google AI Studio) | puntuar y resumir | [aistudio.google.com/apikey](https://aistudio.google.com/apikey) | sí |
| Groq | IA de respaldo si Gemini falla | [console.groq.com/keys](https://console.groq.com/keys) | no |
| football-data.org | resultados y próximos partidos (LaLiga y Champions en el plan gratis) | [football-data.org/client/register](https://www.football-data.org/client/register) | solo si usas fuentes `football` |

Una suscripción a Gemini (la app) no sirve: la clave de la API se saca aparte en AI Studio, y es gratis.

### 4. Crea tu repo privado de datos

1. Crea un repo **privado** vacío llamado `alfred-data`. Si quieres otro nombre, crea en este repo la variable
   `ALFRED_DATA_REPO` (Settings → Secrets and variables → Actions → *Variables*) con `usuario/nombre`.
2. Copia ahí `config/profile.example.yaml` como `config/profile.yaml` y `config/sources.example.yaml` como
   `config/sources.yaml`, y ajústalos a tus gustos (ver abajo). Las carpetas `state/` y `log/` las crea Alfred solo.

### 5. Dale acceso a tu repo de datos

Elige una de estas dos opciones:

- **Token (todo desde el navegador).** Ve a GitHub → Settings → Developer settings → Personal access tokens →
  *Fine-grained tokens* → *Generate new token*. En *Repository access* marca solo tu repo de datos, y en
  *Repository permissions* pon *Contents: Read and write*. Guárdalo como el secret `ALFRED_DATA_TOKEN`.
- **Deploy key (va pegada al repo de datos y no caduca).** Corre
  `ssh-keygen -t ed25519 -C alfred-data -f alfred-data` sin contraseña. En el repo de datos, ve a Settings →
  Deploy keys y añade `alfred-data.pub` **con permiso de escritura**. Guarda el contenido de `alfred-data`
  (la privada, con sus líneas BEGIN y END) como el secret `ALFRED_DATA_KEY` de este repo. Luego borra los dos archivos.

### 6. Pon los secrets en este repo

En Settings → Secrets and variables → Actions → *New repository secret*:

| Secret | Valor |
|---|---|
| `TELEGRAM_BOT_TOKEN` | token de @BotFather |
| `TELEGRAM_CHAT_ID` | tu chat id |
| `GEMINI_API_KEY` | clave de AI Studio |
| `GROQ_API_KEY` | clave de Groq (opcional) |
| `FOOTBALL_DATA_TOKEN` | clave de football-data.org (opcional) |
| `ALFRED_DATA_TOKEN` o `ALFRED_DATA_KEY` | el acceso del paso 5 |

### 7. Pruébalo

En **Actions**: primero *Hola de Alfred* (te debe llegar un "hola"), luego *Comprobar fuentes* y por último
*Alfred* con `preview`. A partir de ahí funciona solo.

### 8. Recomendado: un disparador externo

El cron de GitHub Actions no es fiable: a veces llega tarde y a veces se salta horas enteras, sobre todo en
repos nuevos. Si te pasa (en Actions no ves ejecuciones con evento `schedule`), deja que un servicio gratuito
lance a Alfred cada hora. Puedes dejar el cron puesto a la vez: si corre dos veces en la misma hora no pasa nada,
porque el noticiero solo sale una vez al día y una noticia ya vista no se vuelve a avisar.

1. Crea un token para lanzar el workflow: GitHub → Settings → Developer settings → Personal access tokens →
   *Fine-grained tokens* → *Generate new token*. En *Repository access* marca **solo este repo**, y en
   *Repository permissions* pon *Actions: Read and write*. No le des nada más: con ese token solo se puede
   lanzar y ver workflows de este repo, no tocar código ni secrets.
2. Crea una cuenta gratis en [cron-job.org](https://cron-job.org) y un *cronjob* nuevo:
   - **URL:** `https://api.github.com/repos/<usuario>/<repo>/actions/workflows/briefing.yml/dispatches`
   - **Horario:** cada hora, en el minuto 7.
   - **Método:** `POST`.
   - **Cabeceras:** `Authorization: Bearer <tu token>`, `Accept: application/vnd.github+json` y
     `X-GitHub-Api-Version: 2022-11-28`.
   - **Cuerpo:** `{"ref":"main","inputs":{"mode":"scheduled"}}`
3. Usa *Test run*: GitHub contesta `204` (o `200`) y en Actions aparece una ejecución de *Alfred*.

El token caduca cuando tú digas al crearlo. Ponte un recordatorio para renovarlo, o Alfred dejará de correr solo.

## Personalízalo

### Perfil (`config/profile.yaml`)

Cada tema es una sección del mensaje, en el orden en que aparecen:

| Campo | Qué hace | Por defecto |
|---|---|---|
| `label`, `emoji` | título de la sección | — |
| `interest` | lo que te interesa y lo que no, en lenguaje normal. Es lo que lee la IA | — |
| `threshold` | nota mínima (1-10) para entrar | — |
| `max_items` | máximo de noticias en la sección | — |
| `max_per_source` | máximo de noticias de una misma fuente en la sección, en el noticiero | sin límite |
| `detail` | qué va debajo del titular: `summary`, `reason` (una línea de por qué te importa) o `none` | `reason` |
| `summary_words` | largo máximo del resumen, en palabras | 40 |
| `read_article` | abrir la página del artículo si el feed trae poco texto (con Google News, la del medio que hay detrás del enlace) | `false` |
| `max_age_hours` | antigüedad máxima de una noticia | 26 |
| `prefilter_cap` | candidatas por tema que ve la IA | 40 |
| `always_tags`, `always_max` | etiquetas que entran aunque no lleguen a la nota (p. ej. `fichaje`, `lesion`), con un máximo diario | `[]`, 2 |
| `exclude` | palabras o frases que dejan fuera una noticia antes de que la lea la IA y otra vez al elegir el noticiero, si salen en el titular, en el nombre del medio o en el titular y el resumen que escribe la IA (p. ej. `baloncesto` o `*basket` en fútbol). Palabras enteras, sin importar tildes ni mayúsculas; `*` vale por cualquier letra | `[]` |

La hora del noticiero va en `briefing_time`. El workflow corre cada hora y la primera ejecución pasada esa
hora lo manda.

Los avisos de cada hora se ajustan en `alerts`:

| Campo | Qué hace | Por defecto |
|---|---|---|
| `enabled` | mandar avisos (si no, solo guarda para el noticiero) | `true` |
| `min_score` | nota mínima para mandarlo ya | 8,5 |
| `max_items_per_topic` | máximo por sección en cada aviso; el resto espera al noticiero | 2 |
| `max_age_hours` | lo más viejo va al noticiero | 3 |
| `quiet_hours` | horas sin avisos, `[desde, hasta]` | `["23:00", "09:00"]` |
| `max_per_day` | límite de seguridad de mensajes al día | 10 |
| `loud_tags`, `loud_min_score` | con una de esas etiquetas y esa nota, el aviso suena | driver, bios, problema, fichaje, lesion, lanzamiento; 9 |

"Aprende algo hoy" se activa con un bloque `learn` (sin él, no sale):

| Campo | Qué hace | Por defecto |
|---|---|---|
| `enabled` | sacar la sección | `true` |
| `lang` | edición de Wikipedia de donde salen los temas | `es` |
| `source` | `ideas`: la IA propone títulos de Wikipedia de uno de `fields`; `categories`: artículos de `categories` | `ideas` |
| `fields` | campos que se van turnando con `ideas` | física, química, biología, cuerpo humano, psicología, matemáticas, astronomía... |
| `categories` | categorías de Wikipedia de donde se eligen (y respaldo de `ideas`) | `Wikipedia:Artículos destacados`, `Wikipedia:Artículos buenos` |
| `words` | largo de la explicación, en palabras | 90 |
| `avoid` | temas que no quieres nunca, en palabras normales (p. ej. `política`) | `[]` |
| `focus` | qué tipo de tema buscas, en una frase para la IA; un ejemplo ayuda mucho | conceptos, fenómenos y cómo funcionan las cosas, con el ejemplo del cero absoluto; nada de historia, biografías, obras ni lugares concretos |
| `skip` | artículos que se descartan antes de la IA si su título, sus categorías de Wikipedia o su descripción contienen alguna de estas palabras | biografías (`Nacidos en`, `Fallecidos en`), batallas, guerras, dinastías, gobernantes, `Historia de`... |

Usa la cadena de modelos `chat` (o `write` si no hay). Lo que le dices de tus gustos en el chat también le llega.

En `llm` se elige el orden de los modelos (`briefing` para puntuar y `write` para resumir). Si uno falla,
se prueba el siguiente.

### Fuentes (`config/sources.yaml`)

Añadir una fuente es añadir un bloque. Cada una lleva `id`, `type` y `topic` (el tema del perfil):

| `type` | Campos | Ejemplo |
|---|---|---|
| `rss` | `url` | blog oficial, periódico |
| `google_news` | `query` (búsqueda) o `section` (`top`, `WORLD`, `TECHNOLOGY`...), `lang`, `country`, `when` | `query: '"Athletic Club"'` |
| `hackernews` | `min_points`, `window_hours` | lo más votado del día |
| `github_releases` | `repo` | `nodejs/node` |
| `github_commits` | `repo`, `path`, `since_days` | repos sin releases |
| `football` | `team` (o `team_id`), `competition`; opcional `espn` (`team_id` de ESPN y `leagues`, p. ej. `esp.copa_del_rey`, `esp.super_cup`) para las copas que el plan gratis de football-data no cubre | resultados y próximo partido |

Prueba tus fuentes con *Comprobar fuentes* antes de usarlas.

## Límites y costes

Todo funciona con planes gratuitos. La revisión de cada hora usa una llamada a Gemini cuando hay algo nuevo (y
otra cuando manda un aviso) y el noticiero dos: unas 30 al día, muy por debajo del límite diario del plan gratis.
Son unos 2 minutos de Actions por hora, que en un repo público no cuentan. Google News no tiene
API oficial: Alfred le pide los feeds de uno en uno y con pausas para no saturarlo.

## Desarrollo

Con Node 22 o superior:

```sh
npm ci
npm test
node scripts/briefing.js --dry-run     # escribe out/briefing.html y no manda nada
```

```
config/    perfil y fuentes de ejemplo
src/       motor: fuentes, pipeline (filtro, puntuación, selección, resúmenes, plantilla), cliente de IA, estado
scripts/   lo que ejecutan los workflows
test/      pruebas con node:test
```
