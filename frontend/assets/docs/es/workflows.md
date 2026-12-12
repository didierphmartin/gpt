# Workflows

Construye pipelines de varios pasos con agentes de IA, enrutamiento, procedimientos y código; pruébalos paso a paso en el editor; luego ejecútalos aquí o compílalos a Python autónomo para el framework de agentes que elijas.

![Captura de pantalla del editor de workflows](assets/docs/images/workflow.png)

## Editor visual

Los workflows se construyen en un **editor de arrastrar y soltar**. Arrastra nodos desde la paleta — Start, Agente, Playbook, Código, Salida, nodos de ingesta y de audio en tiempo real — y conéctalos para definir el flujo. Consulta *Tipos de nodo* más abajo.

## Ejecución

Tres formas de iniciar un workflow:

- **Bajo demanda** — escribe un prompt y ejecútalo desde el editor o la barra lateral.
- **Programado** — programación tipo cron (por ejemplo, todos los días laborables a las 9:00).
- **Por evento** — un correo nuevo, un nuevo job de ServiceNow, un archivo dejado en una carpeta… (consulta *Opciones de inicio* más abajo).

El mismo lienzo puede ejecutarse en tres lugares:

- **En el editor** — el navegador ejecuta el workflow nodo por nodo. Aquí es donde lo diseñas y depuras.
- **En el servidor** — las ejecuciones programadas, por evento y las de un workflow activado.
- **Compilado** — el Python generado se ejecuta en tu ordenador a través del runner local (consulta *Compilar a Python*).

Solo se ejecutan los nodos conectados a **Start**. Un nodo sin conexiones en el lienzo se ignora: puedes dejarlo a un lado y comparar una ejecución con y sin él.

## Cómo pasa los datos una ejecución entre nodos

**Orden.** **Start** pasa el texto de su prompt a los nodos enlazados a él. Un nodo se ejecuta cuando todos los nodos anteriores han terminado, y recibe lo que cada uno de ellos ha pasado.

**La salida de un nodo está tipada.** Un nodo pasa como máximo tres partes, y no se puede pasar nada más:

| Parte | Qué es | Límite |
|-------|--------|--------|
| `text` | texto Markdown | ninguno |
| `data` | un objeto JSON | hasta 256 KB |
| `files` | una lista de archivos, cada uno con `name`, `ref` y `type` | `name` es una ruta relativa (sin `..`, sin `/` inicial, sin `\`); `type` es el tipo de medio, p. ej. `application/json` |

**Referencias de archivo.** Un archivo se pasa por referencia, no por contenido. El `ref` debe usar uno de estos protocolos; cualquier otro protocolo se rechaza:

| Protocolo | Ejemplo |
|-----------|---------|
| `mcp-resource://<server>/<uri>` | `mcp-resource://codemap/codemap://export/t1/model.json` |
| `node-output:/<path>` | `node-output:/report.html` (un archivo que este nodo declaró) |

**Cómo pasa su salida un agente.** Un agente llama a la herramienta `pass_on(text, data, files)`. Las tres partes son opcionales y gana la última llamada. Una respuesta sin llamada a `pass_on` se pasa como `text`; nada de la respuesta se lee como datos o archivos. Las herramientas que declaran archivos (la herramienta `export_model` de codemap) y los scripts que escriben en `/node-output/` rellenan `files` por sí solos. Un nodo de código pasa un resultado que sea un objeto JSON como `data`, y cualquier otro como `text`.

**Qué recibe el nodo siguiente.** Un bloque `Input from node "<sender>":`, con el texto, luego los datos y los archivos:

```
Input from node "A":
two files
data: {"k":1} (also in /scratch/input/A/data.json)
files (in /scratch/input/A/): model.json (application/json, 2 KB), logo.png (image/png, 14 KB)
```

Los archivos están disponibles para los scripts del nodo en `/scratch/input/<sender>/`, y los datos en `data.json` junto a ellos. Haz clic en el nodo tras una ejecución: su pestaña **Input** muestra lo que recibió.

**Los programas compilados siguen las mismas reglas.** Un programa LangGraph compilado pasa `text`, `data` y `files` entre los nodos exactamente como lo hace el editor, con la misma herramienta `pass_on`, los mismos límites y los mismos mensajes de fallo. Los programas ADK, MAF y NOOA todavía no pasan datos y archivos de esta manera.

**Cuando un nodo falla.** Un nodo falla ante un error, un resultado fallido, una referencia de archivo que no se puede leer, o una respuesta cuya última línea no vacía empieza por `STOP:`. Todos los nodos posteriores se omiten (se muestran en gris) y el resultado de la ejecución nombra el nodo fallido: `<node name> failed: <error line>`.

### Bucles

Un enlace que vuelve a un nodo que ya está en su camino cierra un **bucle**. Un bucle necesita dentro un **nodo de código** con una salida que lleve fuera del bucle: el resultado del nodo de código elige entre dar otra vuelta y salir. El primer nodo del bucle (aquel al que vuelve el enlace) tiene un ajuste **Máximo de vueltas del bucle** (200 si está vacío); una ejecución que lo supera se detiene con un error que indica qué nodo ha llegado a su límite y qué salida abandona el bucle.

**Programas compilados.** Un programa **LangGraph** compilado (un solo archivo o agentes en archivos separados) ejecuta bucles con las mismas reglas y el mismo límite que el editor. Su README enumera cada bucle después del orden de ejecución: `LOOP: <primer nodo> → … → back (max <n> passes)`. Los programas **ADK**, **MAF**, **NOOA** y **A2A** todavía no pueden ejecutar bucles: compilar un workflow con un bucle para uno de ellos se detiene con un mensaje que nombra el bucle y sugiere compilarlo para LangGraph o ejecutarlo en el editor.

### Modo de depuración

El modo de depuración es un ajuste del workflow (**Workflow Settings**, desactivado por defecto) para depurar un workflow largo sin volver a ejecutar todos los nodos cada vez.

- **Qué se conserva.** Mientras está activado, cada nodo que se ejecutó con éxito conserva su salida (texto, datos y archivos) en la carpeta del navegador, en `.last-run/<workflow id>/<node>/`. Un nodo que falla nunca se conserva, así que vuelve a ejecutarse hasta que tenga éxito.
- **Reutilización automática.** Mientras está activado, un nodo de agente, de código o de playbook que tiene una salida conservada no se ejecuta: transmite su salida conservada exactamente como si la hubiera producido. Se muestra en azul con ↺ y `reused`, y su pestaña **Output** indica cuándo se produjo la salida. Un nodo sin nada conservado se ejecuta, y su salida se conserva si tiene éxito. Un nodo cuyo padre se ejecutó en esta ejecución (Run again, nada conservado, ...) también se ejecuta, porque su salida conservada se construyó con la salida antigua del padre; su Activity dice `runs again: <parent> ran in this run`. Un nodo cuya configuración cambió desde que se conservó su salida (instrucciones, skills, modelo, herramientas, código...) también se vuelve a ejecutar, igual que los nodos siguientes: `runs again: its settings changed since the kept output (<date>)`; renombrar o mover un nodo no cuenta. Los nodos que nunca se reutilizan (Start, pasos de ingestión) no hacen que los nodos siguientes se vuelvan a ejecutar; si cambia su entrada, marque Run again en el primer nodo que los sigue.
- **Run again.** En modo de depuración cada uno de esos nodos tiene en su formulario la opción **Run again** (a la derecha de *Save as template*): el nodo se ejecuta aunque su salida esté conservada, y la nueva salida reemplaza la conservada. Sigue marcada hasta que la desmarque; el nodo lleva un contorno naranja discontinuo en el lienzo.
- **Enrutamiento.** Un dispatcher reutilizado, o un nodo con salidas, toma la ruta que tomó cuando produjo la salida: solo se ejecuta la rama que eligió. Se ejecuta en su lugar cuando esa ruta no se puede repetir: una salida conservada antes de que se guardaran las rutas (`runs again: its kept output has no route`), o un nodo elegido que ya no existe (`runs again: its kept route points to a node that is gone`).
- **Modo de depuración desactivado.** Todos los nodos se ejecutan y no se conserva nada, salvo un nodo con **Reuse last output** marcado en su formulario (visible solo con el modo de depuración desactivado; contorno azul discontinuo): transmite la salida conservada por una ejecución anterior en modo de depuración. Sin nada conservado falla con `no earlier output to reuse: run it once with Reuse off`, y los nodos siguientes se omiten. Si la configuración del nodo cambió desde entonces se reutiliza igualmente, con el aviso `kept output is from older settings (<date>)`.
- **No afecta a.** Las ejecuciones programadas y los programas compilados ignoran el modo de depuración, Run again y Reuse last output.
- **"Disable execution" ya no existe** para los nodos de agente, de código y de playbook: use el modo de depuración (o **Reuse last output**) en su lugar. En un workflow antiguo esos nodos vuelven a ejecutarse, y un aviso único los nombra. Los nodos de ingestión conservan su propio **Disable execution**.

**Ejemplo.** El nodo D falla al final de una cadena larga. Active el modo de depuración y ejecute una vez: cada nodo que tiene éxito conserva su salida, D falla y no se conserva. Corrija D y ejecute de nuevo: los nodos anteriores se reutilizan, así que solo se ejecuta D (y lo que le sigue), con las entradas que los nodos anteriores produjeron la primera vez. Para rehacer también un nodo anterior, marque su **Run again**: los nodos siguientes también se vuelven a ejecutar.

## Depurar una ejecución

- Haz clic en un nodo tras una ejecución para ver sus pestañas **Input**, **Output** y **Logs**.
- La rama elegida por un dispatcher muestra su salida; las demás aparecen en gris como **omitidas**.
- Las ejecuciones en el servidor, programadas y compiladas se siguen **en directo**: los eventos aparecen a medida que ocurren y quedan después en el registro de ejecución.
- Ejecuta primero el workflow en el editor y luego compilado: ambos informan de los mismos eventos, así compruebas que el código compilado hace lo que diseñaste.

## Salidas

Las salidas se pueden mostrar de dos maneras:

- **En línea** en el chat como una respuesta normal.
- **Escritas en una carpeta** de tu equipo (la misma carpeta que exploras desde Almacenamiento de archivos).

## Salidas estructuradas

Cada nodo puede asociarse con un **esquema JSON** para decodificación restringida — garantiza que la salida cumple una forma definida, útil para procesamiento posterior.

## Disparadores por evento

En lugar de una hora, una programación puede esperar un **evento**: pon *Repetir* en **Por evento (herramienta MCP)** y elige un servidor MCP y su herramienta disparadora — p. ej. *Outlook* → *wait_for_new*, que responde en cuanto llega un correo nuevo. *Argumentos de la herramienta* es la entrada JSON de la herramienta, p. ej. `{"args": {"folder": "Inbox"}}` para la carpeta que lee un nodo *Poll Outlook* (`{}` = Inbox).

- El script Python compilado lo ejecuta: `python <archivo> --watch` espera esa herramienta y ejecuta el workflow cada vez que responde *ready*, y de nuevo mientras quede trabajo.
- Una vez activado un workflow con ▶ en Start, se ejecuta por sí solo (véase *Activar un workflow* más abajo).
- Para Outlook, las notificaciones llegan por Azure Event Hubs (ver el README del servidor Outlook). Sin ellas, la herramienta igual responde cada 15 minutos.

### Opciones de inicio

El nodo Inicio enumera cómo comienza el flujo: **Escribir el prompt**, **Programar** y cada **opción de evento** que hayas añadido. Son botones de opción: solo una está elegida a la vez; elegir otra cambia a ella.

- **Escribir el prompt / Programar:** haz clic en el texto para cambiar a esa opción y abrir el cuadro del prompt o los campos de programación (ejecutar a, repetir, cron). Programar queda elegida cuando guardas la programación. Elegir en su lugar Escribir el prompt (o una opción de evento) elimina la programación.
- **Añadir una opción:** arrastra un componente de la Biblioteca de componentes de código sobre cualquier nodo Inicio. Elige la herramienta de espera (para Outlook, `wait_for_new`), sus argumentos y la salida que lleva el trabajo. El Inicio de cada flujo la mostrará.
- **Usarla:** elige la opción en Inicio. Inicio se convierte en el componente: muestra un conector por salida (para Outlook, `new_mail`, `no_mail`, `error`) y enlazas cada uno con lo que debe ocurrir después. El flujo se ejecuta cuando llega el evento; lo que sale por un conector (el correo en `new_mail`) es la entrada del nodo siguiente. Los enlaces que ya tenía Inicio pasan a la salida que lleva el trabajo.
- **Volver atrás:** elige Escribir el prompt o Programar. Inicio vuelve a tener un solo conector: los enlaces de la salida que lleva el trabajo se quedan, los demás se eliminan. Una advertencia los enumera antes; Cancelar no cambia nada.
- **Editarla o quitarla:** el componente solo se edita en la Biblioteca de componentes de código, y cada Inicio que lo usa se actualiza. Si al guardar se quitan salidas que tienen enlaces en algún flujo, una advertencia enumera esos flujos y enlaces antes. ⋮ en el componente → Editar la opción de inicio o Quitar la opción de inicio; al quitarla, esos Inicio vuelven a ser un Inicio normal.

#### Activar un workflow

Elegir un modo de entrada solo lo selecciona. Para que un workflow se ejecute solo, haz clic en ▶ en Start:

- **Enter Prompt:** ▶ abre la conversación, como antes.
- **Set Schedule** o una **opción de código** (por ejemplo «Outlook: Get New Email»): ▶ activa el workflow. El
  servicio de eventos lo ejecuta a las horas programadas, o espera el evento y lo ejecuta en cada uno. ■ lo desactiva.

Solo hay un workflow activo a la vez: activar otro desactiva el primero (se te pregunta antes). Cambiar el modo de
entrada del workflow activo lo desactiva. Un Start sin enlaces no se puede activar. Start muestra el estado:
*Escuchando eventos*, *Ejecutando…*, *Activo — próxima ejecución …*, *Sin escuchar:* y el motivo, o *El servicio de
eventos no está funcionando* cuando el servicio en segundo plano está detenido.

Cualquier servidor MCP puede ser una fuente de eventos para una opción de código si ofrece una herramienta de espera
que responde `{"status": "ready"}` o `{"status": "timeout"}`, como `wait_for_new` de Outlook.

## Compilar a Python

Cualquier workflow puede **compilarse a Python autónomo** para uno de cuatro frameworks de agentes. Usa **Compilar workflow** en la barra de herramientas y elige un destino:

- **LangGraph**
- **ADK** (Google Agent Development Kit)
- **MAF** (Microsoft Agent Framework)
- **NOOA** (NVIDIA OO Agents)

El menú de cada destino ofrece **Setup** (los pasos, una sola vez, para añadir ese framework a tu runner local), **Generate**, **Info**, **Run**, **Stop**, **Display Code**, **Export** (un zip) y **Architecture** (una descripción del código generado).

Elige una estructura en las opciones de generación:

- **Archivo único** — todo el workflow en un único archivo `.py`.
- **Agentes en archivos separados** — un paquete Python con un módulo por agente.
- **A2A** — un servidor Agent-to-Agent por nodo, más un orquestador.

El código generado no necesita esta aplicación para ejecutarse: lleva su propio cliente MCP, el arnés de los nodos de código, el intérprete de playbooks y el enrutamiento. Las direcciones de los servidores y las cabeceras de conexión van en su archivo `.env`. El editor lo escribe en `python/scripts/` de tu carpeta local, y el runner local lo ejecuta en tu ordenador: así un workflow puede leer tus archivos y hacerte preguntas mientras se ejecuta.

Si un destino no admite algo que usa el workflow (un swarm o un bucle fuera de LangGraph, por ejemplo), la compilación indica qué nodo y por qué, en lugar de producir código que funciona a medias. **Vuelve a compilar después de cambiar el workflow.**

## Tipos de nodo

- **Start** — cómo empieza el workflow: un prompt, un horario o un evento (consulta *Opciones de inicio*).
- **Agente** — una llamada a un LLM con sus propias instrucciones, proveedor, herramientas, servidores MCP y habilidades.
- **Dispatcher** — un agente de tipo *Dispatcher*: envía cada solicitud exactamente a una de las ramas conectadas tras él (ver más abajo).
- **Playbook** — un agente de tipo *Playbook*: sigue un procedimiento escrito paso a paso, con **puertas** que piden a una persona rellenar un formulario, aprobar o tomar el relevo. Las preguntas aparecen en la conversación; una ejecución desatendida termina limpiamente en una puerta.
- **Código** — Python `run(input, call_tool)` que llama directamente a herramientas MCP, con **salidas** con nombre: solo se ejecutan después los nodos de la salida tomada (consulta *Nodo de código*).
- **Salida** — devuelve la respuesta, en línea, en un archivo o ambos. Cada nodo puede tener además un **JSON Schema** para una salida estructurada.
- **Ingesta** — Cargador → Divisor → Base vectorial, para indexar documentos.
- **Tiempo real** — nodos de voz para conversaciones de audio en tiempo real.

## Nodo de código

Abre un nodo de código con su lápiz ✏️:

- **Code** — escribe `def run(input, call_tool)`. `call_tool("<servidor>", "<herramienta>", {...})` llama a una herramienta de un servidor MCP marcado. El **Asistente** bajo el código puede escribirlo por ti a partir de la documentación de las herramientas; revisa la comparación y luego **Aceptar** o **Descartar**.
- **MCP Servers** — marca los servidores a los que puede llamar el código.
- **Tools** — qué reciben y devuelven las herramientas de cada servidor marcado. No se llama a nada.
- **Settings** — el nombre, las **salidas** (separadas por comas, un conector cada una; vacío = la salida va al nodo siguiente) y el tiempo límite. El código puede leer `NODE_NAME`.
- **Input / Output / Logs** — la última ejecución de este nodo.

El código se ejecuta en tu navegador cuando ejecutas el workflow en el editor, y en el programa compilado en los demás casos, con las mismas reglas: se rechazan los módulos que acceden directamente a la red o al sistema, y las herramientas pasan por `call_tool`.

## Nodo dispatcher

Un dispatcher lee la solicitud y la envía a **uno** de los nodos conectados después de él — sus *ramas*. Las demás ramas no se ejecutan. Uso típico: un clasificador de correos con ramas como *claims*, *information* y *Miscellaneous*.

### Qué configurar en el formulario del dispatcher

Abre el dispatcher con su lápiz ✏️:

- **Tipo** — *Dispatcher*.
- **Enrutamiento** — quién elige la rama:
  - un **modelo de decisión** (p. ej. *Jev*): muy rápido y económico, y solo puede responder con una de tus ramas. Si no está seguro, lo dice en lugar de adivinar.
  - **LLM**: el propio modelo del dispatcher elige y puede añadir notas para la rama elegida.
  - **Por defecto**: el primer modelo de decisión que permite tu plan; si no, el LLM.
- **Rama por defecto** (solo modelo de decisión) — la rama que recibe todo mensaje que no encaja en ninguna categoría: el modelo no está seguro o su confianza es inferior al mínimo. Elige cualquier rama conectada, sea cual sea su nombre (*Miscellaneous*, *Otros*, *A revisar*…). Con **Ninguna**, esos mensajes detienen la ejecución como *Sin clasificar*.
- **Confianza mínima** (solo modelo de decisión, 0.6 por defecto) — por debajo, la respuesta no se considera fiable y el mensaje va a la rama por defecto. Bájala si solicitudes claras no llegan a su rama.
- **Descripción** — indica al modelo de decisión qué gestiona cada rama, p. ej. *"claims: reclamaciones y daños; information: preguntas sobre nuestros servicios; Miscellaneous: todo lo demás"*. Es lo que más mejora la precisión.

### Ramas

- Cada rama es un nodo conectado **después** del dispatcher, elegido por su **nombre**: usa nombres que digan lo que gestiona.
- Mantén **una sola** rama por defecto: dos ramas que significan "todo lo demás" se reparten los restos.
- No llames a una rama *unclear*: esa palabra está reservada a la respuesta "no lo sé" del modelo de decisión.
- Conecta cada rama a **Output**; si no, su respuesta nunca llega a la conversación.
- Una rama puede ser un agente o un nodo **Code**. Un agente recibe la solicitud con las notas del dispatcher; un nodo Code recibe exactamente lo que recibió el dispatcher (por ejemplo el correo de un sondeo), para que su código pueda usar los campos del correo como `id`.
- El código de un nodo Code puede leer `NODE_NAME`, su nombre en el lienzo. Un solo componente de la Code Library puede servir a todas las ramas: por ejemplo archiva el correo en `"Inbox/" + NODE_NAME`, así la rama *claims* lo archiva en Inbox/Claims (los nombres de carpeta no distinguen mayúsculas).

### En el lienzo

- **1 de N** en el dispatcher — solo se ejecuta una rama.
- La insignia del dispatcher indica quién enruta (p. ej. **Jev**, o el proveedor LLM).
- **por defecto** marca la rama por defecto; **⚠ sin rama por defecto** avisa de que los mensajes sin clasificar se detienen en este dispatcher.
- Tras una ejecución, la rama elegida muestra su salida y sus registros; las demás aparecen en gris como **omitidas**.

### Resultados

- **Enrutado** — se ejecuta una rama.
- **Sin clasificar** — ninguna rama encaja y no hay rama por defecto: la ejecución termina ahí, con normalidad (no es un error).
- **Error** — no se pudo contactar con el modelo de decisión (sin clave, red). La ejecución se detiene e indica el motivo.

Recompila un workflow compilado (Python) tras cambiar estos ajustes.

## Biblioteca de componentes de código

Guarda un nodo de código en la **Biblioteca de código** (botón *Guardar en la biblioteca* del nodo, o *Nuevo componente de código* en la barra lateral) para reutilizarlo en cualquier flujo: arrástralo desde la biblioteca a un lienzo. Un componente colocado es un vínculo: su código, salidas, servidores MCP y tiempo límite pertenecen al componente, y editarlo (desde cualquier flujo o desde la biblioteca) cambia todos los flujos que lo usan. Para una variante, por ejemplo otra carpeta de correo, guárdala con un nombre nuevo. Un componente no se puede eliminar mientras un flujo lo use; *Usado por* en su menú los enumera.
